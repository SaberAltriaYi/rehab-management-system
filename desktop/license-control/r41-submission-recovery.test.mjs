import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'
import { SecretVault } from './security.mjs'
import { createOwnerControlServer } from './http.mjs'

// Real local HTTP and disposable SQLite. Only the downstream Core transport
// is a synthetic fixture; no live Owner, provisioning tokens or tenant data.
test('definite rejection, service outage, lost receipt, concurrent replay and restart use one application', async()=>{
  const root=mkdtempSync(join(tmpdir(),'r41-submission-'))
  const key=randomBytes(32)
  const fetchLocal=globalThis.fetch
  let store, server, service, origin, mode='NORMAL', upstream='unavailable'
  const gate={current:()=>({mode})}
  const requestKey=randomBytes(32).toString('base64url')
  const fixture={organization:'合成申请机构',applicationKind:'ORGANIZATION',
    contactName:'合成负责人',contactEmail:'qa@example.invalid',requestKey,
    credentials:{username:'syntheticadmin',password:randomBytes(9).toString('base64url')}}
  const open=async()=>{
    store=new OwnerLicenseStore(join(root,'qa.sqlite'))
    service=new OwnerLicensingService(store,new SecretVault(key))
    service.unifiedRegistrationEnabled=true
    service.v6Maintenance=gate
    service.provisioning={enabled:true,baseUrl:'https://core.example.invalid',
      token:randomBytes(32).toString('base64url'),planId:2,packageId:113,timeoutMs:1000}
    server=createOwnerControlServer(service,{allowInsecureLoopbackForTests:true,maintenanceGate:gate})
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    origin='http://127.0.0.1:'+server.address().port
  }
  const close=async()=>{
    if(server?.listening) await new Promise(resolve=>server.close(resolve))
    store?.close(); store=null; server=null
  }
  const post=async(path,body)=>{
    const response=await fetchLocal(origin+'/public/v1/applications'+path,{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
    return {status:response.status,body:await response.json()}
  }
  const lookup=()=>post('/submission-status',{requestKey})
  const count=()=>store.db.prepare('SELECT count(*) n FROM applications').get().n
  try {
    globalThis.fetch=async(url,options)=>{
      if(!String(url).startsWith('https://core.example.invalid/')) return fetchLocal(url,options)
      if(upstream==='unavailable') throw new Error('synthetic upstream outage')
      assert.ok(String(url).endsWith('/credential-hash'))
      const body=JSON.parse(options.body)
      // A format-only fixture, never used as a real credential.
      return {ok:true,json:async()=>({code:0,data:{tenant_uuid:body.tenantUuid,
        password_hash:'$2b$10$'+'A'.repeat(53)}})}
    }
    await open()
    const invalid=await post('',{...fixture,organization:'X'})
    assert.equal(invalid.status,400); assert.equal(invalid.body.error,'INVALID_ORGANIZATION')
    assert.equal((await lookup()).body.submissionState,'NOT_FOUND'); assert.equal(count(),0)
    const unavailable=await post('',fixture)
    assert.equal(unavailable.status,503); assert.equal(unavailable.body.error,'CORE_CREDENTIAL_PREBIND_UNAVAILABLE')
    assert.equal((await lookup()).body.submissionState,'NOT_FOUND'); assert.equal(count(),0)
    upstream='available'
    // Two same-key submissions simulate repeat-click/response-loss recovery.
    const [a,b]=await Promise.all([post('',fixture),post('',fixture)])
    assert.equal(a.status,201);assert.equal(b.status,201)
    assert.equal(a.body.applicationId,b.body.applicationId);assert.equal(count(),1)
    assert.equal(store.db.prepare("SELECT count(*) n FROM audit_events WHERE action='PUBLIC_APPLICATION_SUBMITTED'").get().n,1)
    const id=a.body.applicationId
    await close(); await open()
    const recovered=await lookup()
    assert.equal(recovered.body.submissionState,'EXISTS');assert.equal(recovered.body.applicationId,id)
    assert.equal((await post('',fixture)).body.applicationId,id);assert.equal(count(),1)
    assert.equal((await post('/submission-status',{requestKey:randomBytes(32).toString('base64url')})).body.submissionState,'NOT_FOUND')
    mode='FROZEN'
    assert.equal((await lookup()).body.applicationId,id)
    assert.equal((await post('/status',{applicationId:id,statusToken:requestKey})).status,200)
    assert.equal((await post('',fixture)).status,503);assert.equal(count(),1)
  } finally {
    globalThis.fetch=fetchLocal
    await close()
    rmSync(root,{recursive:true,force:true})
  }
})
