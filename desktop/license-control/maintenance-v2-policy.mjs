// Cross-runtime V2 signed command/head reader. The Owner signs a short-lived
// transition command and a durable head; each service keeps its own local
// accepted checkpoint. Expiry blocks *new acceptance*, not an already
// accepted state. Missing, rolled-back or inconsistent state is FROZEN.
import {
  createHash, createPublicKey, randomUUID, verify
} from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { dirname, join, basename } from 'node:path'

export const V2_SCHEMA = 'rehab.maintenance/2'
export const HEAD_SCHEMA = 'rehab.maintenance-head/2'
export const ZERO_DIGEST = '0'.repeat(64)
export const COMMAND_FIELDS = Object.freeze([
  'schema','deployment','operationId','revision','previousDigest',
  'action','issuedAt','expiresAt','evidenceDigest'
])
export const INTENT_FIELDS = Object.freeze([
  'schema','deployment','operationId','revision','previousDigest',
  'action','evidenceDigest'
])
export const HEAD_FIELDS = Object.freeze([
  'schema','deployment','revision','digest','mode','operationId','issuedAt'
])
export const SERVICES = Object.freeze(['owner','core','hep','motion'])
const HEX = /^[a-f0-9]{64}$/
const IDENT = /^[A-Za-z0-9_-]{8,80}$/
const MAX_COMMAND_SECONDS = 120
const CLOCK_SKEW_SECONDS = 5
const TARGET_MODE = Object.freeze({
  INITIALIZE_RECOVERY:'RECOVERY',
  ENTER_DRAINING:'DRAINING',
  CONFIRM_FROZEN:'FROZEN',
  START_RECOVERY:'RECOVERY',
  PREPARE_NORMAL:'READY',
  COMMIT_NORMAL:'READY'
})
const REQUIRED_EVIDENCE = new Set([
  'CONFIRM_FROZEN','START_RECOVERY','PREPARE_NORMAL','COMMIT_NORMAL'
])
const FROZEN = Object.freeze({
  schema:V2_SCHEMA,deployment:null,mode:'FROZEN',trusted:false,revision:0,digest:null,operationId:null,
  action:null,awaitingCoordinator:false,
  user:()=>false,event:()=>false
})

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const integer = value => Number.isSafeInteger(value) && value >= 0
const json = (fields, value) => Buffer.from(
  '{' + fields.map(key => JSON.stringify(key)+':'+JSON.stringify(value[key])).join(',') + '}',
  'utf8'
)
const intentDigest = command => sha256(json(INTENT_FIELDS,command))
function deny(code) { const error=new Error(code);error.code=code;throw error }

function parseObject(file, fields, signatureKey, publicKey) {
  if(lstatSync(file).isSymbolicLink())deny('SIGNED_FILE_SYMLINK')
  const bytes=readFileSync(file)
  if(bytes.length<80||bytes.length>8192)deny('INVALID_ENVELOPE')
  let value
  try { value=JSON.parse(bytes.toString('utf8')) } catch { deny('INVALID_JSON') }
  if(!value||Array.isArray(value)||typeof value!=='object'||
    Object.keys(value).length!==fields.length+1||
    !fields.every(key=>Object.hasOwn(value,key))||
    Object.keys(value).some(key=>!fields.includes(key)&&key!==signatureKey))deny('INVALID_FIELDS')
  if(typeof value[signatureKey]!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(value[signatureKey]))deny('INVALID_SIGNATURE')
  const signature=Buffer.from(value[signatureKey],'base64url')
  if(signature.length!==64||signature.toString('base64url')!==value[signatureKey]||
    !verify(null,json(fields,value),publicKey,signature))deny('INVALID_SIGNATURE')
  return value
}

function validateCommand(command,deployment,now,publicKey) {
  if(command.schema!==V2_SCHEMA||command.deployment!==deployment||
    !IDENT.test(deployment)||!IDENT.test(command.operationId)||
    !integer(command.revision)||command.revision<1||
    !HEX.test(command.previousDigest)||!HEX.test(command.evidenceDigest)||
    !Object.hasOwn(TARGET_MODE,command.action)||
    !integer(command.issuedAt)||!integer(command.expiresAt)||
    command.expiresAt<=command.issuedAt||
    command.expiresAt-command.issuedAt>MAX_COMMAND_SECONDS||
    command.issuedAt>now+CLOCK_SKEW_SECONDS)deny('INVALID_COMMAND')
  if(command.action==='INITIALIZE_RECOVERY'&&
    (command.revision!==1||command.previousDigest!==ZERO_DIGEST||
      command.evidenceDigest!==ZERO_DIGEST))deny('INVALID_INITIALIZATION')
  if(!REQUIRED_EVIDENCE.has(command.action)&&
    command.action!=='INITIALIZE_RECOVERY'&&command.evidenceDigest!==ZERO_DIGEST)deny('UNEXPECTED_EVIDENCE')
  if(REQUIRED_EVIDENCE.has(command.action)&&command.evidenceDigest===ZERO_DIGEST)deny('EVIDENCE_REQUIRED')
  if(!integer(now)||now<command.issuedAt-CLOCK_SKEW_SECONDS||now>=command.expiresAt)deny('COMMAND_EXPIRED')
  return intentDigest(command)
}

function validateHead(head,deployment,now) {
  if(head.schema!==HEAD_SCHEMA||head.deployment!==deployment||
    !integer(head.revision)||head.revision<1||!HEX.test(head.digest)||
    !['DRAINING','FROZEN','RECOVERY','READY','NORMAL'].includes(head.mode)||
    !IDENT.test(head.operationId)||!integer(head.issuedAt)||
    head.issuedAt>now+CLOCK_SKEW_SECONDS)deny('INVALID_HEAD')
}

function validateTransition(previous,command) {
  if(!previous) {
    if(command.action!=='INITIALIZE_RECOVERY')deny('INITIALIZATION_REQUIRED')
    return
  }
  if(command.revision!==previous.revision+1||command.previousDigest!==previous.digest)deny('STALE_OR_CONFLICTING_COMMAND')
  const requiredPrevious={
    ENTER_DRAINING:'COMMIT_NORMAL',
    CONFIRM_FROZEN:'ENTER_DRAINING',
    START_RECOVERY:'CONFIRM_FROZEN',
    COMMIT_NORMAL:'PREPARE_NORMAL'
  }[command.action]
  const allowedPrevious=command.action==='PREPARE_NORMAL'
    ?new Set(['INITIALIZE_RECOVERY','START_RECOVERY'])
    :new Set([requiredPrevious])
  if(!allowedPrevious.has(previous.action))deny('INVALID_TRANSITION')
  if(['CONFIRM_FROZEN','PREPARE_NORMAL','COMMIT_NORMAL'].includes(command.action)&&
    previous.operationId!==command.operationId)deny('OPERATION_MISMATCH')
}

function readLocalState(file) {
  if(!existsSync(file))return null
  if(lstatSync(file).isSymbolicLink())deny('STATE_SYMLINK')
  const bytes=readFileSync(file)
  if(bytes.length>4096)deny('INVALID_LOCAL_STATE')
  const value=JSON.parse(bytes.toString('utf8'))
  if(!value||Object.keys(value).sort().join(',')!==
    'acceptedAt,action,digest,operationId,previousDigest,revision')deny('INVALID_LOCAL_STATE')
  if(!integer(value.revision)||value.revision<1||!HEX.test(value.digest)||
    !HEX.test(value.previousDigest)||!IDENT.test(value.operationId)||
    !Object.hasOwn(TARGET_MODE,value.action)||!integer(value.acceptedAt))deny('INVALID_LOCAL_STATE')
  return value
}

function atomicStateWrite(file,state) {
  const parent=dirname(file)
  mkdirSync(parent,{recursive:true,mode:0o700})
  if(lstatSync(parent).isSymbolicLink())deny('STATE_DIRECTORY_SYMLINK')
  if(existsSync(file)&&lstatSync(file).isSymbolicLink())deny('STATE_SYMLINK')
  const temp=file+'.next-'+randomUUID()
  let fd
  let renamed=false
  try {
    // Checkpoints contain only non-secret protocol metadata. Peer containers
    // receive each service directory read-only; the host parent stays private.
    fd=openSync(temp,'wx',0o644)
    writeFileSync(fd,JSON.stringify(state)+'\n')
    fsyncSync(fd)
    closeSync(fd);fd=undefined
    renameSync(temp,file)
    renamed=true
    const dirFd=openSync(parent,'r')
    try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
  } finally {
    if(fd!==undefined)closeSync(fd)
    if(!renamed&&existsSync(temp)) {
      try { unlinkSync(temp) } catch { /* preserve the original fail-closed error */ }
    }
  }
}

export function receiptEvidence(receipts,expected,{requireIdle=true}={}) {
  if(!Array.isArray(receipts)||receipts.length!==SERVICES.length)deny('PEER_RECEIPTS_INCOMPLETE')
  const ordered=SERVICES.map(service=>receipts.find(row=>row?.service===service))
  if(ordered.some(row=>!row))deny('PEER_RECEIPTS_INCOMPLETE')
  const rows=ordered.map(row=>{
    if(row.schema!==V2_SCHEMA||row.deployment!==expected.deployment||
      row.revision!==expected.revision||row.digest!==expected.digest||
      row.mode!==expected.mode||row.operationId!==expected.operationId||
      row.trusted!==true||!integer(row.activeMutations)||!integer(row.activeJobs)||
      !integer(row.activeDeliveries)||
      (requireIdle&&row.activeMutations+row.activeJobs+row.activeDeliveries!==0)) {
      deny('PEER_RECEIPTS_INCONSISTENT')
    }
    return [row.service,row.schema,row.deployment,row.revision,row.digest,row.mode,
      row.operationId,row.activeMutations,row.activeJobs,row.activeDeliveries]
  })
  return sha256(Buffer.from(JSON.stringify(rows),'utf8'))
}

export class MaintenanceV2Policy {
  constructor({directory,publicKeyFile,stateFile,deployment,cluster=false,now=()=>Math.floor(Date.now()/1000)}) {
    if(typeof directory!=='string'||!directory.startsWith('/')||
      typeof publicKeyFile!=='string'||!publicKeyFile.startsWith('/')||
      typeof stateFile!=='string'||!stateFile.startsWith('/')||
      typeof deployment!=='string'||!IDENT.test(deployment))throw new Error('V2 maintenance configuration invalid')
    this.directory=directory
    // Independent host-owned directory, excluded from business/checkpoint and
    // policy-log restores. The services receive this directory read-only.
    this.authorityDirectory=join(dirname(directory),basename(directory)+'-authority')
    // Runtime construction always enables cluster admission. The local-only
    // constructor is retained for isolated protocol unit tests.
    this.peersDirectory=cluster?join(dirname(directory),basename(directory)+'-peers'):null
    this.commandsDirectory=join(directory,'commands.v2')
    this.stateFile=stateFile
    this.deployment=deployment
    this.now=now
    this.key=createPublicKey(readFileSync(publicKeyFile))
    if(this.key.asymmetricKeyType!=='ed25519')throw new Error('V2 maintenance requires Ed25519')
  }

  static fromEnvironment(env=process.env) {
    if(env.REHAB_MAINTENANCE_V2_ENABLED!=='true')return null
    const directory=env.REHAB_MAINTENANCE_V2_DIRECTORY
    const publicKeyFile=env.REHAB_MAINTENANCE_V2_PUBLIC_KEY_FILE
    const stateFile=env.REHAB_MAINTENANCE_V2_STATE_FILE
    const deployment=env.REHAB_MAINTENANCE_V2_DEPLOYMENT
    if(!directory||!publicKeyFile||!stateFile||!deployment)throw new Error('V2 maintenance requires signed command, head and local state paths')
    return new MaintenanceV2Policy({directory,publicKeyFile,stateFile,deployment,cluster:true})
  }

  // Read-only signed publication diagnostics. A valid signature alone is
  // never a grant; even a split head remains useful to explain a restriction.
  publicationRecords(){
    const read=file=>{
      try{
        const head=parseObject(file,HEAD_FIELDS,'signature',this.key)
        validateHead(head,this.deployment,this.now())
        const {signature,...fields}=head
        return fields
      }catch{return null}
    }
    const shared=read(join(this.directory,'head.v2.json'))
    const authority=read(join(this.authorityDirectory,'head.v2.json'))
    return {shared,authority,consistent:Boolean(shared&&authority&&
      canonicalHead(shared).equals(canonicalHead(authority)))}
  }

  inspect() {
    const now=this.now()
    if(lstatSync(this.directory).isSymbolicLink()||
      lstatSync(this.commandsDirectory).isSymbolicLink()||
      !lstatSync(this.commandsDirectory).isDirectory())deny('COMMAND_DIRECTORY_UNSAFE')
    const head=parseObject(this.directory+'/head.v2.json',HEAD_FIELDS,'signature',this.key)
    validateHead(head,this.deployment,now)
    if(lstatSync(this.authorityDirectory).isSymbolicLink())deny('AUTHORITY_DIRECTORY_UNSAFE')
    const authority=parseObject(join(this.authorityDirectory,'head.v2.json'),HEAD_FIELDS,'signature',this.key)
    validateHead(authority,this.deployment,now)
    if(!canonicalHead(head).equals(canonicalHead(authority))||head.signature!==authority.signature)deny('AUTHORITY_HEAD_MISMATCH')
    let accepted=readLocalState(this.stateFile)
    // Only a freshly authorized DRAINING replay may reconstruct a missing
    // checkpoint. Every historical command must still pass expiry/signature.
    if(!accepted&&head.revision!==1&&head.mode!=='DRAINING')deny('CHECKPOINT_RECOVERY_REQUIRED')
    if(accepted&&head.mode==='NORMAL'&&accepted.revision!==head.revision)deny('NORMAL_CHECKPOINT_MISMATCH')
    if(accepted){
      const prior=parseObject(join(this.commandsDirectory,String(accepted.revision).padStart(10,'0')+'.json'),COMMAND_FIELDS,'signature',this.key)
      if(prior.deployment!==this.deployment||prior.schema!==V2_SCHEMA||
        prior.revision!==accepted.revision||intentDigest(prior)!==accepted.digest||
        prior.previousDigest!==accepted.previousDigest||prior.action!==accepted.action||
        prior.operationId!==accepted.operationId)deny('CHECKPOINT_COMMAND_MISMATCH')
    }
    if(accepted&&accepted.revision>head.revision) {
      return Object.freeze({schema:V2_SCHEMA,deployment:this.deployment,mode:'FROZEN',
        trusted:false,revision:accepted.revision,digest:accepted.digest,
        operationId:accepted.operationId,action:accepted.action,awaitingCoordinator:true,
        user:()=>false,event:()=>false})
    }
    if(accepted&&accepted.revision===head.revision&&accepted.digest!==head.digest)deny('LOCAL_STATE_HEAD_MISMATCH')
    // Replay every missing signed transition in order. This permits a
    // temporarily offline service to catch up without skipping revisions.
    let nextRevision=accepted?accepted.revision+1:1
    while(nextRevision<=head.revision) {
      const file=join(this.commandsDirectory,String(nextRevision).padStart(10,'0')+'.json')
      const command=parseObject(file,COMMAND_FIELDS,'signature',this.key)
      const digest=intentDigest(command)
      if(command.schema!==V2_SCHEMA||command.deployment!==this.deployment||
        command.revision!==nextRevision)deny('INVALID_COMMAND_SEQUENCE')
      validateCommand(command,this.deployment,now,this.key)
      validateTransition(accepted,command)
      accepted={revision:command.revision,digest,previousDigest:command.previousDigest,
        operationId:command.operationId,action:command.action,acceptedAt:now}
      atomicStateWrite(this.stateFile,accepted)
      nextRevision++
    }
    if(accepted.revision!==head.revision||accepted.digest!==head.digest||
      accepted.operationId!==head.operationId)deny('LOCAL_STATE_HEAD_MISMATCH')
    const target=TARGET_MODE[accepted.action]
    if(head.mode!==target&&!(accepted.action==='COMMIT_NORMAL'&&head.mode==='NORMAL'))deny('HEAD_MODE_ACTION_MISMATCH')
    const latest=parseObject(join(this.authorityDirectory,'head.v2.json'),HEAD_FIELDS,'signature',this.key)
    if(!canonicalHead(head).equals(canonicalHead(latest))||head.signature!==latest.signature)deny('AUTHORITY_CHANGED')
    if(this.peersDirectory&&head.mode==='NORMAL')this.requirePeers(head,accepted)
    const finalHead=parseObject(join(this.authorityDirectory,'head.v2.json'),HEAD_FIELDS,'signature',this.key)
    if(!canonicalHead(head).equals(canonicalHead(finalHead))||head.signature!==finalHead.signature)deny('AUTHORITY_CHANGED')
    if(head.mode==='NORMAL'){
      try{lstatSync(join(this.commandsDirectory,String(head.revision+1).padStart(10,'0')+'.json'));deny('PENDING_COMMAND_PUBLICATION')}
      catch(error){if(error.code!=='ENOENT')throw error}
    }
    return Object.freeze({schema:V2_SCHEMA,deployment:this.deployment,mode:head.mode,
      trusted:true,revision:head.revision,digest:head.digest,operationId:head.operationId,
      action:accepted.action,awaitingCoordinator:false,
      user:()=>head.mode==='NORMAL',event:()=>head.mode==='NORMAL'})
  }

  current() {
    try { return this.inspect() }
    catch(error) {
      // Persist a deny latch for the signed NORMAL revision. Merely restoring
      // an old checkpoint/authority file cannot reopen the cluster.
      if(this.peersDirectory)try {
        const head=parseObject(join(this.directory,'head.v2.json'),HEAD_FIELDS,'signature',this.key)
        validateHead(head,this.deployment,this.now())
        if(head.mode==='NORMAL'){
          const file=join(dirname(this.stateFile),'fault.json')
          const old=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
          if(!old||integer(old.revision)&&old.revision<head.revision)
            atomicStateWrite(file,{revision:head.revision,digest:head.digest})
        }
      }catch{/* unavailable storage remains fail-closed */}
      return Object.freeze({...FROZEN,deployment:this.deployment,reason:error.code||'V2_MAINTENANCE_INVALID'})
    }
  }

  // Live readbacks corroborate the filesystem view. No cached receipt is
  // a grant. Restricted states stay observable even with an offline peer.
  async currentWithPeers(readPeers) {
    const before=this.current()
    if(!this.peersDirectory||before.mode!=='NORMAL')return before
    try {
      if(typeof readPeers!=='function')deny('PEER_READBACK_UNAVAILABLE')
      const rows=await readPeers()
      if(!Array.isArray(rows)||rows.length!==3||
        !['core','hep','motion'].every(service=>{
          const row=rows.find(item=>item.service===service)
          return row?.schema===V2_SCHEMA&&row.deployment===before.deployment&&
            row.mode==='NORMAL'&&row.trusted===true&&row.revision===before.revision&&
            row.digest===before.digest&&row.operationId===before.operationId
        }))deny('LIVE_PEER_STATE_DIVERGED')
      const after=this.current()
      if(after.mode!=='NORMAL'||after.revision!==before.revision||after.digest!==before.digest||
        after.operationId!==before.operationId)deny('LOCAL_STATE_CHANGED_DURING_READBACK')
      return after
    }catch(error){
      try{
        const file=join(dirname(this.stateFile),'fault.json')
        const old=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
        if(!old||integer(old.revision)&&old.revision<before.revision)
          atomicStateWrite(file,{revision:before.revision,digest:before.digest})
      }catch{/* unavailable storage never grants admission */}
      return Object.freeze({...FROZEN,deployment:this.deployment,
        reason:error.code||'LIVE_PEER_READBACK_FAILED'})
    }
  }

  requirePeers(head,accepted) {
    if(!lstatSync(this.peersDirectory).isDirectory()||lstatSync(this.peersDirectory).isSymbolicLink())
      deny('PEER_DIRECTORY_UNAVAILABLE')
    for(const service of SERVICES){
      const dir=join(this.peersDirectory,service)
      if(!lstatSync(dir).isDirectory()||lstatSync(dir).isSymbolicLink())deny('PEER_DIRECTORY_UNSAFE')
      const peer=readLocalState(join(dir,'checkpoint.json'))
      if(!peer||peer.revision!==head.revision||peer.digest!==head.digest||
        peer.operationId!==head.operationId||peer.action!==accepted.action||
        peer.previousDigest!==accepted.previousDigest)deny('PEER_CHECKPOINT_UNTRUSTED')
      const faultFile=join(dir,'fault.json')
      if(existsSync(faultFile)){
        if(lstatSync(faultFile).isSymbolicLink())deny('PEER_FAULT_UNTRUSTED')
        const fault=JSON.parse(readFileSync(faultFile,'utf8'))
        if(!fault||Object.keys(fault).sort().join(',')!=='digest,revision'||
          !integer(fault.revision)||!HEX.test(fault.digest)||fault.revision>=head.revision)
          deny('PEER_FAULT_LATCHED')
      }
    }
  }
}

export function canonicalCommand(command) { return json(COMMAND_FIELDS,command) }
export function canonicalHead(head) { return json(HEAD_FIELDS,head) }
export function maintenanceIntentDigest(command) { return intentDigest(command) }
