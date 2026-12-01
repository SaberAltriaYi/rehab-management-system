import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDefaultSfmaBookStepResult, reconcileWorkflowTriggers, restartReviewedWorkflow } from '../src/views/rehab/assessment/config/sfmaBookProtocol.ts'
import { sumDaviesRepetitions } from '../src/views/rehab/assessment/config/nasmCesConfig.ts'
test('saved side-specific observations require review after upstream change and survive restart as history', () => {
  const trigger = [{test_code:'a',classification:'DN'}]
  const changed = [{test_code:'a',classification:'DP'}]
  const w = {workflow_code:'msr', status:'completed', trigger_classifications:trigger, note:'test', steps:[{...buildDefaultSfmaBookStepResult('step'),status:'completed',left_classification:'DN',right_classification:'FN'}]}
  reconcileWorkflowTriggers(w,changed)
  assert.equal(w.review_required,true)
  assert.deepEqual(w.trigger_classifications,trigger)
  const reopened=JSON.parse(JSON.stringify(w))
  reconcileWorkflowTriggers(reopened,changed)
  assert.equal(reopened.steps[0].left_classification,'DN')
  restartReviewedWorkflow(reopened,changed)
  assert.equal(reopened.review_required,false)
  assert.equal(reopened.status,'not_started')
  assert.equal(reopened.steps[0].status,'pending')
  assert.equal(reopened.review_history[0].steps[0].right_classification,'FN')
  assert.deepEqual(reopened.trigger_classifications,changed)
})
test('unrecorded branch can update and equivalent trigger order does not invalidate', () => {
  const w={steps:[buildDefaultSfmaBookStepResult('step')],trigger_classifications:[],note:''}
  const triggers=[{test_code:'b',classification:'DN'},{test_code:'a',classification:'FP'}]
  reconcileWorkflowTriggers(w,triggers)
  w.steps[0].status='completed'
  reconcileWorkflowTriggers(w,[...triggers].reverse())
  assert.equal(w.review_required,undefined)
})
test('unmeasured repetitions are not zero; explicit zero is preserved',()=>{
  assert.equal(sumDaviesRepetitions([{repetition_count:null}]),null)
  assert.equal(sumDaviesRepetitions([{repetition_count:0}]),0)
  assert.equal(sumDaviesRepetitions([{repetition_count:null},{repetition_count:3}]),3)
})
