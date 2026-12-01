import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { V6MaintenancePolicy } from './v6-maintenance.mjs'

test('V6 Owner policy fails closed and revocation is immediate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-v6-gate-'))
  const key = generateKeyPairSync('ed25519')
  const check = new V6MaintenancePolicy(dir, key.publicKey.export({
    type: 'spki', format: 'pem'
  }))
  const expires = () => Math.floor(Date.now() / 1000) + 120
  function update(mode, expires_epoch = expires()) {
    const body = Buffer.from(JSON.stringify({
      schema: 'rehab.v6.maintenance/1', window: 'V6QA_20261123', revision: 1,
      mode, expires_epoch, tenant_id: '162',
      subjects: {
        CORE_ADMIN: ['123'], CORE_MEMBER: ['456'], HEP_PATIENT: ['456'],
        HEP_THERAPIST: ['123'], HEP_ADMIN: [], MOTION: ['123']
      }, events: [{
        tenant_id: '162', patient_id: '400', episode_id: '20',
        type: 'HEP_SESSION_COMPLETED'
      }]
    }))
    writeFileSync(join(dir, 'policy.json'), body)
    writeFileSync(join(dir, 'policy.sig'), sign(null, body, key.privateKey).toString('base64'))
  }
  try {
    assert.equal(check.current().mode, 'FROZEN')
    update('TEST')
    assert.equal(check.current().mode, 'TEST')
    assert.equal(check.current().user('CORE_ADMIN', '162', '123'), true)
    assert.equal(check.current().user('CORE_ADMIN', '162', '888'), false)
    assert.equal(check.current().user('CORE_ADMIN', '1', '123'), false)
    assert.equal(check.current().event('162', '400', '20', 'HEP_SESSION_COMPLETED'), true)
    assert.equal(check.current().event('162', '400', '21', 'HEP_SESSION_COMPLETED'), false)
    writeFileSync(join(dir, 'policy.json'), '{"tamper":true}')
    assert.equal(check.current().mode, 'FROZEN')
    update('TEST', expires() - 130)
    assert.equal(check.current().mode, 'FROZEN')
    update('FROZEN')
    assert.equal(check.current().user('CORE_ADMIN', 162, '123'), false)
    update('NORMAL')
    assert.equal(check.current().mode, 'NORMAL')
    assert.equal(check.current().user('CORE_ADMIN', '1', '999'), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
