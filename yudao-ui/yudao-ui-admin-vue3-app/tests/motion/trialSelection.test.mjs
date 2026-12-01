import test from 'node:test'
import assert from 'node:assert/strict'
import { currentTrialRequest, uniqueTrial, videosForTrial } from '../../src/views/rehab/motion/trialSelection.ts'
test('only exact unique trial and current request can render',()=>{
  const a={opencapTrialName:'squat_1'},b={opencapTrialName:'squat_2'}
  assert.equal(uniqueTrial([a,b],'squat_2'),b)
  assert.equal(uniqueTrial([a,a],'squat_1'),undefined)
  assert.equal(uniqueTrial([a,b],'squat'),undefined)
  assert.equal(currentTrialRequest(1,2,'squat_1','squat_2'),false)
  assert.equal(currentTrialRequest(2,2,'squat_1','squat_2'),false)
  assert.equal(currentTrialRequest(2,2,'squat_2','squat_2'),true)
})
test('video must be explicitly bound to chosen trial and consent',()=>{
  const files=[{id:1,fileKind:'video',trialName:'squat_1'},{id:2,fileKind:'video',trialName:'squat_2'},{id:3,fileKind:'video',filename:'squat_2.mp4'},{id:4,fileKind:'mot',trialName:'squat_2'}]
  assert.deepEqual(videosForTrial(files,'squat_2',true).map(f=>f.id),[2])
  assert.deepEqual(videosForTrial(files,'squat_2',false),[])
})
