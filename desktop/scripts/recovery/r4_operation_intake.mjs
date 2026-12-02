// Durable local intake for a *separately authenticated* protected provider.
// This module has no CLI, routes, shell, Keychain or Docker access. Its
// provider must be linked by the admitted local component, not chosen by
// an operator-supplied path. An Owner audit approval is not an acceptance.
import { DatabaseSync } from 'node:sqlite'
import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalBackupPlan, backupPlanDigest } from '../../license-control/r4-backup-approval.mjs'

const HEX=/^[a-f0-9]{64}$/
const ID=/^[a-f0-9]{32}$/
const TERMINAL=new Set(['SUCCEEDED','ABORTED_ORIGINAL_RESTORED','PREPARED_CANCELLED'])
const NEXT={
  BACKUP_ONLY:['ACCEPTED','COLD_BARRIER_INTENT','COLD_BARRIER_HELD','ARCHIVE_INTENT',
    'ARCHIVE_VERIFIED','SOURCE_RESUME_INTENT','SOURCE_RESUMED','SUCCEEDED'],
  RESTORE_INDEPENDENT:['ACCEPTED','TARGET_RESERVE_INTENT','TARGET_RESERVED','RESTORE_INTENT',
    'RESTORE_VERIFIED','APPLICATION_START_INTENT','APPLICATION_READBACK','SUCCEEDED']
}
export function recoveryTransitionAllowed(action,previous,next){
  const seq=NEXT[action],i=seq?.indexOf(previous)??-1
  return i>=0&&i+1<seq.length&&seq[i+1]===next
}
const fail=code=>{throw Error(code)}
function check(ok,code){if(!ok)fail(code)}
function privatePath(path,directory){
  const s=lstatSync(path)
  check(realpathSync(path)===path&&!s.isSymbolicLink()&&s.uid===process.getuid()&&
    (s.mode&0o077)===0&&(directory?s.isDirectory():s.isFile()),'RECOVERY_JOURNAL_NOT_PRIVATE')
}
function acceptanceOf(value,plan){
  // This strict shape is metadata only. Authentication and durable
  // one-time consumption belong to the provider, never to this parser.
  const fields=['schema','operationId','planDigest','providerDigest','acceptanceId','acceptedAtMs']
  check(value&&Object.keys(value).length===fields.length&&fields.every(k=>Object.hasOwn(value,k))&&
    value.schema==='rehab.r4.protected-acceptance/1'&&value.operationId===plan.operationId&&
    value.planDigest===backupPlanDigest(plan)&&value.providerDigest===plan.recoveryProviderDigest&&
    ID.test(value.acceptanceId)&&Number.isSafeInteger(value.acceptedAtMs)&&
    value.acceptedAtMs>=0&&value.acceptedAtMs<plan.expiresAtMs,'RECOVERY_ACCEPTANCE_SCOPE_MISMATCH')
  return Object.fromEntries(fields.map(k=>[k,value[k]]))
}

export class RecoveryOperationIntake {
  constructor(directory){
    privatePath(directory,true)
    const file=join(directory,'operation-intake.sqlite')
    try{closeSync(openSync(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600))}
    catch(e){if(e.code!=='EEXIST')throw e}
    privatePath(file,false)
    this.db=new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS operations(
        operation_id TEXT PRIMARY KEY, plan_json TEXT NOT NULL, plan_digest TEXT NOT NULL,
        phase TEXT NOT NULL, acceptance_json TEXT, acceptance_id TEXT UNIQUE,
        evidence_digest TEXT, updated_at_ms INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operation_steps(
        operation_id TEXT NOT NULL, phase TEXT NOT NULL, evidence_digest TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL, PRIMARY KEY(operation_id,phase)
      ) STRICT;`)
  }
  close(){this.db.close()}
  tx(f){
    this.db.exec('BEGIN IMMEDIATE')
    try{const r=f();this.db.exec('COMMIT');return r}
    catch(e){this.db.exec('ROLLBACK');throw e}
  }
  get(id){
    check(ID.test(id),'RECOVERY_OPERATION_ID')
    const r=this.db.prepare('SELECT * FROM operations WHERE operation_id=?').get(id)
    if(!r)return null
    const plan=canonicalBackupPlan(JSON.parse(r.plan_json))
    check(backupPlanDigest(plan)===r.plan_digest,'RECOVERY_JOURNAL_PLAN_MISMATCH')
    check(r.phase==='PREPARED'||TERMINAL.has(r.phase)||NEXT[plan.action].includes(r.phase),
      'RECOVERY_JOURNAL_PHASE_INVALID')
    const acceptance=r.acceptance_json?acceptanceOf(JSON.parse(r.acceptance_json),plan):null
    check((r.phase==='PREPARED'||r.phase==='PREPARED_CANCELLED')===!acceptance&&
      r.acceptance_id===(acceptance?.acceptanceId??null),
      'RECOVERY_JOURNAL_ACCEPTANCE_MISMATCH')
    return {plan,planDigest:r.plan_digest,phase:r.phase,acceptance,evidenceDigest:r.evidence_digest,
      updatedAtMs:r.updated_at_ms}
  }
  prepare(plan,nowMs){
    plan=canonicalBackupPlan(plan)
    check(Number.isSafeInteger(nowMs)&&nowMs>=0,'RECOVERY_INVALID_CLOCK')
    return this.tx(()=>{
      const existing=this.get(plan.operationId)
      if(existing){
        check(existing.planDigest===backupPlanDigest(plan),'RECOVERY_OPERATION_CONFLICT')
        return existing
      }
      check(plan.expiresAtMs>nowMs&&plan.expiresAtMs-nowMs<=120000,'RECOVERY_PLAN_EXPIRED')
      const active=this.db.prepare("SELECT 1 FROM operations WHERE phase NOT IN ('SUCCEEDED','ABORTED_ORIGINAL_RESTORED','PREPARED_CANCELLED') LIMIT 1").get()
      check(!active,'RECOVERY_OPERATION_ALREADY_ACTIVE')
      this.db.prepare('INSERT INTO operations VALUES(?,?,?,?,?,?,?,?)').run(plan.operationId,
        JSON.stringify(plan),backupPlanDigest(plan),'PREPARED',null,null,null,nowMs)
      return this.get(plan.operationId)
    })
  }
  // Recover a previously accepted intent from the authoritative provider.
  // There is deliberately NO "accept this JSON" API. The provider performs
  // its own trusted authorization and atomic consumption, even when Owner
  // is offline. This method only reads back and verifies that acceptance.
  async reconcileAccepted(id,provider,nowMs){
    const before=this.get(id)
    check(before,'RECOVERY_OPERATION_NOT_PREPARED')
    check(provider&&typeof provider.readAccepted==='function'&&
      typeof provider.verifyAccepted==='function','PROTECTED_PROVIDER_UNAVAILABLE')
    check(Number.isSafeInteger(nowMs)&&nowMs>=0,'RECOVERY_INVALID_CLOCK')
    const raw=await provider.readAccepted(id)
    check(raw,'RECOVERY_PROVIDER_HAS_NO_ACCEPTANCE')
    const acceptance=acceptanceOf(raw,before.plan)
    check(acceptance.acceptedAtMs<=nowMs,'RECOVERY_ACCEPTANCE_FROM_FUTURE')
    if(before.phase==='PREPARED')check(acceptance.acceptedAtMs>=before.updatedAtMs,
      'RECOVERY_ACCEPTANCE_PREDATES_PREPARATION')
    check(await provider.verifyAccepted(acceptance,before.plan)===true,'RECOVERY_PROVIDER_AUTHENTICATION_FAILED')
    return this.tx(()=>{
      const current=this.get(id)
      check(current&&current.planDigest===before.planDigest,'RECOVERY_OPERATION_CHANGED')
      if(current.acceptance){
        check(JSON.stringify(current.acceptance)===JSON.stringify(acceptance),'RECOVERY_ACCEPTANCE_CHANGED')
        return current
      }
      check(current.phase==='PREPARED'&&nowMs>=current.updatedAtMs,'RECOVERY_PHASE_CONFLICT')
      this.db.prepare('UPDATE operations SET phase=?,acceptance_json=?,acceptance_id=?,updated_at_ms=? WHERE operation_id=?')
        .run('ACCEPTED',JSON.stringify(acceptance),acceptance.acceptanceId,nowMs,id)
      return this.get(id)
    })
  }
  // No caller-supplied completion booleans or bare evidence digest may
  // advance the journal. The real provider records intent BEFORE mutation
  // and authenticates its actual receipt; this journal reconciles it.
  async reconcileStep({id,expectedPhase,nextPhase,provider,nowMs}){
    const before=this.get(id)
    check(before?.acceptance,'RECOVERY_NOT_ACCEPTED')
    check(provider&&typeof provider.readStepReceipt==='function'&&
      typeof provider.verifyStepReceipt==='function','PROTECTED_PROVIDER_UNAVAILABLE')
    const s=await provider.readStepReceipt(id,nextPhase)
    check(s?.operationId===id&&s.planDigest===before.planDigest&&
      s.acceptanceId===before.acceptance.acceptanceId&&s.expectedPhase===expectedPhase&&
      s.nextPhase===nextPhase&&HEX.test(s.evidenceDigest)&&
      await provider.verifyStepReceipt(s,before.plan)===true,'RECOVERY_STEP_RECEIPT_INVALID')
    const evidenceDigest=s.evidenceDigest
    check(Number.isSafeInteger(nowMs)&&nowMs>=0,'RECOVERY_INVALID_CLOCK')
    return this.tx(()=>{
      const r=this.get(id)
      check(r?.acceptance,'RECOVERY_NOT_ACCEPTED')
      check(recoveryTransitionAllowed(r.plan.action,expectedPhase,nextPhase),'RECOVERY_STEP_OUT_OF_ORDER')
      if(r.phase===nextPhase){
        check(r.evidenceDigest===evidenceDigest,'RECOVERY_STEP_CONFLICT')
        return r
      }
      check(r.phase===expectedPhase&&!TERMINAL.has(r.phase)&&nowMs>=r.updatedAtMs,'RECOVERY_PHASE_CONFLICT')
      this.db.prepare('INSERT INTO operation_steps VALUES(?,?,?,?)').run(id,nextPhase,evidenceDigest,nowMs)
      this.db.prepare('UPDATE operations SET phase=?,evidence_digest=?,updated_at_ms=? WHERE operation_id=?')
        .run(nextPhase,evidenceDigest,nowMs,id)
      return this.get(id)
    })
  }
  // Only an independently verified source-resumption/target-cleanup
  // receipt may close a failed operation. No retry may widen its plan.
  async reconcileAbort(id,provider,nowMs){
    const r=this.get(id)
    check(r?.acceptance&&!TERMINAL.has(r.phase),'RECOVERY_NOT_ACTIVE')
    check(provider&&typeof provider.readAbortReceipt==='function'&&
      typeof provider.verifyAbortReceipt==='function','PROTECTED_PROVIDER_UNAVAILABLE')
    const a=await provider.readAbortReceipt(id)
    check(a?.operationId===id&&a.planDigest===r.planDigest&&a.acceptanceId===r.acceptance.acceptanceId&&
      HEX.test(a.evidenceDigest)&&await provider.verifyAbortReceipt(a,r.plan)===true,'RECOVERY_ABORT_NOT_VERIFIED')
    return this.tx(()=>{
      const current=this.get(id)
      check(current.phase===r.phase&&current.updatedAtMs===r.updatedAtMs&&
        Number.isSafeInteger(nowMs)&&nowMs>=current.updatedAtMs,'RECOVERY_PHASE_CONFLICT')
      this.db.prepare('INSERT INTO operation_steps VALUES(?,?,?,?)')
        .run(id,'ABORTED_ORIGINAL_RESTORED',a.evidenceDigest,nowMs)
      this.db.prepare('UPDATE operations SET phase=?,evidence_digest=?,updated_at_ms=? WHERE operation_id=?')
        .run('ABORTED_ORIGINAL_RESTORED',a.evidenceDigest,nowMs,id)
      return this.get(id)
    })
  }
  async reconcileCancellation(id,provider,nowMs){
    const r=this.get(id)
    check(r?.phase==='PREPARED','RECOVERY_NOT_PREPARED')
    check(provider&&typeof provider.readCancellation==='function'&&
      typeof provider.verifyCancellation==='function','PROTECTED_PROVIDER_UNAVAILABLE')
    // Cancellation must come from the authority's irreversible decision
    // NOT to consume this plan, never merely from a local expiry.
    const c=await provider.readCancellation(id)
    check(c?.operationId===id&&c.planDigest===r.planDigest&&HEX.test(c.evidenceDigest)&&
      await provider.verifyCancellation(c,r.plan)===true,'RECOVERY_CANCELLATION_NOT_VERIFIED')
    return this.tx(()=>{
      const current=this.get(id)
      check(current.phase==='PREPARED'&&current.planDigest===r.planDigest&&
        Number.isSafeInteger(nowMs)&&nowMs>=current.updatedAtMs,'RECOVERY_PHASE_CONFLICT')
      this.db.prepare('INSERT INTO operation_steps VALUES(?,?,?,?)')
        .run(id,'PREPARED_CANCELLED',c.evidenceDigest,nowMs)
      this.db.prepare('UPDATE operations SET phase=?,evidence_digest=?,updated_at_ms=? WHERE operation_id=?')
        .run('PREPARED_CANCELLED',c.evidenceDigest,nowMs,id)
      return this.get(id)
    })
  }
}
