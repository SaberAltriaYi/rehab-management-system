import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'
import { SecretVault, totpAt } from './security.mjs'
import { OwnerPermissionBridge, PermissionBridgeError } from './permission-bridge.mjs'
import { createOwnerControlServer } from './http.mjs'

const synthetic = 'synthetic-machine-token-for-owner-permission-bridge-1234567890'
const json = async (response) => ({status: response.status, body: await response.json()})

test('permission machine bridge: isolated token, fixed TLS URL, no secret in response', async () => {
  const requests = []
  const bridge = new OwnerPermissionBridge({
    enabled: true, baseUrl: 'https://127.0.0.1:18443',
    machineToken: synthetic,
    transport: async (url,init) => {
      requests.push({url, init})
      return {ok:true,json:async()=>({code:0,data:{version:'abc',catalog:[]}})}
    }
  })
  assert.equal(bridge.configured,true)
  const result=await bridge.request('snapshot',{
    tenantUuid:randomUUID(),tenantId:162,actor:'syntheticowner'
  })
  assert.equal(result.version,'abc')
  assert.equal(requests[0].url,
    'https://127.0.0.1:18443/admin-api/system/saas/internal/permissions/snapshot')
  assert.equal(requests[0].init.headers['X-Rehab-Owner-Permissions-Token'],synthetic)
  assert.equal(requests[0].init.method,'POST')
  assert.ok(!requests[0].init.body.includes(synthetic))
  assert.ok(!requests[0].init.body.includes('password'))
  for(const url of ['http://127.0.0.1:18443','https://127.0.0.1:48080',
    'https://127.0.0.1:18443/abc']){
    assert.equal(new OwnerPermissionBridge({enabled:true,baseUrl:url,machineToken:synthetic}).configured,false)
  }
  assert.equal(new OwnerPermissionBridge({
    enabled:false,baseUrl:'https://127.0.0.1:18443',machineToken:synthetic
  }).configured,false)
  assert.equal(new OwnerPermissionBridge({
    enabled:true,baseUrl:'https://127.0.0.1:18443',machineToken:synthetic,
    provisioningToken:synthetic
  }).configured,false)
  await assert.rejects(()=>bridge.request('wrong',{tenantUuid:randomUUID(),tenantId:1,actor:'tester'}),
    e=>e.code==='INVALID_PERMISSION_ACTION')
})

test('Core permission API errors are allow-listed and network outcome is never falsely successful',async()=>{
  const base={enabled:true,baseUrl:'https://127.0.0.1:18443',machineToken:synthetic}
  const scope={tenantUuid:randomUUID(),tenantId:162,actor:'syntheticowner'}
  await assert.rejects(()=>new OwnerPermissionBridge({
    ...base,transport: async()=>{throw Error('raw SQL password=private')}
  }).request('commit',{...scope,previewToken:'synthetic-preview'}),
  e=>e.code==='PERMISSION_CORE_RESULT_UNKNOWN' && !e.message.includes('private'))
  await assert.rejects(()=>new OwnerPermissionBridge({...base,transport:async()=>({
    ok:false,json:async()=>({code:409,msg:'PERMISSION_VERSION_CONFLICT'})})})
    .request('preview',{...scope,change:{version:'stale'}}),
  e=>e.code==='PERMISSION_VERSION_CONFLICT')
  await assert.rejects(()=>new OwnerPermissionBridge({...base,transport:async()=>({
    ok:false,json:async()=>({code:500,msg:'Exception SQL password=private'})})})
    .request('history',scope),
  e=>e.code==='PERMISSION_CORE_REJECTED' && !e.message.includes('private'))
})

test('Owner HTTP: real auth scope, separate read, version preview, MFA commit, tenant rejection',async(t)=>{
  const root=mkdtempSync(join(tmpdir(),'owner-permission-contract-'))
  const store=new OwnerLicenseStore(join(root,'owner.sqlite'))
  const svc=new OwnerLicensingService(store,new SecretVault(randomBytes(32)))
  const now=Date.now()
  const secret=(await svc.provisionOwner({
    username:'syntheticowner', password:'Synthetic-test-owner-password-321!',nowMs:now
  })).mfaSecret
  const owner=(await svc.login({username:'syntheticowner',
    password:'Synthetic-test-owner-password-321!',
    totp:totpAt(secret,Math.floor(now/30000)),nowMs:now})).token
  const hash=createHash('sha256').update(owner).digest('hex')
  // Synthetic session with an already-verified step-up: production must use
  // svc.stepUp and the actual TOTP. This intentionally tests the HTTP gate.
  store.db.prepare('UPDATE owner_sessions SET step_up_until=? WHERE token_hash=?')
    .run(now+60000,hash)
  const app=svc.submitPublicApplication({
    organization:'Synthetic Test Business One',contactName:'Synthetic',nowMs:now
  })
  const second=svc.submitPublicApplication({
    organization:'Synthetic Test Business Two',contactName:'Synthetic',nowMs:now
  })
  svc.decideApplication({token:owner,applicationId:app.applicationId,
    decision:'APPROVED',reason:'Synthetic, MFA authorization',policy:{
      expiresAtMs:now+86400000,seatLimit:20,maxInstallations:1,modules:['rehab','motion']
    },nowMs:now})
  store.db.prepare("UPDATE applications SET provisioning_status='ACTIVE',main_tenant_id=162 WHERE id=?")
    .run(app.applicationId)
  const forwarded=[]
  svc.permissionBridge={configured:true,request:async(action,ctx)=>{
    forwarded.push({action,tenantId:ctx.tenantId,tenantUuid:ctx.tenantUuid,actor:ctx.actor})
    if(action==='snapshot')return{tenantId:162,tenantUuid:app.tenantId,version:'a'.repeat(64),
      source:'CORE_DB_036',features:[9000],catalog:[],roles:[],members:[],
      hepReadiness:{status:'PACKAGE_REQUIRED',missingPackage:['rehab:hep:workspace:view'],
        missingInstalled:[],outsideApprovedCeiling:['rehab:hep:workspace:view'],
        authorCount:0,reviewerCount:0,independentPair:false}}
    if(action==='preview')return{version:'v1',previewToken:'synthetic-signed-preview',
      impact:{addedMenuIds:[],removedMenuIds:[],affectedUsers:[]},expiresInSeconds:120}
    if(action==='commit')return{status:'APPLIED',operationId:randomUUID(),
      version:'v2',reloadRequired:true}
    if(action==='history')return{version:'v1',events:[]}
    throw new PermissionBridgeError('PERMISSION_CORE_RESULT_UNKNOWN')
  }}
  const server=createOwnerControlServer(svc,{allowInsecureLoopbackForTests:true})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve))
    store.close()
    rmSync(root,{recursive:true,force:true})
  })
  const url='http://127.0.0.1:'+server.address().port+'/owner/v1/tenants/'
  const call=(tenantId,endpoint,method='GET',body,auth=owner,headers={})=>
    fetch(url+tenantId+'/permissions/'+endpoint,{
      method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),
        ...(body?{'Content-Type':'application/json'}:{}),...headers},
      ...(body?{body:JSON.stringify(body)}:{})
    }).then(json)
  assert.equal((await call(app.tenantId,'snapshot','GET',undefined,null)).status,401)
  assert.equal((await call(second.tenantId,'snapshot')).status,409)
  assert.equal((await call(app.tenantId,'snapshot','GET',undefined,owner,
    {Origin:'https://evil.invalid'})).status,403)
  const state=await call(app.tenantId,'snapshot')
  assert.equal(state.status,200)
  assert.equal(state.body.tenantId,162)
  assert.equal(forwarded[0].tenantUuid,app.tenantId)
  assert.equal(forwarded[0].actor,'syntheticowner')
  assert.equal((await call(app.tenantId,'snapshot','POST',{})).status,405)
  const requestHep=(tenant,version='a'.repeat(64),auth=owner)=>
    fetch(url+tenant+'/hep-enable-request',{
      method:'POST',headers:{...(auth?{Authorization:'Bearer '+auth}:{}),
        'Content-Type':'application/json'},
      body:JSON.stringify({version,reason:'Synthetic HEP module review only'})
    }).then(json)
  assert.equal((await requestHep(app.tenantId,'a'.repeat(64),null)).status,401)
  assert.equal((await requestHep(second.tenantId)).status,409)
  assert.equal((await requestHep(app.tenantId,'b'.repeat(64))).status,409)
  const beforeHep=forwarded.length
  const hep=await requestHep(app.tenantId)
  assert.equal(hep.status,200)
  assert.equal(hep.body.status,'RECORDED_FOR_PLATFORM_REVIEW')
  assert.equal((await requestHep(app.tenantId)).body.requestId,hep.body.requestId)
  assert.ok(forwarded.slice(beforeHep).every(x=>x.action==='snapshot'))
  const hepReadback=await call(app.tenantId,'snapshot')
  assert.equal(hepReadback.body.hepRequest.requestId,hep.body.requestId)
  assert.equal(hepReadback.body.hepReadiness.status,'PACKAGE_REQUIRED')
  assert.equal((await call(app.tenantId,'preview','POST',{
    change:{version:'v1',menuIds:[9000],staffChanges:[],requestId:randomUUID()}
  })).status,200)
  assert.equal((await call(app.tenantId,'preview','POST',{
    change:{},callerTenantId:42
  })).status,400)
  // Revoke just this synthetic step-up; the Owner MFA gate must reject.
  store.db.prepare('UPDATE owner_sessions SET step_up_until=? WHERE token_hash=?')
    .run(now-1000,hash)
  assert.equal((await requestHep(app.tenantId)).status,401)
  assert.equal((await call(app.tenantId,'commit','POST',{
    previewToken:'synthetic-signed-preview-long-enough-for-input-validation'
  })).status,401)
  store.db.prepare('UPDATE owner_sessions SET step_up_until=? WHERE token_hash=?')
    .run(Date.now()+60000,hash)
  const applied=await call(app.tenantId,'commit','POST',{
    previewToken:'synthetic-signed-preview-long-enough-for-input-validation'
  })
  assert.equal(applied.status,200)
  assert.equal(applied.body.status,'APPLIED')
  assert.equal((await call(app.tenantId,'history')).status,200)
  assert.equal((await call(app.tenantId,'restore-preview','POST',{
    operationId:randomUUID(),requestId:randomUUID()
  })).status,503)
  const items=svc.audit({token:owner,nowMs:Date.now()})
  assert.ok(items.some(x=>x.action==='OWNER_PERMISSION_COMMITTED'))
  assert.equal(items.filter(x=>x.action==='OWNER_HEP_ENABLEMENT_REQUESTED').length,1)
  assert.ok(forwarded.every(x=>x.tenantUuid===app.tenantId && x.tenantId===162))
})
