// Single-host coordinator for the four local R8 services. Service readbacks
// are obtained through the trusted Docker daemon by the CLI adapter. This is
// intentionally not a remote-cluster protocol or a general-purpose API.
import {
  createPublicKey, randomUUID, sign, verify
} from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  COMMAND_FIELDS, HEAD_FIELDS, HEAD_SCHEMA, SERVICES, V2_SCHEMA, ZERO_DIGEST,
  canonicalCommand, canonicalHead, maintenanceIntentDigest, receiptEvidence
} from './maintenance-v2-policy.mjs'

const MAX_COMMAND_SECONDS=120
const IDENT=/^[A-Za-z0-9_-]{8,80}$/
const HEX=/^[a-f0-9]{64}$/
function fail(code) { const e=new Error(code);e.code=code;throw e }

function signedObject(file,fields,publicKey) {
  if(lstatSync(file).isSymbolicLink())fail('SIGNED_FILE_SYMLINK')
  const bytes=readFileSync(file)
  if(bytes.length<80||bytes.length>8192)fail('SIGNED_FILE_SIZE')
  let value
  try {value=JSON.parse(bytes.toString('utf8'))} catch {fail('SIGNED_FILE_JSON')}
  if(!value||Array.isArray(value)||typeof value!=='object'||
    Object.keys(value).length!==fields.length+1||
    !fields.every(k=>Object.hasOwn(value,k))||
    Object.keys(value).some(k=>!fields.includes(k)&&k!=='signature'))fail('SIGNED_FILE_FIELDS')
  if(typeof value.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(value.signature))fail('SIGNED_FILE_SIGNATURE')
  const signature=Buffer.from(value.signature,'base64url')
  if(signature.length!==64||signature.toString('base64url')!==value.signature||
    !verify(null,fields===COMMAND_FIELDS?canonicalCommand(value):canonicalHead(value),publicKey,signature))
    fail('SIGNED_FILE_SIGNATURE')
  return value
}

function atomicWrite(file,value,mode=0o644) {
  const parent=join(file,'..')
  mkdirSync(parent,{recursive:true,mode:0o755})
  if(lstatSync(parent).isSymbolicLink())fail('POLICY_DIRECTORY_SYMLINK')
  if(existsSync(file)&&lstatSync(file).isSymbolicLink())fail('POLICY_FILE_SYMLINK')
  const temp=file+'.next-'+randomUUID()
  let fd,renamed=false
  try {
    fd=openSync(temp,'wx',mode)
    writeFileSync(fd,typeof value==='string'?value:JSON.stringify(value)+'\n')
    fsyncSync(fd);closeSync(fd);fd=undefined
    renameSync(temp,file);renamed=true
    const dirFd=openSync(parent,'r')
    try {fsyncSync(dirFd)} finally {closeSync(dirFd)}
  } finally {
    if(fd!==undefined)closeSync(fd)
    if(!renamed&&existsSync(temp))try{unlinkSync(temp)}catch{}
  }
}

function commandEnvelope(command) {
  const envelope=Object.fromEntries(COMMAND_FIELDS.map(field=>[field,command[field]]))
  envelope.signature=command.signature
  return envelope
}

export class MaintenanceV2Coordinator {
  constructor({directory,deployment,privateKey,publicKey,readStatuses,recordAudit,
    now=()=>Math.floor(Date.now()/1000),sleep=ms=>new Promise(r=>setTimeout(r,ms)),
    pollIntervalMs=500,maxPolls=120,newOperationId=()=>randomUUID().replace(/-/g,''),
    allowInitialize=false,afterDurableWrite=undefined,verifyReleaseAudit=undefined}) {
    if(typeof directory!=='string'||!directory.startsWith('/')||
      typeof deployment!=='string'||!IDENT.test(deployment)||
      !privateKey||!publicKey||typeof readStatuses!=='function'||typeof recordAudit!=='function')throw new Error('V2 coordinator configuration invalid')
    const derived=privateKey.type==='private'?privateKey:null
    if(!derived||derived.asymmetricKeyType!=='ed25519'||publicKey.asymmetricKeyType!=='ed25519')
      throw new Error('V2 coordinator requires Ed25519 keys')
    if(!createPublicKey(derived).export({type:'spki',format:'der'})
      .equals(publicKey.export({type:'spki',format:'der'})))
      throw new Error('V2 maintenance signer does not match service trust anchor')
    this.directory=directory;this.commandsDirectory=join(directory,'commands.v2')
    this.headFile=join(directory,'head.v2.json');this.deployment=deployment
    this.authorityDirectory=join(dirname(directory),basename(directory)+'-authority')
    this.authorityFile=join(this.authorityDirectory,'head.v2.json')
    this.genesisFile=join(this.authorityDirectory,'genesis.v2.json')
    this.allowInitialize=allowInitialize===true
    this.privateKey=privateKey;this.publicKey=publicKey;this.readStatuses=readStatuses
    this.recordAudit=recordAudit;this.now=now;this.sleep=sleep
    this.pollIntervalMs=pollIntervalMs;this.maxPolls=maxPolls;this.newOperationId=newOperationId
    this.afterDurableWrite=afterDurableWrite
    this.verifyReleaseAudit=verifyReleaseAudit
    // A SQLite transaction in the independent authority directory provides
    // process-owned exclusion. Process exit releases the OS lock, not the
    // signed state. Existing legacy lock files still require reconciliation.
    for(const name of ['initialize','freeze','recover','resume','sync']){
      const operation=this[name].bind(this)
      this[name]=(...args)=>this._exclusive(()=>operation(...args))
    }
  }

  async _exclusive(operation){
    if(!lstatSync(this.authorityDirectory).isDirectory()||lstatSync(this.authorityDirectory).isSymbolicLink())
      fail('V2_AUTHORITY_UNAVAILABLE')
    const legacy=join(this.authorityDirectory,'coordinator.lock')
    if(existsSync(legacy))fail('V2_LEGACY_LOCK_RECONCILIATION_REQUIRED')
    const path=join(this.authorityDirectory,'coordinator-mutex.sqlite')
    if(existsSync(path)&&lstatSync(path).isSymbolicLink())fail('V2_MUTEX_UNSAFE')
    const db=new DatabaseSync(path)
    let acquired=false
    try{
      try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');acquired=true}
      catch(error){
        if(error.errcode===5||error.errcode===6||/database is locked/.test(error.message))fail('V2_OPERATION_IN_PROGRESS')
        throw error
      }
      return await operation()
    }finally{
      try{if(acquired)db.exec('ROLLBACK')}finally{db.close()}
    }
  }

  async status() { return this.readStatuses() }

  _commandFile(revision) {return join(this.commandsDirectory,String(revision).padStart(10,'0')+'.json')}

  _readHeadAt(path) {
    const head=signedObject(path,HEAD_FIELDS,this.publicKey)
    if(head.schema!==HEAD_SCHEMA||head.deployment!==this.deployment||
      !Number.isSafeInteger(head.revision)||head.revision<1||!HEX.test(head.digest)||
      !['DRAINING','FROZEN','RECOVERY','READY','NORMAL'].includes(head.mode)||
      !IDENT.test(head.operationId)||!Number.isSafeInteger(head.issuedAt)||head.issuedAt<0)
      fail('V2_HEAD_INVALID')
    const command=signedObject(this._commandFile(head.revision),COMMAND_FIELDS,this.publicKey)
    if(command.schema!==V2_SCHEMA||command.deployment!==this.deployment||
      command.revision!==head.revision||command.operationId!==head.operationId||
      maintenanceIntentDigest(command)!==head.digest)fail('V2_HEAD_COMMAND_MISMATCH')
    const target={
      INITIALIZE_RECOVERY:'RECOVERY',ENTER_DRAINING:'DRAINING',
      CONFIRM_FROZEN:'FROZEN',START_RECOVERY:'RECOVERY',
      PREPARE_NORMAL:'READY',COMMIT_NORMAL:'READY'
    }[command.action]
    if(!target||(head.mode!==target&&!(command.action==='COMMIT_NORMAL'&&head.mode==='NORMAL')))
      fail('V2_HEAD_ACTION_MISMATCH')
    return {head,command}
  }

  _readHead() {
    const current=this._readHeadAt(this.headFile)
    const authority=this._readHeadAt(this.authorityFile).head
    if(!canonicalHead(current.head).equals(canonicalHead(authority))||current.head.signature!==authority.signature)
      fail('V2_AUTHORITY_HEAD_MISMATCH')
    return current
  }

  // Only complete the previously signed, restrictive next ENTER_DRAINING
  // intent. Never reconstruct missing authority, select a new genesis, or
  // finish a torn NORMAL release. A fresh strong-Owner audit is mandatory.
  async _continueInterruptedDrain() {
    const shared=this._readHeadAt(this.headFile).head
    const authority=this._readHeadAt(this.authorityFile).head
    if(shared.mode!=='NORMAL')return null
    const same=canonicalHead(shared).equals(canonicalHead(authority))&&shared.signature===authority.signature
    const revision=shared.revision+1
    const file=this._commandFile(revision)
    let present
    try{lstatSync(file);present=true}catch(error){if(error.code!=='ENOENT')throw error;present=false}
    if(same&&!present)return null
    if(!present)fail('V2_INTERRUPTED_DRAIN_COMMAND_REQUIRED')
    const old=signedObject(file,COMMAND_FIELDS,this.publicKey)
    if(old.schema!==V2_SCHEMA||old.deployment!==this.deployment||old.revision!==revision||
      old.previousDigest!==shared.digest||old.action!=='ENTER_DRAINING'||old.evidenceDigest!==ZERO_DIGEST||
      !IDENT.test(old.operationId)||!Number.isSafeInteger(old.issuedAt)||!Number.isSafeInteger(old.expiresAt)||
      old.expiresAt<=old.issuedAt||old.expiresAt-old.issuedAt>MAX_COMMAND_SECONDS||old.issuedAt>this.now()+5)
      fail('V2_INTERRUPTED_DRAIN_INTENT_INVALID')
    const digest=maintenanceIntentDigest(old)
    if(!same&&(authority.revision!==revision||authority.mode!=='DRAINING'||
      authority.digest!==digest||authority.operationId!==old.operationId))
      fail('V2_INTERRUPTED_DRAIN_AUTHORITY_MISMATCH')
    try{lstatSync(this._commandFile(revision+1));fail('V2_INTERRUPTED_DRAIN_NEWER_COMMAND')}
    catch(error){if(error.code!=='ENOENT')throw error}
    const renewed=this._signCommand({operationId:old.operationId,revision,
      previousDigest:old.previousDigest,action:old.action,evidenceDigest:old.evidenceDigest})
    if(renewed.digest!==digest)fail('V2_INTERRUPTED_DRAIN_CHANGED_INTENT')
    // Keep the original operation and revision, obtain fresh audit/MFA,
    // then complete the restrictive publication before waiting for peers.
    await this._publish(renewed,'DRAINING')
    return this._readHead()
  }

  _signCommand(fields) {
    const command={schema:V2_SCHEMA,deployment:this.deployment,
      operationId:fields.operationId,revision:fields.revision,
      previousDigest:fields.previousDigest,action:fields.action,
      issuedAt:this.now(),expiresAt:this.now()+90,
      evidenceDigest:fields.evidenceDigest??ZERO_DIGEST}
    if(!IDENT.test(command.operationId)||!Number.isSafeInteger(command.revision)||command.revision<1||
      !HEX.test(command.previousDigest)||!HEX.test(command.evidenceDigest)||
      !Number.isSafeInteger(command.issuedAt)||!Number.isSafeInteger(command.expiresAt)||
      command.expiresAt-command.issuedAt>MAX_COMMAND_SECONDS)fail('V2_COMMAND_FIELDS_INVALID')
    const signature=sign(null,canonicalCommand(command),this.privateKey).toString('base64url')
    return {...command,signature,digest:maintenanceIntentDigest(command)}
  }

  _signHead(command,mode) {
    const head={schema:HEAD_SCHEMA,deployment:this.deployment,revision:command.revision,
      digest:command.digest,mode,operationId:command.operationId,issuedAt:this.now()}
    const signature=sign(null,canonicalHead(head),this.privateKey).toString('base64url')
    return {...head,signature}
  }

  async _audit(action,revision,digest,mode,evidenceDigest=ZERO_DIGEST) {
    await this.recordAudit({action,revision,digest,mode,evidenceDigest})
  }

  async _publish(command,mode,auditAction=command.action) {
    mkdirSync(this.commandsDirectory,{recursive:true,mode:0o755})
    const file=this._commandFile(command.revision)
    if(existsSync(file)) {
      const old=signedObject(file,COMMAND_FIELDS,this.publicKey)
      if(maintenanceIntentDigest(old)!==command.digest)fail('V2_REVISION_CONFLICT')
    }
    // The audit call performs the real strong-Owner authentication. Do not
    // publish an effective transition when that call has failed or expired.
    await this._audit(auditAction,command.revision,command.digest,mode,command.evidenceDigest)
    if(command.action==='INITIALIZE_RECOVERY'){
      if(existsSync(this.genesisFile))fail('V2_ALREADY_INITIALIZED_USE_SYNC')
      atomicWrite(this.genesisFile,commandEnvelope(command))
    }
    atomicWrite(file,commandEnvelope(command))
    if(this.afterDurableWrite)await this.afterDurableWrite('command',command.revision,mode)
    const head=this._signHead(command,mode)
    atomicWrite(this.authorityFile,head)
    if(this.afterDurableWrite)await this.afterDurableWrite('authority',command.revision,mode)
    atomicWrite(this.headFile,head)
    return {command,head}
  }

  async _publishHead(command,mode,auditAction) {
    const head=this._signHead(command,mode)
    await this._audit(auditAction,command.revision,command.digest,mode,command.evidenceDigest)
    atomicWrite(this.authorityFile,head)
    if(this.afterDurableWrite)await this.afterDurableWrite('release-authority',command.revision,mode)
    atomicWrite(this.headFile,head)
    return head
  }

  _assertRows(rows,{mode,revision,digest,operationId,requireIdle=false}={}) {
    if(!Array.isArray(rows)||rows.length!==SERVICES.length)fail('V2_PEER_STATUS_INCOMPLETE')
    const ordered=SERVICES.map(service=>rows.find(row=>row?.service===service))
    if(ordered.some(row=>!row))fail('V2_PEER_STATUS_INCOMPLETE')
    const first=ordered[0]
    for(const row of ordered) {
      if(row.schema!==V2_SCHEMA||row.deployment!==this.deployment||row.trusted!==true||
        row.awaitingCoordinator===true||row.revision!==first.revision||row.digest!==first.digest||
        row.mode!==first.mode||row.operationId!==first.operationId||
        !Number.isSafeInteger(row.activeMutations)||!Number.isSafeInteger(row.activeJobs)||
        !Number.isSafeInteger(row.activeDeliveries))fail('V2_PEER_STATE_DIVERGED')
      if(requireIdle&&row.activeMutations+row.activeJobs+row.activeDeliveries!==0)
        fail('V2_PEER_NOT_QUIESCENT')
    }
    if((mode!==undefined&&first.mode!==mode)||(revision!==undefined&&first.revision!==revision)||
      (digest!==undefined&&first.digest!==digest)||(operationId!==undefined&&first.operationId!==operationId))
      fail('V2_PEER_STATE_UNEXPECTED')
    return ordered
  }

  async _waitForState(expected,{requireIdle=false}={}) {
    let lastError
    for(let i=0;i<this.maxPolls;i++) {
      try {
        const rows=await this.readStatuses()
        const ordered=this._assertRows(rows,{...expected,requireIdle})
        return ordered
      } catch(error) {lastError=error}
      if(i+1<this.maxPolls)await this.sleep(this.pollIntervalMs)
    }
    const error=new Error('V2_WAIT_FOR_STATE_TIMEOUT_'+(lastError?.code||lastError?.message||'UNKNOWN'))
    error.code='V2_WAIT_FOR_STATE_TIMEOUT';error.cause=lastError;throw error
  }

  _expected(rows) {
    const row=rows[0]
    return {deployment:this.deployment,revision:row.revision,digest:row.digest,
      mode:row.mode,operationId:row.operationId}
  }

  async initialize() {
    if(existsSync(this.headFile)||existsSync(this.authorityFile)||existsSync(this.genesisFile))fail('V2_ALREADY_INITIALIZED_USE_SYNC')
    if(!this.allowInitialize)fail('V2_GENESIS_NOT_AUTHORIZED')
    this.allowInitialize=false
    const rows=await this.readStatuses()
    if(!Array.isArray(rows)||rows.length!==SERVICES.length||
      !SERVICES.every(service=>rows.some(row=>row.service===service))||
      rows.some(row=>row.schema!==V2_SCHEMA||row.deployment!==this.deployment||
        row.trusted!==false||row.mode!=='FROZEN'||row.revision!==0||
        row.activeMutations!==0||row.activeJobs!==0||row.activeDeliveries!==0||
        row.digest!==null&&row.digest!==undefined))fail('V2_INITIALIZATION_PRECONDITION')
    const command=this._signCommand({operationId:this.newOperationId(),revision:1,
      previousDigest:ZERO_DIGEST,action:'INITIALIZE_RECOVERY',evidenceDigest:ZERO_DIGEST})
    await this._publish(command,'RECOVERY')
    return this._waitForState({mode:'RECOVERY',revision:1,digest:command.digest,
      operationId:command.operationId},{requireIdle:true})
  }

  async freeze() {
    let {head,command}=await this._continueInterruptedDrain()||this._readHead()
    if(head.mode==='FROZEN')return this._waitForState({
      mode:'FROZEN',revision:head.revision,digest:head.digest,operationId:head.operationId
    },{requireIdle:true})
    if(head.mode==='NORMAL') {
      command=this._signCommand({operationId:this.newOperationId(),revision:head.revision+1,
        previousDigest:head.digest,action:'ENTER_DRAINING',evidenceDigest:ZERO_DIGEST})
      await this._publish(command,'DRAINING')
      head={mode:'DRAINING',revision:command.revision,digest:command.digest,
        operationId:command.operationId}
    } else if(head.mode!=='DRAINING')fail('V2_FREEZE_INVALID_SOURCE_MODE')
    const draining=await this._waitForState({mode:'DRAINING',revision:head.revision,
      digest:head.digest,operationId:head.operationId},{requireIdle:true})
    const evidence=receiptEvidence(draining,this._expected(draining),{requireIdle:true})
    const frozen=this._signCommand({operationId:head.operationId,revision:head.revision+1,
      previousDigest:head.digest,action:'CONFIRM_FROZEN',evidenceDigest:evidence})
    await this._publish(frozen,'FROZEN')
    return this._waitForState({mode:'FROZEN',revision:frozen.revision,digest:frozen.digest,
      operationId:frozen.operationId},{requireIdle:true})
  }

  async recover() {
    const {head}=this._readHead()
    if(head.mode!=='FROZEN')fail('V2_RECOVERY_REQUIRES_FROZEN')
    const frozen=await this._waitForState({mode:'FROZEN',revision:head.revision,
      digest:head.digest,operationId:head.operationId},{requireIdle:true})
    const evidence=receiptEvidence(frozen,this._expected(frozen),{requireIdle:true})
    const command=this._signCommand({operationId:this.newOperationId(),revision:head.revision+1,
      previousDigest:head.digest,action:'START_RECOVERY',evidenceDigest:evidence})
    await this._publish(command,'RECOVERY')
    return this._waitForState({mode:'RECOVERY',revision:command.revision,digest:command.digest,
      operationId:command.operationId},{requireIdle:true})
  }

  async resume() {
    let current
    try{current=this._readHead()}catch(error){
      if(error.code!=='V2_AUTHORITY_HEAD_MISMATCH')throw error
      return this._continueInterruptedRelease()
    }
    let {head,command}=current
    const operationId=head.operationId
    if(head.mode==='NORMAL'&&command.action==='COMMIT_NORMAL')
      return this._waitForState({mode:'NORMAL',revision:head.revision,digest:head.digest,operationId})
    if(head.mode==='RECOVERY') {
      const recovery=await this._waitForState({mode:'RECOVERY',revision:head.revision,
        digest:head.digest,operationId},{requireIdle:true})
      const prepareEvidence=receiptEvidence(recovery,this._expected(recovery),{requireIdle:true})
      const prepare=this._signCommand({operationId,revision:head.revision+1,
        previousDigest:head.digest,action:'PREPARE_NORMAL',evidenceDigest:prepareEvidence})
      await this._publish(prepare,'READY')
      ;({head,command}=this._readHead())
    }
    if(head.mode!=='READY')fail('V2_RESUME_REQUIRES_RECOVERY_OR_READY')
    if(command.action==='PREPARE_NORMAL') {
      const ready=await this._waitForState({mode:'READY',revision:head.revision,
        digest:head.digest,operationId},{requireIdle:true})
      const commitEvidence=receiptEvidence(ready,this._expected(ready),{requireIdle:true})
      const commit=this._signCommand({operationId,revision:head.revision+1,
        previousDigest:head.digest,action:'COMMIT_NORMAL',evidenceDigest:commitEvidence})
      await this._publish(commit,'READY')
      ;({head,command}=this._readHead())
    }
    if(command.action!=='COMMIT_NORMAL')fail('V2_RESUME_INVALID_READY_ACTION')
    const commit={...command,digest:head.digest}
    await this._waitForState({mode:'READY',revision:commit.revision,
      digest:commit.digest,operationId},{requireIdle:true})
    await this._publishHead(commit,'NORMAL','RELEASE_NORMAL')
    return this._waitForState({mode:'NORMAL',revision:commit.revision,
      digest:commit.digest,operationId})
  }

  // Complete only the already authorized publication of an identical signed
  // NORMAL authority. Never replace authority, sign a new head or lower a
  // revision. Existing peer checkpoints plus fresh restricted/idle process
  // receipts must corroborate the interrupted COMMIT_NORMAL.
  async _continueInterruptedRelease(){
    const {head:shared,command}=this._readHeadAt(this.headFile)
    const {head:authority}=this._readHeadAt(this.authorityFile)
    if(shared.mode!=='READY'||authority.mode!=='NORMAL'||command.action!=='COMMIT_NORMAL'||
      authority.revision!==shared.revision||authority.digest!==shared.digest||
      authority.operationId!==shared.operationId||authority.issuedAt<shared.issuedAt||
      authority.issuedAt>this.now()+5||command.evidenceDigest===ZERO_DIGEST)
      fail('V2_INTERRUPTED_RELEASE_NOT_PROVEN')
    const expected={deployment:this.deployment,revision:shared.revision,digest:shared.digest,
      operationId:shared.operationId}
    if(typeof this.verifyReleaseAudit!=='function'||
      await this.verifyReleaseAudit({...expected,evidenceDigest:command.evidenceDigest,
        issuedAt:authority.issuedAt})!==true)
      fail('V2_INTERRUPTED_RELEASE_AUDIT_REQUIRED')
    const assertCheckpointEvidence=()=>{
      const peers=join(dirname(this.directory),basename(this.directory)+'-peers')
      if(!lstatSync(peers).isDirectory()||lstatSync(peers).isSymbolicLink())fail('V2_RELEASE_PEER_DIRECTORY')
      for(const service of SERVICES){
        const dir=join(peers,service),checkpoint=join(dir,'checkpoint.json'),fault=join(dir,'fault.json')
        if(!lstatSync(dir).isDirectory()||lstatSync(dir).isSymbolicLink()||lstatSync(checkpoint).isSymbolicLink())
          fail('V2_RELEASE_CHECKPOINT_UNSAFE')
        const bytes=readFileSync(checkpoint)
        if(bytes.length>4096)fail('V2_RELEASE_CHECKPOINT_INVALID')
        const row=JSON.parse(bytes.toString('utf8'))
        if(!row||Object.keys(row).sort().join(',')!=='acceptedAt,action,digest,operationId,previousDigest,revision'||
          row.revision!==shared.revision||row.digest!==shared.digest||row.operationId!==shared.operationId||
          row.action!==command.action||row.previousDigest!==command.previousDigest||
          !Number.isSafeInteger(row.acceptedAt)||row.acceptedAt<0)fail('V2_RELEASE_CHECKPOINT_MISMATCH')
        try{
          if(lstatSync(fault).isSymbolicLink())fail('V2_RELEASE_FAULT_UNSAFE')
          const value=JSON.parse(readFileSync(fault,'utf8'))
          if(!value||Object.keys(value).sort().join(',')!=='digest,revision'||!HEX.test(value.digest)||
            !Number.isSafeInteger(value.revision)||value.revision>=shared.revision)
            fail('V2_RELEASE_FAULT_LATCHED')
        }catch(error){if(error.code!=='ENOENT')throw error}
      }
      try{lstatSync(this._commandFile(shared.revision+1));fail('V2_RELEASE_NEWER_COMMAND')}
      catch(error){if(error.code!=='ENOENT')throw error}
    }
    const check=async()=>{
      assertCheckpointEvidence()
      const rows=await this.readStatuses()
      if(!Array.isArray(rows)||rows.length!==SERVICES.length||
        !SERVICES.every(service=>rows.some(row=>row.service===service&&row.schema===V2_SCHEMA&&
          row.deployment===this.deployment&&row.mode==='FROZEN'&&row.trusted===false&&
          row.revision===0&&row.activeMutations===0&&row.activeJobs===0&&row.activeDeliveries===0)))
        fail('V2_RELEASE_RESTRICTED_PEERS_REQUIRED')
      assertCheckpointEvidence()
      if(JSON.stringify(this._readHeadAt(this.headFile).head)!==JSON.stringify(shared)||
        JSON.stringify(this._readHeadAt(this.authorityFile).head)!==JSON.stringify(authority))
        fail('V2_RELEASE_RECORD_CHANGED')
    }
    await check()
    await this._audit('RELEASE_NORMAL',shared.revision,shared.digest,'NORMAL',command.evidenceDigest)
    await check()
    atomicWrite(this.headFile,authority)
    return this._waitForState({mode:'NORMAL',revision:shared.revision,digest:shared.digest,
      operationId:shared.operationId})
  }

  async sync() {
    const {head}=this._readHead()
    try {
      const observed=await this.readStatuses()
      if(observed.some(row=>row?.awaitingCoordinator===true))fail('V2_LOCAL_STATE_AHEAD_OF_HEAD')
    } catch(error) {
      if(error?.code==='V2_LOCAL_STATE_AHEAD_OF_HEAD')throw error
      // A stopped service cannot report local rollback state. Re-signing
      // the unchanged command log is safe; the subsequent all-peer readback
      // still blocks completion until every service is back and consistent.
    }
    let previousDigest=ZERO_DIGEST
    const renewals=[]
    for(let revision=1;revision<=head.revision;revision++) {
      const file=this._commandFile(revision)
      const old=signedObject(file,COMMAND_FIELDS,this.publicKey)
      if(old.schema!==V2_SCHEMA||old.deployment!==this.deployment||old.revision!==revision||
        old.previousDigest!==previousDigest||!IDENT.test(old.operationId)||
        !HEX.test(old.evidenceDigest))fail('V2_COMMAND_LOG_INVALID')
      const digest=maintenanceIntentDigest(old)
      if(revision===head.revision&&digest!==head.digest)fail('V2_HEAD_COMMAND_MISMATCH')
      const renewed=this._signCommand({operationId:old.operationId,revision,
        previousDigest:old.previousDigest,action:old.action,evidenceDigest:old.evidenceDigest})
      if(renewed.digest!==digest)fail('V2_REAUTHORIZE_CHANGED_INTENT')
      renewals.push([file,commandEnvelope(renewed)])
      previousDigest=digest
    }
    await this._audit('SYNC_COMMANDS',head.revision,head.digest,head.mode,ZERO_DIGEST)
    for(const [file,envelope] of renewals)atomicWrite(file,envelope)
    return this._waitForState({mode:head.mode,revision:head.revision,
      digest:head.digest,operationId:head.operationId})
  }
}
