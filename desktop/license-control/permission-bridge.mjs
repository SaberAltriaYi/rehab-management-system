// Separate machine identity for the Owner permission workbench. Never forward
// the browser Owner bearer to Core, and never relay credentials/patient data.
import { secureProvisioningOrigin } from './service.mjs'

const ALLOWED = new Set(['snapshot','preview','commit','history','restore-preview'])

export class PermissionBridgeError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export class OwnerPermissionBridge {
  constructor({ enabled = process.env.REHAB_OWNER_PERMISSION_ENABLED === 'true',
    baseUrl = process.env.REHAB_MAIN_PROVISIONING_URL,
    machineToken = process.env.REHAB_OWNER_PERMISSION_TOKEN,
    provisioningToken = process.env.REHAB_MAIN_PROVISIONING_TOKEN,
    timeoutMs = 10000, transport = fetch } = {}) {
    this.enabled = enabled === true
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '')
    this.machineToken = machineToken
    this.independentIdentityConfigured = typeof machineToken === 'string' &&
      machineToken.length >= 32 && machineToken !== provisioningToken
    this.timeoutMs = Math.max(1000, Math.min(30000, timeoutMs))
    this.transport = transport
  }
  get configured() {
    return this.enabled && secureProvisioningOrigin(this.baseUrl) &&
      this.independentIdentityConfigured
  }
  async request(action, { tenantUuid, tenantId, actor, change, previewToken,
    operationId, requestId } = {}) {
    if (!this.configured) throw new PermissionBridgeError('PERMISSION_BRIDGE_NOT_CONFIGURED')
    if (!ALLOWED.has(action)) throw new PermissionBridgeError('INVALID_PERMISSION_ACTION')
    if (!Number.isSafeInteger(tenantId) || tenantId <= 0 ||
        !/^[0-9a-f-]{36}$/.test(tenantUuid || '') ||
        !/^[a-zA-Z0-9._-]{4,40}$/.test(actor || '')) {
      throw new PermissionBridgeError('INVALID_PERMISSION_SCOPE')
    }
    const request = { tenantId, tenantUuid, actor }
    if (action === 'preview') request.change = change
    if (action === 'commit') request.previewToken = previewToken
    if (action === 'restore-preview') Object.assign(request, { operationId, requestId })
    let response
    try {
      response = await this.transport(
        this.baseUrl + '/admin-api/system/saas/internal/permissions/' + action,
        { method: 'POST', redirect: 'error', cache: 'no-store',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: { 'Content-Type': 'application/json',
            'X-Rehab-Owner-Permissions-Token': this.machineToken },
          body: JSON.stringify(request) }
      )
    } catch {
      // A timeout can occur AFTER a successful commit; caller must query
      // history with the same requestId before attempting a retry.
      throw new PermissionBridgeError('PERMISSION_CORE_RESULT_UNKNOWN')
    }
    let result
    try { result = await response.json() } catch {
      throw new PermissionBridgeError('PERMISSION_CORE_RESULT_UNKNOWN')
    }
    if (!response.ok || result?.code !== 0) {
      const code = String(result?.msg || 'PERMISSION_CORE_REJECTED')
      // Core only returns its allow-listed error code, never SQL or stack.
      if (!/^[A-Z0-9_]{4,80}$/.test(code)) {
        throw new PermissionBridgeError('PERMISSION_CORE_REJECTED')
      }
      throw new PermissionBridgeError(code)
    }
    if (!result.data || typeof result.data !== 'object') {
      throw new PermissionBridgeError('PERMISSION_CORE_RESULT_UNKNOWN')
    }
    return result.data
  }
}
