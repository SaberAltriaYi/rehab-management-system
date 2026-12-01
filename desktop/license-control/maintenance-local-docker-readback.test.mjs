import test from 'node:test'
import assert from 'node:assert/strict'
import {createLocalDockerReadback,localDockerReadbackFromEnvironment} from './maintenance-local-docker-readback.mjs'
const project='r41-synthetic'
const names=['staff','core','hep','motion']
const ids=Object.fromEntries(names.map((s,i)=>[s,String(i+1).repeat(64)]))
const now=123456
function fixture({badScope=false,stale=false,changed=false,wrongProject=false,wrongNetwork=false}={}){
  let inspections=0
  const calls=[]
  const run=async args=>{
    calls.push(args)
    if(args[0]==='inspect'){
      inspections++
      return names.map(s=>[
        changed&&inspections>1&&s==='core'?'9'.repeat(64):ids[s],
        'sha256:'+ids[s],'true',wrongProject?'other':project,s,
        s==='staff'?'bridge':wrongNetwork?'container:'+'8'.repeat(64):'container:'+ids.staff
      ].join('|')).join('\n')
    }
    assert.equal(args[0],'exec')
    assert.equal(args[1],ids.staff)
    assert.ok(args.includes('--noproxy'))
    const local=args.at(-1).endsWith('/local-status')
    return JSON.stringify({scope:badScope?'wrong':local?'LOCAL_EVIDENCE_ONLY':'EFFECTIVE_ADMISSION',
      schema:'rehab.maintenance/2',deployment:'SYNTHETIC',mode:'NORMAL',trusted:true,revision:3,
      digest:'a'.repeat(64),operation_id:'test',observed_at_ms:stale?now-6000:now})
  }
  return {calls,adapter:createLocalDockerReadback({project,run,now:()=>now})}
}
test('read actual local evidence on exact shared namespace; use effective endpoint only for display',async()=>{
  const {adapter,calls}=fixture()
  const rows=await adapter.maintenancePeerReadback()
  assert.deepEqual(rows.map(r=>r.service),['core','hep','motion'])
  assert.ok(calls.filter(a=>a[0]==='exec').every(a=>a.at(-1).endsWith('/local-status')))
  assert.equal((await adapter.maintenanceStatusReadback('hep')).operationId,'test')
  assert.ok(calls.at(-2).at(-1).endsWith('/status'))
  assert.equal((await adapter.maintenanceBuildObservations()).staff.id,'sha256:'+ids.staff)
})
test('deny mismatched topology, project, changed runtime, stale or wrong scope',async()=>{
  for(const flags of [{wrongProject:true},{wrongNetwork:true},{changed:true},{badScope:true},{stale:true}]){
    await assert.rejects(fixture(flags).adapter.maintenancePeerReadback())
  }
  await assert.rejects(fixture().adapter.maintenanceStatusReadback('unknown'))
})
test('opt-in only, no default live target or incomplete configuration',()=>{
  assert.deepEqual(localDockerReadbackFromEnvironment({}),{})
  assert.deepEqual(localDockerReadbackFromEnvironment({REHAB_MAINTENANCE_V2_ENABLED:'true'}),{})
  assert.throws(()=>localDockerReadbackFromEnvironment({REHAB_MAINTENANCE_V2_ENABLED:'true',REHAB_R41_OWNER_DOCKER_PROJECT:project}))
})
