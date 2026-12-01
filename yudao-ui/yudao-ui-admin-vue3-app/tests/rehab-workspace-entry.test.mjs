import test from 'node:test'
import assert from 'node:assert/strict'
import { rehabWorkspaceEntries } from '../src/utils/rehabWorkspaceEntry.ts'
test('empty institution gives patient creation priority and separate staff entry', () => {
  const entries = rehabWorkspaceEntries(new Set(['rehab:patient:view','rehab:patient:create','rehab:motion:query','rehab:hep:workspace:view']), ['tenant_admin'], 0)
  assert.equal(entries[0].label, '建立首位患者')
  assert.deepEqual(entries.map(x => x.path), ['/rehab/patient','/saas/staff','/rehab/motion','/rehab/hep'])
})
test('missing permissions never imply new clinical or admin access', () => {
  assert.deepEqual(rehabWorkspaceEntries(new Set(), [], 0), [])
  assert.deepEqual(rehabWorkspaceEntries(new Set(['rehab:patient:view']), ['tenant_rehab_therapist'], 0), [{path:'/rehab/patient',label:'患者管理'}])
})
test('unknown or nonempty total does not claim first patient', () => {
  const permissions = new Set(['rehab:patient:view','rehab:patient:create'])
  assert.equal(rehabWorkspaceEntries(permissions, [], undefined)[0].label, '患者管理')
  assert.equal(rehabWorkspaceEntries(permissions, [], 1)[0].label, '患者管理')
})
