// Local custodian-side admission primitive. Not an HTTP route or an installed
// executor. The eventual fixed composition must supply the verified plan pin
// and the original trusted issuer; no operator-selected provider or path.
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalBackupPlan, backupPlanDigest } from './r4-backup-approval.mjs'

const ID = /^[a-f0-9]{32}$/
const SCHEMA = 'rehab.r4.protected-acceptance/1'
const DOMAIN = 'REHAB-R4-PROTECTED-ACCEPTANCE-V1\n'
const FIELDS = ['schema','operationId','planDigest','providerDigest','acceptanceId','acceptedAtMs']
const check = (ok, code) => { if (!ok) throw Error(code) }
const receiptBytes = r => Buffer.from(DOMAIN + JSON.stringify(Object.fromEntries(FIELDS.map(k => [k,r[k]]))))
function privatePath(path, directory) {
  const s = lstatSync(path)
  check(realpathSync(path) === path && !s.isSymbolicLink() && s.uid === process.getuid() &&
    (s.mode & 0o077) === 0 && (directory ? s.isDirectory() : s.isFile()), 'PROTECTED_ACCEPTANCE_PATH')
}
function shape(r, plan) {
  return r && Object.keys(r).length === FIELDS.length && FIELDS.every(k => Object.hasOwn(r,k)) &&
    r.schema === SCHEMA && r.operationId === plan.operationId && r.planDigest === backupPlanDigest(plan) &&
    r.providerDigest === plan.recoveryProviderDigest && ID.test(r.acceptanceId) &&
    Number.isSafeInteger(r.acceptedAtMs) && r.acceptedAtMs >= 0 && r.acceptedAtMs < plan.expiresAtMs
}

// Separate from the Owner database: readback continues after Owner exits.
// No password, MFA seed, token, private key or recovery passphrase is stored.
// Deliberately admits only a single operation per journal until the production
// lifecycle provider implements authenticated terminal/abort reconciliation.
export class ProtectedAcceptanceLedger {
  #db
  #issuer
  #plan
  #readOnly
  #directory
  constructor(directory, { preparedPlan, trustedIssuer, readOnly = true }) {
    this.#plan = canonicalBackupPlan(preparedPlan)
    check(typeof trustedIssuer?.kid === 'string' && typeof trustedIssuer.publicKeyPem === 'string',
      'PROTECTED_ACCEPTANCE_ISSUER_REQUIRED')
    const publicKey = createPublicKey(trustedIssuer.publicKeyPem)
    check(publicKey.asymmetricKeyType === 'ed25519', 'PROTECTED_ACCEPTANCE_ISSUER_INVALID')
    this.#issuer = { kid: trustedIssuer.kid, publicKey }
    this.#readOnly = readOnly
    this.#directory = directory
    privatePath(directory, true)
    const file = join(directory, 'protected-acceptance.sqlite')
    if (!readOnly) {
      try { closeSync(openSync(file, constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW, 0o600)) }
      catch (e) { if (e.code !== 'EEXIST') throw e }
    }
    privatePath(file, false)
    this.#db = new DatabaseSync(file, {readOnly})
    if (!readOnly) this.#db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS acceptance(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        operation_id TEXT NOT NULL, plan_digest TEXT NOT NULL, receipt_json TEXT NOT NULL,
        signer_kid TEXT NOT NULL, signature TEXT NOT NULL
      ) STRICT;`)
  }
  close() { this.#db.close() }
  #row() { return this.#db.prepare('SELECT * FROM acceptance WHERE singleton=1').get() }
  #checkPrepared(now) {
    // The provider may only consume an already persisted exact intent.
    // The production composition must also prove the fixed source, target,
    // capacity and provider digests before creating that intent.
    const file = join(this.#directory,'operation-intake.sqlite')
    privatePath(file,false)
    const db = new DatabaseSync(file,{readOnly:true})
    try {
      const row = db.prepare('SELECT plan_json,plan_digest,phase,updated_at_ms FROM operations WHERE operation_id=?')
        .get(this.#plan.operationId)
      check(row?.phase === 'PREPARED' && row.plan_digest === backupPlanDigest(this.#plan) &&
        backupPlanDigest(JSON.parse(row.plan_json)) === row.plan_digest &&
        row.updated_at_ms <= now, 'PROTECTED_ACCEPTANCE_NOT_PREPARED')
    } finally { db.close() }
  }
  #read() {
    const row = this.#row()
    if (!row) return null
    check(row.operation_id === this.#plan.operationId && row.plan_digest === backupPlanDigest(this.#plan),
      'PROTECTED_ACCEPTANCE_PLAN_CONFLICT')
    const receipt = JSON.parse(row.receipt_json)
    check(shape(receipt,this.#plan) && row.signer_kid === this.#issuer.kid &&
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
      service.requireStrongOwner(token,now)
      const key = service.db.prepare("SELECT kid,public_pem,private_encrypted FROM signing_keys WHERE status='ACTIVE'").get()
      check(key?.kid === this.#issuer.kid &&
        createPublicKey(key.public_pem).equals(this.#issuer.publicKey), 'PROTECTED_ACCEPTANCE_ISSUER_MISMATCH')
      const signer = createPrivateKey(service.vault.decrypt(key.private_encrypted,'issuer-key:'+key.kid))
      const receipt = {schema:SCHEMA,operationId,planDigest,providerDigest:plan.recoveryProviderDigest,
        acceptanceId:randomBytes(16).toString('hex'),acceptedAtMs:now}
      const signature = sign(null,receiptBytes(receipt),signer)
      check(verify(null,receiptBytes(receipt),this.#issuer.publicKey,signature), 'PROTECTED_ACCEPTANCE_SIGNATURE_INVALID')
      this.#db.exec('BEGIN IMMEDIATE')
      try {
        const previous = this.#read()
        if (!previous) {
          this.#checkPrepared(now)
          this.#db.prepare('INSERT INTO acceptance VALUES(1,?,?,?,?,?)')
            .run(operationId,planDigest,JSON.stringify(receipt),key.kid,signature.toString('base64url'))
        }
        this.#db.exec('COMMIT')
        return previous ?? receipt
      } catch (e) { this.#db.exec('ROLLBACK'); throw e }
    } finally {
      service.logout(token,Date.now())
    }
  }
}
