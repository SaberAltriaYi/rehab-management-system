// Local custodian-side admission primitive. Not an HTTP route or an installed
// executor. The eventual fixed composition must supply the verified plan pin
// and the original trusted issuer; no operator-selected provider or path.
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalBackupPlan, backupPlanDigest } from './r4-backup-approval.mjs'

const ID = /^[a-f0-9]{32}$/
const SCHEMA = 'rehab.r4.protected-acceptance/1'
const DOMAIN = 'REHAB-R4-PROTECTED-ACCEPTANCE-V1\n'
const FIELDS = ['schema','operationId','planDigest','providerDigest','acceptanceId','acceptedAtMs']
const check = (ok, code) => { if (!ok) throw Error(code) }
const receiptBytes = r => Buffer.from(DOMAIN + JSON.stringify(Object.fromEntries(FIELDS.map(k => [k,r[k]]))))
const cancellationBytes = r => Buffer.from('REHAB-R4-PROTECTED-CANCELLATION-V1\n' + JSON.stringify({
  operationId:r.operationId,planDigest:r.planDigest,evidenceDigest:r.evidenceDigest,cancelledAtMs:r.cancelledAtMs
}))
function privatePath(path, directory) {
  const s = lstatSync(path)
  check(realpathSync(path) === path && !s.isSymbolicLink() && s.uid === process.getuid() &&
    (s.mode & 0o077) === 0 && (directory ? s.isDirectory() : s.isFile()), 'PROTECTED_ACCEPTANCE_PATH')
}
function absent(path) {
  try { lstatSync(path); return false } catch(e) { if(e.code==='ENOENT')return true;throw e }
}
function shape(r, plan) {
  return r && Object.keys(r).length === FIELDS.length && FIELDS.every(k => Object.hasOwn(r,k)) &&
    r.schema === SCHEMA && r.operationId === plan.operationId && r.planDigest === backupPlanDigest(plan) &&
    r.providerDigest === plan.recoveryProviderDigest && ID.test(r.acceptanceId) &&
    Number.isSafeInteger(r.acceptedAtMs) && r.acceptedAtMs >= 0 && r.acceptedAtMs < plan.expiresAtMs
}

// Same private deployment intake database, separate from the Owner database.
// Admission and the PREPARED/terminal state share one SQLite write lock.
// No password, MFA seed, token, private key or recovery passphrase is stored.
export class ProtectedAcceptanceLedger {
  #db
  #issuer
  #plan
  #readOnly
  constructor(directory, { preparedPlan, trustedIssuer, readOnly = true }) {
    this.#plan = canonicalBackupPlan(preparedPlan)
    check(typeof trustedIssuer?.kid === 'string' && typeof trustedIssuer.publicKeyPem === 'string',
      'PROTECTED_ACCEPTANCE_ISSUER_REQUIRED')
    const publicKey = createPublicKey(trustedIssuer.publicKeyPem)
    check(publicKey.asymmetricKeyType === 'ed25519', 'PROTECTED_ACCEPTANCE_ISSUER_INVALID')
    this.#issuer = { kid: trustedIssuer.kid, publicKey }
    this.#readOnly = readOnly
    privatePath(directory, true)
    // The earlier development-only singleton is not silently migrated or
    // ignored. Preserve it for review rather than admitting a second job.
    check(absent(join(directory,'protected-acceptance.sqlite')),
      'PROTECTED_ACCEPTANCE_LEGACY_REVIEW_REQUIRED')
    const file = join(directory, 'operation-intake.sqlite')
    privatePath(file, false)
    this.#db = new DatabaseSync(file, {readOnly})
    if (!readOnly) this.#db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS protected_acceptances(
        operation_id TEXT PRIMARY KEY, plan_digest TEXT NOT NULL, receipt_json TEXT NOT NULL,
        signer_kid TEXT NOT NULL, signature TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS protected_cancellations(
        operation_id TEXT PRIMARY KEY, plan_digest TEXT NOT NULL, receipt_json TEXT NOT NULL,
        signer_kid TEXT NOT NULL, signature TEXT NOT NULL
      ) STRICT;`)
  }
  close() { this.#db.close() }
  #row() { return this.#db.prepare('SELECT * FROM protected_acceptances WHERE operation_id=?').get(this.#plan.operationId) }
  #checkPrepared(now) {
    // The provider may only consume an already persisted exact intent.
    // The production composition must also prove the fixed source, target,
    // capacity and provider digests before creating that intent.
    const row = this.#db.prepare('SELECT plan_json,plan_digest,phase,updated_at_ms FROM operations WHERE operation_id=?')
      .get(this.#plan.operationId)
    check(row?.phase === 'PREPARED' && row.plan_digest === backupPlanDigest(this.#plan) &&
      backupPlanDigest(JSON.parse(row.plan_json)) === row.plan_digest &&
      row.updated_at_ms <= now, 'PROTECTED_ACCEPTANCE_NOT_PREPARED')
    check(!this.#db.prepare('SELECT 1 FROM protected_cancellations WHERE operation_id=?').get(this.#plan.operationId),
      'PROTECTED_ACCEPTANCE_CANCELLED')
    check(this.#db.prepare("SELECT count(*) AS n FROM operations WHERE phase NOT IN ('SUCCEEDED','ABORTED_ORIGINAL_RESTORED','PREPARED_CANCELLED')").get().n===1,
      'PROTECTED_ACCEPTANCE_ACTIVE_SLOT_INVALID')
  }
  #read() {
    const row = this.#row()
    if (!row) return null
    check(row.operation_id === this.#plan.operationId && row.plan_digest === backupPlanDigest(this.#plan),
      'PROTECTED_ACCEPTANCE_PLAN_CONFLICT')
    const receipt = JSON.parse(row.receipt_json)
    check(!this.#db.prepare('SELECT 1 FROM protected_cancellations WHERE operation_id=?').get(this.#plan.operationId) &&
      shape(receipt,this.#plan) && row.signer_kid === this.#issuer.kid &&
      verify(null,receiptBytes(receipt),this.#issuer.publicKey,Buffer.from(row.signature,'base64url')),
      'PROTECTED_ACCEPTANCE_SIGNATURE_INVALID')
    return receipt
  }
  readAccepted(id) {
    check(id === this.#plan.operationId, 'PROTECTED_ACCEPTANCE_OPERATION_MISMATCH')
    return this.#read()
  }
  verifyAccepted(receipt, plan) {
    if (!shape(receipt, this.#plan) || backupPlanDigest(plan) !== backupPlanDigest(this.#plan)) return false
    const saved = this.#read()
    return !!saved && receiptBytes(saved).equals(receiptBytes(receipt))
  }
  #signer(service,token,now) {
    service.requireStrongOwner(token,now)
    const key = service.db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
    check(key?.kid === this.#issuer.kid &&
      createPublicKey(key.public_pem).equals(this.#issuer.publicKey), 'PROTECTED_ACCEPTANCE_ISSUER_MISMATCH')
    return createPrivateKey(service.vault.decrypt(key.private_encrypted,'issuer-key:'+key.kid))
  }
  readCancellation(id) {
    check(id===this.#plan.operationId,'PROTECTED_ACCEPTANCE_OPERATION_MISMATCH')
    const row=this.#db.prepare('SELECT * FROM protected_cancellations WHERE operation_id=?').get(id)
    if (!row) return null
    const r=JSON.parse(row.receipt_json)
    check(Object.keys(r).length===4 && !this.#row() && r.operationId===id &&
      row.operation_id===id && r.planDigest===backupPlanDigest(this.#plan) &&
      row.plan_digest===r.planDigest && row.signer_kid===this.#issuer.kid &&
      /^[a-f0-9]{64}$/.test(r.evidenceDigest) && Number.isSafeInteger(r.cancelledAtMs) && r.cancelledAtMs>=0 &&
      verify(null,cancellationBytes(r),this.#issuer.publicKey,Buffer.from(row.signature,'base64url')),
      'PROTECTED_CANCELLATION_SIGNATURE_INVALID')
    return r
  }
  verifyCancellation(r,plan) {
    if (!r || backupPlanDigest(plan)!==backupPlanDigest(this.#plan) || r.operationId!==this.#plan.operationId) return false
    const saved=this.readCancellation(r.operationId)
    return !!saved && cancellationBytes(saved).equals(cancellationBytes(r))
  }
  // Explicit authoritative cancellation; expiry alone never releases the
  // deployment slot. The cancellation and acceptance use the same DB lock.
  async cancelPrepared({service,operationId,planDigest,confirmation,username,password,totp}) {
    check(!this.#readOnly,'PROTECTED_ACCEPTANCE_READ_ONLY')
    check(operationId===this.#plan.operationId && planDigest===backupPlanDigest(this.#plan) &&
      confirmation==='CANCEL_PREPARED','PROTECTED_ACCEPTANCE_CONFIRMATION_MISMATCH')
    const saved=this.readCancellation(operationId)
    if(saved)return saved
    check(!this.#row(),'PROTECTED_CANCELLATION_ALREADY_ACCEPTED')
    const before=Date.now()
    this.#checkPrepared(before)
    const {token}=await service.login({username,password,totp,nowMs:before})
    try {
      const now=Date.now()
      const signer=this.#signer(service,token,now)
      const r={operationId,planDigest,evidenceDigest:createHash('sha256').update(
        'PREPARED_CANCELLED:'+operationId+':'+planDigest+':'+now).digest('hex'),cancelledAtMs:now}
      const signature=sign(null,cancellationBytes(r),signer)
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const previous=this.readCancellation(operationId)
        if(!previous){
          check(!this.#row(),'PROTECTED_CANCELLATION_ALREADY_ACCEPTED')
          this.#checkPrepared(now)
          this.#db.prepare('INSERT INTO protected_cancellations VALUES(?,?,?,?,?)')
            .run(operationId,planDigest,JSON.stringify(r),this.#issuer.kid,signature.toString('base64url'))
        }
        this.#db.exec('COMMIT')
        return previous??r
      }catch(e){this.#db.exec('ROLLBACK');throw e}
    }finally{service.logout(token,Date.now())}
  }

  // Only a local custodian already holding the original service/vault may
  // call this. No reusable session token input. Authenticate with the original
  // login implementation (including its rate-limit and TOTP replay checks).
  // The explicit confirmation is the exact displayed plan digest and action.
  // This is a distinct purpose-specific signature, never an audit checkpoint
  // or the old executable:false approval evidence.
  async authorize({ service, operationId, planDigest, confirmation, username, password, totp }) {
    check(!this.#readOnly, 'PROTECTED_ACCEPTANCE_READ_ONLY')
    const plan = this.#plan
    check(operationId === plan.operationId && planDigest === backupPlanDigest(plan) &&
      confirmation === plan.action, 'PROTECTED_ACCEPTANCE_CONFIRMATION_MISMATCH')
    const existing = this.#read()
    if (existing) return existing
    const before = Date.now()
    check(plan.expiresAtMs > before && plan.expiresAtMs-before <= 120000, 'PROTECTED_ACCEPTANCE_EXPIRED')
    this.#checkPrepared(before)
    const { token } = await service.login({username,password,totp,nowMs:before})
    try {
      const now = Date.now()
      check(now >= before && now < plan.expiresAtMs, 'PROTECTED_ACCEPTANCE_EXPIRED')
      const signer = this.#signer(service,token,now)
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const previous = this.#read()
        let receipt=previous
        if (!previous) {
          const acceptedAtMs=Date.now()
          check(acceptedAtMs>=now && acceptedAtMs<plan.expiresAtMs,'PROTECTED_ACCEPTANCE_EXPIRED')
          this.#checkPrepared(acceptedAtMs)
          receipt={schema:SCHEMA,operationId,planDigest,providerDigest:plan.recoveryProviderDigest,
            acceptanceId:randomBytes(16).toString('hex'),acceptedAtMs}
          const signature=sign(null,receiptBytes(receipt),signer)
          check(verify(null,receiptBytes(receipt),this.#issuer.publicKey,signature),'PROTECTED_ACCEPTANCE_SIGNATURE_INVALID')
          this.#db.prepare('INSERT INTO protected_acceptances VALUES(?,?,?,?,?)')
            .run(operationId,planDigest,JSON.stringify(receipt),this.#issuer.kid,signature.toString('base64url'))
        }
        this.#db.exec('COMMIT')
        return receipt
      } catch (e) { this.#db.exec('ROLLBACK'); throw e }
    } finally {
      service.logout(token,Date.now())
    }
  }
}
