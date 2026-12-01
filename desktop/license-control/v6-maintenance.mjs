// Signed per-window maintenance writes authorization (same exact-byte Ed25519
// policy.json + policy.sig as Core/HEP/Motion). Never log policy or identities.
import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MaintenanceV2Policy } from './maintenance-v2-policy.mjs'

const MODES = new Set(['NORMAL', 'FROZEN', 'TEST'])
const GROUPS = ['CORE_ADMIN', 'CORE_MEMBER', 'HEP_PATIENT',
  'HEP_THERAPIST', 'HEP_ADMIN', 'MOTION']
const EVENTS = new Set(['HEP_SESSION_COMPLETED', 'HEP_RISK_REPORTED',
  'HEP_RISK_REVIEWED', 'HEP_FEEDBACK_REVIEWED'])
const FROZEN = Object.freeze({ mode: 'FROZEN', user: () => false, event: () => false })

export class V6MaintenancePolicy {
  constructor(directory, publicKeyPem) {
    if (typeof directory !== 'string' || !directory.startsWith('/') || !directory ||
      typeof publicKeyPem !== 'string' || !publicKeyPem) {
      throw new Error('V6 maintenance requires absolute signed-policy directory and key')
    }
    this.directory = directory
    this.key = createPublicKey(publicKeyPem)
    if (this.key.asymmetricKeyType !== 'ed25519') {
      throw new Error('V6 maintenance requires Ed25519 trusted public key')
    }
  }

  static fromEnvironment(env = process.env) {
    // V2 is authoritative when enabled. Never fall back to an old V1
    // NORMAL policy if V2 state is missing, torn, expired or inconsistent.
    if (env.REHAB_MAINTENANCE_V2_ENABLED === 'true') {
      return MaintenanceV2Policy.fromEnvironment(env)
    }
    if (env.REHAB_V6_GATE_ENABLED !== 'true') return null
    const dir = env.REHAB_V6_GATE_DIRECTORY
    const keyFile = env.REHAB_V6_GATE_PUBLIC_KEY_FILE
    if (!dir || !keyFile) throw new Error('Enabled V6 maintenance requires policy and public key')
    return new V6MaintenancePolicy(dir, readFileSync(keyFile, 'utf8'))
  }

  current() {
    try {
      const body = readFileSync(join(this.directory, 'policy.json'))
      const text = readFileSync(join(this.directory, 'policy.sig'), 'ascii').trim()
      if (body.length < 100 || body.length > 16_384 || !/^[A-Za-z0-9+/]{86}==$/.test(text)) {
        return FROZEN
      }
      const signature = Buffer.from(text, 'base64')
      if (signature.length !== 64 || !verify(null, body, this.key, signature)) return FROZEN
      const policy = JSON.parse(body.toString('utf8'))
      const now = Math.floor(Date.now() / 1000)
      if (policy?.schema !== 'rehab.v6.maintenance/1' ||
        !/^[A-Za-z0-9_-]{8,80}$/.test(policy.window ?? '') ||
        !Number.isSafeInteger(policy.revision) || policy.revision <= 0 ||
        !MODES.has(policy.mode) || !Number.isSafeInteger(policy.expires_epoch) ||
        policy.expires_epoch <= now || policy.expires_epoch > now + 7200) return FROZEN
      if (policy.mode === 'TEST') {
        if (policy.tenant_id !== '162' || !policy.subjects ||
          typeof policy.subjects !== 'object' || !Array.isArray(policy.events) ||
          policy.events.length > 6) return FROZEN
        for (const group of GROUPS) {
          const values = policy.subjects[group]
          if (!Array.isArray(values) || values.length > 8 ||
            values.some(id => typeof id !== 'string' || !/^[0-9]{1,20}$/.test(id))) return FROZEN
        }
        for (const event of policy.events) {
          if (event?.tenant_id !== '162' ||
            !/^[0-9]{1,20}$/.test(event.patient_id ?? '') ||
            !/^[0-9]{1,20}$/.test(event.episode_id ?? '') ||
            !EVENTS.has(event.type)) return FROZEN
        }
      }
      return Object.freeze({
        mode: policy.mode,
        user(kind, tenant, subject) {
          return policy.mode === 'NORMAL' ||
            (policy.mode === 'TEST' && String(tenant) === '162' &&
              GROUPS.includes(kind) && policy.subjects[kind].includes(String(subject)))
        },
        event(tenant, patient, episode, type) {
          return policy.mode === 'NORMAL' ||
            (policy.mode === 'TEST' && String(tenant) === '162' &&
              EVENTS.has(type) && policy.events.some(e =>
                e.tenant_id === String(tenant) &&
                e.patient_id === String(patient) &&
                e.episode_id === String(episode) && e.type === type))
        }
      })
    } catch {
      // Missing file, invalid signature, partly deployed policy, expiry,
      // unreadable trusted key all mean FROZEN; never enable trial by default.
      return FROZEN
    }
  }
}
