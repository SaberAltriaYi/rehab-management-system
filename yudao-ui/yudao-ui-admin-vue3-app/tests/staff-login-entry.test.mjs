import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveStaffPostLoginPath } from '../src/utils/staffLoginEntry.ts'

test('one staff login preserves an internal assessment destination', () => {
  assert.equal(resolveStaffPostLoginPath({ redirect: '/rehab/assessment?patientId=42' }),
    '/rehab/assessment?patientId=42')
})

test('legacy assessment entry returns to the assessment workspace', () => {
  assert.equal(resolveStaffPostLoginPath({ entry: 'assessment' }), '/rehab/assessment')
})

test('default staff login enters the main system', () => {
  assert.equal(resolveStaffPostLoginPath({}), '/index')
})

test('external and authentication redirects are rejected', () => {
  for (const redirect of [
    'https://evil.example', '//evil.example/path', '/\\\\evil.example',
    '/login', '/register', '/owner/register', '/saas/register', 'javascript:alert(1)'
  ]) assert.equal(resolveStaffPostLoginPath({ redirect }), '/index', redirect)
})

test('non-string and control-character redirects are rejected', () => {
  assert.equal(resolveStaffPostLoginPath({ redirect: ['//evil.example'] }), '/index')
  assert.equal(resolveStaffPostLoginPath({ redirect: '/index\nhttps://evil.example' }), '/index')
})
