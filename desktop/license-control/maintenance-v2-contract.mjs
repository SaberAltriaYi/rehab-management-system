// R4.1 isolated protocol reference. Not wired into live admission, signing,
// recovery, or HTTP. The caller must supply a trusted durable state store
// and authenticated peer receipts; browser payloads are not receipts.
import { createHash, createPublicKey, verify } from 'node:crypto'

export const SCHEMA = 'rehab.maintenance/2'
export const SERVICES = Object.freeze(['owner','core','hep','motion'])
const ZERO = '0'.repeat(64)
const HEX = /^[a-f0-9]{64}$/
const ID = /^[A-Za-z0-9_-]{8,80}$/
const MAX_COMMAND_SECONDS = 120
const FIELDS = ['schema','deployment','operationId','revision','previousDigest','action','issuedAt','expiresAt','evidenceDigest']
const INTENT_FIELDS = ['schema','deployment','operationId','revision','previousDigest','action','evidenceDigest']
const TRANSITIONS = Object.freeze({
  INITIALIZE_RECOVERY: [null, 'RECOVERY'],
  ENTER_DRAINING: ['NORMAL','DRAINING'],
  CONFIRM_FROZEN: ['DRAINING','FROZEN'],
  START_RECOVERY: ['FROZEN','RECOVERY'],
  PREPARE_NORMAL: ['RECOVERY','RECOVERY'],
  COMMIT_NORMAL: ['RECOVERY','NORMAL']
})
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const integer = n => Number.isSafeInteger(n) && n >= 0
function deny(code) { const e = new Error(code); e.code=code; throw e }
function parseCommand(body, signature, publicKey, deployment) {
  if (!Buffer.isBuffer(body) || body.length < 100 || body.length > 8192 ||
      !Buffer.isBuffer(signature) || signature.length !== 64) deny('INVALID_ENVELOPE')
  const key = createPublicKey(publicKey)
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null,body,key,signature)) deny('INVALID_SIGNATURE')
  let command
  try { command = JSON.parse(body.toString('utf8')) } catch { deny('INVALID_COMMAND') }
  if (!command || Array.isArray(command) || Object.keys(command).length !== FIELDS.length ||
      !FIELDS.every(k => Object.hasOwn(command,k)) ||
      command.schema !== SCHEMA || command.deployment !== deployment || typeof deployment !== 'string' || !ID.test(deployment) ||
      typeof command.operationId !== 'string' || !ID.test(command.operationId) || !integer(command.revision) || command.revision === 0 ||
      typeof command.previousDigest !== 'string' || !HEX.test(command.previousDigest) ||
      typeof command.evidenceDigest !== 'string' || !HEX.test(command.evidenceDigest) ||
      !Object.hasOwn(TRANSITIONS,command.action) || !integer(command.issuedAt) ||
      !integer(command.expiresAt) || command.expiresAt <= command.issuedAt ||
      command.expiresAt-command.issuedAt > MAX_COMMAND_SECONDS) deny('INVALID_COMMAND')
  // Reject duplicate keys and noncanonical encodings across receivers.
  if (!Buffer.from(JSON.stringify(Object.fromEntries(FIELDS.map(k=>[k,command[k]]))),'utf8').equals(body)) deny('NON_CANONICAL_COMMAND')
  // A fresh authorization of the exact same intent has the same state
  // digest. This allows a lagging peer to finish an expired partial
  // transition without changing the revision already accepted by peers.
  // The signature still covers the full command including its deadline.
  return { command, digest:digest(Buffer.from(JSON.stringify(
    Object.fromEntries(INTENT_FIELDS.map(k=>[k,command[k]]))),'utf8')) }
}

// Only called with service-authenticated readbacks from an independent
// coordinator. A missing, duplicate or mismatched peer blocks completion.
export function receiptEvidence(receipts, expected, requireIdle=false) {
  if (!Array.isArray(receipts) || receipts.length !== SERVICES.length) deny('PEER_RECEIPTS_INCOMPLETE')
  if (receipts.some(r=>!r || typeof r !== 'object')) deny('PEER_RECEIPTS_INCONSISTENT')
  const sorted = receipts.slice().sort((a,b)=>SERVICES.indexOf(a.service)-SERVICES.indexOf(b.service))
  const seen = new Set()
  const rows = sorted.map(r => {
    if (!SERVICES.includes(r.service) || seen.has(r.service) || r.schema !== SCHEMA ||
        r.deployment !== expected.deployment || r.revision !== expected.revision ||
        r.digest !== expected.digest || r.mode !== expected.mode ||
        r.operationId !== expected.operationId || !integer(r.activeMutations) || !integer(r.activeJobs) ||
        !integer(r.activeDeliveries) || (requireIdle && (r.activeMutations+r.activeJobs+r.activeDeliveries !== 0))) {
      deny('PEER_RECEIPTS_INCONSISTENT')
    }
    seen.add(r.service)
    return [r.service,r.schema,r.deployment,r.revision,r.digest,r.mode,r.operationId,
      r.activeMutations,r.activeJobs,r.activeDeliveries]
  })
  return digest(Buffer.from(JSON.stringify(rows),'utf8'))
}

// The local checkpoint is an already accepted signed command, not a
// renewable access token. The independently trusted floor is mandatory.
// A rollback or damaged checkpoint is never interpreted as a fresh install.
export function readCheckpoint({checkpoint, floor, publicKey, deployment}) {
  if (!checkpoint || !floor || !integer(floor.revision) || floor.revision < 1 || !HEX.test(floor.digest)) {
    deny('TRUSTED_STATE_MISSING')
  }
  const {command,digest:hash} = parseCommand(checkpoint.body,checkpoint.signature,publicKey,deployment)
  const mode = TRANSITIONS[command.action][1]
  if (floor.revision !== command.revision || floor.digest !== hash ||
      !integer(checkpoint.acceptedAt) || checkpoint.acceptedAt < command.issuedAt ||
      checkpoint.acceptedAt >= command.expiresAt) deny('TRUSTED_STATE_INCONSISTENT')
  return Object.freeze({schema:SCHEMA,deployment,revision:command.revision,digest:hash,previousDigest:command.previousDigest,
    mode,operationId:command.operationId,action:command.action,acceptedAt:checkpoint.acceptedAt})
}

export function inspectCheckpoint(args) {
  try { return { ...readCheckpoint(args), trusted:true } }
  catch (error) { return {schema:SCHEMA,mode:'FROZEN',trusted:false,reason:error.code || 'TRUSTED_STATE_INVALID'} }
}

// Reference decision only; production requires an authenticated common
// admission barrier rather than four independent booleans.
export function unanimousNormal(state, peerReceipts) {
  if (!state || state.mode !== 'NORMAL' || state.trusted !== true) return false
  try { receiptEvidence(peerReceipts,state,false); return true }
  catch { return false }
}

// No I/O or signing. The resulting checkpoint and floor must be committed
// by the real protected store before sending a receipt. A separate trusted
// installation/recovery procedure must authorize initialization; absence
// of files is never sufficient.
export function acceptCommand({body,signature,publicKey,deployment,now,checkpoint,floor,
  initializationAuthorized=false,peerReceipts=[]}) {
  const {command,digest:hash} = parseCommand(body,signature,publicKey,deployment)
  let prior=null
  if (checkpoint || floor) prior=readCheckpoint({checkpoint,floor,publicKey,deployment})
  if (prior && command.revision === prior.revision && hash === prior.digest) {
    return {checkpoint,floor,state:prior,replayed:true}
  }
  if (!integer(now) || now < command.issuedAt || now >= command.expiresAt) deny('COMMAND_EXPIRED_OR_FUTURE')
  if (!prior) {
    if (!initializationAuthorized || command.action !== 'INITIALIZE_RECOVERY' ||
        command.revision !== 1 || command.previousDigest !== ZERO) deny('INITIALIZATION_REQUIRED')
  } else {
    if (command.revision !== prior.revision+1 || command.previousDigest !== prior.digest) deny('STALE_OR_CONFLICTING_COMMAND')
    if (TRANSITIONS[command.action][0] !== prior.mode) deny('INVALID_TRANSITION')
    if (['CONFIRM_FROZEN','PREPARE_NORMAL'].includes(command.action) &&
        prior.operationId !== command.operationId) deny('OPERATION_MISMATCH')
    if (command.action === 'PREPARE_NORMAL' && prior.action === 'PREPARE_NORMAL') deny('NORMAL_ALREADY_PREPARED')
    if (command.action === 'COMMIT_NORMAL' &&
        (prior.action !== 'PREPARE_NORMAL' || prior.operationId !== command.operationId)) deny('NORMAL_NOT_PREPARED')
  }
  if (['CONFIRM_FROZEN','PREPARE_NORMAL','COMMIT_NORMAL'].includes(command.action)) {
    if (!prior || command.evidenceDigest !== receiptEvidence(peerReceipts,prior,true)) deny('PEER_EVIDENCE_MISMATCH')
  } else if (command.evidenceDigest !== ZERO) deny('UNEXPECTED_EVIDENCE')
  const nextCheckpoint={body:Buffer.from(body),signature:Buffer.from(signature),acceptedAt:now}
  const nextFloor={revision:command.revision,digest:hash}
  return {checkpoint:nextCheckpoint,floor:nextFloor,
    state:readCheckpoint({checkpoint:nextCheckpoint,floor:nextFloor,publicKey,deployment}),replayed:false}
}
