// L1 standalone owner licensing service: durable state and approval-controlled
// Ed25519 lease issuing. Not integrated with the existing clinic backend.
import {
  createHash, createPublicKey, createPrivateKey, generateKeyPairSync,
  randomBytes, randomUUID, sign, verify
} from 'node:crypto'
import {
  checkOwnerPassword, generateTotpSecret, hashOwnerPassword, totpAt, verifyTotp
} from './security.mjs'
import {
  enrollmentMessage, renewalMessage
} from '../scripts/tenant-license-owner-core.mjs'
import { MAX_OFFLINE_LEASE_MS, verifyTenantLicenseLease } from '../scripts/tenant-license-lease.mjs'
import { activationMailConfig, sendActivationNotice } from './mailer.mjs'
import { OwnerPermissionBridge, PermissionBridgeError } from './permission-bridge.mjs'
import { decideRuleA, activateRuleA, manageActivationProof, prepareRuleA, normalizeRuleAStates, bindApplicantCredential } from './unified-registration.mjs'
import { V6MaintenancePolicy } from './v6-maintenance.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MOD = /^[a-z][a-z0-9_-]{0,31}$/
const SESSION_MS = 15 * 60_000
const STEP_UP_MS = 2 * 60_000
const CHALLENGE_MS = 5 * 60_000
const LOCK_MS = 15 * 60_000
const ATTEMPT_LIMIT = 5
const CORE_RECOVERY_LIFETIME_MS = 120_000
const RECOVERY_CODE = /^[A-Za-z0-9_-]{43}$/

// A configured-but-unreachable local HTTP port is not a valid provisioning
// target. Do not sign a license and attempt a best-effort tenant creation
// against an insecure or stale endpoint.
export function secureProvisioningOrigin(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password ||
        url.search || url.hash || url.pathname !== '/' || url.origin + '/' !== value + (value.endsWith('/') ? '' : '/')) {
      return false
    }
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
        url.port !== '18443') return false
    return true
  } catch { return false }
}

// Never store raw Core/JDBC/HTTP exceptions: upstream errors may echo SQL
// values, initial passwords, organization names, URLs or machine tokens.
export function classifyCoreProvisioningFailure(error) {
  if (error?.name === 'AbortError') return 'CORE_PROVISIONING_TIMEOUT'
  const code = String(error?.cause?.code ?? '')
  if (['SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
      'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED',
      'ERR_TLS_CERT_ALTNAME_INVALID'].includes(code)) {
    return 'CORE_PROVISIONING_TLS_NOT_TRUSTED'
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code)) {
    return 'CORE_PROVISIONING_UNREACHABLE'
  }
  return 'CORE_PROVISIONING_REQUIRES_REVIEW'
}

function validCoreRecoverySecret(value) {
  return typeof value === 'string' && RECOVERY_CODE.test(value) &&
    Buffer.from(value, 'base64url').length === 32 &&
    Buffer.from(value, 'base64url').toString('base64url') === value
}

export class LicensingServiceError extends Error {
  constructor(code) {
    super(code)
    this.name = 'LicensingServiceError'
    this.code = code
  }
}
function deny(code) { throw new LicensingServiceError(code) }
function validMs(value) {
  if (!Number.isSafeInteger(value) || value < 0) deny('INVALID_TIME')
}
function validUuid(value) {
  if (typeof value !== 'string' || !UUID.test(value)) deny('INVALID_UUID')
}

// Stable request-scoped UUIDv8 identities bind Core's password hash to the
// exact application and tenant that Owner later approves.
function requestScopedUuid(scope, requestKey) {
  const bytes=createHash('sha256').update('rehab-owner-rule-a\0'+scope+'\0'+requestKey).digest().subarray(0,16)
  bytes[6]=(bytes[6]&0x0f)|0x80
  bytes[8]=(bytes[8]&0x3f)|0x80
  const h=bytes.toString('hex')
  return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20)
}
function validatePolicy({ seatLimit, maxInstallations, modules, expiresAtMs, nowMs }) {
  validMs(nowMs)
  validMs(expiresAtMs)
  if (expiresAtMs <= nowMs) deny('INVALID_EXPIRY')
  if (seatLimit !== null &&
    (!Number.isSafeInteger(seatLimit) || seatLimit < 1 || seatLimit > 2_147_483_647)) {
    deny('INVALID_SEATS')
  }
  if (!Number.isSafeInteger(maxInstallations) ||
    maxInstallations < 1 || maxInstallations > 100_000) deny('INVALID_INSTALLATIONS')
  if (!Array.isArray(modules) || modules.length < 1 || modules.length > 64 ||
    modules.some(m => typeof m !== 'string' || !MOD.test(m)) ||
    new Set(modules).size !== modules.length) deny('INVALID_MODULES')
}
function parseKey(pem) {
  if (typeof pem !== 'string' || pem.length > 1024) deny('INVALID_PUBLIC_KEY')
  try {
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') deny('INVALID_PUBLIC_KEY')
    return key
  } catch { deny('INVALID_PUBLIC_KEY') }
}
function fromUrl64(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) deny('INVALID_PROOF')
  const b = Buffer.from(value, 'base64url')
  if (b.length !== 64 || b.toString('base64url') !== value) deny('INVALID_PROOF')
  return b
}
function validateOrganization(name) {
  if (typeof name !== 'string' || name.trim().length < 2 ||
    // Core system_tenant.name is varchar(30), not the Owner intake's old 120.
    // Reject at the public boundary instead of approving an unprovisionable
    // application that ends in the opaque CORE_PROVISIONING_REQUIRES_REVIEW.
    name.trim().length > 30 || /[\u0000-\u001f]/.test(name)) deny('INVALID_ORGANIZATION')
  return name.trim()
}
function validateContact(value, { required = false, max = 120 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) deny('INVALID_CONTACT')
    return null
  }
  if (typeof value !== 'string' || value.trim().length < 2 || value.length > max || /[\u0000-\u001f]/.test(value)) {
    deny('INVALID_CONTACT')
  }
  return value.trim()
}
function validateEmail(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 160 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) deny('INVALID_EMAIL')
  return value.trim().toLowerCase()
}
const hashToken = value => createHash('sha256').update(value, 'utf8').digest('hex')
function ownerTotpUri(username, secret) {
  const issuer = 'Rehab Owner'
  return 'otpauth://totp/' + encodeURIComponent(issuer) + ':' + encodeURIComponent(username) +
    '?secret=' + secret + '&issuer=' + encodeURIComponent(issuer) +
    '&algorithm=SHA1&digits=6&period=30'
}

export class OwnerLicensingService {
  constructor(store, vault, {coreTransport=null} = {}) {
    this.store = store
    this.vault = vault
    this.detachedCore = coreTransport !== null
    this.coreTransport = coreTransport ?? ((...args)=>fetch(...args))
    this.v6Maintenance = V6MaintenancePolicy.fromEnvironment()
    this.provisioning = {
      // Configuring an HTTPS URL does not approve tenant provisioning.
      // Keep it fail-closed until the independent live preflight passes.
      enabled: process.env.REHAB_MAIN_PROVISIONING_ENABLED === 'true',
      baseUrl: String(process.env.REHAB_MAIN_PROVISIONING_URL ?? '').replace(/\/$/, ''),
      token: process.env.REHAB_MAIN_PROVISIONING_TOKEN ?? '',
      planId: Number(process.env.REHAB_MAIN_PROVISIONING_PLAN_ID ?? 0),
      packageId: Number(process.env.REHAB_MAIN_PROVISIONING_PACKAGE_ID ?? 0),
      timeoutMs: Math.min(30_000, Math.max(1_000, Number(process.env.REHAB_MAIN_PROVISIONING_TIMEOUT_MS ?? 10_000)))
    }
    this.unifiedRegistrationEnabled = process.env.REHAB_UNIFIED_REGISTRATION_A_ENABLED === 'true'
    this.activationMail = activationMailConfig()
    // Independent opt-in machine channel; never inherit the provisioning
    // credential or deploy this feature merely by serving the HTML assets.
    this.permissionBridge = new OwnerPermissionBridge({transport:this.coreTransport})
  }
  get db() { return this.store.db }
  get hasOwner() { return Boolean(this.db.prepare('SELECT id FROM owner_identity WHERE id = 1').get()) }

  // Only callable from local, interactive, private provisioning CLI, NEVER the HTTP API.
  async provisionOwner({ username, password, nowMs }) {
    validMs(nowMs)
    if (typeof username !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{3,39}$/.test(username)) deny('INVALID_OWNER_USERNAME')
    if (this.hasOwner) deny('OWNER_ALREADY_PROVISIONED')
    const passwordHash = await hashOwnerPassword(password)
    const secret = generateTotpSecret()
    this.store.transaction(() => {
      if (this.hasOwner) deny('OWNER_ALREADY_PROVISIONED')
      this.db.prepare(`INSERT INTO owner_identity
        (id,username,password_hash,mfa_encrypted) VALUES(1,?,?,?)`).run(username,
        passwordHash, this.vault.encrypt(secret, 'owner-mfa-v1'))
      this.store.audit({ actor: username, action: 'OWNER_PROVISIONED',
        subject: 'owner', nowMs })
    })
    // Shown once to the owner by the *interactive* provisioning workflow only.
    return Object.freeze({ username, mfaSecret: secret })
  }

  async login({ username, password, totp, nowMs }) {
    validMs(nowMs)
    const owner = this.db.prepare('SELECT * FROM owner_identity WHERE id = 1').get()
    if (!owner || username !== owner.username || owner.lock_until > nowMs) {
      deny('INVALID_OWNER_CREDENTIALS')
    }
    const passwordOk = await checkOwnerPassword(password, owner.password_hash)
    const seed = this.vault.decrypt(owner.mfa_encrypted, 'owner-mfa-v1')
    const mfaStep = passwordOk ? verifyTotp(seed, totp, nowMs, owner.last_mfa_step) : null
    const result = this.store.transaction(() => {
      const latest = this.db.prepare('SELECT * FROM owner_identity WHERE id=1').get()
      if (latest.lock_until > nowMs || latest.username !== username) deny('INVALID_OWNER_CREDENTIALS')
      if (!passwordOk || mfaStep === null || mfaStep <= latest.last_mfa_step) {
        const failures = latest.failure_count + 1
        this.db.prepare('UPDATE owner_identity SET failure_count=?,lock_until=? WHERE id=1')
          .run(failures, failures >= ATTEMPT_LIMIT ? nowMs + LOCK_MS : 0)
        this.store.audit({ actor: 'unknown', action: 'OWNER_LOGIN_REJECTED',
          subject: 'owner', details: { attempt: failures }, nowMs })
        return { denied: true }
      }
      this.db.prepare(`UPDATE owner_identity
        SET last_mfa_step=?,failure_count=0,lock_until=0 WHERE id=1`).run(mfaStep)
      const token = randomBytes(32).toString('base64url')
      this.db.prepare(`INSERT INTO owner_sessions(token_hash,issued_at,expires_at,step_up_until)
        VALUES(?,?,?,?)`).run(hashToken(token), nowMs, nowMs + SESSION_MS,
        nowMs + STEP_UP_MS)
      this.store.audit({ actor: owner.username, action: 'OWNER_LOGIN',
        subject: 'owner', nowMs })
      return { token, expiresAt: new Date(nowMs + SESSION_MS).toISOString() }
    })
    if (result.denied) deny('INVALID_OWNER_CREDENTIALS')
    return result
  }

  async recoverMfa({ username, password, confirmation, nowMs }) {
    validMs(nowMs)
    if (confirmation !== 'ROTATE-MFA') deny('INVALID_RECOVERY_CONFIRMATION')
    const owner = this.db.prepare('SELECT * FROM owner_identity WHERE id = 1').get()
    if (!owner || username !== owner.username || owner.lock_until > nowMs) {
      deny('INVALID_OWNER_CREDENTIALS')
    }
    const passwordOk = await checkOwnerPassword(password, owner.password_hash)
    if (!passwordOk) {
      this.store.transaction(() => {
        const latest = this.db.prepare('SELECT failure_count FROM owner_identity WHERE id=1').get()
        const failures = latest.failure_count + 1
        this.db.prepare('UPDATE owner_identity SET failure_count=?,lock_until=? WHERE id=1')
          .run(failures, failures >= ATTEMPT_LIMIT ? nowMs + LOCK_MS : 0)
        this.store.audit({ actor: 'unknown', action: 'OWNER_MFA_RECOVERY_REJECTED',
          subject: 'owner', details: { attempt: failures }, nowMs })
      })
      deny('INVALID_OWNER_CREDENTIALS')
    }
    const secret = generateTotpSecret()
    this.store.transaction(() => {
      this.db.prepare('UPDATE owner_identity SET mfa_encrypted=?,last_mfa_step=-1,failure_count=0,lock_until=0 WHERE id=1')
        .run(this.vault.encrypt(secret, 'owner-mfa-v1'))
      this.db.prepare('DELETE FROM owner_sessions').run()
      this.store.audit({ actor: owner.username, action: 'OWNER_MFA_RECOVERED',
        subject: 'owner', details: { sessionsRevoked: true }, nowMs })
    })
    return {
      username: owner.username,
      secret,
      otpauthUrl: ownerTotpUri(owner.username, secret),
      revealExpiresAt: new Date(nowMs + 60_000).toISOString()
    }
  }

  requireOwner(token, nowMs) {
    validMs(nowMs)
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) deny('OWNER_UNAUTHORIZED')
    const session = this.db.prepare('SELECT expires_at FROM owner_sessions WHERE token_hash=?')
      .get(hashToken(token))
    if (!session || session.expires_at <= nowMs) deny('OWNER_UNAUTHORIZED')
    return this.db.prepare('SELECT username FROM owner_identity WHERE id=1').get().username
  }

  requireStrongOwner(token, nowMs) {
    const actor = this.requireOwner(token, nowMs)
    const session = this.db.prepare('SELECT step_up_until FROM owner_sessions WHERE token_hash=?')
      .get(hashToken(token))
    if (!session || session.step_up_until <= nowMs) deny('OWNER_STEP_UP_REQUIRED')
    return actor
  }

  stepUp({ token, totp, nowMs }) {
    const actor = this.requireOwner(token, nowMs)
    const owner = this.db.prepare('SELECT mfa_encrypted,last_mfa_step FROM owner_identity WHERE id=1').get()
    const seed = this.vault.decrypt(owner.mfa_encrypted, 'owner-mfa-v1')
    const newStep = verifyTotp(seed, totp, nowMs, owner.last_mfa_step)
    const outcome = this.store.transaction(() => {
      const latest = this.db.prepare('SELECT last_mfa_step FROM owner_identity WHERE id=1').get()
      if (newStep === null || newStep <= latest.last_mfa_step) {
        const current = this.db.prepare('SELECT mfa_failure_count FROM owner_sessions WHERE token_hash=?')
          .get(hashToken(token))
        if (!current) return { denied: true }
        const count = current.mfa_failure_count + 1
        if (count >= ATTEMPT_LIMIT) {
          this.db.prepare('DELETE FROM owner_sessions WHERE token_hash=?').run(hashToken(token))
        } else {
          this.db.prepare('UPDATE owner_sessions SET mfa_failure_count=? WHERE token_hash=?')
            .run(count, hashToken(token))
        }
        this.store.audit({ actor, action: 'OWNER_MFA_STEP_UP_REJECTED',
          subject: 'owner', details: { attempt: count }, nowMs })
        return { denied: true }
      }
      this.db.prepare('UPDATE owner_identity SET last_mfa_step=? WHERE id=1').run(newStep)
      this.db.prepare(`UPDATE owner_sessions
        SET step_up_until=MIN(expires_at,?),mfa_failure_count=0 WHERE token_hash=?`)
        .run(nowMs + STEP_UP_MS, hashToken(token))
      this.store.audit({ actor, action: 'OWNER_MFA_STEP_UP', subject: 'owner', nowMs })
      return { stepUpUntil: new Date(Math.min(nowMs + STEP_UP_MS,
        this.db.prepare('SELECT expires_at FROM owner_sessions WHERE token_hash=?')
          .get(hashToken(token)).expires_at)).toISOString() }
    })
    if (outcome.denied) deny('INVALID_OWNER_MFA')
    return outcome
  }

  logout(token, nowMs) {
    const actor = this.requireOwner(token, nowMs)
    this.store.transaction(() => {
      this.db.prepare('DELETE FROM owner_sessions WHERE token_hash=?').run(hashToken(token))
      this.store.audit({ actor, action: 'OWNER_LOGOUT', subject: 'owner', nowMs })
    })
  }

  // This does not receive the new Core password. Owner auth and recent TOTP
  // step-up are independent of the clinic administrator being recovered.
  authorizeCoreAdminRecovery({ token, deviceChallenge, confirmation, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    if (confirmation !== 'RECOVER-CORE-ADMIN') deny('INVALID_RECOVERY_CONFIRMATION')
    if (!validCoreRecoverySecret(deviceChallenge)) deny('INVALID_RECOVERY_CHALLENGE')
    const authorizationCode = randomBytes(32).toString('base64url')
    this.store.transaction(() => {
      this.db.prepare('DELETE FROM core_admin_recovery_grants WHERE issued_at < ?')
        .run(nowMs - 7 * 86400000)
      const recent = this.db.prepare(`SELECT COUNT(*) AS n FROM core_admin_recovery_grants
        WHERE issued_at > ?`).get(nowMs - 3600000).n
      if (recent >= 3) deny('RECOVERY_RATE_LIMITED')
      this.db.prepare(`INSERT INTO core_admin_recovery_grants
        (token_hash,challenge_hash,issued_at,expires_at,actor) VALUES(?,?,?,?,?)`)
        .run(hashToken(authorizationCode), hashToken(deviceChallenge), nowMs,
          nowMs + CORE_RECOVERY_LIFETIME_MS, actor)
      this.store.audit({ actor, action: 'CORE_ADMIN_RECOVERY_AUTHORIZED',
        subject: 'core-tenant-1-admin',
        details: { expiresInSeconds: 120, scope: 'password-only' }, nowMs })
    })
    return { authorizationCode, targetUsername: 'admin',
      expiresAt: new Date(nowMs + CORE_RECOVERY_LIFETIME_MS).toISOString() }
  }

  // Only the localhost desktop launcher can redeem this on the HTTPS API.
  // Both halves of the credential are 256-bit secrets; SQLite stores hashes.
  redeemCoreAdminRecovery({ authorizationCode, deviceChallenge, nowMs }) {
    validMs(nowMs)
    if (!validCoreRecoverySecret(authorizationCode) ||
        !validCoreRecoverySecret(deviceChallenge)) deny('INVALID_RECOVERY_AUTHORIZATION')
    return this.store.transaction(() => {
      const tokenHash = hashToken(authorizationCode)
      const consumed = this.db.prepare(`UPDATE core_admin_recovery_grants
        SET consumed_at = ? WHERE token_hash = ? AND challenge_hash = ?
        AND consumed_at IS NULL AND expires_at > ?`)
        .run(nowMs, tokenHash, hashToken(deviceChallenge), nowMs)
      if (consumed.changes !== 1) deny('INVALID_RECOVERY_AUTHORIZATION')
      const grant = this.db.prepare('SELECT actor FROM core_admin_recovery_grants WHERE token_hash = ?')
        .get(tokenHash)
      this.store.audit({ actor: grant.actor, action: 'CORE_ADMIN_RECOVERY_REDEEMED',
        subject: 'core-tenant-1-admin',
        details: { scope: 'password-only', replayable: false }, nowMs })
      return { tenantId: 1, userId: 1, username: 'admin', scope: 'password-only' }
    })
  }

  rotateKey({ token, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const kid = 'owner-' + randomUUID()
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    this.store.transaction(() => {
      this.db.prepare("UPDATE signing_keys SET status='VERIFY_ONLY' WHERE status='ACTIVE'").run()
      this.db.prepare(`INSERT INTO signing_keys
        (kid,public_pem,private_encrypted,status,created_at) VALUES(?,?,?,'ACTIVE',?)`)
        .run(kid, publicPem, this.vault.encrypt(privatePem, 'issuer-key:' + kid), nowMs)
      this.store.audit({ actor, action: 'SIGNER_ROTATED', subject: kid, nowMs })
    })
    return { kid, publicKeyPem: publicPem }
  }

  retireVerificationKey({ token, kid, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    this.store.transaction(() => {
      const key = this.db.prepare('SELECT status FROM signing_keys WHERE kid=?').get(kid)
      if (!key || key.status !== 'VERIFY_ONLY') deny('KEY_NOT_ELIGIBLE')
      // Even if no leases are currently held in this store, need a complete
      // validity window since rotation for offline-issued files.
      const newest = this.db.prepare(`SELECT MAX(expires_at) AS until_ms FROM license_issues WHERE kid=?`)
        .get(kid).until_ms ?? 0
      if (newest > nowMs) deny('KEY_STILL_IN_USE')
      this.db.prepare("UPDATE signing_keys SET status='RETIRED',private_encrypted='retired' WHERE kid=?").run(kid)
      this.store.audit({ actor, action: 'SIGNER_RETIRED', subject: kid, nowMs })
    })
  }

  emergencyRevokeSigner({ token, kid, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    return this.store.transaction(() => {
      const key = this.db.prepare('SELECT status FROM signing_keys WHERE kid=?').get(kid)
      if (!key || key.status === 'RETIRED') deny('KEY_NOT_ELIGIBLE')
      // Emergency revocation intentionally fails closed for all new issuance
      // until an uncompromised replacement ACTIVE signer is provisioned.
      this.db.prepare("UPDATE signing_keys SET status='RETIRED',private_encrypted='retired' WHERE kid=?")
        .run(kid)
      this.store.audit({ actor, action: 'SIGNER_EMERGENCY_REVOKED',
        subject: kid, nowMs })
      return { kid, status: 'RETIRED', requiresFreshClientTrustUpdate: true }
    })
  }

  trustedIssuerKeys() {
    const rows = this.db.prepare(`SELECT kid,public_pem,status FROM signing_keys
      WHERE status IN ('ACTIVE','VERIFY_ONLY') ORDER BY created_at,kid`).all()
    return rows.map(row => Object.freeze({ kid: row.kid, publicKeyPem: row.public_pem }))
  }

  submitApplication({ tenantId, installationId, installationPublicKeyPem, possessionSignature,
    organization, nowMs }) {
    validUuid(tenantId)
    validUuid(installationId)
    validMs(nowMs)
    const name = validateOrganization(organization)
    const key = parseKey(installationPublicKeyPem)
    if (!verify(null, enrollmentMessage(tenantId, installationId),
      key, fromUrl64(possessionSignature))) deny('INSTALLATION_PROOF_FAILED')
    const applicationId = randomUUID()
    this.store.transaction(() => {
      if (this.db.prepare('SELECT id FROM applications WHERE tenant_uuid=? OR installation_uuid=?')
        .get(tenantId, installationId)) deny('APPLICATION_ALREADY_EXISTS')
      this.db.prepare(`INSERT INTO applications
        (id,tenant_uuid,installation_uuid,installation_public_pem,organization,status,submitted_at)
        VALUES(?,?,?,?,?,'PENDING',?)`).run(applicationId, tenantId, installationId,
        installationPublicKeyPem, name, nowMs)
      this.store.audit({ actor: 'installation', action: 'APPLICATION_SUBMITTED',
        subject: tenantId, details: { applicationId, installationId }, nowMs })
    })
    return { applicationId, status: 'PENDING' }
  }

  async submitBoundPublicApplication(args) {
    if (!this.unifiedRegistrationEnabled) return this.submitPublicApplication(args)
    const { credentials } = args
    if (!credentials) deny('CORE_ACTIVATION_CREDENTIALS_REQUIRED')
    const requestKey=args.requestKey || randomBytes(32).toString('base64url')
    if(!validCoreRecoverySecret(requestKey))deny('INVALID_REQUEST_KEY')
    const kind=String(args.applicationKind || 'ORGANIZATION')
    if(!['ORGANIZATION','PERSONAL_STUDIO'].includes(kind))deny('INVALID_APPLICATION_KIND')
    const contact=validateContact(args.contactName,{required:true,max:30})
    const proposedName=kind==='PERSONAL_STUDIO'&&!String(args.organization||'').trim()
      ? contact+'个人工作室' : args.organization
    const name=validateOrganization(proposedName)
    const phone=validateContact(args.contactPhone,{max:40})
    const email=validateEmail(args.contactEmail)
    const area=validateContact(args.region,{max:80})
    const memo=validateContact(args.note,{max:500})
    const requestHash=hashToken(requestKey)
    const prior=this.db.prepare('SELECT id,tenant_uuid,status,organization,contact_name,contact_phone,contact_email,region,note,application_kind,bound_admin_username FROM applications WHERE request_key_hash=?').get(requestHash)
    if(prior) {
      if(prior.organization!==name || prior.contact_name!==contact || (prior.contact_phone??'')!==(phone??'') ||
        prior.contact_email!==email || (prior.region??'')!==(area??'') || (prior.note??'')!==(memo??'') ||
        (prior.application_kind||'ORGANIZATION')!==kind ||
        prior.bound_admin_username!==String(credentials.username||'').trim()) deny('IDEMPOTENCY_KEY_REUSED')
      return {applicationId:prior.id,tenantId:prior.tenant_uuid,status:prior.status,
        statusToken:requestKey,idempotent:true,message:'已找到此前提交的申请，未重复创建；负责人账号凭据不会被重复提交修改。'}
    }
    const preallocated={
      applicationId:requestScopedUuid('application',requestKey),
      tenantId:requestScopedUuid('tenant',requestKey),
      installationId:requestScopedUuid('installation',requestKey)
    }
    const binding=await bindApplicantCredential(this,credentials,{
      idempotencyKey:preallocated.applicationId,tenantUuid:preallocated.tenantId
    })
    return this.submitPublicApplication({...args,requestKey,binding,preallocated})
  }

  submitPublicApplication({ organization, applicationKind = 'ORGANIZATION', requestKey,
    contactName, contactPhone, contactEmail, region, note, nowMs, binding, preallocated }) {
    validMs(nowMs)
    const kind = String(applicationKind || 'ORGANIZATION')
    if (!['ORGANIZATION', 'PERSONAL_STUDIO'].includes(kind)) deny('INVALID_APPLICATION_KIND')
    // Same contract for Core system_tenant.contact_name varchar(30).
    const contact = validateContact(contactName, { required: true, max: 30 })
    const proposedName = kind === 'PERSONAL_STUDIO' && !String(organization || '').trim()
      ? contact + '个人工作室' : organization
    const name = validateOrganization(proposedName)
    // Public intake is intentionally limited to three required fields.
    // Older callers may still supply a telephone number; it is optional.
    const phone = validateContact(contactPhone, { max: 40 })
    const email = validateEmail(contactEmail)
    const area = validateContact(region, { max: 80 })
    const memo = validateContact(note, { max: 500 })
    const statusToken = requestKey || randomBytes(32).toString('base64url')
    if (!validCoreRecoverySecret(statusToken)) deny('INVALID_REQUEST_KEY')
    const requestHash = hashToken(statusToken)
    const prior = this.db.prepare('SELECT id,tenant_uuid,status,organization,contact_name,contact_phone,contact_email,region,note,application_kind,bound_admin_username FROM applications WHERE request_key_hash=?').get(requestHash)
    if (prior) {
      if (prior.organization !== name || prior.contact_name !== contact ||
          (prior.contact_phone??'') !== (phone??'') || prior.contact_email !== email ||
          (prior.region??'') !== (area??'') || (prior.note??'') !== (memo??'') ||
          (prior.application_kind || 'ORGANIZATION') !== kind ||
          (binding && prior.bound_admin_username!==binding.username)) {
        deny('IDEMPOTENCY_KEY_REUSED')
      }
      return { applicationId: prior.id, tenantId: prior.tenant_uuid, status: prior.status,
        statusToken, idempotent: true, message: '已找到此前提交的申请，未重复创建' }
    }
    const tenantId = preallocated?.tenantId || randomUUID()
    const installationId = preallocated?.installationId || randomUUID()
    if(preallocated) {
      validUuid(preallocated.tenantId);validUuid(preallocated.installationId);validUuid(preallocated.applicationId)
    }
    const { publicKey } = generateKeyPairSync('ed25519')
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' })
    const applicationId = preallocated?.applicationId || randomUUID()
    this.store.transaction(() => {
      this.db.prepare(`INSERT INTO applications
        (id,tenant_uuid,installation_uuid,installation_public_pem,organization,status,submitted_at,
         source,contact_name,contact_phone,contact_email,region,note,application_kind,
         request_key_hash,status_token_hash)
        VALUES(?,?,?,?,?,'PENDING',?,'public',?,?,?,?,?,?,?,?)`).run(applicationId, tenantId, installationId,
        publicPem, name, nowMs, contact, phone, email, area, memo, kind, requestHash, requestHash)
      if (this.unifiedRegistrationEnabled) this.db.prepare("UPDATE applications SET rule_version='RULE_A_V1',bound_admin_username=?,bound_admin_password_hash=? WHERE id=?").run(binding?.username||null,binding?.passwordHash||null,applicationId)
      this.store.audit({ actor: 'public-registration', action: 'PUBLIC_APPLICATION_SUBMITTED',
        subject: tenantId, details: { applicationId, organization: name, applicationKind: kind, region: area }, nowMs })
    })
    return { applicationId, tenantId, status: 'PENDING', statusToken,
      message: '申请已提交，等待平台审核。审核开通后使用原注册账号登录。' }
  }

  publicApplicationStatus({ applicationId, statusToken, nowMs }) {
    validMs(nowMs)
    validUuid(applicationId)
    if (!validCoreRecoverySecret(statusToken)) deny('APPLICATION_NOT_FOUND')
    const app = this.db.prepare(`SELECT id,tenant_uuid,organization,application_kind,status,
      provisioning_status,provisioning_error,main_tenant_id,submitted_at,
      source,contact_name,contact_email,contact_phone,region,decision_reason,rule_version,service_states_json,bound_admin_username
      FROM applications WHERE id=? AND status_token_hash=?`).get(applicationId, hashToken(statusToken))
    if (!app) deny('APPLICATION_NOT_FOUND')
    const entitlement = this.db.prepare(`SELECT modules_json,status,expires_at FROM entitlements
      WHERE tenant_uuid=?`).get(app.tenant_uuid)
    const authorized = app.status === 'APPROVED' && entitlement?.status === 'ACTIVE' &&
      entitlement.expires_at > nowMs && JSON.parse(entitlement.modules_json).includes('rehab')
    const configured = this.provisioningConfigured()
    const canActivate = Boolean(authorized && configured &&
      (app.rule_version === 'RULE_A_V1' ? false :
      ['AWAITING_ADMIN_ACTIVATION', 'NOT_CONFIGURED', 'FAILED'].includes(app.provisioning_status)))
    const labels = {
      PREPARED: app.bound_admin_username ? '正在开通' : '机构已登记，原申请尚缺少可靠的负责人身份绑定',
      PENDING: '待平台审核', NEEDS_INFO: '需要补充资料', REJECTED: '申请未通过',
      APPROVED: '已批准', NOT_AUTHORIZED: '已批准，但未授权康复主系统',
      NOT_CONFIGURED: '已批准，等待主系统开通配置',
      AWAITING_ADMIN_ACTIVATION: '已批准，请负责人激活管理员账号',
      PROVISIONING: '管理员激活已提交，正在创建机构',
      ACTIVE: '机构与管理员账号已开通', FAILED: '管理员激活/机构开通失败，可安全重试'
    }
    let message = labels[app.provisioning_status] || labels[app.status] || '申请状态待确认'
    if (app.status === 'PENDING' || app.status === 'NEEDS_INFO' || app.status === 'REJECTED') {
      message = labels[app.status]
    } else if (app.provisioning_status === 'NOT_CONFIGURED' && !configured) {
      message = '许可证已批准，但 Owner 到 Core 的自动开通配置尚未就绪；目前不能创建管理员账号。'
    } else if (app.provisioning_status === 'FAILED') {
      message += ' 错误代码：' + String(app.provisioning_error || 'REQUIRES_REVIEW').slice(0, 80)
    }
    let loginUrl = null
    if (!this.detachedCore && app.provisioning_status === 'ACTIVE' && this.provisioning.baseUrl &&
        secureProvisioningOrigin(this.provisioning.baseUrl)) {
      loginUrl = new URL('/login', this.provisioning.baseUrl).toString()
    }
    return {
      ruleVersion: app.rule_version || 'LEGACY',
      ...(app.rule_version === 'RULE_A_V1' ? {requiresActivationProof:false,accountBound:Boolean(app.bound_admin_username),serviceStates:normalizeRuleAStates(app.service_states_json)} : {}),
      applicationId: app.id, applicationKind: app.application_kind || 'ORGANIZATION',
      organization: app.organization, status: app.status,
      statusLabel: labels[app.status] || app.status,
      provisioningStatus: app.provisioning_status,
      provisioningLabel: labels[app.provisioning_status] || app.provisioning_status,
      message, canActivate, mainTenantId: app.main_tenant_id || null, loginUrl,
      canResubmit: app.source === 'public' && app.status === 'NEEDS_INFO',
      ...(app.source === 'public' && app.status === 'NEEDS_INFO' ? {
        decisionReason: app.decision_reason || '',
        applicationDetails: { organization: app.organization, contactName: app.contact_name,
          contactEmail: app.contact_email, contactPhone: app.contact_phone, region: app.region }
      } : {})
    }
  }

  // The request key is already the high-entropy status credential. Only its
  // digest is indexed; lookup never writes, creates an application or exposes
  // account credentials. Missing is a snapshot, not a claim about in-flight
  // submissions. Retrying with the original key remains safe after restart.
  publicSubmissionStatus({ requestKey, nowMs }) {
    validMs(nowMs)
    if (!validCoreRecoverySecret(requestKey)) deny('INVALID_REQUEST_KEY')
    const row=this.db.prepare("SELECT id FROM applications WHERE request_key_hash=? AND source='public'").get(hashToken(requestKey))
    if(!row) return {submissionState:'NOT_FOUND'}
    return {submissionState:'EXISTS', ...this.publicApplicationStatus({applicationId:row.id,statusToken:requestKey,nowMs})}
  }

  resubmitPublicApplication({ applicationId, statusToken, organization, contactName,
    contactEmail, contactPhone, region, nowMs }) {
    validMs(nowMs)
    validUuid(applicationId)
    if (!validCoreRecoverySecret(statusToken)) deny('APPLICATION_NOT_FOUND')
    this.store.transaction(() => {
      const app = this.db.prepare(`SELECT * FROM applications
        WHERE id=? AND status_token_hash=? AND source='public'`).get(applicationId, hashToken(statusToken))
      if (!app) deny('APPLICATION_NOT_FOUND')
      const name = validateOrganization(organization)
      const contact = validateContact(contactName, { required: true, max: 30 })
      const email = validateEmail(contactEmail)
      if (!email) deny('INVALID_EMAIL')
      const phone = validateContact(contactPhone, { max: 40 })
      const area = validateContact(region, { max: 80 })
      if (app.status === 'PENDING' && app.organization === name && app.contact_name === contact &&
        app.contact_email === email && app.contact_phone === phone && app.region === area) return
      if (app.status !== 'NEEDS_INFO') deny('APPLICATION_NOT_PENDING')
      if (this.db.prepare('SELECT 1 FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid))
        deny('APPLICATION_HAS_LICENSE')
      const changed = this.db.prepare(`UPDATE applications SET organization=?,contact_name=?,
        contact_email=?,contact_phone=?,region=?,status='PENDING',decision_at=NULL,decision_reason=NULL,
        activation_hash=NULL,activation_expires_at=NULL,verified_at=NULL,verification_ref=NULL,verification_channel=NULL
        WHERE id=? AND status='NEEDS_INFO'`).run(name, contact, email, phone, area, applicationId)
      if (changed.changes !== 1) deny('APPLICATION_NOT_PENDING')
      this.store.audit({ actor: 'public-registration', action: 'PUBLIC_APPLICATION_RESUBMITTED',
        subject: app.tenant_uuid, details: { applicationId }, nowMs })
    })
    return this.publicApplicationStatus({ applicationId, statusToken, nowMs })
  }

  async activatePublicApplication({ applicationId, statusToken, activationSecret, credentials, nowMs }) {
    if (this.db.prepare('SELECT rule_version FROM applications WHERE id=?').get(applicationId)?.rule_version === 'RULE_A_V1')
      return activateRuleA(this,{applicationId,statusToken,activationSecret,credentials,nowMs})
    validMs(nowMs)
    validUuid(applicationId)
    if (!validCoreRecoverySecret(statusToken)) deny('APPLICATION_NOT_FOUND')
    const app = this.db.prepare(`SELECT * FROM applications
      WHERE id=? AND status_token_hash=?`).get(applicationId, hashToken(statusToken))
    if (!app) deny('APPLICATION_NOT_FOUND')
    if (app.status !== 'APPROVED') deny('APPLICATION_NOT_APPROVED')
    const entitlement = this.db.prepare(`SELECT modules_json,status,expires_at,seat_limit
      FROM entitlements WHERE tenant_uuid=?`).get(app.tenant_uuid)
    if (!entitlement || entitlement.status !== 'ACTIVE' || entitlement.expires_at <= nowMs) deny('TENANT_NOT_ACTIVE')
    const modules = JSON.parse(entitlement.modules_json)
    if (!modules.includes('rehab')) deny('MAIN_SYSTEM_NOT_AUTHORIZED')
    if (!this.provisioningConfigured()) deny('PROVISIONING_NOT_CONFIGURED')
    if (app.provisioning_status === 'ACTIVE') {
      return this.publicApplicationStatus({ applicationId, statusToken, nowMs })
    }
    if (app.provisioning_status === 'PROVISIONING' &&
        Number(app.provisioning_started_at || 0) > nowMs - 45_000) {
      return this.publicApplicationStatus({ applicationId, statusToken, nowMs })
    }
    if (!['AWAITING_ADMIN_ACTIVATION', 'NOT_CONFIGURED', 'FAILED', 'PROVISIONING']
      .includes(app.provisioning_status)) deny('PROVISIONING_NOT_READY')
    const claimed = this.db.prepare(`UPDATE applications SET provisioning_status='PROVISIONING',
      provisioning_started_at=?,provisioning_error=NULL WHERE id=? AND status='APPROVED'
      AND provisioning_status=? AND COALESCE(provisioning_started_at,0)=?`)
      .run(nowMs, applicationId, app.provisioning_status, Number(app.provisioning_started_at || 0))
    if (claimed.changes !== 1) {
      return this.publicApplicationStatus({ applicationId, statusToken, nowMs })
    }
    const policy = { expiresAtMs: entitlement.expires_at, seatLimit: entitlement.seat_limit }
    await this.#provisionMain(app, policy, credentials, nowMs)
    return this.publicApplicationStatus({ applicationId, statusToken, nowMs: Date.now() })
  }

  applicationList({ token, nowMs }) {
    this.requireOwner(token, nowMs)
    return this.db.prepare(`SELECT id,tenant_uuid AS tenantId,installation_uuid AS installationId,
      organization,rule_version AS ruleVersion,dedicated_package_id AS dedicatedPackageId,
      verification_ref AS verificationRef,verified_at AS verifiedAt,activation_expires_at AS activationExpiresAt,service_states_json AS serviceStatesJson,
      bound_admin_username AS adminUsername,
      application_kind AS applicationKind,status,submitted_at AS submittedAt,decision_at AS decisionAt,
      decision_reason AS decisionReason,source,contact_name AS contactName,
      contact_phone AS contactPhone,contact_email AS contactEmail,region,note,
      provisioning_status AS provisioningStatus,provisioning_id AS provisioningId,
      provisioning_error AS provisioningError,provisioning_started_at AS provisioningStartedAt,
      main_tenant_id AS mainTenantId,
      notification_status AS notificationStatus,notification_error AS notificationError,
      core_sync_status AS coreSyncStatus,core_sync_error AS coreSyncError
      FROM applications ORDER BY submitted_at,id`).all().map(({serviceStatesJson,...app})=>({...app,...(app.ruleVersion==='RULE_A_V1'?{serviceStates:normalizeRuleAStates(serviceStatesJson)}:{})}))
  }

  deletePendingApplication({ token, applicationId, reason, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    validUuid(applicationId)
    validMs(nowMs)
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.length > 240) deny('INVALID_REASON')
    return this.store.transaction(() => {
      const app = this.db.prepare('SELECT tenant_uuid,status FROM applications WHERE id=?').get(applicationId)
      if (!app || !['PENDING', 'NEEDS_INFO'].includes(app.status)) deny('APPLICATION_NOT_PENDING')
      if (this.db.prepare('SELECT 1 FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid) ||
          this.db.prepare('SELECT 1 FROM installations WHERE tenant_uuid=?').get(app.tenant_uuid)) {
        deny('APPLICATION_HAS_LICENSE')
      }
      const removed = this.db.prepare("DELETE FROM applications WHERE id=? AND status IN ('PENDING','NEEDS_INFO')").run(applicationId)
      if (removed.changes !== 1) deny('APPLICATION_NOT_PENDING')
      this.store.audit({ actor, action: 'APPLICATION_DELETED', subject: app.tenant_uuid,
        details: { applicationId, reason: reason.trim(), previousStatus: app.status }, nowMs })
      return { applicationId, status: 'DELETED' }
    })
  }

  decideApplication({ token, applicationId, decision, reason = '', policy, verification, nowMs }) {
    if (this.db.prepare('SELECT rule_version FROM applications WHERE id=?').get(applicationId)?.rule_version === 'RULE_A_V1')
      return decideRuleA(this,{token,applicationId,decision,reason,policy,verification,nowMs})
    const actor = this.requireStrongOwner(token, nowMs)
    if (!['APPROVED', 'REJECTED', 'NEEDS_INFO'].includes(decision)) deny('INVALID_DECISION')
    if (typeof reason !== 'string' || reason.length > 240) deny('INVALID_REASON')
    if (decision === 'APPROVED') validatePolicy({ ...policy, nowMs })
    const app = this.store.transaction(() => {
      const app = this.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
      // Public application replay is a read of the already-committed decision.
      // Never issue another entitlement, installation, or approval audit.
      // Keep the legacy installation approval contract unchanged.
      if (app?.source === 'public' && app.status === 'APPROVED' && decision === 'APPROVED') {
        const current = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid)
        if (!current || current.status !== 'ACTIVE' || current.expires_at !== policy.expiresAtMs ||
            current.seat_limit !== policy.seatLimit || current.max_installations !== policy.maxInstallations ||
            JSON.stringify(JSON.parse(current.modules_json).sort()) !== JSON.stringify([...policy.modules].sort())) {
          deny('APPLICATION_NOT_PENDING')
        }
        return { ...app, approvalReplay: true }
      }
      if (!app || !['PENDING', 'NEEDS_INFO'].includes(app.status)) deny('APPLICATION_NOT_PENDING')
      this.db.prepare(`UPDATE applications SET status=?,decision_at=?,decision_reason=? WHERE id=?`)
        .run(decision, nowMs, reason, applicationId)
      this.db.prepare(`UPDATE applications SET provisioning_status=?,provisioning_started_at=NULL WHERE id=?`)
        .run(decision !== 'APPROVED' ? 'NOT_CONFIGURED' :
          !policy.modules.includes('rehab') ? 'NOT_AUTHORIZED' :
            this.provisioningConfigured() ? 'AWAITING_ADMIN_ACTIVATION' : 'NOT_CONFIGURED', applicationId)
      if (decision === 'APPROVED') {
        this.db.prepare(`INSERT INTO entitlements
          (tenant_uuid,expires_at,seat_limit,max_installations,modules_json,revocation_epoch,status,updated_at)
          VALUES(?,?,?,?,?,0,'ACTIVE',?)`).run(app.tenant_uuid, policy.expiresAtMs,
          policy.seatLimit, policy.maxInstallations,
          JSON.stringify([...policy.modules].sort()), nowMs)
        this.db.prepare(`INSERT INTO installations
          (installation_uuid,tenant_uuid,public_pem,status,added_at)
          VALUES(?,?,?,'ACTIVE',?)`).run(app.installation_uuid, app.tenant_uuid,
          app.installation_public_pem, nowMs)
      }
      this.store.audit({ actor, action: 'APPLICATION_' + decision,
        subject: app.tenant_uuid,
        details: {
          applicationId, reason,
          ...(decision === 'APPROVED' ? {
            expiresAtMs: policy.expiresAtMs, seatLimit: policy.seatLimit,
            maxInstallations: policy.maxInstallations, modules: [...policy.modules].sort()
          } : {})
        }, nowMs })
      return this.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
    })
    return { applicationId, status: decision, provisioning: app.provisioning_status,
      ...(app.approvalReplay ? { idempotent: true } : {}) }
  }

  provisioningConfigured() {
    return Boolean(this.provisioning.enabled === true &&
      secureProvisioningOrigin(this.provisioning.baseUrl) &&
      typeof this.provisioning.token === 'string' && this.provisioning.token.length >= 24 &&
      Number.isSafeInteger(this.provisioning.planId) && this.provisioning.planId > 0 &&
      Number.isSafeInteger(this.provisioning.packageId) && this.provisioning.packageId > 0)
  }

  activationEmailConfigured() { return this.activationMail.configured }

  async sendActivationMail({ token, applicationId, nowMs }) {
    this.requireStrongOwner(token, nowMs)
    return this.#dispatchActivationMail(applicationId, nowMs)
  }

  async #dispatchActivationMail(applicationId, nowMs) {
    // Preserve mail queue; no new sends while signed FULL_FREEZE or TEST.
    if (this.v6Maintenance && (await (this.v6Maintenance.currentWithPeers
      ? this.v6Maintenance.currentWithPeers(this.maintenancePeerReadback)
      : this.v6Maintenance.current())).mode !== 'NORMAL') {
      return { status: 'DEFERRED_MAINTENANCE' }
    }
    const app = this.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
    if (!app || app.status !== 'APPROVED' || app.provisioning_status !== 'ACTIVE' ||
      !Number.isSafeInteger(app.main_tenant_id) || app.main_tenant_id <= 0) {
      deny('MAIN_SYSTEM_NOT_ACTIVE')
    }
    if (!this.activationEmailConfigured()) return { status: 'NOT_CONFIGURED' }
    if (app.notification_status === 'ACCEPTED') return { status: 'ACCEPTED' }
    if (app.notification_status === 'SENDING') return { status: 'SENDING' }
    if (!app.contact_email) deny('CONTACT_EMAIL_MISSING')
    // Lock dispatch before the network operation. A crash mid-send remains
    // SENDING for operator review rather than risking duplicate delivery.
    const claimed = this.db.prepare(`UPDATE applications
      SET notification_status='SENDING',notification_error=NULL,notification_attempted_at=?
      WHERE id=? AND notification_status NOT IN ('SENDING','ACCEPTED')`).run(nowMs, app.id)
    if (claimed.changes !== 1) return { status: 'SENDING' }
    try {
      const result = await sendActivationNotice(app, this.activationMail)
      this.db.prepare(`UPDATE applications SET notification_status='ACCEPTED',notification_provider_id=?,notification_error=NULL WHERE id=?`)
        .run(result.providerId, app.id)
      this.store.audit({ actor: 'owner-mailer', action: 'ACTIVATION_EMAIL_ACCEPTED',
        subject: app.tenant_uuid, details: { applicationId: app.id }, nowMs })
      return { status: 'ACCEPTED' }
    } catch (error) {
      // Never persist mail provider raw errors (they may echo recipient data).
      const category = error?.message === 'EMAIL_PROVIDER_INVALID_RESPONSE'
        ? 'EMAIL_PROVIDER_INVALID_RESPONSE' : 'EMAIL_PROVIDER_UNAVAILABLE'
      this.db.prepare("UPDATE applications SET notification_status='FAILED',notification_error=? WHERE id=?")
        .run(category, app.id)
      return { status: 'FAILED', error: category }
    }
  }

  #provisionFailed(app, nowMs, error) {
    this.db.prepare("UPDATE applications SET provisioning_status='FAILED',provisioning_started_at=NULL,provisioning_error=? WHERE id=? AND provisioning_status='PROVISIONING' AND provisioning_started_at=?")
      .run(error, app.id, nowMs)
    return { status: 'FAILED', error }
  }

  #recordProvisioned(app, result, nowMs, recovered = false) {
    const tenantId = Number(result.tenant_id)
    if (result.status !== 'ACTIVE' || result.tenant_uuid !== app.tenant_uuid ||
        !Number.isSafeInteger(tenantId) || tenantId <= 0) throw new Error('CORE_PROVISIONING_REQUIRES_REVIEW')
    const changed = this.store.transaction(() => {
      const update = this.db.prepare("UPDATE applications SET provisioning_status='ACTIVE',provisioning_started_at=NULL,provisioning_id=?,provisioning_error=NULL,main_tenant_id=? WHERE id=? AND status='APPROVED' AND provisioning_status='PROVISIONING' AND provisioning_started_at=?")
        .run(app.tenant_uuid, tenantId, app.id, nowMs)
      if (update.changes !== 1) return false
      this.store.audit({ actor: this.db.prepare('SELECT username FROM owner_identity WHERE id=1').get().username,
        action: 'APPLICATION_PROVISIONED', subject: app.tenant_uuid,
        details: { applicationId: app.id, mainTenantId: tenantId, recovered }, nowMs })
      return true
    })
    if (!changed) return { status: 'PROVISIONING' }
    if (this.activationEmailConfigured() && app.contact_email) {
      void this.#dispatchActivationMail(app.id, Date.now()).catch(() => {})
    }
    return { status: 'ACTIVE', tenantId, tenantUuid: app.tenant_uuid }
  }

  async #readProvisioning(app, policy) {
    const response = await this.coreTransport(`${this.provisioning.baseUrl}/admin-api/system/saas/internal/provisioning/readback`, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-rehab-provisioning-token': this.provisioning.token },
      body: JSON.stringify({ idempotencyKey: app.id, tenantUuid: app.tenant_uuid,
        planId: this.provisioning.planId, packageId: this.provisioning.packageId, seatLimit: policy.seatLimit }),
      signal: AbortSignal.timeout(this.provisioning.timeoutMs)
    })
    const data = await response.json().catch(() => ({}))
    const result = data?.data
    if (!response.ok || data.code !== 0 || !result || result.tenant_uuid !== app.tenant_uuid ||
        !['ACTIVE','FAILED','NOT_FOUND','PROVISIONING','RECONCILIATION_REQUIRED'].includes(result.status))
      throw new Error('CORE_PROVISIONING_READBACK_UNKNOWN')
    if (result.status === 'ACTIVE' &&
        (result.admin_bound !== true || result.plan_id !== this.provisioning.planId ||
         result.package_id !== this.provisioning.packageId ||
         !Number.isSafeInteger(result.seat_limit) || result.seat_limit < 1 ||
         (policy.seatLimit !== null && result.seat_limit !== policy.seatLimit)))
      throw new Error('CORE_PROVISIONING_READBACK_UNKNOWN')
    return result
  }

  async #provisionMain(app, policy, credentials, nowMs) {
    // Never start an external machine mutation once the policy is frozen.
    // An already active request must be drained by the window controller.
    if (this.v6Maintenance && (await (this.v6Maintenance.currentWithPeers
      ? this.v6Maintenance.currentWithPeers(this.maintenancePeerReadback)
      : this.v6Maintenance.current())).mode !== 'NORMAL') {
      return this.#provisionFailed(app, nowMs, 'MAINTENANCE_WRITE_FROZEN')
    }
    // Reconcile uncertain results before sending credentials or making another
    // Core write. Missing readback is not proof the previous write failed.
    if (['FAILED','PROVISIONING'].includes(app.provisioning_status)) {
      let existing
      try { existing = await this.#readProvisioning(app, policy) }
      catch { return this.#provisionFailed(app, nowMs, 'CORE_PROVISIONING_READBACK_UNKNOWN') }
      if (existing.status === 'ACTIVE') {
        try { return this.#recordProvisioned(app, existing, nowMs, true) }
        catch { return this.#provisionFailed(app, nowMs, 'CORE_PROVISIONING_READBACK_UNKNOWN') }
      }
      if (!['NOT_FOUND','FAILED'].includes(existing.status))
        return this.#provisionFailed(app, nowMs, 'CORE_PROVISIONING_RECONCILIATION_REQUIRED')
    }
    if (this.v6Maintenance && (await (this.v6Maintenance.currentWithPeers
      ? this.v6Maintenance.currentWithPeers(this.maintenancePeerReadback)
      : this.v6Maintenance.current())).mode !== 'NORMAL')
      return this.#provisionFailed(app, nowMs, 'MAINTENANCE_WRITE_FROZEN')
    const username = typeof credentials?.username === 'string' ? credentials.username.trim() : ''
    const password = typeof credentials?.password === 'string' ? credentials.password : ''
    if (!/^[a-zA-Z0-9]{4,30}$/.test(username) || password.length < 12 || password.length > 16) {
      return this.#provisionFailed(app, nowMs, 'CORE_ACTIVATION_CREDENTIALS_REQUIRED')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.provisioning.timeoutMs)
    const body = {
      idempotencyKey: app.id,
      tenantUuid: app.tenant_uuid,
      organizationName: app.organization,
      contactName: app.contact_name || '机构管理员',
      contactMobile: app.contact_phone,
      planId: this.provisioning.planId,
      packageId: this.provisioning.packageId,
      seatLimit: policy.seatLimit,
      // The main system uses its global epoch-millis LocalDateTime contract.
      expiresAt: policy.expiresAtMs,
      adminUsername: username,
      adminPassword: password
    }
    return this.coreTransport(`${this.provisioning.baseUrl}/admin-api/system/saas/internal/provisioning`, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { 'content-type': 'application/json', 'x-rehab-provisioning-token': this.provisioning.token },
      body: JSON.stringify(body), signal: controller.signal
    }).then(async response => {
      const data = await response.json().catch(() => ({}))
      const result = data?.data
      if (!response.ok ||
        (typeof data?.code === 'number' && data.code !== 0) ||
        !result || result.status !== 'ACTIVE' || result.tenant_uuid !== app.tenant_uuid ||
        !Number.isSafeInteger(Number(result.tenant_id)) || Number(result.tenant_id) <= 0) {
        throw new Error(result?.failure_reason || data?.msg || data?.message ||
          `主系统返回 HTTP ${response.status}`)
      }
      return this.#recordProvisioned(app, result, nowMs)
    }).catch(error => {
      const message = classifyCoreProvisioningFailure(error)
      return this.#provisionFailed(app, nowMs, message)
    }).finally(() => clearTimeout(timer))
  }

  manageActivationProof(args) { return manageActivationProof(this,args) }

  retryProvision({ token, applicationId, credentials = {}, nowMs }) {
    if (this.db.prepare('SELECT rule_version FROM applications WHERE id=?').get(applicationId)?.rule_version === 'RULE_A_V1') {
      this.requireStrongOwner(token,nowMs)
      const app=this.db.prepare("SELECT * FROM applications WHERE id=? AND status='APPROVED'").get(applicationId)
      if (!app) deny('APPLICATION_NOT_APPROVED')
      return prepareRuleA(this,app,nowMs)
    }
    this.requireStrongOwner(token, nowMs)
    if (!this.provisioningConfigured()) deny('PROVISIONING_NOT_CONFIGURED')
    const app = this.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
    if (!app || app.status !== 'APPROVED') deny('APPLICATION_NOT_APPROVED')
    const entitlement = this.db.prepare('SELECT modules_json,status,expires_at FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid)
    if (!entitlement || entitlement.status !== 'ACTIVE' || entitlement.expires_at <= nowMs) {
      deny('TENANT_NOT_ACTIVE')
    }
    if (!JSON.parse(entitlement.modules_json).includes('rehab')) deny('MAIN_SYSTEM_NOT_AUTHORIZED')
    if (!['NOT_CONFIGURED', 'FAILED'].includes(app.provisioning_status)) deny('PROVISIONING_ALREADY_ACTIVE')
    const claimed = this.db.prepare("UPDATE applications SET provisioning_status='PROVISIONING',provisioning_started_at=?,provisioning_error=NULL WHERE id=? AND status='APPROVED' AND provisioning_status=?").run(nowMs, applicationId, app.provisioning_status)
    if (claimed.changes !== 1) return { applicationId, status: 'PROVISIONING' }
    const policy = this.db.prepare('SELECT expires_at,seat_limit FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid)
    if (!policy) deny('ENTITLEMENT_NOT_FOUND')
    return this.#provisionMain(app, { expiresAtMs: policy.expires_at, seatLimit: policy.seat_limit }, credentials, nowMs)
      .then(result => ({ applicationId, ...result }))
  }

  #active(tenantId, installationId, nowMs) {
    validUuid(tenantId)
    validUuid(installationId)
    validMs(nowMs)
    const entitlement = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(tenantId)
    if (!entitlement || entitlement.status !== 'ACTIVE') deny('TENANT_NOT_APPROVED')
    if (entitlement.expires_at <= nowMs) deny('ENTITLEMENT_EXPIRED')
    const installation = this.db.prepare(`SELECT public_pem FROM installations
      WHERE installation_uuid=? AND tenant_uuid=? AND status='ACTIVE'`)
      .get(installationId, tenantId)
    if (!installation) deny('INSTALLATION_NOT_APPROVED')
    return { entitlement, installation }
  }

  challenge({ tenantId, installationId, nowMs }) {
    this.#active(tenantId, installationId, nowMs)
    const nonce = randomBytes(32).toString('base64url')
    this.store.transaction(() => {
      this.db.prepare('DELETE FROM renewal_challenges WHERE expires_at <= ?').run(nowMs)
      const size = this.db.prepare('SELECT COUNT(*) AS n FROM renewal_challenges').get().n
      if (size >= 1024) deny('CHALLENGE_CAPACITY_EXHAUSTED')
      this.db.prepare(`INSERT INTO renewal_challenges
        (nonce_hash,tenant_uuid,installation_uuid,expires_at) VALUES(?,?,?,?)`)
        .run(hashToken(nonce), tenantId, installationId, nowMs + CHALLENGE_MS)
    })
    return { nonce, expiresAt: new Date(nowMs + CHALLENGE_MS).toISOString() }
  }

  issueOnline({ tenantId, installationId, nonce, possessionSignature, nowMs }) {
    const { entitlement, installation } = this.#active(tenantId, installationId, nowMs)
    if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce)) deny('INVALID_CHALLENGE')
    // Consume once in a committed transaction; rejected proofs also burn nonce.
    const challenge = this.store.transaction(() => {
      const challenge = this.db.prepare('SELECT * FROM renewal_challenges WHERE nonce_hash=?')
        .get(hashToken(nonce))
      this.db.prepare('DELETE FROM renewal_challenges WHERE nonce_hash=?').run(hashToken(nonce))
      return challenge
    })
    if (!challenge || challenge.tenant_uuid !== tenantId ||
      challenge.installation_uuid !== installationId ||
      challenge.expires_at <= nowMs) deny('INVALID_CHALLENGE')
    if (!verify(null, renewalMessage(nonce, tenantId, installationId),
      parseKey(installation.public_pem), fromUrl64(possessionSignature))) {
      deny('INSTALLATION_PROOF_FAILED')
    }
    return this.store.transaction(() =>
      this.#issue({ entitlement, tenantId, installationId, nowMs, mode: 'online', actor: 'installation' }))
  }

  issueOffline({ token, tenantId, installationId, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    const { entitlement } = this.#active(tenantId, installationId, nowMs)
    return this.store.transaction(() => {
      const issued = this.#issue({ entitlement, tenantId, installationId, nowMs, mode: 'offline', actor })
      return {
        ...issued,
        // Owner may save this JSON object as a .rehab-license file and deliver
        // it through an independently authenticated channel to the studio.
        licenseFile: {
          schemaVersion: 1, tenantId, installationId,
          token: issued.token, statusProof: issued.statusProof
        }
      }
    })
  }

  #issue({ entitlement, tenantId, installationId, nowMs, mode, actor }) {
    const key = this.db.prepare("SELECT * FROM signing_keys WHERE status='ACTIVE'").get()
    if (!key) deny('NO_ACTIVE_SIGNING_KEY')
    const leaseId = randomUUID()
    const expiresAt = Math.min(entitlement.expires_at, nowMs + MAX_OFFLINE_LEASE_MS)
    const claims = {
      schemaVersion: 1, mode, leaseId, tenantId, installationId,
      issuedAt: new Date(nowMs).toISOString(),
      notBefore: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      entitlementExpiresAt: new Date(entitlement.expires_at).toISOString(),
      revocationEpoch: entitlement.revocation_epoch,
      seatLimit: entitlement.seat_limit,
      maxInstallations: entitlement.max_installations,
      modules: JSON.parse(entitlement.modules_json)
    }
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const signedBytes = Buffer.from(`RHL1.${key.kid}.${payload}`, 'ascii')
    const signer = createPrivateKey(this.vault.decrypt(key.private_encrypted, 'issuer-key:' + key.kid))
    const token = `${signedBytes.toString('ascii')}.${sign(null, signedBytes, signer).toString('base64url')}`
    verifyTenantLicenseLease(token, {
      trustedKeys: new Map([[key.kid, parseKey(key.public_pem)]]),
      tenantId, installationId, nowMs,
      minimumRevocationEpoch: entitlement.revocation_epoch, lastTrustedTimeMs: nowMs
    })
    this.db.prepare(`INSERT INTO license_issues
      (lease_uuid,tenant_uuid,installation_uuid,mode,kid,issued_at,expires_at)
      VALUES(?,?,?,?,?,?,?)`).run(leaseId, tenantId, installationId, mode,
      key.kid, nowMs, expiresAt)
    this.store.audit({ actor, action: 'LEASE_ISSUED', subject: tenantId,
      details: { leaseId, installationId, kid: key.kid, mode, expiresAt }, nowMs })
    return {
      token, expiresAt: claims.expiresAt, leaseId,
      statusProof: this.issueStatusProof({ tenantId, installationId, nowMs })
    }
  }

  // Publicly verifiable owner status, never a bearer credential. An offline
  // terminal can act on its last status proof for at most 72h.
  issueStatusProof({ tenantId, installationId, nowMs }) {
    validUuid(tenantId)
    validUuid(installationId)
    validMs(nowMs)
    const tenant = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?')
      .get(tenantId)
    const device = this.db.prepare('SELECT status FROM installations WHERE tenant_uuid=? AND installation_uuid=?')
      .get(tenantId, installationId)
    if (!tenant || !device) deny('UNKNOWN_INSTALLATION')
    const key = this.db.prepare("SELECT * FROM signing_keys WHERE status='ACTIVE'").get()
    if (!key) deny('NO_ACTIVE_SIGNING_KEY')
    const status = device.status !== 'ACTIVE' ? 'REPLACED'
      : tenant.status !== 'ACTIVE' ? tenant.status
        : tenant.expires_at <= nowMs ? 'EXPIRED' : 'ACTIVE'
    const claims = {
      schemaVersion: 1, tenantId, installationId, status,
      revocationEpoch: tenant.revocation_epoch,
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + MAX_OFFLINE_LEASE_MS).toISOString()
    }
    const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url')
    const prefix = `RHR1.${key.kid}.${encoded}`
    const signer = createPrivateKey(this.vault.decrypt(key.private_encrypted, 'issuer-key:' + key.kid))
    return `${prefix}.${sign(null, Buffer.from(prefix, 'ascii'), signer).toString('base64url')}`
  }

  updateEntitlement({ token, tenantId, policy, reason = '', nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    validUuid(tenantId)
    validatePolicy({ ...policy, nowMs })
    if (typeof reason !== 'string' || reason.length > 240) deny('INVALID_REASON')
    const auditReason = reason.trim()
    const result = this.store.transaction(() => {
      const entitlement = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(tenantId)
      if (!entitlement || entitlement.status !== 'ACTIVE') deny('TENANT_NOT_APPROVED')
      const application = this.db.prepare('SELECT * FROM applications WHERE tenant_uuid=?').get(tenantId)
      const wasAuthorized = JSON.parse(entitlement.modules_json).includes('rehab')
      const authorizesCore = policy.modules.includes('rehab')
      if (wasAuthorized && !authorizesCore && application?.provisioning_status === 'ACTIVE') {
        deny('MAIN_SYSTEM_REVOCATION_REQUIRES_SYNC')
      }
      const newEpoch = entitlement.revocation_epoch + 1
      this.db.prepare(`UPDATE entitlements SET expires_at=?,seat_limit=?,max_installations=?,
        modules_json=?,revocation_epoch=?,updated_at=? WHERE tenant_uuid=?`)
        .run(policy.expiresAtMs, policy.seatLimit, policy.maxInstallations,
          JSON.stringify([...policy.modules].sort()), newEpoch, nowMs, tenantId)
      this.db.prepare('DELETE FROM renewal_challenges WHERE tenant_uuid=?').run(tenantId)
      const provisioned = application?.provisioning_status === 'ACTIVE'
      const needsCoreSync = provisioned && authorizesCore &&
        (entitlement.expires_at !== policy.expiresAtMs || entitlement.seat_limit !== policy.seatLimit ||
          ['PENDING', 'FAILED', 'NOT_CONFIGURED'].includes(application.core_sync_status))
      const syncStatus = needsCoreSync ? (this.provisioningConfigured() ? 'PENDING' : 'NOT_CONFIGURED') : 'NOT_REQUIRED'
      if (!authorizesCore || (!wasAuthorized && authorizesCore && !provisioned)) {
        this.db.prepare('UPDATE applications SET provisioning_status=? WHERE tenant_uuid=?')
          .run(!authorizesCore ? 'NOT_AUTHORIZED' :
            this.provisioningConfigured() ? 'AWAITING_ADMIN_ACTIVATION' : 'NOT_CONFIGURED', tenantId)
      }
      this.db.prepare('UPDATE applications SET core_sync_status=?,core_sync_error=NULL WHERE tenant_uuid=?')
        .run(syncStatus, tenantId)
      this.store.audit({ actor, action: 'ENTITLEMENT_UPDATED', subject: tenantId,
        details: { revocationEpoch: newEpoch, ...policy,
          ...(auditReason ? { reason: auditReason } : {}) }, nowMs })
      return { tenantId, revocationEpoch: newEpoch, coreSyncStatus: syncStatus }
    })
    if (result.coreSyncStatus === 'PENDING') {
      void this.#syncMainEntitlements(tenantId, result.revocationEpoch, policy).catch(() => {})
    }
    return result
  }

  async #syncMainEntitlements(tenantUuid, revision, policy) {
    // Only the private, token-protected main-system endpoint can change the
    // actual tenant. Owner license signing remains independent and auditable.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.provisioning.timeoutMs)
    try {
      const response = await this.coreTransport(`${this.provisioning.baseUrl}/admin-api/system/saas/internal/entitlements/sync`, {
        method: 'POST', redirect: 'error', signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          'x-rehab-provisioning-token': this.provisioning.token
        },
        body: JSON.stringify({
          tenantUuid, revision, expiresAtMs: policy.expiresAtMs, seatLimit: policy.seatLimit
        })
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok || data.code !== 0 || data.data?.status !== 'ACTIVE') {
        throw Error('MAIN_CORE_SYNC_REJECTED')
      }
      this.db.prepare(`UPDATE applications SET core_sync_status='ACTIVE',core_sync_error=NULL
        WHERE tenant_uuid=? AND core_sync_status='PENDING'
        AND (SELECT revocation_epoch FROM entitlements WHERE tenant_uuid=?)=?`)
        .run(tenantUuid, tenantUuid, revision)
      this.store.audit({ actor: 'owner-core-sync', action: 'CORE_ENTITLEMENT_SYNCED',
        subject: tenantUuid, details: { revision }, nowMs: Date.now() })
    } catch (error) {
      // No secrets/provider payloads in the durable status or audit log.
      this.db.prepare(`UPDATE applications SET core_sync_status='FAILED',core_sync_error=?
        WHERE tenant_uuid=? AND core_sync_status='PENDING'
        AND (SELECT revocation_epoch FROM entitlements WHERE tenant_uuid=?)=?`)
        .run(error?.name === 'AbortError' ? 'MAIN_CORE_SYNC_TIMEOUT' : 'MAIN_CORE_SYNC_FAILED',
          tenantUuid, tenantUuid, revision)
    } finally { clearTimeout(timer) }
  }

  setTenantStatus({ token, tenantId, status, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    validUuid(tenantId)
    if (!['ACTIVE', 'SUSPENDED', 'REVOKED'].includes(status)) deny('INVALID_STATUS')
    return this.store.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(tenantId)
      if (!existing) deny('UNKNOWN_TENANT')
      if (existing.status === 'REVOKED' && status !== 'REVOKED') deny('REVOKED_IS_FINAL')
      if (existing.status === status) deny('NO_STATUS_CHANGE')
      const epoch = existing.revocation_epoch + 1
      this.db.prepare('UPDATE entitlements SET status=?,revocation_epoch=?,updated_at=? WHERE tenant_uuid=?')
        .run(status, epoch, nowMs, tenantId)
      this.db.prepare('DELETE FROM renewal_challenges WHERE tenant_uuid=?').run(tenantId)
      this.store.audit({ actor, action: 'TENANT_' + status, subject: tenantId,
        details: { previous: existing.status, epoch }, nowMs })
      return { tenantId, status, revocationEpoch: epoch }
    })
  }

  // No unapproved installation registration through this path: an owner has
  // explicitly verified the new public key proof. Replacement invalidates
  // outstanding leases and old device sessions once revocation snapshot is refreshed.
  replaceInstallation({ token, tenantId, oldInstallationId, newInstallationId,
    newPublicKeyPem, proof, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    validUuid(tenantId)
    validUuid(oldInstallationId)
    validUuid(newInstallationId)
    const newKey = parseKey(newPublicKeyPem)
    if (!verify(null, enrollmentMessage(tenantId, newInstallationId),
      newKey, fromUrl64(proof))) deny('INSTALLATION_PROOF_FAILED')
    return this.store.transaction(() => {
      const old = this.#active(tenantId, oldInstallationId, nowMs)
      if (this.db.prepare('SELECT installation_uuid FROM installations WHERE installation_uuid=?')
        .get(newInstallationId)) deny('INSTALLATION_ALREADY_REGISTERED')
      this.db.prepare("UPDATE installations SET status='REPLACED' WHERE installation_uuid=?")
        .run(oldInstallationId)
      this.db.prepare(`INSERT INTO installations
        (installation_uuid,tenant_uuid,public_pem,status,added_at) VALUES(?,?,?,'ACTIVE',?)`)
        .run(newInstallationId, tenantId, newPublicKeyPem, nowMs)
      const epoch = old.entitlement.revocation_epoch + 1
      this.db.prepare('UPDATE entitlements SET revocation_epoch=?,updated_at=? WHERE tenant_uuid=?')
        .run(epoch, nowMs, tenantId)
      this.db.prepare('DELETE FROM renewal_challenges WHERE tenant_uuid=?').run(tenantId)
      this.store.audit({ actor, action: 'INSTALLATION_REPLACED', subject: tenantId,
        details: { oldInstallationId, newInstallationId, epoch }, nowMs })
      return { tenantId, revocationEpoch: epoch }
    })
  }

  status({ token, tenantId, nowMs }) {
    this.requireOwner(token, nowMs)
    validUuid(tenantId)
    const entitlement = this.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(tenantId)
    if (!entitlement) return null
    return {
      tenantId, status: entitlement.status,
      expiresAt: new Date(entitlement.expires_at).toISOString(),
      seatLimit: entitlement.seat_limit, maxInstallations: entitlement.max_installations,
      modules: JSON.parse(entitlement.modules_json),
      revocationEpoch: entitlement.revocation_epoch
    }
  }

  permissionTenantContext({ token, tenantId, nowMs, strong = false }) {
    const actor = strong ? this.requireStrongOwner(token, nowMs) :
      this.requireOwner(token, nowMs)
    validUuid(tenantId)
    const applications = this.db.prepare(`SELECT id,tenant_uuid,organization,status,
      provisioning_status,main_tenant_id FROM applications WHERE tenant_uuid=?`).all(tenantId)
    if (applications.length !== 1 || applications[0].status !== 'APPROVED' ||
        applications[0].provisioning_status !== 'ACTIVE' ||
        !Number.isSafeInteger(applications[0].main_tenant_id) ||
        applications[0].main_tenant_id <= 0) deny('PERMISSION_TENANT_NOT_ACTIVE')
    const entitlement = this.db.prepare(`SELECT status,expires_at,modules_json
      FROM entitlements WHERE tenant_uuid=?`).get(tenantId)
    if (!entitlement || entitlement.status !== 'ACTIVE' || entitlement.expires_at <= nowMs ||
        !JSON.parse(entitlement.modules_json).includes('rehab')) {
      deny('PERMISSION_TENANT_NOT_ACTIVE')
    }
    return { actor, tenantId: applications[0].main_tenant_id,
      tenantUuid: tenantId, organization: applications[0].organization }
  }

  async permissionCall({ token, tenantId, action, change, previewToken,
    operationId, requestId, nowMs }) {
    const strong = action === 'commit'
    const context = this.permissionTenantContext({ token, tenantId, nowMs, strong })
    if (!this.permissionBridge.configured) deny('PERMISSION_BRIDGE_NOT_CONFIGURED')
    if (action === 'preview') {
      if (!change || typeof change !== 'object' || Array.isArray(change)) {
        deny('INVALID_PREVIEW_REQUEST')
      }
    }
    if (action === 'commit' && (typeof previewToken !== 'string' ||
      previewToken.length < 48 || previewToken.length > 12000)) deny('INVALID_PREVIEW_TOKEN')
    try {
      const result = await this.permissionBridge.request(action,
        { ...context, change, previewToken, operationId, requestId })
      if (action === 'snapshot') {
        if (result.tenantId !== context.tenantId || result.tenantUuid !== context.tenantUuid) {
          deny('PERMISSION_CORE_RESULT_UNKNOWN')
        }
        return { ...result, hepRequest: this.latestHepRequest(tenantId) }
      }
      if (action === 'commit') {
        // Core transaction audit is authoritative. The Owner chain provides
        // a second local approval trail; no bearer, token, or patient data.
        this.store.audit({ actor: context.actor, action: 'OWNER_PERMISSION_COMMITTED',
          subject: tenantId, details: {
            operationId: result.operationId, coreTenantId: context.tenantId,
            status: result.status
          }, nowMs })
      }
      return result
    } catch (error) {
      if (error instanceof PermissionBridgeError &&
          /^[A-Z0-9_]{4,80}$/.test(error.code)) deny(error.code)
      deny('PERMISSION_CORE_RESULT_UNKNOWN')
    }
  }

  latestHepRequest(tenantId) {
    const row = this.db.prepare(`SELECT event_uuid,occurred_at,details_json
      FROM audit_events WHERE subject=? AND action='OWNER_HEP_ENABLEMENT_REQUESTED'
      ORDER BY seq DESC LIMIT 1`).get(tenantId)
    if (!row) return null
    const details = JSON.parse(row.details_json)
    return { requestId:row.event_uuid, requestedAt:row.occurred_at,
      version:details.version, status:'RECORDED_FOR_PLATFORM_REVIEW' }
  }

  // A durable request is NOT an entitlement or a clinical role approval.
  // There is deliberately no write call to Core in this operation.
  async requestHepEnablement({ token, tenantId, version, reason, nowMs }) {
    const context = this.permissionTenantContext({token,tenantId,nowMs,strong:true})
    if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) deny('INVALID_PREVIEW_REQUEST')
    if (typeof reason !== 'string' || reason.trim().length < 5 || reason.trim().length > 240) deny('INVALID_REASON')
    const current = await this.permissionCall({token,tenantId,action:'snapshot',nowMs})
    if (current.version !== version) deny('PERMISSION_VERSION_CONFLICT')
    if (!['PACKAGE_REQUIRED','SHARED_PACKAGE','THERAPIST_REQUIRED','INDEPENDENT_REVIEWER_REQUIRED']
      .includes(current.hepReadiness?.status)) deny('HEP_REQUEST_NOT_APPLICABLE')
    return this.store.transaction(() => {
      const fresh = this.permissionTenantContext({token,tenantId,nowMs:Date.now(),strong:true})
      if (fresh.tenantId !== context.tenantId || fresh.actor !== context.actor) deny('PERMISSION_TENANT_NOT_ACTIVE')
      const previous = this.latestHepRequest(tenantId)
      if (previous?.version === version) return previous
      this.store.audit({actor:context.actor,action:'OWNER_HEP_ENABLEMENT_REQUESTED',
        subject:tenantId,nowMs:Date.now(),details:{coreTenantId:context.tenantId,
          version,status:current.hepReadiness.status,reason:reason.trim()}})
      return this.latestHepRequest(tenantId)
    })
  }

  recordMaintenanceV2Audit({ token, action, revision, digest, mode, evidenceDigest, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    const actions = new Set([
      'INITIALIZE_RECOVERY','ENTER_DRAINING','CONFIRM_FROZEN','START_RECOVERY',
      'PREPARE_NORMAL','COMMIT_NORMAL','RELEASE_NORMAL','SYNC_COMMANDS'
    ])
    if (!actions.has(action) || !Number.isSafeInteger(revision) || revision < 1 ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
        !['DRAINING','FROZEN','RECOVERY','READY','NORMAL'].includes(mode) ||
        (evidenceDigest !== undefined && evidenceDigest !== null &&
          (typeof evidenceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(evidenceDigest)))) {
      deny('INVALID_MAINTENANCE_AUDIT')
    }
    this.store.transaction(() => this.store.audit({
      actor, action: 'MAINTENANCE_V2_' + action,
      subject: 'revision:' + revision + ':' + digest.slice(0, 16),
      details: { digest, mode, evidenceDigest: evidenceDigest ?? null }, nowMs
    }))
    return { status: 'recorded', action, revision }
  }

  audit({ token, nowMs, limit = 100 }) {
    this.requireOwner(token, nowMs)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) deny('INVALID_LIMIT')
    return this.db.prepare(`SELECT event_uuid AS eventId,actor,action,subject,
      details_json AS details,occurred_at AS occurredAt,prev_hash AS prevHash,
      chain_hash AS chainHash FROM audit_events ORDER BY seq DESC LIMIT ?`)
      .all(limit).map(entry => ({ ...entry, details: JSON.parse(entry.details) }))
  }

  signedAuditCheckpoint({ token, nowMs }) {
    const actor = this.requireStrongOwner(token, nowMs)
    return this.store.transaction(() => {
      const signer = this.db.prepare("SELECT * FROM signing_keys WHERE status='ACTIVE'").get()
      if (!signer) deny('NO_ACTIVE_SIGNING_KEY')
      const row = this.db.prepare('SELECT seq,chain_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get()
      const payload = {
        protocol: 'RHA1', sequence: row?.seq ?? 0,
        headHash: row?.chain_hash ?? '0'.repeat(64),
        witnessedAt: new Date(nowMs).toISOString()
      }
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
      const signedBytes = Buffer.from(`RHA1.${signer.kid}.${body}`, 'ascii')
      const privateKey = createPrivateKey(this.vault.decrypt(signer.private_encrypted,
        'issuer-key:' + signer.kid))
      const checkpoint = `${signedBytes.toString('ascii')}.${sign(null,
        signedBytes, privateKey).toString('base64url')}`
      this.store.audit({ actor, action: 'AUDIT_CHECKPOINT_CREATED', subject: 'audit',
        details: { sequence: payload.sequence, headHash: payload.headHash }, nowMs })
      // Operator must anchor a copy in an independent WORM/log retention system.
      return { checkpoint, ...payload, kid: signer.kid }
    })
  }
}