import { RuleAError } from './unified-registration.mjs'
// Minimal independent HTTPS owner-control API.
// Does NOT proxy any patient or clinic application data.
import http from 'node:http'
import https from 'node:https'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { LicensingServiceError } from './service.mjs'
import { V6MaintenancePolicy } from './v6-maintenance.mjs'
import { readMaintenanceView, ownerStartupBuild } from './maintenance-status-view.mjs'

const BODY_LIMIT = 16 * 1024
const limiter = new Map()
const recoveryChallenges = new Map()
const PRIVATE_ENDPOINT = /^\/owner\/v1\//
const PUBLIC_PREFIX = /^(\/license\/v1|\/public\/v1)\//
// No authentication state, secrets or clinical records in these immutable
// browser assets. Owner data APIs continue to require MFA bearer on every call.
const CONSOLE_ASSETS = Object.freeze({
  '/owner/console': ['index.html', 'text/html; charset=utf-8'],
  '/owner/console/app.mjs': ['app.mjs', 'text/javascript; charset=utf-8'],
  '/owner/console/permissions.mjs': ['permissions.mjs', 'text/javascript; charset=utf-8'],
  '/owner/console/policy.mjs': ['policy.mjs', 'text/javascript; charset=utf-8'],
  '/owner/console/maintenance.mjs': ['maintenance.mjs', 'text/javascript; charset=utf-8'],
  '/owner/console/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/owner/console/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8'],
  '/owner/console/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/owner/recovery': ['recovery.html', 'text/html; charset=utf-8'],
  '/owner/recovery.mjs': ['recovery.mjs', 'text/javascript; charset=utf-8'],
  '/owner/register': ['register.html', 'text/html; charset=utf-8'],
  '/owner/register.mjs': ['register.mjs', 'text/javascript; charset=utf-8']
})
function writeConsoleAsset(res, path) {
  const [file, type] = CONSOLE_ASSETS[path]
  const contents = readFileSync(new URL('./console/' + file, import.meta.url))
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; upgrade-insecure-requests"
  })
  res.end(contents)
}

function restricted(ip, path, nowMs) {
  const key = `${ip}:${path}`
  for (const [k, v] of limiter) if (v.until < nowMs) limiter.delete(k)
  if (limiter.size > 4096) return true
  const v = limiter.get(key) ?? { count: 0, until: nowMs + 60_000 }
  if (nowMs > v.until) { v.count = 0; v.until = nowMs + 60_000 }
  ++v.count
  limiter.set(key, v)
  return v.count > (path.includes('/login') || path.includes('/mfa/recover') ||
    path.includes('/core-admin-recovery/') ? 12 : 60)
}
function writeJson(res, status, value) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY'
  })
  res.end(JSON.stringify(value))
}
async function readJson(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new LicensingServiceError('JSON_CONTENT_TYPE_REQUIRED')
  }
  const parts = []
  let n = 0
  for await (const chunk of req) {
    n += chunk.length
    if (n > BODY_LIMIT) throw new LicensingServiceError('BODY_TOO_LARGE')
    parts.push(chunk)
  }
  let body
  try {
    body = JSON.parse(Buffer.concat(parts).toString('utf8'))
  } catch {
    throw new LicensingServiceError('INVALID_JSON')
  }
  if (!body || Array.isArray(body) || typeof body !== 'object') {
    throw new LicensingServiceError('INVALID_JSON')
  }
  return body
}
function fieldsOnly(body, fields) {
  if (Object.keys(body).some(name => !fields.includes(name))) {
    throw new LicensingServiceError('UNRECOGNIZED_INPUT_FIELD')
  }
}
function bearer(req) {
  const h = req.headers.authorization
  if (typeof h !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(h)) {
    throw new LicensingServiceError('OWNER_UNAUTHORIZED')
  }
  return h.slice(7)
}
function policy(body) {
  const p = body.policy
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw new LicensingServiceError('INVALID_POLICY')
  }
  fieldsOnly(p, ['expiresAtMs', 'seatLimit', 'maxInstallations', 'modules'])
  return p
}
const loopback = ip => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)

// If the local operator arrived through an unsupported hostname or a stale
// forwarded address, redirect the LOGIN DOCUMENT to the configured canonical
// HTTPS origin before the password/TOTP form is ever displayed.
// This is only a document navigation. Owner APIs still reject other Origins.
export function canonicalOwnerPageRedirect(path, host, permittedOrigins, hasTls) {
  if (!hasTls || !permittedOrigins?.length ||
      !['/owner/console', '/owner/register', '/owner/recovery'].includes(path) ||
      typeof host !== 'string') return null
  const allowedHosts = permittedOrigins.map(origin => new URL(origin).host)
  if (allowedHosts.includes(host)) return null
  return new URL(path, permittedOrigins[0]).toString()
}


export function createOwnerControlServer(service, {
  tlsOptions,
  allowInsecureLoopbackForTests = false,
  permittedBrowserOrigin = null,
  adminRecoveryEnabled = false,
  adminRecoveryUntilMs,
  maintenanceGate = undefined,
  maintenancePeerReadback = undefined,
  maintenanceStatusReadback = undefined,
  maintenanceBuildObservations = undefined
} = {}) {
  if (!tlsOptions && !allowInsecureLoopbackForTests) {
    throw new Error('Owner control API requires TLS by default')
  }
  // Explicit option is injected only for isolated QA. Production uses the
  // same signed directory and trusted Ed25519 public key as Core/HEP/Motion.
  const v6Gate = maintenanceGate === undefined
    ? V6MaintenancePolicy.fromEnvironment()
    : maintenanceGate
  service.maintenancePeerReadback=maintenancePeerReadback
  const effectiveMaintenance=()=>v6Gate?.currentWithPeers
    ? v6Gate.currentWithPeers(maintenancePeerReadback) : v6Gate?.current()
  const ownerBuild=ownerStartupBuild()
  let v6Active = 0
  const permittedOrigins = permittedBrowserOrigin === null ? null :
    Array.isArray(permittedBrowserOrigin) ? permittedBrowserOrigin : [permittedBrowserOrigin]
  if (permittedOrigins !== null &&
    (permittedOrigins.length < 1 ||
    permittedOrigins.some(origin => {
      if (typeof origin !== 'string') return true
      try {
        const value = new URL(origin)
        return value.protocol !== 'https:' || value.origin !== origin ||
          Boolean(value.username || value.password)
      } catch { return true }
    }))) {
    throw new Error('Browser origin must be an exact HTTPS origin')
  }
  const handle = async (req, res) => {
    const nowMs = Date.now()
    // Production recovery grants expire even while launchd stays running.
    // Synthetic HTTP tests can omit the window for deterministic fixtures.
    const adminRecoveryOpen = adminRecoveryEnabled && (
      (allowInsecureLoopbackForTests && !tlsOptions && adminRecoveryUntilMs === undefined) ||
      (Number.isSafeInteger(adminRecoveryUntilMs) && nowMs < adminRecoveryUntilMs)
    )
    const path = req.url
    try {
      if (typeof path !== 'string' || path.length > 256 ||
        path.includes('?') || path.includes('#') ||
        !(PRIVATE_ENDPOINT.test(path) || PUBLIC_PREFIX.test(path) ||
          path === '/' || path === '/owner' || path === '/owner/login' ||
          path === '/health' || path === '/internal/v6/maintenance/status' ||
          Object.hasOwn(CONSOLE_ASSETS, path))) {
        return writeJson(res, 404, { error: 'NOT_FOUND' })
      }
      if (!tlsOptions && !loopback(req.socket.remoteAddress)) {
        return writeJson(res, 403, { error: 'TLS_REQUIRED' })
      }
      if (req.headers.origin && !permittedOrigins?.includes(req.headers.origin)) {
        return writeJson(res, 403, { error: 'CROSS_ORIGIN_FORBIDDEN' })
      }
      if (req.method === 'OPTIONS') return writeJson(res, 405, { error: 'NOT_ALLOWED' })
      // These exact POST endpoints are read-only; the query credential stays
      // in the body rather than a URL, including during a maintenance freeze.
      const registrationRead = req.method === 'POST' &&
        ['/public/v1/applications/status','/public/v1/applications/submission-status'].includes(path)
      const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !registrationRead
      if (mutation && v6Gate) {
        const policy = await effectiveMaintenance()
        if (policy.mode !== 'NORMAL' && ![
          '/owner/v1/login', '/owner/v1/step-up', '/owner/v1/logout',
          '/owner/v1/maintenance-v2/audit'
        ].includes(path)) {
          return writeJson(res, 503, { error: 'MAINTENANCE_WRITE_FROZEN' })
        }
        // HTTP admission is tracked until response finish. Freeze controller
        // must wait for all prior in-flight requests before recording a
        // quiescent snapshot; no timer or client header overrides this.
        if (policy.mode === 'NORMAL') {
          ++v6Active
          const recheck=await effectiveMaintenance()
          if (recheck.mode !== 'NORMAL' || recheck.revision!==policy.revision ||
            recheck.digest!==policy.digest) {
            --v6Active
            return writeJson(res, 503, { error: 'MAINTENANCE_WRITE_FROZEN' })
          }
          res.once('finish', () => { --v6Active })
        }
      }
      if (path === '/internal/v6/maintenance/status' && req.method === 'GET') {
        if (!loopback(req.socket.remoteAddress)) return writeJson(res, 404, { error: 'NOT_FOUND' })
        const state = await effectiveMaintenance()
        return writeJson(res, 200, {
          schema: state?.schema ?? null,
          deployment: state?.deployment ?? null,
          mode: state?.mode ?? 'NORMAL',
          trusted: state?.trusted ?? true,
          revision: state?.revision ?? null,
          digest: state?.digest ?? null,
          operation_id: state?.operationId ?? null,
          action: state?.action ?? null,
          awaiting_coordinator: state?.awaitingCoordinator ?? false,
          active_business_writes: v6Active,
          observed_at_ms: Date.now(),
          reason: state?.reason ?? null
        })
      }
      const canonicalPage = req.method === 'GET' && loopback(req.socket.remoteAddress)
        ? canonicalOwnerPageRedirect(path, req.headers.host, permittedOrigins, Boolean(tlsOptions))
        : null
      if (canonicalPage) {
        res.writeHead(302, {
          Location: canonicalPage,
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff'
        })
        return res.end()
      }
      if (restricted(req.socket.remoteAddress, path, nowMs)) {
        return writeJson(res, 429, { error: 'RATE_LIMITED' })
      }
      if (path === '/' || path === '/owner' || path === '/owner/login') {
        if (req.method !== 'GET') return writeJson(res, 405, { error: 'NOT_ALLOWED' })
        res.writeHead(302, {
          Location: '/owner/console',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff'
        })
        return res.end()
      }
      if (Object.hasOwn(CONSOLE_ASSETS, path)) {
        if (req.method !== 'GET') return writeJson(res, 405, { error: 'NOT_ALLOWED' })
        return writeConsoleAsset(res, path)
      }
      if (path === '/health' && req.method === 'GET') {
        return writeJson(res, 200, { status: 'ok' })
      }
      if (path === '/license/v1/issuers' && req.method === 'GET') {
        return writeJson(res, 200, { issuers: service.trustedIssuerKeys() })
      }
      if (path === '/public/v1/applications' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['organization', 'applicationKind', 'requestKey', 'contactName',
          'contactPhone', 'contactEmail', 'region', 'note', 'credentials'])
        if(b.credentials)fieldsOnly(b.credentials,['username','password'])
        return writeJson(res, 201, await service.submitBoundPublicApplication({ ...b, nowMs }))
      }
      if (path === '/public/v1/applications/status' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['applicationId', 'statusToken'])
        return writeJson(res, 200, service.publicApplicationStatus({ ...b, nowMs }))
      }
      if (path === '/public/v1/applications/submission-status' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['requestKey'])
        return writeJson(res, 200, service.publicSubmissionStatus({requestKey:b.requestKey,nowMs}))
      }
      if (path === '/public/v1/applications/resubmit' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['applicationId', 'statusToken', 'organization', 'contactName',
          'contactPhone', 'contactEmail', 'region'])
        return writeJson(res, 200, service.resubmitPublicApplication({ ...b, nowMs }))
      }
      if (path === '/public/v1/applications/activate' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['applicationId', 'statusToken', 'activationSecret', 'credentials'])
        return writeJson(res, 200, await service.activatePublicApplication({ ...b, nowMs }))
      }
      if (path === '/license/v1/applications' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'installationId', 'installationPublicKeyPem', 'possessionSignature', 'organization'])
        return writeJson(res, 201, service.submitApplication({ ...b, nowMs }))
      }
      if (path === '/license/v1/challenges' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'installationId'])
        return writeJson(res, 200, service.challenge({ ...b, nowMs }))
      }
      if (path === '/license/v1/status' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'installationId'])
        return writeJson(res, 200, { statusProof: service.issueStatusProof({ ...b, nowMs }) })
      }
      if (path === '/license/v1/leases/online' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'installationId', 'nonce', 'possessionSignature'])
        return writeJson(res, 200, service.issueOnline({ ...b, nowMs }))
      }
      if (path === '/owner/v1/login' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['username', 'password', 'totp'])
        return writeJson(res, 200, await service.login({ ...b, nowMs }))
      }
      if (path === '/owner/v1/mfa/recovery/challenge' && req.method === 'GET') {
        if (!loopback(req.socket.remoteAddress)) return writeJson(res, 403, { error: 'LOOPBACK_REQUIRED' })
        for (const [challenge, item] of recoveryChallenges) {
          if (item.expiresAt <= nowMs) recoveryChallenges.delete(challenge)
        }
        const challenge = randomBytes(32).toString('base64url')
        recoveryChallenges.set(challenge, {
          expiresAt: nowMs + 5 * 60_000, ip: req.socket.remoteAddress
        })
        return writeJson(res, 200, {
          challenge, expiresAt: new Date(nowMs + 5 * 60_000).toISOString()
        })
      }
      if (path === '/owner/v1/mfa/recover' && req.method === 'POST') {
        if (!loopback(req.socket.remoteAddress)) return writeJson(res, 403, { error: 'LOOPBACK_REQUIRED' })
        const b = await readJson(req)
        fieldsOnly(b, ['challenge', 'username', 'password', 'confirmation'])
        const pending = recoveryChallenges.get(b.challenge)
        recoveryChallenges.delete(b.challenge)
        if (!pending || pending.expiresAt <= nowMs || pending.ip !== req.socket.remoteAddress) {
          throw new LicensingServiceError('INVALID_RECOVERY_CHALLENGE')
        }
        return writeJson(res, 200, await service.recoverMfa({ ...b, nowMs }))
      }
      // Loopback launcher redemption: a single-use, challenge-bound approval.
      // Refuse browser requests even from the legitimate Owner origin.
      if (path === '/owner/v1/core-admin-recovery/redeem' && req.method === 'POST') {
        if (!adminRecoveryOpen) return writeJson(res, 404, { error: 'NOT_FOUND' })
        if (!loopback(req.socket.remoteAddress) || req.headers.origin) {
          return writeJson(res, 403, { error: 'LOCAL_LAUNCHER_ONLY' })
        }
        const b = await readJson(req)
        fieldsOnly(b, ['authorizationCode', 'deviceChallenge'])
        return writeJson(res, 200, service.redeemCoreAdminRecovery({ ...b, nowMs }))
      }
      if (path === '/owner/v1/core-admin-recovery/authorize' && !adminRecoveryOpen) {
        return writeJson(res, 404, { error: 'NOT_FOUND' })
      }
      // Every owner operation must carry an MFA-authenticated bearer session.
      // Never accept owner flag, role or TOTP bypass from user-supplied JSON.
      if (!PRIVATE_ENDPOINT.test(path)) return writeJson(res, 404, { error: 'NOT_FOUND' })
      const token = bearer(req)
      service.requireOwner(token, nowMs)
      if (path === '/owner/v1/maintenance-status' && req.method === 'GET') {
        // Build observations are independent of expected versions and never
        // authorize writes. A failed local inspection must remain unknown.
        let builds={}
        try {
          builds=typeof maintenanceBuildObservations==='function'
            ? await maintenanceBuildObservations() : (maintenanceBuildObservations??{})
        } catch { /* keep unknown */ }
        return writeJson(res,200,await readMaintenanceView({
          gate:v6Gate,readOwner:effectiveMaintenance,readPeer:maintenanceStatusReadback,
          builds,ownerBuild
        }))
      }
      if (path === '/owner/v1/logout' && req.method === 'POST') {
        service.logout(token, nowMs)
        return writeJson(res, 200, { status: 'logged-out' })
      }
      if (path === '/owner/v1/step-up' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['totp'])
        return writeJson(res, 200, service.stepUp({ token, totp: b.totp, nowMs }))
      }
      if (path === '/owner/v1/maintenance-v2/audit' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['action', 'revision', 'digest', 'mode', 'evidenceDigest'])
        return writeJson(res, 200, service.recordMaintenanceV2Audit({ token, ...b, nowMs }))
      }
      if (path === '/owner/v1/core-admin-recovery/authorize' && req.method === 'POST') {
        if (!adminRecoveryOpen) return writeJson(res, 404, { error: 'NOT_FOUND' })
        if (!loopback(req.socket.remoteAddress)) return writeJson(res, 403, { error: 'LOOPBACK_REQUIRED' })
        const b = await readJson(req)
        fieldsOnly(b, ['deviceChallenge', 'confirmation'])
        return writeJson(res, 200, service.authorizeCoreAdminRecovery({ token, ...b, nowMs }))
      }
      if (path === '/owner/v1/applications' && req.method === 'GET') {
        return writeJson(res, 200, {
          applications: service.applicationList({ token, nowMs }),
          adminRecoveryEnabled: adminRecoveryOpen,
          // This is only a capability flag. Never expose the provisioning URL,
          // token or plan/package identifiers to the browser.
          provisioningConfigured: service.provisioningConfigured(),
          activationEmailConfigured: service.activationEmailConfigured()
        })
      }
      // The browser only supplies the Owner application UUID. The Core tenant
      // id and the actor are always derived from the authenticated Owner store.
      const hepRequest = /^\/owner\/v1\/tenants\/([0-9a-f-]{36})\/hep-enable-request$/.exec(path)
      if (hepRequest) {
        if (req.method !== 'POST') return writeJson(res,405,{error:'NOT_ALLOWED'})
        const body = await readJson(req)
        fieldsOnly(body,['version','reason'])
        return writeJson(res,200,await service.requestHepEnablement({
          token,tenantId:hepRequest[1],version:body.version,reason:body.reason,nowMs
        }))
      }
      const managedPermissions = /^\/owner\/v1\/tenants\/([0-9a-f-]{36})\/permissions\/(snapshot|preview|commit|history|restore-preview)$/.exec(path)
      if (managedPermissions) {
        const action = managedPermissions[2]
        const reading = action === 'snapshot' || action === 'history'
        if (req.method !== (reading ? 'GET' : 'POST')) {
          return writeJson(res, 405, { error: 'NOT_ALLOWED' })
        }
        const input = reading ? {} : await readJson(req)
        fieldsOnly(input, action === 'preview' ? ['change'] :
          action === 'commit' ? ['previewToken'] :
            action === 'restore-preview' ? ['operationId', 'requestId'] : [])
        const data = await service.permissionCall({
          token, tenantId: managedPermissions[1], action,
          change: input.change, previewToken: input.previewToken,
          operationId: input.operationId, requestId: input.requestId, nowMs
        })
        return writeJson(res, 200, data)
      }
      if (path === '/owner/v1/signing-keys/rotate' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, [])
        return writeJson(res, 200, service.rotateKey({ token, nowMs }))
      }
      const retire = /^\/owner\/v1\/signing-keys\/([a-zA-Z0-9._-]+)\/retire$/.exec(path)
      if (retire && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, [])
        service.retireVerificationKey({ token, kid: retire[1], nowMs })
        return writeJson(res, 200, { status: 'retired' })
      }
      const compromised = /^\/owner\/v1\/signing-keys\/([a-zA-Z0-9._-]+)\/emergency-revoke$/.exec(path)
      if (compromised && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, [])
        return writeJson(res, 200, service.emergencyRevokeSigner({
          token, kid: compromised[1], nowMs
        }))
      }
      const application = /^\/owner\/v1\/applications\/([0-9a-f-]{36})\/(approve|reject|request-info)$/.exec(path)
      const pendingDelete = /^\/owner\/v1\/applications\/([0-9a-f-]{36})\/delete$/.exec(path)
      if (pendingDelete && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['reason'])
        return writeJson(res, 200, service.deletePendingApplication({
          token, applicationId: pendingDelete[1], reason: b.reason, nowMs
        }))
      }
      if (application && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, application[2] === 'approve' ? ['reason', 'policy', 'verification'] : ['reason'])
        return writeJson(res, 200, await service.decideApplication({
          token, applicationId: application[1],
          decision: application[2] === 'approve' ? 'APPROVED' : application[2] === 'reject' ? 'REJECTED' : 'NEEDS_INFO',
          reason: b.reason, verification: b.verification, policy: application[2] === 'approve' ? policy(b) : null, nowMs
        }))
      }
      const activationProof = /^\/owner\/v1\/applications\/([0-9a-f-]{36})\/activation-proof$/.exec(path)
      if (activationProof && req.method === 'POST') {
        const b = await readJson(req); fieldsOnly(b, ['action'])
        return writeJson(res, 200, service.manageActivationProof({token,applicationId:activationProof[1],action:b.action,nowMs}))
      }
      const retry = /^\/owner\/v1\/applications\/([0-9a-f-]{36})\/retry-provision$/.exec(path)
      if (retry && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['credentials'])
        return writeJson(res, 200, await service.retryProvision({ token, applicationId: retry[1], credentials: b.credentials, nowMs }))
      }
      const activationNotice = /^\/owner\/v1\/applications\/([0-9a-f-]{36})\/send-activation-email$/.exec(path)
      if (activationNotice && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, [])
        return writeJson(res, 200, await service.sendActivationMail({
          token, applicationId: activationNotice[1], nowMs
        }))
      }
      const status = /^\/owner\/v1\/tenants\/([0-9a-f-]{36})$/.exec(path)
      if (status && req.method === 'GET') {
        return writeJson(res, 200, { tenant: service.status({ token, tenantId: status[1], nowMs }) })
      }
      const change = /^\/owner\/v1\/tenants\/([0-9a-f-]{36})\/(policy|status)$/.exec(path)
      if (change && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, change[2] === 'policy' ? ['policy', 'reason'] : ['status'])
        return writeJson(res, 200, change[2] === 'policy'
          ? service.updateEntitlement({ token, tenantId: change[1], policy: policy(b), reason: b.reason, nowMs })
          : service.setTenantStatus({ token, tenantId: change[1], status: b.status, nowMs }))
      }
      if (path === '/owner/v1/installations/replace' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'oldInstallationId', 'newInstallationId', 'newPublicKeyPem', 'proof'])
        return writeJson(res, 200, service.replaceInstallation({ token, ...b, nowMs }))
      }
      if (path === '/owner/v1/leases/offline' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, ['tenantId', 'installationId'])
        return writeJson(res, 200, service.issueOffline({ token, ...b, nowMs }))
      }
      if (path === '/owner/v1/audit' && req.method === 'GET') {
        return writeJson(res, 200, { audit: service.audit({ token, nowMs }),
          integrityVerified: service.store.verifyAuditChain() })
      }
      if (path === '/owner/v1/audit/checkpoint' && req.method === 'POST') {
        const b = await readJson(req)
        fieldsOnly(b, [])
        return writeJson(res, 200, service.signedAuditCheckpoint({ token, nowMs }))
      }
      return writeJson(res, 404, { error: 'NOT_FOUND' })
    } catch (error) {
      const code = error instanceof LicensingServiceError || error instanceof RuleAError ? error.code : 'INTERNAL_ERROR'
      const status = code === 'OWNER_UNAUTHORIZED' || code === 'INVALID_OWNER_CREDENTIALS' ||
        code === 'OWNER_STEP_UP_REQUIRED' ? 401
        : code === 'OWNER_ALREADY_PROVISIONED' || code === 'APPLICATION_ALREADY_EXISTS' ||
          code === 'APPLICATION_NOT_PENDING' || code === 'APPLICATION_HAS_LICENSE' ||
          code === 'IDEMPOTENCY_KEY_REUSED' || code === 'TENANT_NOT_APPROVED' ||
          code === 'PERMISSION_TENANT_NOT_ACTIVE' ||
          code === 'TENANT_SCOPE_MISMATCH' ||
          code === 'TENANT_SUBSCRIPTION_INACTIVE' ||
          code === 'TENANT_PACKAGE_INACTIVE' ||
          code === 'PERMISSION_VERSION_CONFLICT' || code === 'PREVIEW_EXPIRED' ||
          code === 'RESTORE_HAS_DEPENDENT_CHANGES' || code === 'SHARED_PACKAGE_NEEDS_SPLIT' ||
          code === 'CHALLENGE_CAPACITY_EXHAUSTED' || code === 'TENANT_NOT_ACTIVE' ? 409
          : code === 'APPLICATION_NOT_FOUND' ? 404
          : code === 'INTERNAL_ERROR' ? 500
            : code === 'PERMISSION_CORE_RESULT_UNKNOWN' || code === 'CORE_CREDENTIAL_PREBIND_UNAVAILABLE' || code === 'PROVISIONING_NOT_CONFIGURED' ? 503 : 400
      // Never serialize exception details, bearer tokens or request bodies.
      return writeJson(res, status, { error: code })
    }
  }
  const server = tlsOptions ? https.createServer(tlsOptions, handle) : http.createServer(handle)
  Object.defineProperty(server, 'v6ActiveBusinessWrites', {
    configurable: false, enumerable: false, get: () => v6Active
  })
  // For tests, the only allowed cleartext listener is explicit loopback.
  if (!tlsOptions) {
    const originalListen = server.listen.bind(server)
    server.listen = (...args) => {
      const host = typeof args[1] === 'string' ? args[1] : null
      if (host !== '127.0.0.1' && host !== '::1') {
        throw new Error('Insecure owner API may only bind loopback in tests')
      }
      return originalListen(...args)
    }
  }
  return server
}