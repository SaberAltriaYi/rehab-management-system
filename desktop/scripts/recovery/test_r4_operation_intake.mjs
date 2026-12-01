// Only the new local journal protocol is tested. This fake authority is
// deliberately NOT a production provider or an authorization mechanism.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {RecoveryOperationIntake} from './r4_operation_intake.mjs'
import {backupPlanDigest} from '../../license-control/r4-backup-approval.mjs'

const hex=n=>randomBytes(n).toString('hex')
const now=Date.now()
const plan=action=>({operationId:hex(16),action,deployment:'R8_R4_CLEAN_20261127',
  sourceDigest:hex(32),targetDigest:hex(32),capacityDigest:hex(32),
  recoveryProviderDigest:hex(32),expiresAtMs:now+10000})
function fixture(p,acceptedAtMs=now+10){
  const receipt={schema:'rehab.r4.protected-acceptance/1',operationId:p.operationId,
    planDigest:backupPlanDigest(p),providerDigest:p.recoveryProviderDigest,
    acceptanceId:hex(16),acceptedAtMs}
  const s={operationId:p.operationId,planDigest:receipt.planDigest,
    acceptanceId:receipt.acceptanceId,evidenceDigest:hex(32)}
  // Unit test authority, never bound to a runtime path or real identity.
  const provider={readAccepted:async()=>receipt,verifyAccepted:async r=>r.acceptanceId===receipt.acceptanceId,
    readStepReceipt:async()=>s,verifyStepReceipt:async r=>r===s,
    readAbortReceipt:async()=>s,verifyAbortReceipt:async r=>r===s}
  return {receipt,s,provider}
}

test('durable one-operation intake, exact acceptance, duplicate and interrupted receipt reconciliation',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'rehab-intake-qa-')))
  let j=new RecoveryOperationIntake(dir)
  try{
    const p=plan('BACKUP_ONLY'), {receipt,s,provider}=fixture(p)
    assert.equal(j.prepare(p,now).phase,'PREPARED')
    assert.equal(j.prepare(p,now+20000).phase,'PREPARED')
    assert.throws(()=>j.prepare({...p,targetDigest:hex(32)},now),/OPERATION_CONFLICT/)
    assert.throws(()=>j.prepare(plan('RESTORE_INDEPENDENT'),now),/ALREADY_ACTIVE/)
    await assert.rejects(j.reconcileAccepted(p.operationId,null,now+20),/PROVIDER_UNAVAILABLE/)
    await assert.rejects(j.reconcileAccepted(p.operationId,{...provider,readAccepted:async()=>null},now+20),/NO_ACCEPTANCE/)
    await assert.rejects(j.reconcileAccepted(p.operationId,{...provider,readAccepted:async()=>({executable:false})},now+20),/SCOPE_MISMATCH/)
    await assert.rejects(j.reconcileAccepted(p.operationId,{...provider,readAccepted:async()=>({...receipt,planDigest:hex(32)})},now+20),/SCOPE_MISMATCH/)
    await assert.rejects(j.reconcileAccepted(p.operationId,{...provider,verifyAccepted:async()=>false},now+20),/AUTHENTICATION_FAILED/)
    // Simulate receipt lost after the independent authority's commit.
    j.close();j=new RecoveryOperationIntake(dir)
    const [a,b]=await Promise.all([j.reconcileAccepted(p.operationId,provider,now+20000),
      j.reconcileAccepted(p.operationId,provider,now+20000)])
    assert.deepEqual(a,b);assert.equal(a.phase,'ACCEPTED')
    assert.equal(j.prepare(p,now+20000).acceptance.acceptanceId,receipt.acceptanceId)
    await assert.rejects(j.reconcileAccepted(p.operationId,{...provider,
      readAccepted:async()=>({...receipt,acceptanceId:hex(16)}),verifyAccepted:async()=>true},now+20001),/ACCEPTANCE_CHANGED/)
    await assert.rejects(j.reconcileStep({id:p.operationId,expectedPhase:'ACCEPTED',
      nextPhase:'COLD_BARRIER_INTENT',provider:null,nowMs:now+20001}),/PROVIDER_UNAVAILABLE/)
    Object.assign(s,{expectedPhase:'ACCEPTED',nextPhase:'ARCHIVE_VERIFIED'})
    await assert.rejects(j.reconcileStep({id:p.operationId,...s,provider,nowMs:now+20001}),/STEP_OUT_OF_ORDER/)
    Object.assign(s,{expectedPhase:'ACCEPTED',nextPhase:'COLD_BARRIER_INTENT'})
    const step={id:p.operationId,expectedPhase:s.expectedPhase,nextPhase:s.nextPhase,provider,nowMs:now+20002}
    assert.equal((await j.reconcileStep(step)).phase,'COLD_BARRIER_INTENT')
    j.close();j=new RecoveryOperationIntake(dir)
    assert.equal((await j.reconcileStep(step)).phase,'COLD_BARRIER_INTENT')
    await assert.rejects(j.reconcileAbort(p.operationId,{...provider,verifyAbortReceipt:async()=>false},now+20003),/ABORT_NOT_VERIFIED/)
    assert.equal((await j.reconcileAbort(p.operationId,provider,now+20003)).phase,'ABORTED_ORIGINAL_RESTORED')
    assert.equal(statSync(join(dir,'operation-intake.sqlite')).mode&0o077,0)
    assert.equal(j.prepare(p,now+20004).phase,'ABORTED_ORIGINAL_RESTORED')
  }finally{j.close();rmSync(dir,{recursive:true,force:true})}
})

test('restore has separate step order; an expired prepared plan needs authoritative cancellation',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'rehab-intake-qa-')))
  const j=new RecoveryOperationIntake(dir)
  try{
    const cancelled=plan('BACKUP_ONLY'),p=plan('RESTORE_INDEPENDENT')
    j.prepare(cancelled,now)
    assert.throws(()=>j.prepare(p,now+20),/ALREADY_ACTIVE/)
    const c={operationId:cancelled.operationId,planDigest:backupPlanDigest(cancelled),evidenceDigest:hex(32)}
    const provider={readCancellation:async()=>c,verifyCancellation:async()=>false}
    await assert.rejects(j.reconcileCancellation(cancelled.operationId,provider,now+21),/CANCELLATION_NOT_VERIFIED/)
    assert.equal((await j.reconcileCancellation(cancelled.operationId,{...provider,verifyCancellation:async()=>true},now+22)).phase,'PREPARED_CANCELLED')
    j.prepare(p,now+23)
    const f=fixture(p,now+24)
    await j.reconcileAccepted(p.operationId,f.provider,now+24)
    Object.assign(f.s,{expectedPhase:'ACCEPTED',nextPhase:'COLD_BARRIER_INTENT'})
    await assert.rejects(j.reconcileStep({id:p.operationId,...f.s,provider:f.provider,nowMs:now+25}),/STEP_OUT_OF_ORDER/)
    let phase='ACCEPTED',at=now+26
    for(const next of ['TARGET_RESERVE_INTENT','TARGET_RESERVED','RESTORE_INTENT','RESTORE_VERIFIED',
      'APPLICATION_START_INTENT','APPLICATION_READBACK','SUCCEEDED']){
      Object.assign(f.s,{expectedPhase:phase,nextPhase:next,evidenceDigest:hex(32)})
      assert.equal((await j.reconcileStep({id:p.operationId,...f.s,provider:f.provider,nowMs:at++})).phase,next)
      phase=next
    }
    assert.equal(j.get(p.operationId).phase,'SUCCEEDED')
  }finally{j.close();rmSync(dir,{recursive:true,force:true})}
})
