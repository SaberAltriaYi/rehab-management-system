import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'

// Isolated synthetic state and transport; no actual Owner, network or tenant.
async function fixture(run, bound=false) {
  const root=mkdtempSync(join(tmpdir(),'r8-readback-test-'))
  const store=new OwnerLicenseStore(join(root,'owner.sqlite'))
  const service=new OwnerLicensingService(store,null)
  const now=Date.now()
  service.unifiedRegistrationEnabled=true
  service.provisioning={enabled:true,baseUrl:'https://core.example.invalid',
    token:'synthetic-transport-only',planId:2,packageId:113,timeoutMs:1000}
  // This suite measures transaction/readback behavior, not authentication.
  service.requireStrongOwner=()=> 'synthetic-test-actor'
  const binding=bound?{username:'syntheticadmin',passwordHash:'$2b$10$'+'A'.repeat(53)}:undefined
  const app=service.submitPublicApplication({organization:'合成历史机构',contactName:'合成联系人',nowMs:now,binding})
  // Historical verified record supplied as a synthetic database fixture;
  // the current public API does not create this proof.
  if(!bound)store.db.prepare('UPDATE applications SET verified_at=?,verification_ref=?,verification_channel=? WHERE id=?')
    .run(now,'SYNTHETIC_EXISTING_VERIFICATION','SYNTHETIC_EXISTING_CHANNEL',app.applicationId)
  const policy={expiresAtMs:now+86400000,seatLimit:20,maxInstallations:1,modules:['rehab','motion','hep']}
  const original=globalThis.fetch
  const base={status:'PREPARED',tenant_uuid:app.tenantId,tenant_id:88001,package_id:88002,
    plan_id:2,admin_bound:true,admin_enabled:false}
  try {await run({store,service,app,policy,now,base})}
  finally {globalThis.fetch=original;store.close();rmSync(root,{recursive:true,force:true})}
}
const response=data=>({ok:true,json:async()=>({code:0,data})})
const ready=base=>({...base,service_states:{core:'PREPARED',motion:'PREPARED',hep:'PREPARED'},all_services_prepared:true})
test('historical unbound request retains its original application; duplicate approval does not duplicate preparation',async()=>fixture(async({store,service,app,policy,now,base})=>{
  let writes=0
  globalThis.fetch=async url=>{
    if(url.endsWith('/readback'))return response({status:'NOT_FOUND',tenant_uuid:app.tenantId})
    assert.ok(url.endsWith('/prepare'))
    writes++
    return response(ready(base))
  }
  const args={applicationId:app.applicationId,decision:'APPROVED',policy,nowMs:now}
  const first=await service.decideApplication(args)
  const second=await service.decideApplication(args)
  assert.equal(first.provisioning,'PREPARED')
  assert.equal(second.provisioning,'PREPARED')
  assert.equal(second.idempotent,true)
  assert.equal(writes,1)
  const count=action=>store.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action=?').get(action).n
  assert.equal(count('APPLICATION_APPROVED'),1)
  assert.equal(count('ACTIVATION_PROOF_ISSUED'),0)
  assert.equal(service.publicApplicationStatus({applicationId:app.applicationId,statusToken:app.statusToken,nowMs:now}).canActivate,false)
  await assert.rejects(service.activatePublicApplication({applicationId:app.applicationId,statusToken:app.statusToken,nowMs:now}),error=>error.code==='INVALID_ACTIVATION_PROOF')
  assert.equal(store.db.prepare('SELECT provisioning_status FROM applications WHERE id=?').get(app.applicationId).provisioning_status,'PREPARED')
  assert.equal(writes,1,'query-only attempt must not reach the Core mutation endpoint')
}))
test('partial service readback stays failed and retry retains the original scope',async()=>fixture(async({store,service,app,policy,now,base})=>{
  const partial={...base,service_states:{core:'PREPARED',motion:'PREPARED',hep:'PREPARE_FAILED'},all_services_prepared:false}
  let calls=0
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.idempotencyKey,app.applicationId)
    assert.equal(body.tenantUuid,app.tenantId)
    if(url.endsWith('/readback'))return response(calls===0?{status:'NOT_FOUND',tenant_uuid:app.tenantId}:partial)
    assert.ok(url.endsWith('/prepare'))
    return response(++calls===1?partial:ready(base))
  }
  const first=await service.decideApplication({applicationId:app.applicationId,decision:'APPROVED',policy,nowMs:now})
  assert.equal(first.provisioning,'FAILED')
  const row=()=>store.db.prepare('SELECT provisioning_status,main_tenant_id,dedicated_package_id,service_states_json FROM applications WHERE id=?').get(app.applicationId)
  assert.equal(JSON.parse(row().service_states_json).hep,'PREPARE_FAILED')
  assert.equal((await service.retryProvision({applicationId:app.applicationId,nowMs:now+1})).status,'PREPARED')
  assert.equal(row().main_tenant_id,base.tenant_id)
  assert.equal(row().dedicated_package_id,base.package_id)
  assert.equal(calls,2)
}))
test('prebound synthetic application completes one approval and reads back without duplicate mutation',async()=>fixture(async({store,service,app,policy,now,base})=>{
  let preparation=0, activation=0
  const active={...ready(base),status:'ACTIVE',admin_enabled:true,service_states:{core:'ACTIVE',motion:'PREPARED',hep:'PREPARED'}}
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.idempotencyKey,app.applicationId)
    assert.equal(body.tenantUuid,app.tenantId)
    if(url.endsWith('/readback'))return response(activation?active:{status:'NOT_FOUND',tenant_uuid:app.tenantId})
    if(url.endsWith('/prepare')){preparation++;return response(ready(base))}
    if(url.endsWith('/activate')){activation++;return response(active)}
    assert.fail('unexpected transport')
  }
  const decision={applicationId:app.applicationId,decision:'APPROVED',policy,nowMs:now}
  assert.equal((await service.decideApplication(decision)).provisioning,'ACTIVE')
  assert.equal((await service.decideApplication(decision)).idempotent,true)
  assert.equal(preparation,1);assert.equal(activation,1)
  assert.equal(service.publicApplicationStatus({applicationId:app.applicationId,statusToken:app.statusToken,nowMs:now}).provisioningStatus,'ACTIVE')
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM audit_events WHERE action=?').get('APPLICATION_APPROVED').n,1)
},true))
