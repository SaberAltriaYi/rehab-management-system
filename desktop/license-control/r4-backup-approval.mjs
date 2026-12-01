// Purpose-bound backup/independent-restore approval evidence.
// Uses the existing Owner strong-auth and signed audit checkpoint; does not
// accept paths, passwords, keys, session tokens in receipts, or grant an
// executor authority to stop services. A trusted local operation provider
// must pin a prepared plan and separately enforce its one-time consumption.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { LicensingServiceError } from './service.mjs'

const HEX=/^[a-f0-9]{64}$/
const ID=/^[a-f0-9]{32}$/
const DEPLOYMENT='R8_R4_CLEAN_20261127'
const ACTIONS=new Set(['BACKUP_ONLY','RESTORE_INDEPENDENT'])
const LIMIT_MS=120000
const EVENT='R4_BACKUP_OPERATION_APPROVED'
const fail=code=>{throw new LicensingServiceError(code)}
const assert=(ok,code)=>{if(!ok)fail(code)}
const hash=value=>createHash('sha256').update(value).digest('hex')

export function canonicalBackupPlan(plan){
  assert(plan&&Object.getPrototypeOf(plan)===Object.prototype,'INVALID_BACKUP_PLAN')
  const keys=['operationId','action','deployment','sourceDigest','targetDigest',
    'capacityDigest','recoveryProviderDigest','expiresAtMs']
  assert(Object.keys(plan).length===keys.length&&keys.every(k=>Object.hasOwn(plan,k)),
    'INVALID_BACKUP_PLAN')
  assert(ID.test(plan.operationId)&&ACTIONS.has(plan.action)&&plan.deployment===DEPLOYMENT&&
    ['sourceDigest','targetDigest','capacityDigest','recoveryProviderDigest'].every(k=>HEX.test(plan[k]))&&
    plan.sourceDigest!==plan.targetDigest&&Number.isSafeInteger(plan.expiresAtMs),'INVALID_BACKUP_PLAN')
  return Object.fromEntries(keys.map(k=>[k,plan[k]]))
}

export function backupPlanDigest(plan){
  return hash(JSON.stringify(canonicalBackupPlan(plan)))
}

export function recordBackupApproval({service,token,preparedPlan,operationId,planDigest,confirmation,nowMs}){
  // preparedPlan comes only from the installed local provider, never the
  // request body. The default HTTP server has no such provider.
  const actor=service.requireStrongOwner(token,nowMs)
  const plan=canonicalBackupPlan(preparedPlan)
  const digest=backupPlanDigest(plan)
  assert(operationId===plan.operationId&&digest===planDigest&&confirmation===plan.action,
    'BACKUP_PLAN_CONFIRMATION_MISMATCH')
  assert(plan.expiresAtMs>nowMs&&plan.expiresAtMs-nowMs<=LIMIT_MS,'BACKUP_PLAN_EXPIRED')
  const event=service.store.transaction(()=>{
    assert(!service.db.prepare('SELECT 1 FROM audit_events WHERE action=? AND subject=?')
      .get(EVENT,operationId),'BACKUP_OPERATION_ALREADY_APPROVED')
    const chainHash=service.store.audit({actor,action:EVENT,subject:operationId,
      details:{planDigest:digest,action:plan.action,deployment:plan.deployment,
        scope:'approval-evidence-only'},nowMs})
    const row=service.db.prepare('SELECT seq,event_uuid,actor,action,subject,details_json,occurred_at,prev_hash,chain_hash FROM audit_events WHERE chain_hash=?').get(chainHash)
    return {sequence:row.seq,record:{eventId:row.event_uuid,actor:row.actor,action:row.action,
      subject:row.subject,details:JSON.parse(row.details_json),nowMs:row.occurred_at},
      prevHash:row.prev_hash,chainHash:row.chain_hash}
  })
  // Reuse the existing signed checkpoint path, with no new key or secret
  // export. A concurrent audit writer cannot turn another event into proof.
  const checkpoint=service.signedAuditCheckpoint({token,nowMs})
  assert(checkpoint.headHash===event.chainHash&&checkpoint.sequence===event.sequence,
    'BACKUP_APPROVAL_CHECKPOINT_RACE')
  return {schema:'rehab.r4.backup-approval/1',plan,event,checkpoint:checkpoint.checkpoint,
    executable:false}
}

export function verifyBackupApproval({receipt,expectedPlan,trustedIssuerKeys,nowMs}){
  const plan=canonicalBackupPlan(expectedPlan)
  assert(receipt?.schema==='rehab.r4.backup-approval/1'&&receipt.executable===false&&
    backupPlanDigest(receipt.plan)===backupPlanDigest(plan),'BACKUP_RECEIPT_SCOPE_MISMATCH')
  const e=receipt.event,record=e?.record
  assert(record?.action===EVENT&&record.subject===plan.operationId&&
    record.details?.planDigest===backupPlanDigest(plan)&&record.details.action===plan.action&&
    record.details.deployment===plan.deployment&&record.details.scope==='approval-evidence-only'&&
    HEX.test(e.prevHash)&&HEX.test(e.chainHash)&&hash(e.prevHash+JSON.stringify(record))===e.chainHash&&
    Number.isSafeInteger(e.sequence)&&e.sequence>0&&Number.isSafeInteger(record.nowMs),
    'BACKUP_RECEIPT_EVENT_MISMATCH')
  assert(record.nowMs<=nowMs&&nowMs<plan.expiresAtMs&&plan.expiresAtMs-record.nowMs<=LIMIT_MS,
    'BACKUP_RECEIPT_EXPIRED')
  const parts=typeof receipt.checkpoint==='string'?receipt.checkpoint.split('.'):[]
  assert(parts.length===4&&parts[0]==='RHA1'&&parts.every(p=>p.length<=4096),
    'BACKUP_RECEIPT_SIGNATURE_FORMAT')
  const issuer=trustedIssuerKeys.find(k=>k.kid===parts[1])
  assert(issuer&&typeof issuer.publicKeyPem==='string','BACKUP_RECEIPT_UNTRUSTED_ISSUER')
  let body,key
  try{body=JSON.parse(Buffer.from(parts[2],'base64url').toString('utf8'))
    key=createPublicKey(issuer.publicKeyPem)}catch{fail('BACKUP_RECEIPT_SIGNATURE_FORMAT')}
  assert(key.asymmetricKeyType==='ed25519'&&verify(null,Buffer.from(parts.slice(0,3).join('.'),'ascii'),
    key,Buffer.from(parts[3],'base64url')),'BACKUP_RECEIPT_BAD_SIGNATURE')
  assert(body.protocol==='RHA1'&&body.sequence===e.sequence&&body.headHash===e.chainHash&&
    Date.parse(body.witnessedAt)===record.nowMs,'BACKUP_RECEIPT_CHECKPOINT_MISMATCH')
  // This is evidence of an Owner-approved plan, not an execution grant.
  // It cannot authorize a restart, backup, restore, license, or new writes.
  return {approvalVerified:true,operationId:plan.operationId,planDigest:backupPlanDigest(plan),executable:false}
}
