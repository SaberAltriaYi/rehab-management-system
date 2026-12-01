import assert from 'node:assert/strict'
import {test} from 'node:test'
import {maintenancePresentation,STATUS_TTL_MS} from './maintenance.mjs'
import {readMaintenanceView} from '../maintenance-status-view.mjs'
const services=['owner','core','hep','motion']
const now=1795932000000
const head={deployment:'R41_SYNTHETIC_TEST',revision:8,digest:'a'.repeat(64),operationId:'release_operation',mode:'NORMAL'}
const view=(mode='NORMAL')=>{
  const target={...head,mode}
  return {schema:'rehab.owner-maintenance-view/1',authenticated:true,observedAt:now,stable:true,
    records:{shared:target,authority:target,consistent:true},
    services:services.map(service=>({service,available:true,expectedVersion:'expected '+service,
      state:{...target,trusted:true,observedAt:now}}))}
}
test('four effective NORMAL receipts and identical signed records confirm, build unknown stays unknown',()=>{
  const r=maintenancePresentation(view(),{},now)
  assert.equal(r.progress,'全部已确认')
  assert.equal(r.writable,true)
  assert.equal(r.count,4)
  assert.ok(r.rows.every(row=>row.runtimeVersion==='运行版本待核实'))
})
test('READY is accepted and confirmed but never writable; mismatch is partial',()=>{
  const ready=view('READY')
  assert.equal(maintenancePresentation(ready,{},now).writable,false)
  ready.services[2].state.revision=7
  const r=maintenancePresentation(ready,{},now)
  assert.equal(r.progress,'部分服务已确认')
  assert.equal(r.count,3)
  assert.equal(r.rows[2].confirmation,'回执不一致 / 尚未确认')
  ready.services.forEach(row=>row.state.trusted=false)
  assert.match(maintenancePresentation(ready,{},now).progress,/已受理/)
})
test('unreachable service preserves old confirmation, never displays old NORMAL as current',()=>{
  const old=maintenancePresentation(view(),{},now)
  const partial=view()
  partial.services[2].available=false
  const r=maintenancePresentation(partial,old.last,now)
  assert.equal(r.writable,false)
  assert.equal(r.rows[2].mode,'当前状态未知')
  assert.match(r.rows[2].confirmation,/服务不可达/)
  assert.match(r.rows[2].lastConfirmed,/NORMAL/)
  const expired=maintenancePresentation(view(),old.last,now+STATUS_TTL_MS+1)
  assert.equal(expired.writable,false)
  assert.ok(expired.rows.every(row=>!row.confirmed&&row.mode==='当前状态未知'))
})
test('authenticated split READY/NORMAL with all restricted replies identifies exact operation',()=>{
  const x=view('READY')
  x.records={shared:{...head,mode:'READY'},authority:head,consistent:false}
  x.services.forEach(row=>row.state={...row.state,mode:'FROZEN',trusted:false,revision:0,digest:null,operationId:null})
  const r=maintenancePresentation(x,{},now)
  assert.equal(r.message,'认证已通过，状态记录尚未一致，业务继续冻结')
  assert.match(r.operation,/release_operation.*READY.*NORMAL/)
  assert.equal(r.writable,false)
})
test('backend readback keeps unavailable peer separate from actual response; missing build not fabricated',async()=>{
  const raw={...head,schema:'rehab.maintenance/2',trusted:true}
  const result=await readMaintenanceView({gate:{publicationRecords:()=>({shared:head,authority:head,consistent:true})},
    readOwner:async()=>raw,readPeer:async service=>{if(service==='hep')throw Error('OFFLINE');return raw}})
  assert.equal(result.services.find(row=>row.service==='hep').available,false)
  assert.equal(result.services.find(row=>row.service==='hep').state,null)
  assert.equal(maintenancePresentation(result).count,3)
  assert.equal(maintenancePresentation(result).writable,false)
})
