// Real original Owner SQLite store + encrypted archive + detached restored
// store. Synthetic account only; no production authorizations or vault export.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,realpath,mkdir,rm,readdir,stat,readFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes,createHash,createPublicKey,verify} from 'node:crypto'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault,totpAt} from './security.mjs'
import {captureClosedOwnerState,restoreDetachedOwnerState} from './owner-state-recovery.mjs'

test('closed original Owner store seals and restores exact SQLite state; same synthetic identity can authenticate',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'r4-owner-store-qa-')))
  const source=join(root,'source'),target=join(root,'detached'),snapshot='OWNER-STATE-ONLY-QA'
  const archive=join(root,snapshot),file=join(source,'owner.sqlite')
  const passphrase=randomBytes(32).toString('hex')
  const testVault=new SecretVault(randomBytes(32))
  const password='Nonclinical-Owner-State-Test-123!'
  const now=Date.now()
  let store,restored,sourceClosed=false
  const sha=async p=>createHash('sha256').update(await readFile(p)).digest('hex')
  const captureArgs={sourceFile:file,destination:archive,snapshot,passphrase,
    async assertCold(){assert.equal(sourceClosed,true)}}
  const restoreArgs={directory:archive,snapshot,passphrase,targetDirectory:target,
    async assertDetached(){assert.notEqual(target,source);assert.equal(sourceClosed,true)}}
  try{
    await mkdir(source,{mode:0o700})
    store=new OwnerLicenseStore(file)
    const service=new OwnerLicensingService(store,testVault)
    const {mfaSecret}=await service.provisionOwner({username:'owneradmin',password,nowMs:now})
    const {token}=await service.login({username:'owneradmin',password,
      totp:totpAt(mfaSecret,Math.floor(now/30000)),nowMs:now})
    service.rotateKey({token,nowMs:now})
    const publicKeys=service.trustedIssuerKeys()
    const checkpoint=service.signedAuditCheckpoint({token,nowMs:now})
    // Creating a checkpoint itself appends an audit event. Capture the
    // actual post-operation head, rather than the preceding signed head.
    const finalAudit=store.db.prepare('SELECT seq,chain_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get()
    assert.equal(finalAudit.seq,checkpoint.sequence+1)
    await assert.rejects(captureClosedOwnerState({...captureArgs,assertCold:async()=>{}}),/OWNER_STATE_NOT_CLOSED/)
    store.close();store=null;sourceClosed=true
    const original=await sha(file)
    const captured=await captureClosedOwnerState(captureArgs)
    assert.equal(captured.archiveVerified,true)
    assert.equal(captured.vaultReferenceIncluded,false)
    assert.equal(captured.recoveryVerified,false)
    assert.equal(captured.fullDeploymentRecoveryVerified,false)
    assert.equal(captured.publicState.counts.owner_identity,1)
    assert.equal(captured.publicState.counts.signing_keys,1)
    assert.equal(captured.publicState.auditHead,finalAudit.chain_hash)
    assert.equal(captured.publicState.auditSequence,finalAudit.seq)
    assert.equal(await sha(file),original)
    assert.deepEqual((await readdir(archive)).sort(),['manifest.gcm','owner-state.gcm'])
    // The archive contains encrypted bytes, never a plaintext SQLite copy.
    assert.notEqual((await readFile(join(archive,'owner-state.gcm'))).subarray(0,16).toString(),'SQLite format 3\0')
    restoreArgs.expectedOwnerStateDigest=captured.ownerStateDigest
    await assert.rejects(restoreDetachedOwnerState({...restoreArgs,targetDirectory:source}),/OWNER_STATE_TARGET_EXISTS/)
    const rejected=join(root,'wrong-passphrase')
    await assert.rejects(restoreDetachedOwnerState({...restoreArgs,targetDirectory:rejected,passphrase:'invalid-test-passphrase'}))
    assert.deepEqual(await readdir(rejected),[])
    const mismatched=join(root,'mismatched-source')
    await assert.rejects(restoreDetachedOwnerState({...restoreArgs,targetDirectory:mismatched,
      expectedOwnerStateDigest:'0'.repeat(64)}),/OWNER_STATE_ARCHIVE_IDENTITY/)
    assert.deepEqual(await readdir(mismatched),[])
    const recovered=await restoreDetachedOwnerState(restoreArgs)
    assert.equal(recovered.ownerStateRestored,true)
    assert.equal(recovered.vaultReferenceRestored,false)
    assert.equal(recovered.applicationRecoveryVerified,false)
    assert.equal(recovered.ownerStateDigest,captured.ownerStateDigest)
    assert.deepEqual(recovered.publicState,captured.publicState)
    const restoredFile=join(target,'owner.sqlite')
    assert.equal(await sha(restoredFile),original)
    assert.equal((await stat(restoredFile)).mode&0o077,0)
    await assert.rejects(restoreDetachedOwnerState(restoreArgs),/OWNER_STATE_TARGET_EXISTS/)
    // Existing synthetic vault remains in process memory. This is expressly
    // NOT a vault restore. Verify the same application identity and signer,
    // without enrollment, key rotation, or any network service.
    restored=new OwnerLicenseStore(restoredFile)
    const app=new OwnerLicensingService(restored,testVault)
    assert.deepEqual(app.trustedIssuerKeys(),publicKeys)
    assert.equal(restored.verifyAuditChain(),true)
    const later=now+60000
    const logged=await app.login({username:'owneradmin',password,
      totp:totpAt(mfaSecret,Math.floor(later/30000)),nowMs:later})
    const signed=app.signedAuditCheckpoint({token:logged.token,nowMs:later})
    const parts=signed.checkpoint.split('.')
    const issuer=publicKeys.find(k=>k.kid===parts[1])
    assert.equal(parts.length,4)
    assert.equal(verify(null,Buffer.from(parts.slice(0,3).join('.'),'ascii'),
      createPublicKey(issuer.publicKeyPem),Buffer.from(parts[3],'base64url')),true)
    assert.deepEqual(app.trustedIssuerKeys(),publicKeys)
    assert.equal(await sha(file),original)
    console.log(JSON.stringify({scope:'original Owner store, nonclinical identity, existing in-memory test vault only',
      archiveAuthenticated:true,exactDbBytesRestored:true,ownerMfaLogin:true,originalSignerReadback:true,
      sourceUnchanged:true,ownerAuditChainVerified:true,existingTargetRejected:true,wrongPassphraseRejected:true,
      openSourceRejected:true,mismatchedSourceRejected:true,actualVaultRestored:false,fullR4RecoveryVerified:false}))
  }finally{store?.close();restored?.close();await rm(root,{recursive:true,force:true})}
})
