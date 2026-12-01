import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { ASSESSMENT_TYPE_OPTIONS } from '../src/views/rehab/assessment/config/assessmentTypeOptions.ts'

// Run the actual handlers with isolated router/read ports; not a browser or a live session.
function handler(file, name, ports) {
  const raw = readFileSync(new URL('../src/views/rehab/' + file, import.meta.url), 'utf8')
  const parsed = parse(raw)
  assert.equal(parsed.errors.length, 0)
  const source = ts.createSourceFile(file + '.ts', parsed.descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true)
  const declaration = source.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .find(item => item.name.getText(source) === name)
  assert.ok(declaration?.initializer)
  const js = ts.transpileModule('const action = ' + declaration.initializer.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  }).outputText
  return new Function(...Object.keys(ports), js + '; return action;')(...Object.values(ports))
}

test('generic patient entry retains selected/current episode and never preselects SFMA', () => {
  const detail = { value: { patient: { id: 17 }, currentEpisode: { id: 31 } } }
  const assessmentQuery = { episodeId: undefined, assessmentType: 'sfma' }
  const events = []
  const action = handler('patient/detail/index.vue', 'openCreateAssessment', {
    detail, assessmentQuery, id: { value: 17 }, push: value => events.push(value)
  })
  action()
  assert.deepEqual(events.pop(), {path:'/rehab/assessment/create', query:{patientId:'17',episodeId:'31'}})
  assessmentQuery.episodeId = 32
  action()
  assert.deepEqual(events.pop(), {path:'/rehab/assessment/create', query:{patientId:'17',episodeId:'32'}})
  detail.value.patient.id = 18
  action()
  assert.equal(events.length, 0)
})

function initialize(query, episodes = [{id:31,status:'active'}, {id:32,status:'closed'}]) {
  const formData = {}
  const episodeOptions = { value: [] }
  const suppressPatientEpisodeReset = { value: false }
  const warning = [], settled = [], reads = []
  const action = handler('assessment/create/index.vue','initializeCreateContext',{
    route:{query}, formData, episodeOptions, suppressPatientEpisodeReset,
    episodeOptionsRequestId:{value:0},
    ensureCurrentPatientOption: async id => { assert.equal(suppressPatientEpisodeReset.value,true); reads.push(id) },
    loadEpisodeOptions: async id => {
      assert.equal(id,formData.patientId)
      episodeOptions.value = episodes
      formData.episodeId = episodes.find(e=>e.status==='active')?.id
    },
    settleRenderedModuleFormData: async type => settled.push(type),
    message:{warning: text=>warning.push(text)}
  })
  return {action,formData,warning,settled,reads,suppressPatientEpisodeReset}
}
test('generic route stays unselected with all ten original enabled options including NASM-CES', async ()=>{
  const f = initialize({patientId:'17',episodeId:'32'})
  await f.action()
  assert.deepEqual(f.formData,{patientId:17,episodeId:32})
  assert.deepEqual(f.reads,[17])
  assert.equal(f.suppressPatientEpisodeReset.value,false)
  assert.deepEqual(ASSESSMENT_TYPE_OPTIONS.filter(o=>o.enabled!==false).map(o=>o.value).sort(),
    ['static_assessment','body_composition','nasm_ces','sfma','fms','ybt','opencap','observation_only','comprehensive_assessment','adolescent_scoliosis'].sort())
})
test('invalid or foreign episode is cleared rather than silently substituted', async ()=>{
  for (const episodeId of ['999','0','1.5',['31','32']]) {
    const f=initialize({patientId:'17',episodeId})
    await f.action()
    assert.equal(f.formData.episodeId,undefined)
    assert.equal(f.warning.length,1)
  }
})
test('explicit specialty links retain preselection and absent episode uses active context',async ()=>{
  for (const assessmentType of ['sfma','adolescent_scoliosis']) {
    const f=initialize({patientId:'17',assessmentType})
    await f.action()
    assert.equal(f.formData.episodeId,31)
    assert.equal(f.formData.assessmentType,assessmentType)
    assert.deepEqual(f.settled,[assessmentType])
  }
})

test('prognosis measurement emits a new object and clears the value only for non-measured state',()=>{
  const data=Object.freeze({state:'measured',value:0,date:'2026-12-01',system:'US'})
  const events=[]
  const update=handler('assessment/components/forms/PrognosisMeasurement.vue','updateField',{
    props:{data}, emit:(...args)=>events.push(args)
  })
  update('date','2026-12-02')
  assert.deepEqual(events.pop(),['update:data',{...data,date:'2026-12-02'}])
  update('state','unmeasured')
  assert.deepEqual(events.pop(),['update:data',{...data,state:'unmeasured',value:null}])
  update('state','measured')
  assert.deepEqual(events.pop(),['update:data',{...data}])
  assert.equal(data.value,0)
})

test('prognosis input propagates one measurement replacement without changing sibling measurements',()=>{
  const baseline=Object.freeze({state:'measured',value:20})
  const terminal=Object.freeze({state:'measured',value:10})
  const prognosis=Object.freeze({naturalBaseline:baseline,terminalMeasurement:terminal})
  const curve=Object.freeze({curveId:'synthetic-test',braceState:'out',prognosis})
  const events=[]
  const update=handler('assessment/components/forms/ScoliosisPrognosisInputs.vue','updateMeasurement',{
    props:{curve},emit:(...args)=>events.push(args)
  })
  const next={...baseline,value:25}
  update('naturalBaseline',next)
  const [event,result]=events.pop()
  assert.equal(event,'update:curve')
  assert.equal(result.curveId,curve.curveId)
  assert.deepEqual(result.prognosis.naturalBaseline,next)
  assert.equal(result.prognosis.terminalMeasurement,terminal)
  assert.equal(curve.prognosis.naturalBaseline.value,20)
  const top=handler('assessment/components/forms/ScoliosisPrognosisInputs.vue','updateCurveField',{
    props:{curve},emit:(...args)=>events.push(args)
  })
  top('braceState','in')
  assert.deepEqual(events.pop(),['update:curve',{...curve,braceState:'in'}])
})

test('SFMA dedicated breakout entry opens before waiting for DOM and scrolls the book card', async ()=>{
  const bookProtocolOpen={value:false}
  const events=[]
  const action=handler('assessment/components/forms/SfmaForm.vue','scrollToBreakoutCard',{
    bookProtocolOpen,
    nextTick:async()=>{assert.equal(bookProtocolOpen.value,true); events.push('tick')},
    bookProtocolCardRef:{value:{$el:{scrollIntoView: opts=>events.push(opts)}}}
  })
  await action()
  assert.deepEqual(events,['tick',{behavior:'smooth',block:'start'}])
})
