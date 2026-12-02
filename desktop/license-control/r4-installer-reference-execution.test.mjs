// Isolated real encrypted archive/readback qualification. No production
// containers, credentials, Keychain, policy mutation, or clinical fixtures.
// The fixture's step authority is NOT a production lifecycle provider.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,createPrivateKey,createPublicKey,generateKeyPairSync,randomBytes,sign,verify,X509Certificate,createCipheriv,scryptSync} from 'node:crypto'
import {fork,execFileSync} from 'node:child_process'
import {mkdtemp,realpath,mkdir,readFile,writeFile,open,lstat,readdir,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname,basename} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createServer,get} from 'node:https'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault,totpAt} from './security.mjs'
import {backupPlanDigest} from './r4-backup-approval.mjs'
import {ProtectedAcceptanceLedger} from './r4-protected-acceptance.mjs'
import {RecoveryOperationIntake} from '../scripts/recovery/r4_operation_intake.mjs'
import {InstallerReferenceFixtureCustodian} from './r4-installer-reference-custodian.mjs'
import {fixtureMaterialInputs,FIXTURE_GATEWAY,FIXTURE_SOURCE_COMPOSE} from './r4-fixture-runtime-material.mjs'
import {captureClosedOwnerStateAndVault,restoreDetachedOwnerStateAndVault} from './owner-state-recovery.mjs'
import {OriginalOwnerAdmission} from './r4-original-owner-admission.mjs'
import {createOwnerControlServer} from './http.mjs'

const FILE=fileURLToPath(import.meta.url), SOURCE='r8-r4-clean-20261127', PROJECT='rehab-r8-r4-clean-20261127'
const TARGET='rehab-r41-restore-review-20261201'
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=n=>randomBytes(n).toString('hex')
const pem=k=>k.export({type:k.type==='private'?'pkcs8':'spki',format:'pem'})
const pathOf=(root,kind,n)=>kind==='source'?join(root,SOURCE,n):join(root,TARGET,'private-references-not-runnable',n)
const absent=async p=>{try{await lstat(p);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
async function checkRoot(root){
  const s=await lstat(root)
  assert.equal(await realpath(root),root)
  assert.equal(dirname(root),await realpath(tmpdir()))
  assert.match(basename(root),/^r4-installer-reference-qa-[A-Za-z0-9]+$/)
  assert.ok(s.isDirectory() && s.uid===process.getuid() && (s.mode&0o077)===0)
}
async function put(p,data){await writeFile(p,data,{flag:'wx',mode:0o600})}
function run(exe,args,opts={}){
  try{return execFileSync(exe,args,{stdio:['pipe','pipe','pipe'],timeout:20000,...opts})}
  catch{throw Error('FIXTURE_TOOL_FAILED:'+basename(exe))}
}
async function fixture(root){
  const rt=join(root,SOURCE),pr=join(root,'protected',PROJECT),journal=join(root,'operation-journal')
  for(const p of [rt,pr,journal,join(rt,'tls'),join(rt,'core-key'),join(rt,'policy'),join(rt,'trust'),join(rt,'owner-data')])
    await mkdir(p,{recursive:true,mode:0o700})
  const ca=join(rt,'tls/ca.crt'),leaf=join(rt,'tls/server.crt')
  const cakey=join(pr,'ca-private.pem'),leafkey=join(rt,'tls/server.key')
  const cnf=join(root,'ca-fixture.cnf'), ext=join(root,'leaf-fixture.ext'),csr=join(root,'leaf-fixture.csr')
  await put(cnf,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca_ext\n[dn]\nCN=R4 isolated fixture CA\n[ca_ext]\nbasicConstraints=critical,CA:true\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n')
  await put(ext,'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n')
  run('/usr/bin/openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','2','-keyout',cakey,'-out',ca,'-config',cnf])
  run('/usr/bin/openssl',['req','-new','-newkey','rsa:2048','-nodes','-subj','/CN=localhost','-keyout',leafkey,'-out',csr])
  run('/usr/bin/openssl',['x509','-req','-in',csr,'-CA',ca,'-CAkey',cakey,'-set_serial','1','-days','2','-extfile',ext,'-out',leaf])
  const jwt=generateKeyPairSync('rsa',{modulusLength:3072}), v1=generateKeyPairSync('ed25519')
  await put(join(rt,'core-key/jwt.pem'),pem(jwt.privateKey))
  await put(join(pr,'maintenance-private.pem'),pem(v1.privateKey))
  await put(join(rt,'policy/public.pem'),pem(v1.publicKey))
  const policy=Buffer.from(JSON.stringify({schema:'rehab.v6.maintenance/1',window:'fixture-window',revision:7,
    mode:'NORMAL',expires_epoch:Math.floor(Date.now()/1000)+1800,reason:'nonclinical fixture',tenant_id:'162',subjects:{},events:[]}))
  await put(join(rt,'policy/policy.json'),policy)
  await put(join(rt,'policy/policy.sig'),sign(null,policy,v1.privateKey).toString('base64'))
  const trustPassword=hex(20)
  run('/usr/bin/keytool',['-importcert','-noprompt','-alias','r4-fixture-root','-file',ca,
    '-keystore',join(rt,'trust/trust.p12'),'-storetype','PKCS12','-storepass:file','/dev/stdin'],
    {input:trustPassword+'\n',env:{PATH:'/usr/bin:/bin'}})
  const values=Object.fromEntries(['root','hepRoot','core','hep','redis','provision','permissions','bridge','onboard','motion','media','patient'].map(k=>[k,hex(24)]))
  for(const [n,b] of Object.entries(fixtureMaterialInputs(rt,values,trustPassword)))await put(join(rt,n),b)
  await put(join(rt,'redis.conf'),'bind 0.0.0.0\nprotected-mode yes\nrequirepass '+values.redis+'\nappendonly yes\n')
  await put(join(rt,'nginx.conf'),FIXTURE_GATEWAY)
  await put(join(rt,'compose.json'),FIXTURE_SOURCE_COMPOSE)
  return {rt,pr,journal,ca:await readFile(ca),leafFingerprint:new X509Certificate(await readFile(leaf)).fingerprint256,
    jwtPublic:jwt.publicKey,v1Public:v1.publicKey,policy}
}
function processAlive(pid){
  try{process.kill(pid,0);return true}catch(e){if(e.code==='ESRCH')return false;throw e}
}
async function cold(root,pid){
  assert.equal(processAlive(pid),false)
  const db=join(root,SOURCE,'owner-data','owner.sqlite')
  for(const suffix of ['-wal','-shm','-journal'])assert.equal(await absent(db+suffix),true)
}
async function detached(root){
  await checkRoot(root)
  const p=join(root,TARGET)
  if(!await absent(p)){
    assert.equal(await realpath(p),p)
    assert.equal((await lstat(p)).mode&0o077,0)
  }
}
function spawnWorker(mode){
  return fork(FILE,['--reference-worker',mode],{execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
    env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',TMPDIR:process.env.TMPDIR??tmpdir()}})
}
function invoke(mode,params){
  return new Promise((resolve,reject)=>{
    const child=spawnWorker(mode)
    let reply
    const timer=setTimeout(()=>child.kill('SIGKILL'),120000)
    child.on('message',r=>{reply=r})
    child.once('error',reject)
    child.once('exit',(code,signal)=>{
      clearTimeout(timer)
      if(mode==='capture-interrupt'||mode==='restore-interrupt'||mode==='apply-interrupt'){
        if(code===73)resolve({exit:code,pid:child.pid})
        else reject(Error('FIXTURE_INTERRUPT_FAILED:'+mode+':'+(reply?.error??code??signal)))
      }else if(code===0&&reply?.ok)resolve({...reply.value,workerPid:child.pid})
      else reject(Error('FIXTURE_WORKER_FAILED:'+mode+':'+(reply?.error??code??signal)))
    })
    child.send(params)
  })
}
async function start(root,kind){
  const child=spawnWorker('service')
  return new Promise((resolve,reject)=>{
    const t=setTimeout(()=>{child.kill('SIGKILL');reject(Error('FIXTURE_SERVICE_TIMEOUT'))},10000)
    child.once('error',e=>{clearTimeout(t);reject(e)})
    child.once('exit',code=>{clearTimeout(t);reject(Error('FIXTURE_SERVICE_EXIT:'+code))})
    child.once('message',r=>{clearTimeout(t);if(r.ok)resolve({child,port:r.port,pid:child.pid})
      else reject(Error('FIXTURE_SERVICE_FAILED:'+r.error))})
    child.send({root,kind})
  })
}
function stop(s){
  return new Promise((resolve,reject)=>{
    const t=setTimeout(()=>{s.child.kill('SIGKILL');reject(Error('FIXTURE_SERVICE_STOP_TIMEOUT'))},10000)
    s.child.once('exit',(code,signal)=>{clearTimeout(t);if(code===0&&!signal)resolve()
      else reject(Error('FIXTURE_SERVICE_NOT_CLEAN:'+code+':'+signal))})
    s.child.kill('SIGTERM')
  })
}
function authenticate(s,ca,jwtPublic,leafFingerprint){
  return new Promise((resolve,reject)=>{
    const req=get({hostname:'127.0.0.1',port:s.port,path:'/identity',ca,servername:'localhost',
      rejectUnauthorized:true,timeout:5000},res=>{
      const peer=res.socket.getPeerCertificate()
      const chunks=[]
      res.on('data',b=>chunks.push(b))
      res.on('end',()=>{
        try{
          assert.equal(res.statusCode,200);assert.equal(peer.fingerprint256,leafFingerprint)
          const r=JSON.parse(Buffer.concat(chunks).toString('utf8'))
          assert.equal(r.challenge,'nonclinical-reference-challenge')
          assert.equal(verify('RSA-SHA256',Buffer.from(r.challenge),jwtPublic,Buffer.from(r.signature,'base64')),true)
          resolve({tlsPeerVerified:true,originalJwtSignatureVerified:true})
        }catch(e){reject(e)}
      })
    })
    req.on('error',reject);req.on('timeout',()=>req.destroy(Error('FIXTURE_HTTPS_TIMEOUT')))
  })
}

// Use the same protected ledger for the actual fixture step observations.
// No separate test signer/step receipt store. The observations remain
// fixture-only and do not qualify the production lifecycle.
function fixtureSteps(journal,ledger,plan){
  return async(expectedPhase,nextPhase,evidence)=>{
    await ledger.recordObservedStep({expectedPhase,nextPhase,observe:async()=>evidence})
    const intake=new RecoveryOperationIntake(journal)
    try{return await intake.reconcileStep({id:plan.operationId,expectedPhase,nextPhase,provider:ledger,nowMs:Date.now()})}
    finally{intake.close()}
  }
}
function enrollmentEnvelope(master,passphrase){
  const salt=randomBytes(16),nonce=randomBytes(12),key=scryptSync(passphrase,salt,32,{N:65536,r:8,p:1,maxmem:128*1024*1024})
  const encoded=Buffer.from(master.toString('base64url'))
  try{
    const cipher=createCipheriv('aes-256-gcm',key,nonce)
    cipher.setAAD(Buffer.from('rehab-r8-owner-recovery/1'))
    const ciphertext=Buffer.concat([cipher.update(encoded),cipher.final()])
    return {schema:'rehab-r8-owner-recovery/1',kdf:'scrypt-N65536-r8-p1',cipher:'AES-256-GCM',
      salt:salt.toString('base64'),nonce:nonce.toString('base64'),tag:cipher.getAuthTag().toString('base64'),ciphertext:ciphertext.toString('base64')}
  }finally{encoded.fill(0);key.fill(0)}
}
async function originalAuthServer(service,f){
  const key=await readFile(join(f.rt,'tls/server.key'))
  const cert=await readFile(join(f.rt,'tls/server.crt'))
  let server
  try{server=createOwnerControlServer(service,{tlsOptions:{key,cert,minVersion:'TLSv1.2'},
    adminRecoveryEnabled:false})}finally{key.fill(0)}
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  return server
}
const closeAuth=server=>new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()))
if(process.argv[2]==='--reference-worker'){
  process.once('message',async p=>{
    const mode=process.argv[3]
    try{
      await checkRoot(p.root)
      if(mode==='service'){
        assert.ok(['source','target'].includes(p.kind))
        const src=p.kind==='source'
        const key=await readFile(pathOf(p.root,p.kind,src?'tls/server.key':'tls-leaf-key'))
        const cert=await readFile(pathOf(p.root,p.kind,src?'tls/server.crt':'tls-leaf-cert'))
        const jwt=createPrivateKey(await readFile(pathOf(p.root,p.kind,src?'core-key/jwt.pem':'core-jwt-key')))
        const server=createServer({key,cert},(req,res)=>{
          if(req.url!=='/identity'){res.writeHead(404);res.end();return}
          const challenge='nonclinical-reference-challenge'
          res.end(JSON.stringify({challenge,signature:sign('RSA-SHA256',Buffer.from(challenge),jwt).toString('base64')}))
        })
        key.fill(0)
        server.listen(0,'127.0.0.1',()=>process.send({ok:true,port:server.address().port}))
        process.once('SIGTERM',()=>server.close(()=>{process.disconnect();process.exitCode=0}))
        return
      }
      const c=await InstallerReferenceFixtureCustodian.open(p.root)
      const value=mode.startsWith('capture')?await c.capture({...p,assertCold:()=>cold(p.root,p.sourcePid)}):
        mode.startsWith('apply')?await c.applyRestoredFixtureRuntime({...p,assertDetached:()=>detached(p.root)}):
        await c.restore({...p,assertDetached:()=>detached(p.root)})
      if(mode.endsWith('-interrupt'))process.exit(73) // published, receipt intentionally lost
      process.send({ok:true,value},()=>process.disconnect())
    }catch(e){process.send({ok:false,error:String(e.code??e.message).slice(0,120)},()=>{
      process.exitCode=1;process.disconnect()
    })}
  })
}else{
  test('signed fixed fixture plan -> real archive -> separate restore -> runtime material and TLS/JWT readback, interrupted receipts recover', {timeout:1200000},async()=>{
    const root=await realpath(await mkdtemp(join(tmpdir(),'r4-installer-reference-qa-')))
    let store,source,target,authServer,backupLedger,restoreLedger
    let stage='fixture'
    try{
      const f=await fixture(root), c=await InstallerReferenceFixtureCustodian.open(root)
      const master=randomBytes(32),vault=new SecretVault(master), ownerDb=join(f.rt,'owner-data','owner.sqlite')
      const enrollmentPassphrase=hex(32)
      try{await put(join(f.pr,'owner-vault-recovery.json'),JSON.stringify(enrollmentEnvelope(master,enrollmentPassphrase)))}
      finally{master.fill(0)}
      store=new OwnerLicenseStore(ownerDb)
      let service=new OwnerLicensingService(store,vault)
      const username='fixtureowner',password='Nonclinical-Reference-Owner-Only-123!'
      const earlier=Date.now()-120000
      const {mfaSecret}=await service.provisionOwner({username,password,nowMs:earlier})
      const initial=await service.login({username,password,totp:totpAt(mfaSecret,Math.floor(earlier/30000)),nowMs:earlier})
      const issuer=service.rotateKey({token:initial.token,nowMs:earlier})
      service.logout(initial.token,earlier)
      let lastStep=Math.floor(earlier/30000)
      const credentials=()=>{
        const nowStep=Math.floor(Date.now()/30000)
        lastStep=Math.max(lastStep+1,nowStep-1);assert.ok(lastStep<=nowStep+1)
        return {service,username,password,totp:totpAt(mfaSecret,lastStep)}
      }
      const authorization=(p,confirmation=p.action)=>({operationId:p.operationId,planDigest:backupPlanDigest(p),
        confirmation,...credentials()})
      // Cancel an unconsumed exact plan; the durable cancellation blocks it
      // before intake reconciliation and frees the same deployment slot only
      // after reconciliation. A second directory is never used.
      stage='cancel'
      const abandoned=(await c.prepareBackup({issuer})).plan
      let ledger=new ProtectedAcceptanceLedger(f.journal,{preparedPlan:abandoned,trustedIssuer:issuer,readOnly:false})
      const cancelled=await ledger.cancelPrepared(authorization(abandoned,'CANCEL_PREPARED'))
      assert.ok(ledger.verifyCancellation(cancelled,abandoned))
      await assert.rejects(ledger.authorize({operationId:abandoned.operationId,planDigest:backupPlanDigest(abandoned),
        confirmation:abandoned.action,service:null}),/CANCELLED/)
      let j=new RecoveryOperationIntake(f.journal)
      try{
        await assert.rejects(c.prepareBackup({issuer}),/ALREADY_ACTIVE/)
        assert.equal((await j.reconcileCancellation(abandoned.operationId,ledger,Date.now())).phase,'PREPARED_CANCELLED')
      }finally{j.close();ledger.close()}
      stage='source-start'
      source=await start(root,'source')
      const baseline=await authenticate(source,f.ca,f.jwtPublic,f.leafFingerprint)
      stage='backup-plan'
      const prepared=await c.prepareBackup({issuer}),plan=prepared.plan
      assert.equal(prepared.review.sections,20)
      ledger=new ProtectedAcceptanceLedger(f.journal,{preparedPlan:plan,trustedIssuer:issuer,readOnly:false})
      const passphrase=hex(32)
      await assert.rejects(c.capture({plan,issuer,passphrase,assertCold:()=>{throw Error('COLD_NOT_REACHED')}}),
        /NO_ACCEPTANCE/)
      await assert.rejects(c.prepareBackup({issuer}),/ALREADY_ACTIVE/)
      ledger.close()
      authServer=await originalAuthServer(service,f)
      const admission=await OriginalOwnerAdmission.forFixture(root,{port:authServer.address().port,trustedIssuer:issuer,
        expectedLeafSha256:f.leafFingerprint.replaceAll(':','').toLowerCase()})
      const admitted=await admission.authorize({...authorization(plan),plan,recoveryPassphrase:enrollmentPassphrase})
      backupLedger=admitted.ledger
      const acceptance=admitted.acceptance
      assert.equal(admitted.scope,'fixture')
      await closeAuth(authServer);authServer=null
      j=new RecoveryOperationIntake(f.journal)
      try{assert.equal((await j.reconcileAccepted(plan.operationId,backupLedger,Date.now())).phase,'ACCEPTED')}
      finally{j.close()}
      const step=fixtureSteps(f.journal,backupLedger,plan)
      await step('ACCEPTED','COLD_BARRIER_INTENT',{sourcePid:source.pid,ownerStoreOpen:true})
      stage='source-stop'
      const oldPid=source.pid
      await stop(source);source=null;store.close();store=null
      await cold(root,oldPid)
      await step('COLD_BARRIER_INTENT','COLD_BARRIER_HELD',{sourcePid:oldPid,exited:true,ownerSidecarsAbsent:true})
      await step('COLD_BARRIER_HELD','ARCHIVE_INTENT',{operationId:plan.operationId,targetAbsent:true})
      stage='archive-interrupt'
      const backupArgs={root,plan,issuer,passphrase,sourcePid:oldPid}
      const interrupted=await invoke('capture-interrupt',backupArgs)
      const archive=join(f.pr,plan.operationId)
      const manifestBefore=await readFile(join(archive,'manifest.gcm'))
      const archived=await invoke('capture',backupArgs)
      assert.notEqual(interrupted.pid,archived.workerPid)
      assert.equal(archived.archiveDigest,sha(manifestBefore))
      assert.equal(archived.sections,20)
      assert.equal((await readdir(archive)).length,21)
      assert.equal((await stat(join(archive,'manifest.gcm'))).mode&0o077,0)
      assert.ok(manifestBefore.subarray(0,8).equals(Buffer.from('R4COLD02')))
      assert.equal(archived.acceptanceId,acceptance.acceptanceId)
      const ownerArchiveRoot=join(f.pr,'owner-state-archive')
      await mkdir(ownerArchiveRoot,{mode:0o700})
      const ownerArchive=join(ownerArchiveRoot,plan.operationId)
      const ownerBinding={sourceDigest:plan.sourceDigest,targetDigest:plan.targetDigest}
      const ownerCaptured=await captureClosedOwnerStateAndVault({sourceFile:ownerDb,destination:ownerArchive,
        snapshot:plan.operationId,passphrase,assertCold:()=>cold(root,oldPid)},ownerBinding,vault)
      assert.equal(ownerCaptured.vaultReferenceIncluded,true)
      const ownerArchiveManifestDigest=sha(await readFile(join(ownerArchive,'manifest.gcm')))
      await step('ARCHIVE_INTENT','ARCHIVE_VERIFIED',{...archived,ownerArchiveManifestDigest,ownerStateDigest:ownerCaptured.ownerStateDigest})
      await step('ARCHIVE_VERIFIED','SOURCE_RESUME_INTENT',{originalSourcePid:oldPid})
      stage='source-resume'
      store=new OwnerLicenseStore(ownerDb);service=new OwnerLicensingService(store,vault)
      assert.deepEqual(service.trustedIssuerKeys().map(x=>x.kid),[issuer.kid])
      source=await start(root,'source')
      const resumed=await authenticate(source,f.ca,f.jwtPublic,f.leafFingerprint)
      await step('SOURCE_RESUME_INTENT','SOURCE_RESUMED',{...resumed,sourcePid:source.pid,originalOwnerStore:true})
      await step('SOURCE_RESUMED','SUCCEEDED',{archiveDigest:archived.archiveDigest,...resumed})
      backupLedger.close();backupLedger=null
      stage='restore-plan'
      const restorePlan=await c.prepareRestore({backupPlan:plan,issuer,passphrase})
      assert.equal(restorePlan.sourceDigest,archived.archiveDigest)
      assert.notEqual(restorePlan.operationId,plan.operationId)
      authServer=await originalAuthServer(service,f)
      const restoreAdmission=await OriginalOwnerAdmission.forFixture(root,{port:authServer.address().port,trustedIssuer:issuer,
        expectedLeafSha256:f.leafFingerprint.replaceAll(':','').toLowerCase()})
      const restoreAdmitted=await restoreAdmission.authorize({...authorization(restorePlan),plan:restorePlan,recoveryPassphrase:enrollmentPassphrase})
      restoreLedger=restoreAdmitted.ledger
      const restoreAcceptance=restoreAdmitted.acceptance
      await closeAuth(authServer);authServer=null
      assert.notEqual(restoreAcceptance.acceptanceId,acceptance.acceptanceId)
      j=new RecoveryOperationIntake(f.journal)
      try{await j.reconcileAccepted(restorePlan.operationId,restoreLedger,Date.now())}finally{j.close()}
      const rstep=fixtureSteps(f.journal,restoreLedger,restorePlan)
      await rstep('ACCEPTED','TARGET_RESERVE_INTENT',{targetAbsent:await absent(join(root,TARGET))})
      const reserved=await c.reserveRestoreTarget({plan:restorePlan,issuer,assertDetached:()=>detached(root)})
      assert.deepEqual(await c.reserveRestoreTarget({plan:restorePlan,issuer,assertDetached:()=>detached(root)}),reserved)
      await rstep('TARGET_RESERVE_INTENT','TARGET_RESERVED',reserved)
      await rstep('TARGET_RESERVED','RESTORE_INTENT',{archiveDigest:archived.archiveDigest})
      stage='restore-interrupt'
      await assert.rejects(c.restore({plan:{...restorePlan,targetDigest:hex(32)},backupPlan:plan,issuer,passphrase,
        assertDetached:()=>detached(root)}),/PLAN_SCOPE/)
      await assert.rejects(c.restore({plan:restorePlan,backupPlan:plan,issuer,passphrase:hex(32),
        assertDetached:()=>detached(root)}))
      assert.deepEqual(await readdir(join(root,TARGET)),['reservation.json'])
      const restoreArgs={root,plan:restorePlan,backupPlan:plan,issuer,passphrase}
      const restoreInterrupted=await invoke('restore-interrupt',restoreArgs)
      const restored=await invoke('restore',restoreArgs)
      assert.notEqual(restoreInterrupted.pid,restored.workerPid)
      assert.equal(restored.restoredSections,20)
      assert.equal(restored.publicIdentity.caFingerprint,new X509Certificate(f.ca).fingerprint256)
      assert.equal(restored.publicIdentity.leafFingerprint,f.leafFingerprint)
      assert.equal(restored.publicIdentity.jwtPublicDigest,sha(f.jwtPublic.export({type:'spki',format:'der'})))
      assert.equal(restored.publicIdentity.v1PublicDigest,sha(f.v1Public.export({type:'spki',format:'der'})))
      assert.equal(restored.publicIdentity.v1SignedPolicyDigest,sha(f.policy))
      assert.equal(restored.publicIdentity.hepTrustCaFingerprint,new X509Certificate(f.ca).fingerprint256)
      assert.equal(restored.runnable,false)
      assert.equal(restored.acceptanceId,restoreAcceptance.acceptanceId)
      stage='material-apply'
      const applyInterrupted=await invoke('apply-interrupt',restoreArgs)
      const applied=await invoke('apply',restoreArgs)
      assert.notEqual(applyInterrupted.pid,applied.workerPid)
      assert.equal(applied.files,16)
      assert.equal(applied.operationId,restorePlan.operationId)
      assert.equal(applied.acceptanceId,restoreAcceptance.acceptanceId)
      assert.equal(applied.leafSha256,f.leafFingerprint.replaceAll(':','').toLowerCase())
      assert.deepEqual(applied.publicIdentity,restored.publicIdentity)
      // Re-authenticated archive readback rejects target drift; restore the
      // exact synthetic bytes afterwards only for the remaining fixture test.
      const materialRoot=join(root,TARGET,'runtime-material')
      const envFile=join(materialRoot,'core.env'), original=await readFile(envFile)
      await writeFile(envFile,Buffer.concat([original,Buffer.from('UNEXPECTED_FIXTURE_KEY=x\n')]))
      await assert.rejects(c.applyRestoredFixtureRuntime({plan:restorePlan,backupPlan:plan,issuer,passphrase,
        assertDetached:()=>detached(root)}),/MATERIAL_TARGET_BYTES_CHANGED/)
      await writeFile(envFile,original);original.fill(0)
      await c.applyRestoredFixtureRuntime({plan:restorePlan,backupPlan:plan,issuer,passphrase,assertDetached:()=>detached(root)})
      const ownerTarget=join(root,TARGET,'owner-data')
      assert.equal(sha(await readFile(join(ownerArchive,'manifest.gcm'))),ownerArchiveManifestDigest)
      const ownerRestored=await restoreDetachedOwnerStateAndVault({directory:ownerArchive,snapshot:plan.operationId,
        passphrase,targetDirectory:ownerTarget,expectedOwnerStateDigest:ownerCaptured.ownerStateDigest,
        assertDetached:()=>detached(root)},ownerBinding)
      assert.equal(ownerRestored.receipt.ownerStateDigest,ownerCaptured.ownerStateDigest)
      const restoredStore=new OwnerLicenseStore(join(ownerTarget,'owner.sqlite'))
      try{
        const restoredService=new OwnerLicensingService(restoredStore,ownerRestored.vault)
        assert.deepEqual(restoredService.trustedIssuerKeys().map(x=>x.kid),[issuer.kid])
        assert.ok(restoredStore.verifyAuditChain())
      }finally{restoredStore.close()}
      await rstep('RESTORE_INTENT','RESTORE_VERIFIED',{...restored,applied,ownerStateDigest:ownerCaptured.ownerStateDigest})
      await rstep('RESTORE_VERIFIED','APPLICATION_START_INTENT',{fixtureReferenceOnly:true})
      stage='target-service'
      target=await start(root,'target')
      const targetConnection=await authenticate(target,f.ca,f.jwtPublic,f.leafFingerprint)
      assert.notEqual(target.pid,source.pid)
      assert.notEqual(target.port,source.port)
      let actualApplications=null
      if(process.env.R4_FIXTURE_C6_KIT&&process.env.R4_FIXTURE_BOOTSTRAP){
        // Only an encrypted vault reference is passed to the disposable
        // target launcher. Its one-run passphrase stays in private fixture
        // storage, not the repo/evidence, and is removed with the fixture.
        stage='actual-application-start'
        const launchContext={snapshot:restorePlan.operationId,sourceDigest:plan.sourceDigest,
          targetDigest:plan.targetDigest,ownerStateDigest:ownerCaptured.ownerStateDigest}
        const launchPass=hex(32)
        const launchFile=join(root,TARGET,'fixture-vault-launch.json')
        await put(launchFile,JSON.stringify({reference:ownerRestored.vault.sealRecoveryReference(launchPass,launchContext),
          passphrase:launchPass,context:launchContext,expectedKid:issuer.kid}))
        const result=run('/usr/local/bin/python3',[join(dirname(FILE),'../scripts/recovery/r4_fixture_material_qualification.py'),
          '--root',root,'--kit',process.env.R4_FIXTURE_C6_KIT,'--bootstrap',process.env.R4_FIXTURE_BOOTSTRAP,
          '--manifest-sha256',process.env.R4_FIXTURE_MANIFEST_SHA,
          ...(process.env.R4_FIXTURE_PHYSICAL==='1'?['--physical-rehearsal']:[])],
          {timeout:1000000,encoding:'utf8',maxBuffer:1024*1024})
        actualApplications=JSON.parse(result.trim().split('\n').at(-1))
        console.log(JSON.stringify(actualApplications))
        assert.equal(actualApplications.qualified,true)
        assert.equal(actualApplications.restoreOperationId,restorePlan.operationId)
        assert.equal(actualApplications.leafSha256,applied.leafSha256)
        assert.equal(actualApplications.originalOwnerIssuer,issuer.kid)
      }
      await rstep('APPLICATION_START_INTENT','APPLICATION_READBACK',{...targetConnection,fixtureReferenceOnly:!actualApplications,actualApplications})
      await rstep('APPLICATION_READBACK','SUCCEEDED',{...targetConnection,fixtureReferenceOnly:true})
      j=new RecoveryOperationIntake(f.journal)
      try{
        assert.equal(j.get(abandoned.operationId).phase,'PREPARED_CANCELLED')
        assert.equal(j.get(plan.operationId).phase,'SUCCEEDED')
        assert.equal(j.get(restorePlan.operationId).phase,'SUCCEEDED')
      }finally{j.close()}
      console.log(JSON.stringify({scope:'installer-reference-fixture',backupOperationId:plan.operationId,
        restoreOperationId:restorePlan.operationId,cancelledOperationId:abandoned.operationId,
        backupAcceptanceId:acceptance.acceptanceId,restoreAcceptanceId:restoreAcceptance.acceptanceId,
        archiveDigest:archived.archiveDigest,archiveSections:20,backupReceiptLossExit:interrupted.exit,
        restoreReceiptLossExit:restoreInterrupted.exit,backupWorkers:[interrupted.pid,archived.workerPid],
        restoreWorkers:[restoreInterrupted.pid,restored.workerPid],sourceProcessExitedBeforeArchive:true,
        sourcePidBefore:oldPid,sourcePidAfter:source.pid,targetPid:target.pid,
        baseline,resumed,targetConnection,publicIdentity:restored.publicIdentity,
        sameJournal:true,originalOwnerHttpsAdmission:true,sharedSignedStepReceiptLedger:true,wrongTargetRejected:true,wrongRecoveryPassphraseRejected:true,
        sourceAndTargetDistinct:true,materialApplication:{...applied,workerPids:[applyInterrupted.pid,applied.workerPid],
          receiptLossExit:applyInterrupted.exit,targetDriftRejected:true},
        ownerStateDigest:ownerCaptured.ownerStateDigest,ownerArchiveManifestDigest,ownerStateAndVaultRestored:true,
        actualApplications,fullR4RecoveryVerified:false,clinicalBusinessReadback:false}))
    }catch(e){throw Error('FIXTURE_STAGE:'+stage+':'+String(e.code??e.message).slice(0,200))}
    finally{
      if(authServer)await closeAuth(authServer)
      backupLedger?.close();restoreLedger?.close()
      if(target)await stop(target)
      if(source)await stop(source)
      store?.close()
      await rm(root,{recursive:true,force:true})
    }
  })
}
