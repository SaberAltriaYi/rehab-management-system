import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,mkdirSync,statSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {DatabaseSync} from 'node:sqlite'
import {OwnerLicenseStore} from './store.mjs'
import {OwnerLicensingService} from './service.mjs'
import {SecretVault,totpAt} from './security.mjs'
import {backupPlanDigest} from './r4-backup-approval.mjs'
import {ProtectedAcceptanceLedger} from './r4-protected-acceptance.mjs'
import {RecoveryOperationIntake} from '../scripts/recovery/r4_operation_intake.mjs'

const hex=n=>randomBytes(n).toString('hex')
const makePlan=(action='BACKUP_ONLY')=>({operationId:hex(16),action,
  deployment:'R8_R4_CLEAN_20261127',sourceDigest:hex(32),targetDigest:hex(32),
  capacityDigest:hex(32),recoveryProviderDigest:hex(32),expiresAtMs:Date.now()+90000})

test('fresh original MFA, exact plan, durable single acceptance and independent readback',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'rehab-protected-admission-')))
  let store,ledger,intake
  try {
    const ownerDir=join(dir,'owner'), journalDir=join(dir,'journal')
    mkdirSync(ownerDir,{mode:0o700});mkdirSync(journalDir,{mode:0o700})
    store=new OwnerLicenseStore(join(ownerDir,'owner.sqlite'))
    const service=new OwnerLicensingService(store,new SecretVault(randomBytes(32)))
    const username='syntheticowner',password='Synthetic-Only-Owner-Password-123!'
    const earlier=Date.now()-90000
    const {mfaSecret}=await service.provisionOwner({username,password,nowMs:earlier})
    const login=await service.login({username,password,totp:totpAt(mfaSecret,Math.floor(earlier/30000)),nowMs:earlier})
    const trustedIssuer=service.rotateKey({token:login.token,nowMs:earlier})
    service.logout(login.token,earlier)
    const p=makePlan(), opts={preparedPlan:p,trustedIssuer}
    intake=new RecoveryOperationIntake(journalDir)
    ledger=new ProtectedAcceptanceLedger(journalDir,{...opts,readOnly:false})
    const args={service,operationId:p.operationId,planDigest:backupPlanDigest(p),
      confirmation:p.action,username,password,totp:totpAt(mfaSecret,Math.floor(Date.now()/30000))}
    await assert.rejects(ledger.authorize(args),/NOT_PREPARED/)
    intake.prepare(p,Date.now())
    await assert.rejects(ledger.authorize({...args,confirmation:'RESTORE_INDEPENDENT'}),/CONFIRMATION_MISMATCH/)
    await assert.rejects(ledger.authorize({...args,planDigest:backupPlanDigest({...p,targetDigest:hex(32)})}),/CONFIRMATION_MISMATCH/)
    await assert.rejects(ledger.authorize({...args,password:'incorrect'}),/INVALID_OWNER_CREDENTIALS/)
    await assert.rejects(ledger.authorize({...args,totp:'invalid'}),/INVALID_OWNER_CREDENTIALS/)
    assert.equal(ledger.readAccepted(p.operationId),null)
    const expired={...p,expiresAtMs:Date.now()-1}
    const expiredLedger=new ProtectedAcceptanceLedger(journalDir,{preparedPlan:expired,trustedIssuer,readOnly:false})
    try{await assert.rejects(expiredLedger.authorize({...args,planDigest:backupPlanDigest(expired)}),/EXPIRED/)}
    finally{expiredLedger.close()}
    const accepted=await ledger.authorize(args)
    assert.equal(ledger.verifyAccepted(accepted,p),true)
    assert.equal(ledger.verifyAccepted({...accepted,acceptanceId:hex(16)},p),false)
    assert.equal(ledger.verifyAccepted(accepted,{...p,targetDigest:hex(32)}),false)
    assert.deepEqual(await ledger.authorize({...args,service:null,password:null,totp:null}),accepted)
    const other=makePlan('RESTORE_INDEPENDENT')
    const second=new ProtectedAcceptanceLedger(journalDir,{preparedPlan:other,trustedIssuer,readOnly:false})
    try {
      await assert.rejects(second.authorize({...args,operationId:other.operationId,
        planDigest:backupPlanDigest(other),confirmation:other.action}),/NOT_PREPARED/)
    } finally {second.close()}
    assert.equal(store.verifyAuditChain(),true)
    assert.equal(statSync(join(journalDir,'operation-intake.sqlite')).mode&0o077,0)
    await intake.reconcileAccepted(p.operationId,ledger,Date.now())
    await assert.rejects(ledger.recordObservedStep({expectedPhase:'ACCEPTED',nextPhase:'ARCHIVE_VERIFIED',
      observe:async()=>({})}),/PROTECTED_STEP_ORDER/)
    const receipt=await ledger.recordObservedStep({expectedPhase:'ACCEPTED',nextPhase:'COLD_BARRIER_INTENT',
      observe:async()=>({scope:'synthetic',initialStatePinned:true})})
    assert.equal(ledger.verifyStepReceipt(receipt,p),true)
    assert.equal(ledger.verifyStepReceipt({...receipt,evidenceDigest:hex(32)},p),false)
    // Deliberately lose the intake reconciliation after receipt publication.
    assert.equal(intake.get(p.operationId).phase,'ACCEPTED')
    store.close();store=null
    ledger.close();ledger=null
    intake.close();intake=null
    // Delete only the test-owned source. The child receives public plan/issuer
    // metadata, not Owner DB, service, credentials, seed, or vault.
    rmSync(ownerDir,{recursive:true})
    const child=await execFileSync(process.execPath,['--input-type=module','-e',`
      import {ProtectedAcceptanceLedger} from ${JSON.stringify(new URL('./r4-protected-acceptance.mjs',import.meta.url).href)}
      import {RecoveryOperationIntake} from ${JSON.stringify(new URL('../scripts/recovery/r4_operation_intake.mjs',import.meta.url).href)}
      const [directory,raw]=process.argv.slice(1)
      const opts=JSON.parse(raw),id=opts.preparedPlan.operationId
      const provider=new ProtectedAcceptanceLedger(directory,opts)
      const intake=new RecoveryOperationIntake(directory)
      await intake.reconcileAccepted(id,provider,opts.preparedPlan.expiresAtMs+1)
      const result=await intake.reconcileStep({id,expectedPhase:'ACCEPTED',nextPhase:'COLD_BARRIER_INTENT',
        provider,nowMs:opts.preparedPlan.expiresAtMs+1})
      console.log(JSON.stringify({pid:process.pid,phase:result.phase,acceptance:result.acceptance}))
      intake.close();provider.close()
    `,journalDir,JSON.stringify(opts)],{encoding:'utf8',env:{PATH:process.env.PATH,TMPDIR:process.env.TMPDIR??'/tmp'}})
    const result=JSON.parse(child)
    assert.notEqual(result.pid,process.pid)
    assert.equal(result.phase,'COLD_BARRIER_INTENT')
    assert.deepEqual(result.acceptance,accepted)
    ledger=new ProtectedAcceptanceLedger(journalDir,opts)
    await assert.rejects(ledger.authorize(args),/READ_ONLY/)
    await assert.rejects(ledger.recordObservedStep({expectedPhase:'COLD_BARRIER_INTENT',
      nextPhase:'COLD_BARRIER_HELD',observe:async()=>({})}),/CUSTODIAN_REQUIRED/)
    assert.throws(()=>ledger.readAccepted(hex(16)),/OPERATION_MISMATCH/)
    ledger.close();ledger=null
    // Verify that a modified stored receipt cannot be reconciled.
    const db=new DatabaseSync(join(journalDir,'operation-intake.sqlite'))
    db.prepare('UPDATE protected_step_receipts SET receipt_json=? WHERE operation_id=?').run(JSON.stringify({...receipt,evidenceDigest:hex(32)}),p.operationId)
    ledger=new ProtectedAcceptanceLedger(journalDir,opts)
    assert.throws(()=>ledger.readStepReceipt(p.operationId,'COLD_BARRIER_INTENT'),/STEP_SIGNATURE_INVALID/)
    ledger.close();ledger=null
    db.prepare('UPDATE protected_acceptances SET receipt_json=? WHERE operation_id=?').run(JSON.stringify({...accepted,acceptanceId:hex(16)}),p.operationId);db.close()
    ledger=new ProtectedAcceptanceLedger(journalDir,opts)
    assert.throws(()=>ledger.readAccepted(p.operationId),/SIGNATURE_INVALID/)
    console.log(JSON.stringify({operationId:p.operationId,childPid:result.pid,distinctProcess:true,
      phase:result.phase,expiredReadback:true,sourceRemoved:true,wrongTargetRejected:true,tamperRejected:true}))
  } finally {intake?.close();ledger?.close();store?.close();rmSync(dir,{recursive:true,force:true})}
})
