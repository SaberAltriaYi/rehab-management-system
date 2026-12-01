import test from 'node:test'
import assert from 'node:assert/strict'
import { resolvePlanContext, validContextId } from '../src/utils/rehabPlanContext.ts'

const oldEpisode={id:21,patientId:1,status:'closed'}
const currentEpisode={id:22,patientId:1,status:'active'}
const source={id:31,patientId:1,episodeId:21}
const fixture=()=>({
  episodes:async()=>[currentEpisode,{id:99,patientId:2,status:'active'}],
  episode:async id=>id===21?oldEpisode:{id,patientId:2},
  assessments:async(patientId,episodeId)=>[{id:32,patientId,episodeId},{id:98,patientId:2,episodeId}],
  assessment:async id=>id===31?source:{id,patientId:2,episodeId:21}
})

test('creating a plan from an older assessment preserves its original episode and source, even outside the first page',async()=>{
  const result=await resolvePlanContext({patientId:1,episodeId:21,sourceAssessmentId:31},fixture())
  assert.equal(result.issue,'')
  assert.equal(result.episodeId,21)
  assert.equal(result.sourceAssessmentId,31)
  assert.ok(result.episodes.some(x=>x.id===21))
  assert.ok(result.assessments.some(x=>x.id===31))
  assert.ok(result.episodes.every(x=>x.patientId===1))
  assert.ok(result.assessments.every(x=>x.patientId===1&&x.episodeId===21))
})

test('patient-only creation chooses current episode but never invents a source assessment',async()=>{
  const result=await resolvePlanContext({patientId:1},fixture())
  assert.equal(result.episodeId,22)
  assert.equal(result.sourceAssessmentId,undefined)
  assert.equal(result.issue,'')
})

test('wrong patient or episode cannot silently fall back to an unrelated plan source',async()=>{
  const wrongEpisode=await resolvePlanContext({patientId:1,episodeId:99},fixture())
  assert.equal(wrongEpisode.episodeId,undefined)
  assert.ok(wrongEpisode.issue)
  const wrongAssessment=await resolvePlanContext({patientId:1,episodeId:22,sourceAssessmentId:31},fixture())
  assert.equal(wrongAssessment.sourceAssessmentId,undefined)
  assert.ok(wrongAssessment.issue)
  const missingEpisode=await resolvePlanContext({patientId:1,sourceAssessmentId:31},fixture())
  assert.ok(missingEpisode.issue)
})

test('invalid route identifiers are not coerced to usable numeric identities',()=>{
  for(const value of [undefined,null,[],['1'],true,'1e2',' 1','01',0,-1,1.5,Number.MAX_SAFE_INTEGER+1]) {
    assert.equal(validContextId(value),undefined)
  }
  assert.equal(validContextId('21'),21)
})
