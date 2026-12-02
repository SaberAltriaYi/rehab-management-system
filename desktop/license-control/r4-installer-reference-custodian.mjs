// Installer-owned protected material adapter. It is intentionally callable
// only in an isolated private fixture until the fixed production cold barrier,
// native custody composition and independent runtime configuration qualify.
// No production CLI, Keychain access, listener, arbitrary file list or
// executable restored configuration. Source bytes stay inside this custodian.
import {createHash,createPrivateKey,createPublicKey,X509Certificate,randomBytes,verify} from 'node:crypto'
import {constants} from 'node:fs'
import {lstat,realpath,open,mkdir,statfs,rename,readdir,rm} from 'node:fs/promises'
import {basename,dirname,join} from 'node:path'
import {tmpdir} from 'node:os'
import {fileURLToPath} from 'node:url'
import {Readable,Writable} from 'node:stream'
import {execFileSync} from 'node:child_process'
import {ProtectedAcceptanceLedger} from './r4-protected-acceptance.mjs'
import {backupPlanDigest,canonicalBackupPlan} from './r4-backup-approval.mjs'
import {RecoveryOperationIntake} from '../scripts/recovery/r4_operation_intake.mjs'
import {captureColdArchive,verifyColdArchive,restoreColdArchive} from '../scripts/recovery/r4_cold_archive.mjs'
import {applyFixtureMaterial} from './r4-fixture-runtime-material.mjs'

const PROJECT='rehab-r8-r4-clean-20261127'
const TARGET='rehab-r41-restore-review-20261201'
const SOURCE='r8-r4-clean-20261127'
const MAX_FILE=4*1024*1024
const SLOTS=Object.freeze({
  'tls-ca-key':['protected','ca-private.pem'],
  'tls-leaf-key':['runtime','tls/server.key'],
  'tls-ca-cert':['runtime','tls/ca.crt'],
  'tls-leaf-cert':['runtime','tls/server.crt'],
  'core-jwt-key':['runtime','core-key/jwt.pem'],
  'v1-key':['protected','maintenance-private.pem'],
  'v1-public':['runtime','policy/public.pem'],
  'v1-policy':['runtime','policy/policy.json'],
  'v1-signature':['runtime','policy/policy.sig'],
  'hep-trust':['runtime','trust/trust.p12'],
  'core-env':['runtime','core.env'],
  'hep-env':['runtime','hep.env'],
  'core-db-env':['runtime','core-db.env'],
  'hep-db-env':['runtime','hep-db.env'],
  'motion-env':['runtime','motion.env'],
  'owner-env':['runtime','owner.env'],
  'redis-config':['runtime','redis.conf'],
  'nginx-config':['runtime','nginx.conf'],
  'compose-config':['runtime','compose.json']
})
const NAMES=Object.freeze([...Object.keys(SLOTS),'public-identity'])
const digest=b=>createHash('sha256').update(b).digest('hex')
const hash=v=>digest(JSON.stringify(v))
const fail=(ok,code)=>{if(!ok)throw Error(code)}
const pin=s=>[s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.mode]
const publicDigest=k=>digest(k.export({type:'spki',format:'der'}))

async function privateRoot(path){
  const s=await lstat(path)
  fail(await realpath(path)===path && s.isDirectory() && !s.isSymbolicLink() &&
    s.uid===process.getuid() && (s.mode&0o077)===0,'INSTALLER_REFERENCE_ROOT_NOT_PRIVATE')
  return s
}
async function absent(path){
  try{await lstat(path);return false}catch(e){if(e.code==='ENOENT')return true;throw e}
}
async function info(path){
  const s=await lstat(path)
  fail(await realpath(path)===path && s.isFile() && !s.isSymbolicLink() && s.nlink===1 &&
    s.uid===process.getuid() && (s.mode&0o022)===0 && s.size>0 && s.size<=MAX_FILE,
    'INSTALLER_REFERENCE_FILE_INVALID')
  return s
}
async function readBounded(path){
  const before=await info(path)
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    fail(JSON.stringify(pin(await f.stat()))===JSON.stringify(pin(before)),'INSTALLER_REFERENCE_FILE_CHANGED')
    const data=await f.readFile()
    fail(data.length===before.size && JSON.stringify(pin(await f.stat()))===JSON.stringify(pin(before)),
      'INSTALLER_REFERENCE_FILE_CHANGED')
    return data
  }finally{await f.close()}
}
async function syncPath(path){const f=await open(path,'r');try{await f.sync()}finally{await f.close()}}

// All private key parsing and PKCS12 inspection is inside the custodian.
// Only certificate/public-key fingerprints leave this function. The trust
// password is supplied through stdin, never argv, logs or a returned object.
async function publicIdentity(pathFor){
  const bytes={}
  try{
    for(const n of ['tls-ca-key','tls-leaf-key','tls-ca-cert','tls-leaf-cert','core-jwt-key',
      'v1-key','v1-public','v1-policy','v1-signature','hep-env'])
      bytes[n]=await readBounded(pathFor(n))
    const ca=new X509Certificate(bytes['tls-ca-cert']), leaf=new X509Certificate(bytes['tls-leaf-cert'])
    fail(ca.ca && ca.verify(ca.publicKey) && leaf.checkIssued(ca) && leaf.verify(ca.publicKey) &&
      ca.checkPrivateKey(createPrivateKey(bytes['tls-ca-key'])) &&
      leaf.checkPrivateKey(createPrivateKey(bytes['tls-leaf-key'])),'INSTALLER_TLS_IDENTITY_MISMATCH')
    const jwt=createPublicKey(createPrivateKey(bytes['core-jwt-key']))
    const v1=createPublicKey(bytes['v1-public'])
    fail(jwt.asymmetricKeyType==='rsa' && v1.asymmetricKeyType==='ed25519' &&
      createPublicKey(createPrivateKey(bytes['v1-key'])).equals(v1),'INSTALLER_SIGNER_IDENTITY_MISMATCH')
    const sig=bytes['v1-signature'].toString('ascii').trim()
    fail(/^[A-Za-z0-9+/]{86}==$/.test(sig) &&
      verify(null,bytes['v1-policy'],v1,Buffer.from(sig,'base64')),'INSTALLER_V1_SIGNATURE_INVALID')
    // Original prepare-install.py uses exactly one trustStorePassword option.
    const matches=[...bytes['hep-env'].toString('utf8').matchAll(/(?:^|\s)-Djavax\.net\.ssl\.trustStorePassword=([a-f0-9]{40})(?=\s|$)/gm)]
    fail(matches.length===1,'INSTALLER_HEP_TRUST_REFERENCE_INVALID')
    let output
    try{
      await info(pathFor('hep-trust'))
      output=execFileSync('/usr/bin/keytool',['-list','-rfc','-keystore',pathFor('hep-trust'),
        '-storetype','PKCS12','-storepass:file','/dev/stdin'],
        {input:matches[0][1]+'\n',encoding:'utf8',stdio:['pipe','pipe','pipe'],timeout:10000,maxBuffer:MAX_FILE,
          env:{PATH:'/usr/bin:/bin'}})
    }catch{throw Error('INSTALLER_HEP_TRUST_OPEN_FAILED')}
    const certs=[...output.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)]
    fail(certs.length===1 && new X509Certificate(certs[0][0]).fingerprint256===ca.fingerprint256,
      'INSTALLER_HEP_TRUST_CA_MISMATCH')
    return {caFingerprint:ca.fingerprint256,leafFingerprint:leaf.fingerprint256,
      jwtPublicDigest:publicDigest(jwt),v1PublicDigest:publicDigest(v1),
      v1SignedPolicyDigest:digest(bytes['v1-policy']),hepTrustCaFingerprint:ca.fingerprint256}
  }finally{for(const b of Object.values(bytes))b.fill(0)}
}

export class InstallerReferenceFixtureCustodian {
  #root
  #runtime
  #protected
  #target
  #journal
  #providerDigest
  static async open(root){
    await privateRoot(root)
    fail(dirname(root)===await realpath(tmpdir()) && /^r4-installer-reference-qa-[A-Za-z0-9]+$/.test(basename(root)),
      'INSTALLER_REFERENCE_PRODUCTION_NOT_ADMITTED')
    const c=new InstallerReferenceFixtureCustodian()
    c.#root=root;c.#runtime=join(root,SOURCE);c.#protected=join(root,'protected',PROJECT)
    c.#target=join(root,TARGET);c.#journal=join(root,'operation-journal')
    for(const p of [c.#runtime,c.#protected,c.#journal])await privateRoot(p)
    c.#providerDigest=hash({scope:'installer-reference-fixture',code:digest(await readBounded(fileURLToPath(import.meta.url))),
      materialCode:digest(await readBounded(fileURLToPath(new URL('./r4-fixture-runtime-material.mjs',import.meta.url)))),
      slots:SLOTS,project:PROJECT,target:TARGET})
    return c
  }
  #path(n){const [r,p]=SLOTS[n];return join(r==='runtime'?this.#runtime:this.#protected,p)}
  #targetDigest(){return hash({scope:'installer-reference-fixture',root:this.#root,project:TARGET,hostBindings:[],runnable:false})}
  async #sourceReview(){
    await privateRoot(this.#root);await privateRoot(this.#runtime);await privateRoot(this.#protected)
    const rows=[]
    for(const n of Object.keys(SLOTS))rows.push([n,pin(await info(this.#path(n)))])
    const bytes=rows.reduce((sum,x)=>sum+x[1][2],0)
    const fs=await statfs(this.#protected)
    const freeBytes=fs.bavail*fs.bsize,minimumBytes=3*bytes+16*1024*1024
    fail(freeBytes>=minimumBytes,'INSTALLER_REFERENCE_CAPACITY')
    return {sourceDigest:hash({root:this.#root,project:PROJECT,rows}),bytes,freeBytes,minimumBytes}
  }
  #binding(plan,acceptance){return hash({planDigest:backupPlanDigest(plan),acceptanceId:acceptance.acceptanceId,
    operationId:plan.operationId,targetDigest:plan.targetDigest,scope:'installer-reference-fixture'})}
  #issuerPin(issuer){
    const key=createPublicKey(issuer.publicKeyPem)
    fail(key.asymmetricKeyType==='ed25519' && typeof issuer.kid==='string','INSTALLER_REFERENCE_ISSUER_INVALID')
    return hash({provider:this.#providerDigest,kid:issuer.kid,publicKey:publicDigest(key)})
  }
  #plan(action,sourceDigest,capacityDigest,issuer){return canonicalBackupPlan({
    operationId:randomBytes(16).toString('hex'),action,deployment:'R8_R4_CLEAN_20261127',
    sourceDigest,targetDigest:this.#targetDigest(),capacityDigest,recoveryProviderDigest:this.#issuerPin(issuer),
    expiresAtMs:Date.now()+90000})}
  async prepareBackup({issuer}){
    const r=await this.#sourceReview()
    fail(await absent(this.#target),'INSTALLER_REFERENCE_TARGET_EXISTS')
    const plan=this.#plan('BACKUP_ONLY',r.sourceDigest,hash(r),issuer)
    const j=new RecoveryOperationIntake(this.#journal)
    try{j.prepare(plan,Date.now())}finally{j.close()}
    return {plan,review:{...r,source:PROJECT,target:TARGET,sections:NAMES.length,scope:'installer-reference-fixture',
      runnable:false,fullR4RecoveryVerified:false}}
  }
  async #accepted(plan,issuer,action){
    plan=canonicalBackupPlan(plan)
    fail(plan.action===action && plan.targetDigest===this.#targetDigest() &&
      plan.recoveryProviderDigest===this.#issuerPin(issuer),'INSTALLER_REFERENCE_PLAN_SCOPE')
    await privateRoot(this.#journal)
    const a=new ProtectedAcceptanceLedger(this.#journal,{preparedPlan:plan,trustedIssuer:issuer})
    const j=new RecoveryOperationIntake(this.#journal)
    try{
      const r=await j.reconcileAccepted(plan.operationId,a,Date.now())
      fail(r.phase!=='ABORTED_ORIGINAL_RESTORED' && r.phase!=='PREPARED_CANCELLED','INSTALLER_REFERENCE_TERMINAL')
      return r
    }finally{j.close();a.close()}
  }
  async capture({plan,issuer,passphrase,assertCold}){
    const accepted=await this.#accepted(plan,issuer,'BACKUP_ONLY')
    fail(typeof assertCold==='function','INSTALLER_REFERENCE_COLD_BARRIER_REQUIRED')
    const binding=this.#binding(plan,accepted.acceptance),snapshot=plan.operationId
    const directory=join(this.#protected,snapshot)
    const check=async()=>{
      await assertCold()
      fail((await this.#sourceReview()).sourceDigest===plan.sourceDigest,'INSTALLER_REFERENCE_SOURCE_CHANGED')
      await assertCold()
      return {digest:binding}
    }
    await check()
    if(await absent(directory)){
      fail(accepted.phase==='ARCHIVE_INTENT','INSTALLER_REFERENCE_ARCHIVE_INTENT_REQUIRED')
      const identity=await publicIdentity(n=>this.#path(n))
      const source={readPinnedColdState:check,async openSection(name){
        await check()
        const data=name==='public-identity'?Buffer.from(JSON.stringify(identity)):await readBounded(thisCustodian.#path(name))
        const stream=Readable.from([data])
        return {stream,async finish(){data.fill(0);await check()},async cancel(){stream.destroy();data.fill(0)}}
      }}
      const thisCustodian=this
      await captureColdArchive({destination:directory,snapshot,passphrase,source,requiredSections:NAMES})
    }
    const m=await verifyColdArchive({directory,snapshot,passphrase,requiredSections:NAMES})
    fail(m.sourceDigest===binding,'INSTALLER_REFERENCE_ARCHIVE_BINDING')
    await check()
    return {operationId:snapshot,acceptanceId:accepted.acceptance.acceptanceId,archiveDigest:digest(await readBounded(join(directory,'manifest.gcm'))),
      archiveVerified:true,sections:NAMES.length,fullR4RecoveryVerified:false}
  }
  async prepareRestore({backupPlan,issuer,passphrase}){
    const a=await this.#accepted(backupPlan,issuer,'BACKUP_ONLY')
    fail(a.phase==='SUCCEEDED','INSTALLER_REFERENCE_BACKUP_NOT_TERMINAL')
    const directory=join(this.#protected,backupPlan.operationId)
    const m=await verifyColdArchive({directory,snapshot:backupPlan.operationId,passphrase,requiredSections:NAMES})
    fail(m.sourceDigest===this.#binding(backupPlan,a.acceptance),'INSTALLER_REFERENCE_ARCHIVE_BINDING')
    fail(await absent(this.#target),'INSTALLER_REFERENCE_TARGET_EXISTS')
    const fs=await statfs(this.#protected)
    const bytes=Object.values(m.sections).reduce((sum,x)=>sum+x.bytes,0),freeBytes=fs.bavail*fs.bsize
    fail(freeBytes>=3*bytes+16*1024*1024,'INSTALLER_REFERENCE_CAPACITY')
    const plan=this.#plan('RESTORE_INDEPENDENT',digest(await readBounded(join(directory,'manifest.gcm'))),hash({bytes,freeBytes}),issuer)
    const j=new RecoveryOperationIntake(this.#journal)
    try{j.prepare(plan,Date.now())}finally{j.close()}
    return plan
  }
  async #reservation(plan,acceptance){
    const st=await privateRoot(this.#target)
    const expected={operationId:plan.operationId,planDigest:backupPlanDigest(plan),acceptanceId:acceptance.acceptanceId,
      targetDigest:plan.targetDigest}
    const actual=JSON.parse((await readBounded(join(this.#target,'reservation.json'))).toString('utf8'))
    fail(JSON.stringify(actual)===JSON.stringify(expected),'INSTALLER_REFERENCE_RESERVATION_MISMATCH')
    return st
  }
  async reserveRestoreTarget({plan,issuer,assertDetached}){
    const a=await this.#accepted(plan,issuer,'RESTORE_INDEPENDENT')
    fail(a.phase==='TARGET_RESERVE_INTENT' && typeof assertDetached==='function','INSTALLER_REFERENCE_RESERVE_INTENT_REQUIRED')
    await assertDetached()
    if(await absent(this.#target)){
      await mkdir(this.#target,{mode:0o700})
      const f=await open(join(this.#target,'reservation.json'),'wx',0o600)
      try{await f.writeFile(JSON.stringify({operationId:plan.operationId,planDigest:backupPlanDigest(plan),
        acceptanceId:a.acceptance.acceptanceId,targetDigest:plan.targetDigest}));await f.sync()}finally{await f.close()}
      await syncPath(this.#target);await syncPath(this.#root)
    }
    await this.#reservation(plan,a.acceptance)
    fail((await readdir(this.#target)).join('|')==='reservation.json','INSTALLER_REFERENCE_TARGET_NOT_EMPTY')
    return {operationId:plan.operationId,targetDigest:plan.targetDigest,reserved:true}
  }
  async restore({plan,backupPlan,issuer,passphrase,assertDetached}){
    const a=await this.#accepted(plan,issuer,'RESTORE_INDEPENDENT')
    const b=await this.#accepted(backupPlan,issuer,'BACKUP_ONLY')
    fail(b.phase==='SUCCEEDED' && a.phase==='RESTORE_INTENT' &&
      typeof assertDetached==='function','INSTALLER_REFERENCE_RESTORE_INTENT_REQUIRED')
    const directory=join(this.#protected,backupPlan.operationId)
    const binding=this.#binding(backupPlan,b.acceptance)
    fail(digest(await readBounded(join(directory,'manifest.gcm')))===plan.sourceDigest,'INSTALLER_REFERENCE_RESTORE_SOURCE_MISMATCH')
    await assertDetached()
    const targetPin=await this.#reservation(plan,a.acceptance)
    const stage=join(this.#target,'.sealed-reference-stage'), final=join(this.#target,'private-references-not-runnable')
    // A completed target may be read back after a crash before the receipt,
    // but never overwritten. Compare every authenticated decrypted section to
    // the target bytes inside the custodian; only public fingerprints return.
    const result=identity=>({operationId:plan.operationId,backupOperationId:backupPlan.operationId,
      acceptanceId:a.acceptance.acceptanceId,publicIdentity:identity,restoredSections:NAMES.length,
      protectedTarget:final,runnable:false,applicationRecoveryVerified:false,fullR4RecoveryVerified:false})
    if(!await absent(final)){
      fail(['private-references-not-runnable|reservation.json','private-references-not-runnable|reservation.json|runtime-material'].includes((await readdir(this.#target)).sort().join('|')),
        'INSTALLER_REFERENCE_TARGET_DRIFT')
      await privateRoot(final)
      fail(JSON.stringify((await readdir(final)).sort())===JSON.stringify([...NAMES].sort()),'INSTALLER_REFERENCE_SECTION_SET')
      const target={assertIndependent:async sourceDigest=>{
        await assertDetached()
        const st=await this.#reservation(plan,a.acceptance)
        fail(st.dev===targetPin.dev && st.ino===targetPin.ino && sourceDigest===binding,
          'INSTALLER_REFERENCE_TARGET_BINDING')
        await privateRoot(final)
        fail(digest(await readBounded(join(directory,'manifest.gcm')))===plan.sourceDigest,
          'INSTALLER_REFERENCE_RESTORE_SOURCE_MISMATCH')
      },openSection:async name=>{
        const expected=await readBounded(join(final,name))
        const h=createHash('sha256'),want=digest(expected);expected.fill(0)
        const stream=new Writable({write(b,_e,cb){h.update(b);cb()}})
        return {stream,async finish(){fail(h.digest('hex')===want,'INSTALLER_REFERENCE_TARGET_CONTENT_CHANGED')},
          async cancel(){stream.destroy()}}
      }}
      await restoreColdArchive({directory,snapshot:backupPlan.operationId,passphrase,requiredSections:NAMES,target})
      return result(await publicIdentity(n=>join(final,n)))
    }
    fail((await readdir(this.#target)).join('|')==='reservation.json','INSTALLER_REFERENCE_PARTIAL_TARGET_REVIEW_REQUIRED')
    await mkdir(stage,{mode:0o700})
    const stagePin=await privateRoot(stage)
    let complete=false
    try{
      const target={assertIndependent:async sourceDigest=>{
        await assertDetached()
        const st=await privateRoot(this.#target)
        fail(st.dev===targetPin.dev && st.ino===targetPin.ino && await absent(final) &&
          sourceDigest===binding,'INSTALLER_REFERENCE_TARGET_BINDING')
        const stg=await privateRoot(stage)
        fail(stg.dev===stagePin.dev && stg.ino===stagePin.ino &&
          digest(await readBounded(join(directory,'manifest.gcm')))===plan.sourceDigest,
          'INSTALLER_REFERENCE_STAGE_OR_ARCHIVE_CHANGED')
      },openSection:async name=>{
        fail(NAMES.includes(name),'INSTALLER_REFERENCE_SECTION')
        const path=join(stage,name)
        const f=await open(path,'wx',0o600)
        let count=0,closed=false
        const close=async()=>{if(!closed){closed=true;await f.close()}}
        const stream=new Writable({write(b,_e,cb){
          count+=b.length
          if(count>MAX_FILE){cb(Error('INSTALLER_REFERENCE_SECTION_LIMIT'));return}
          f.writeFile(b).then(()=>cb(),cb)
        }})
        return {stream,async finish(){await f.sync();await close()},async cancel(){await close()}}
      }}
      await restoreColdArchive({directory,snapshot:backupPlan.operationId,passphrase,requiredSections:NAMES,target})
      fail(JSON.stringify((await readdir(stage)).sort())===JSON.stringify([...NAMES].sort()),'INSTALLER_REFERENCE_SECTION_SET')
      const identity=await publicIdentity(n=>join(stage,n))
      const recorded=JSON.parse((await readBounded(join(stage,'public-identity'))).toString('utf8'))
      fail(JSON.stringify(identity)===JSON.stringify(recorded),'INSTALLER_REFERENCE_PUBLIC_IDENTITY_CHANGED')
      await target.assertIndependent(binding)
      await syncPath(stage);await rename(stage,final);await syncPath(this.#target)
      complete=true
      return result(identity)
    }finally{
      if(!complete && !await absent(stage)){
        const st=await privateRoot(stage)
        fail(st.dev===stagePin.dev && st.ino===stagePin.ino,'INSTALLER_REFERENCE_STAGE_CHANGED')
        await rm(stage,{recursive:true,force:true})
      }
    }
  }
  // Material application never elevates the fixture to a production
  // provider. Re-authenticate every restored section before application
  // or duplicate readback, still inside the admitted restore phase.
  async applyRestoredFixtureRuntime({plan,backupPlan,issuer,passphrase,assertDetached}){
    const restored=await this.restore({plan,backupPlan,issuer,passphrase,assertDetached})
    const accepted=await this.#accepted(plan,issuer,'RESTORE_INDEPENDENT')
    fail(accepted.phase==='RESTORE_INTENT','INSTALLER_REFERENCE_APPLY_INTENT_REQUIRED')
    const assertReserved=async()=>{
      await assertDetached()
      const a=await this.#accepted(plan,issuer,'RESTORE_INDEPENDENT')
      fail(a.phase==='RESTORE_INTENT'&&a.acceptance.acceptanceId===restored.acceptanceId,
        'INSTALLER_REFERENCE_APPLY_INTENT_REQUIRED')
      await this.#reservation(plan,a.acceptance)
    }
    const material=await applyFixtureMaterial({root:this.#root,operationId:plan.operationId,assertReserved})
    return {...material,backupOperationId:backupPlan.operationId,acceptanceId:restored.acceptanceId,
      publicIdentity:restored.publicIdentity,applicationRecoveryVerified:false}
  }
}
