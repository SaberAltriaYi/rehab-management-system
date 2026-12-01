import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'vue/compiler-sfc'
import ts from 'typescript'

// Exercise the actual SFC handler with isolated form, network and router ports.
// The suite neither authenticates nor connects to an installed instance.
function handler(file, name, ports) {
  const raw = readFileSync(new URL('../src/views/rehab/patient/' + file, import.meta.url), 'utf8')
  const parsed = parse(raw)
  assert.equal(parsed.errors.length, 0)
  const source = ts.createSourceFile(file + '.ts', parsed.descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true)
  const declaration = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .find(item => item.name.getText(source) === name)
  assert.ok(declaration?.initializer, 'Missing production handler: ' + name)
  const js = ts.transpileModule('const action = ' + declaration.initializer.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  return new Function(...Object.keys(ports), js + '; return action;')(...Object.values(ports))
}
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

test('save and view uses one create even while validation is pending', async () => {
  const validation = deferred()
  const formLoading = { value: false }
  const dialogVisible = { value: true }
  const events = []
  let writes = 0
  const save = handler('PatientForm.vue', 'submitForm', {
    formRef: { value: { validate: () => validation.promise } }, formLoading, dialogVisible,
    formType: { value: 'create' }, formData: { value: { name: 'Synthetic patient', selfResponsible: true, createRequestId: 'fixture-key' } },
    canSelfResponsible: { value: true },
    createRehabPatient: async body => { writes++; assert.equal(body.selfResponsible,true); assert.equal(body.createRequestId,'fixture-key'); return { id: 123, patientNo: 'PT123' } },
    message: { success: () => {}, warning: () => {} }, t: x => x,
    emit: (...args) => events.push(args)
  })
  const first = save(true)
  assert.equal(formLoading.value, true)
  await save(false)
  assert.equal(writes, 0)
  validation.resolve(true)
  await first
  assert.equal(writes, 1)
  assert.deepEqual(events, [['success', 123, 'PT123', true]])
  assert.equal(dialogVisible.value, false)
  assert.equal(formLoading.value, false)
})

test('failed validation unlocks without creating or opening a record', async () => {
  const formLoading = { value: false }
  const dialogVisible = { value: true }
  const save = handler('PatientForm.vue', 'submitForm', {
    formRef: { value: { validate: async () => false } }, formLoading, dialogVisible,
    createRehabPatient: () => assert.fail('unexpected write'),
    emit: () => assert.fail('unexpected success')
  })
  await save(true)
  assert.equal(formLoading.value, false)
  assert.equal(dialogVisible.value, true)
})

test('patient detail opens only after matching server readback; denied or mismatched read refreshes instead', async () => {
  const events = []
  let readMode = 'match'
  const after = handler('index.vue', 'afterPatientSaved', {
    getRehabPatient: async id => {
      if (readMode === 'denied') throw new Error('synthetic read refused')
      return { patient: { id: readMode === 'match' ? id : id + 1 } }
    },
    openDetail: id => events.push(['open', id]),
    getList: async () => events.push(['refresh']),
    message: { warning: text => events.push(['warning', text]) }
  })
  await after(123)
  assert.deepEqual(events.splice(0), [['open', 123]])
  for (const mode of ['denied', 'mismatch']) {
    readMode = mode
    await after(123, 'PT123', false)
    assert.equal(events[0][0], 'warning')
    assert.match(events[0][1], /无需重复建档/)
    assert.match(events[0][1], /PT123.*待分配主责/)
    assert.deepEqual(events[1], ['refresh'])
    assert.equal(events.length, 2)
    events.length = 0
  }
  await after()
  assert.deepEqual(events, [['refresh']])
})

test('failed network retry preserves create intent and never emits successful navigation before receipt', async () => {
  const formData = { value: { name: 'Synthetic', selfResponsible: true, createRequestId: 'stable-key' } }
  const formLoading = { value: false }, dialogVisible = { value: true }, events = [], requests = []
  const save = handler('PatientForm.vue', 'submitForm', {
    formRef: { value: { validate: async () => true } }, formLoading, dialogVisible, formData,
    formType: { value: 'create' }, canSelfResponsible: { value: true },
    createRehabPatient: async body => { requests.push({...body}); if(requests.length===1) throw Error('synthetic response lost'); return {id:123,patientNo:'PT123'} },
    message: { success() {}, warning() {} }, t: x => x, emit: (...args) => events.push(args)
  })
  await assert.rejects(save(true), /response lost/)
  assert.equal(dialogVisible.value,true)
  assert.equal(events.length,0)
  await save(true)
  assert.deepEqual(requests[0],requests[1])
  assert.deepEqual(events,[['success',123,'PT123',true]])
})
