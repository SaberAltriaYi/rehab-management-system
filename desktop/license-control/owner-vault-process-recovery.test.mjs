// Candidate custodian integration across real, separate processes.
// All paths are generated under an owned private temporary directory.
// No live deployment, Keychain, actual credentials, listeners or roles.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {mkdtemp,realpath,mkdir,rm,readdir,readFile,lstat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname,basename} from 'node:path'
import {fileURLToPath} from 'node:url'
import {randomBytes,createHash,createPublicKey,verify} from 'node:crypto'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault,totpAt} from './security.mjs'
import {captureClosedOwnerStateAndVault,restoreDetachedOwnerStateAndVault} from './owner-state-recovery.mjs'

const file=fileURLToPath(import.meta.url)
const snapshot='R4-OWNER-VAULT-PROCESS-QA'
const hex=()=>randomBytes(32).toString('hex')
const sha=async p=>createHash('sha256').update(await readFile(p)).digest('hex')
async function source({root,passphrase,password,now,binding}){
  const dir=join(root,'source'),db=join(dir,'owner.sqlite')
  await mkdir(dir,{mode:0o700})
  // The master key is generated inside the source process. It never leaves
  // that process except as the authenticated, sealed reference.
  const key=randomBytes(32),vault=new SecretVault(key);key.fill(0)
  const store=new OwnerLicenseStore(db)
  let closed=false,mfaSecret,publicKeys
  try{
    const service=new OwnerLicensingService(store,vault)
    ;({mfaSecret}=await service.provisionOwner({username:'owneradmin',password,nowMs:now}))
    const {token}=await service.login({username:'owneradmin',password,
      totp:totpAt(mfaSecret,Math.floor(now/30000)),nowMs:now})
    service.rotateKey({token,nowMs:now})
    publicKeys=service.trustedIssuerKeys()
    service.logout(token,now+1)
  }finally{store.close();closed=true}
  const receipt=await captureClosedOwnerStateAndVault({sourceFile:db,destination:join(root,snapshot),
    snapshot,passphrase,async assertCold(){assert.equal(closed,true)}},binding,vault)
  assert.equal(receipt.sections,2)
  assert.equal(receipt.vaultReferenceIncluded,true)
  // Synthetic MFA seed only goes to the synthetic operator through private
  // IPC; never print it, pass it in argv, or include it in evidence.
  // Enrollment output belongs to the synthetic operator, not the recovery
  // receipt. The restore process receives only a fresh operator login code.
  await new Promise(resolve=>process.send({syntheticEnrollment:mfaSecret},resolve))
  return {receipt,publicKeys,originalDbSha256:await sha(db),pid:process.pid}
}
async function restore({root,passphrase,password,now,binding,captured,operatorTotp}){
  assert.deepEqual((await readdir(root)).sort(),[snapshot])
  const target=join(root,'detached')
  const args={directory:join(root,snapshot),snapshot,passphrase,targetDirectory:target,
    expectedOwnerStateDigest:captured.receipt.ownerStateDigest,
    async assertDetached(){assert.notEqual(target,join(root,'source'))}}
  const wrong=join(root,'wrong-binding')
  await assert.rejects(restoreDetachedOwnerStateAndVault({...args,targetDirectory:wrong},
    {...binding,targetDigest:hex()}),/OWNER_STATE_ARCHIVE_IDENTITY/)
  assert.deepEqual(await readdir(wrong),[])
  const wrongPassword=join(root,'wrong-passphrase')
  await assert.rejects(restoreDetachedOwnerStateAndVault({...args,targetDirectory:wrongPassword,
    passphrase:hex()},binding))
  assert.deepEqual(await readdir(wrongPassword),[])
  const {receipt,vault}=await restoreDetachedOwnerStateAndVault(args,binding)
  assert.equal(JSON.stringify(vault),'{}','vault must not expose key bytes through serialization')
  assert.equal(receipt.vaultReferenceRestored,true)
  assert.equal(receipt.ownerStateDigest,captured.receipt.ownerStateDigest)
  assert.deepEqual(receipt.publicState,captured.receipt.publicState)
  const db=join(target,'owner.sqlite')
  assert.equal(await sha(db),captured.originalDbSha256)
  const store=new OwnerLicenseStore(db)
  try{
    const service=new OwnerLicensingService(store,vault)
    assert.deepEqual(service.trustedIssuerKeys(),captured.publicKeys)
    assert.equal(store.verifyAuditChain(),true)
    const {token}=await service.login({username:'owneradmin',password,
      totp:operatorTotp,nowMs:now+60000})
    const checkpoint=service.signedAuditCheckpoint({token,nowMs:now+60000})
    const parts=checkpoint.checkpoint.split('.')
    const signer=captured.publicKeys.find(x=>x.kid===parts[1])
    assert.equal(verify(null,Buffer.from(parts.slice(0,3).join('.'),'ascii'),
      createPublicKey(signer.publicKeyPem),Buffer.from(parts[3],'base64url')),true)
    assert.equal(store.verifyAuditChain(),true)
  }finally{store.close()}
  return {pid:process.pid,ownerStateAndVaultRestored:true,exactDatabaseBytes:true,
    originalMfaLogin:true,originalPublicSignerVerified:true,auditChainVerified:true,
    wrongTargetBindingRejected:true,wrongPassphraseRejected:true,sourceDirectoryAbsent:true,fullR4RecoveryVerified:false}
}
function child(action,params,onEnrollment){
  return new Promise((resolve,reject)=>{
    const p=fork(file,['--recovery-qa-child',action],{stdio:['ignore','ignore','ignore','ipc'],
      env:{PATH:process.env.PATH??'',HOME:process.env.HOME??'',TMPDIR:process.env.TMPDIR??tmpdir()}})
    let result
    const timeout=setTimeout(()=>p.kill('SIGKILL'),30000)
    p.on('message',m=>{
      if(Object.hasOwn(m,'syntheticEnrollment')){
        assert.equal(action,'source')
        assert.equal(typeof onEnrollment,'function')
        onEnrollment(m.syntheticEnrollment)
      }else result=m
    })
    p.once('error',reject)
    p.once('exit',(code,signal)=>{
      clearTimeout(timeout)
      if(code===0&&result?.ok)resolve(result.value)
      else reject(Error('RECOVERY_QA_CHILD_FAILED:'+action+':'+(result?.error??code??signal)))
    })
    p.send(params)
  })
}
if(process.argv[2]==='--recovery-qa-child'){
  process.once('message',async params=>{
    let stage='child-action'
    try{
      const action=process.argv[3]
      assert.ok(['source','restore'].includes(action))
      stage='root-lstat'
      const s=await lstat(params.root)
      stage='root-canonical';assert.equal(await realpath(params.root),params.root)
      stage='root-parent';assert.equal(dirname(params.root),await realpath(tmpdir()))
      stage='root-name';assert.match(basename(params.root),/^r4-vault-process-qa-[a-zA-Z0-9]+$/)
      stage='root-private';assert.ok(s.isDirectory()&&s.uid===process.getuid()&&(s.mode&0o077)===0)
      stage=action+'-integration'
      const value=await (action==='source'?source(params):restore(params))
      process.send({ok:true,value},()=>process.disconnect())
    }catch(e){process.send({ok:false,error:stage+':'+String(e.code??e.message).slice(0,160)},()=>{
      process.exitCode=1;process.disconnect()
    })}
  })
}else{
  test('source exits and only sealed archive restores original Owner vault and signer in new process',async()=>{
    const root=await realpath(await mkdtemp(join(tmpdir(),'r4-vault-process-qa-')))
    try{
      const params={root,passphrase:hex(),password:'Nonclinical-QA-Owner-Password-123!',
        now:Date.now(),binding:{sourceDigest:hex(),targetDigest:hex()}}
      let operatorTotp
      const captured=await child('source',params,seed=>{
        operatorTotp=totpAt(seed,Math.floor((params.now+60000)/30000))
      })
      assert.match(operatorTotp,/^\d{6}$/)
      assert.deepEqual(Object.keys(captured).sort(),['originalDbSha256','pid','publicKeys','receipt'])
      // Source process already exited. Remove only the synthetic test-owned
      // source directory to establish no reliance on its DB or vault.
      await rm(join(root,'source'),{recursive:true})
      assert.deepEqual(await readdir(root),[snapshot])
      const receipt=await child('restore',{...params,captured,operatorTotp})
      assert.notEqual(receipt.pid,captured.pid)
      console.log(JSON.stringify({...receipt,sourceProcessExited:true,distinctProcess:true,
        archiveSections:captured.receipt.sections,sourceVaultInherited:false,
        productionAuthorizationQualified:false,actualR4RecoveryVerified:false}))
    }finally{await rm(root,{recursive:true,force:true})}
  })
}
