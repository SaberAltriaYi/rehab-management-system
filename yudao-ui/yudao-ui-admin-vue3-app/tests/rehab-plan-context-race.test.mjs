import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'vue/compiler-sfc'
import ts from 'typescript'
import { resolvePlanContext } from '../src/utils/rehabPlanContext.ts'

// Exercise the actual candidate view's handlers, not a second implementation.
function fixture() {
  const text = readFileSync(new URL('../src/views/rehab/plan/create/index.vue', import.meta.url), 'utf8')
  const source = ts.createSourceFile('PlanCreate.ts', parse(text).descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true)
  const declarations = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
  const handlers = ['refreshContext', 'changePatient', 'changeEpisode', 'submitForm'].map(name => {
    const d = declarations.find(x => x.name.getText(source) === name)
    assert.ok(d?.initializer)
    return 'const ' + name + ' = ' + d.initializer.getText(source)
  })
  const ref = value => ({ value })
  const formData = {patientId: 1,episodeId: 11,sourceAssessmentId: 111}
  const episodeOptions = ref([]),assessmentOptions = ref([]),contextIssue=ref(''),contextLoading=ref(false),submitLoading=ref(false)
  let release,reject,writes=0
  const pending = new Promise((r,j)=>{release=r;reject=j})
  const ports = {
    formData,episodeOptions,assessmentOptions,contextIssue,contextLoading,submitLoading,resolvePlanContext,
    getRehabEpisodePage: async ({patientId})=>patientId===1?pending:{list:[{id:22,patientId:2,status:'active'}]},
    getRehabEpisode: async ()=>assert.fail('unexpected fallback'),
    getRehabAssessmentPage: async ({patientId,episodeId})=>({list:[{id:222,patientId,episodeId}]}),
    getRehabAssessment: async ()=>assert.fail('unexpected fallback'),
    formRef:ref({validate:async()=>true}),createRehabPlan:async()=>{writes++;return {id:7}},
    message:{success(){}},push(){}
  }
  const js=ts.transpileModule('let contextVersion=0;\n'+handlers.join('\n'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText
  const h=new Function(...Object.keys(ports),js+';return {refreshContext,changePatient,changeEpisode,submitForm}')( ...Object.values(ports))
  return {...ports,...h,release,reject,writes:()=>writes}
}
test('late previous patient result cannot overwrite new patient episode, assessments, or loading state',async()=>{
  const f=fixture()
  const old=f.refreshContext()
  assert.equal(f.contextLoading.value,true)
  await f.submitForm()
  assert.equal(f.writes(),0)
  f.formData.patientId=2
  await f.changePatient()
  assert.equal(f.formData.episodeId,22)
  assert.equal(f.formData.sourceAssessmentId,undefined)
  assert.deepEqual(f.assessmentOptions.value.map(x=>x.id),[222])
  f.release({list:[{id:11,patientId:1,status:'active'}]})
  await old
  assert.equal(f.formData.episodeId,22)
  assert.ok(f.episodeOptions.value.every(x=>x.patientId===2))
  assert.ok(f.assessmentOptions.value.every(x=>x.patientId===2))
  assert.equal(f.contextIssue.value,'')
  assert.equal(f.contextLoading.value,false)
})
test('late previous patient failure cannot block a successfully loaded new patient',async()=>{
  const f=fixture()
  const old=f.refreshContext()
  f.formData.patientId=2
  await f.changePatient()
  f.reject(new Error('synthetic old timeout'))
  await old
  assert.equal(f.formData.episodeId,22)
  assert.equal(f.contextIssue.value,'')
  assert.equal(f.contextLoading.value,false)
})
