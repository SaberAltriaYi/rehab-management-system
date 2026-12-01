import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'
import { SecretVault, totpAt } from './security.mjs'

// Synthetic SQLite and a controlled transport double only; never a live Core.
async function fixture(run, prebound = false) {
  const root = mkdtempSync(join(tmpdir(), 'unified-rule-a-'))
  const store = new OwnerLicenseStore(join(root, 'owner.sqlite'))
  const svc = new OwnerLicensingService(store, new SecretVault(randomBytes(32)))
  const original = globalThis.fetch
  try {
    const nowMs = Date.now()
    const password = 'Synthetic-owner-only-456!'
    const { mfaSecret } = await svc.provisionOwner({username:'syntheticowner',password,nowMs})
    const { token } = await svc.login({username:'syntheticowner',password,totp:totpAt(mfaSecret,Math.floor(nowMs/30000)),nowMs})
    svc.provisioning = {enabled:true,baseUrl:'https://core.example.invalid',token:'synthetic-machine-token-32-characters',planId:2,packageId:113,timeoutMs:1000}
    svc.unifiedRegistrationEnabled = true
    // A prebound row is a local synthetic fixture, not a public registration
    // acceptance test. Authentication uses the real isolated Owner login above.
    const app = svc.submitPublicApplication({organization:'合成机构',contactName:'合成联系人',contactEmail:'test@example.invalid',nowMs,
      ...(prebound?{binding:{username:'syntheticadmin',passwordHash:'$2b$10$'+'A'.repeat(53)}}:{})})
    const policy = {expiresAtMs:nowMs+86400000,seatLimit:20,maxInstallations:1,modules:['rehab','motion','hep']}
    const verification = {verified:true,channel:'已核验电话独立交付',reference:'SYNTHETIC-27'}
    // Existing verified historical records are a synthetic DB fixture only;
    // no new client-side verification workflow is implied.
    if(!prebound)store.db.prepare('UPDATE applications SET verified_at=?,verification_ref=?,verification_channel=? WHERE id=?')
      .run(nowMs,verification.reference,verification.channel,app.applicationId)
    await run({svc,store,app,policy,verification,token,nowMs})
  } finally {globalThis.fetch=original;store.close();rmSync(root,{recursive:true,force:true})}
}
test('historical unbound approval preserves disabled admin; lookup token cannot activate or change ownership', async()=>fixture(async ({svc,store,app,policy,token,nowMs})=>{
  let prepare=0,activate=0
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.idempotencyKey,app.applicationId)
    if(url.endsWith('/rule-a/readback')) return {ok:true,json:async()=>({code:0,data:{status:'NOT_FOUND',tenant_uuid:app.tenantId}})}
    assert.equal(body.adminPassword,undefined,'prepare must not receive user credentials')
    if(url.endsWith('/rule-a/prepare')) prepare++
    else throw new Error('unexpected route')
    return {ok:true,json:async()=>({code:0,data:{status:'PREPARED',tenant_uuid:app.tenantId,tenant_id:88001,package_id:88002,plan_id:2,admin_bound:true,admin_enabled:false,service_states:{core:'PREPARED',motion:'PREPARED',hep:'PREPARED'},all_services_prepared:true}})}
  }
  const approved=await svc.decideApplication({token,applicationId:app.applicationId,decision:'APPROVED',policy,nowMs})
  assert.equal(approved.activationSecret,undefined)
  assert.equal(prepare,1)
  const row=store.db.prepare('SELECT * FROM applications WHERE id=?').get(app.applicationId)
  assert.equal(row.rule_version,'RULE_A_V1');assert.equal(row.provisioning_status,'PREPARED')
  assert.equal(row.activation_hash,null)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='ACTIVATION_PROOF_ISSUED'").get().n,0)
  await assert.rejects(()=>svc.activatePublicApplication({applicationId:app.applicationId,statusToken:app.statusToken,credentials:{username:'synthadmin',password:'SynthPass12345'},nowMs}),e=>e.code==='INVALID_ACTIVATION_PROOF')
  const replay=await svc.decideApplication({token,applicationId:app.applicationId,decision:'APPROVED',policy,nowMs})
  assert.equal(replay.activationSecret,undefined);assert.equal(prepare,1)
  assert.equal(activate,0)
  assert.equal(svc.publicApplicationStatus({applicationId:app.applicationId,statusToken:app.statusToken,nowMs}).canActivate,false)
  assert.ok(store.verifyAuditChain())
}))
test('new approval never issues manual delivery proof; historical unbound request cannot reissue; legacy stays legacy by default', async()=>fixture(async({svc,store,app,policy,token,nowMs})=>{
  globalThis.fetch=async()=>({ok:true,json:async()=>({code:0,data:{status:'NOT_FOUND',tenant_uuid:app.tenantId}})})
  const a=await svc.decideApplication({token,applicationId:app.applicationId,decision:'APPROVED',policy,nowMs})
  assert.equal(a.activationSecret,undefined)
  assert.throws(()=>svc.manageActivationProof({token,applicationId:app.applicationId,action:'REISSUE',nowMs:nowMs+1}),e=>e.code==='APPLICANT_IDENTITY_BINDING_REQUIRED')
  const args={applicationId:app.applicationId,statusToken:app.statusToken,credentials:{username:'synthadmin',password:'SynthPass12345'}}
  await assert.rejects(()=>svc.activatePublicApplication({...args,nowMs:nowMs+2}),e=>e.code==='INVALID_ACTIVATION_PROOF')
  await assert.rejects(()=>svc.activatePublicApplication({...args,nowMs:nowMs+3}),e=>e.code==='INVALID_ACTIVATION_PROOF')
  svc.unifiedRegistrationEnabled=false
  const old=svc.submitPublicApplication({organization:'合成历史机构',contactName:'历史联系人',nowMs})
  assert.equal(store.db.prepare('SELECT rule_version FROM applications WHERE id=?').get(old.applicationId).rule_version,'LEGACY')
  assert.ok(store.verifyAuditChain())
}))
test('parallel approval and lost activation receipt reconcile original scope without duplicate write', async()=>fixture(async({svc,store,app,policy,token,nowMs})=>{
  const prepared={status:'PREPARED',tenant_uuid:app.tenantId,tenant_id:88001,package_id:88002,plan_id:2,admin_bound:true,admin_enabled:false,service_states:{core:'PREPARED',motion:'PREPARED',hep:'PREPARED'},all_services_prepared:true}
  const args={token,applicationId:app.applicationId,decision:'APPROVED',policy,nowMs}
  let started,release
  const entered=new Promise(r=>started=r),hold=new Promise(r=>release=r)
  let prepares=0,activations=0,reads=0
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body)
    assert.equal(body.idempotencyKey,app.applicationId)
    assert.equal(body.tenantUuid,app.tenantId)
    if(url.endsWith('/readback')){reads++;return {ok:true,json:async()=>({code:0,data:activations?{...prepared,status:'ACTIVE',admin_enabled:true,service_states:{core:'ACTIVE',motion:'PREPARED',hep:'PREPARED'}}:{status:'NOT_FOUND',tenant_uuid:app.tenantId}})}}
    if(url.endsWith('/prepare')){prepares++;return {ok:true,json:async()=>({code:0,data:prepared})}}
    assert.ok(url.endsWith('/activate'))
    activations++;started();await hold;throw new Error('synthetic lost receipt')
  }
  const running=svc.decideApplication(args)
  await entered
  try {
    const parallel=await svc.decideApplication(args)
    assert.equal(parallel.provisioning,'PROVISIONING')
    assert.equal(parallel.idempotent,true)
    await assert.rejects(()=>svc.activatePublicApplication({applicationId:app.applicationId,statusToken:app.statusToken,nowMs}),e=>e.code==='APPLICANT_IDENTITY_BINDING_REQUIRED')
  } finally {release();assert.equal((await running).provisioning,'FAILED')}
  const recovered=await svc.retryProvision({token,applicationId:app.applicationId,nowMs:nowMs+1})
  assert.equal(recovered.status,'ACTIVE')
  assert.equal(prepares,1);assert.equal(activations,1);assert.equal(reads,2)
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='APPLICATION_APPROVED'").get().n,1)
  assert.ok(store.verifyAuditChain())
},true))

test('missing historical verification or incomplete prebinding cannot create entitlement or install',async()=>fixture(async({svc,store,app,policy,token,nowMs})=>{
  const args={token,applicationId:app.applicationId,decision:'APPROVED',policy,nowMs,
    verification:{verified:true,channel:'untrusted-client',reference:'other-application'}}
  store.db.prepare('UPDATE applications SET verified_at=NULL,verification_ref=NULL,verification_channel=NULL WHERE id=?').run(app.applicationId)
  assert.throws(()=>svc.decideApplication(args),e=>e.code==='APPLICANT_IDENTITY_BINDING_REQUIRED')
  store.db.prepare('UPDATE applications SET bound_admin_username=? WHERE id=?').run('syntheticadmin',app.applicationId)
  assert.throws(()=>svc.decideApplication(args),e=>e.code==='APPLICANT_IDENTITY_BINDING_REQUIRED')
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM entitlements').get().n,0)
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM installations').get().n,0)
  assert.equal(store.db.prepare('SELECT status FROM applications WHERE id=?').get(app.applicationId).status,'PENDING')
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='APPLICATION_APPROVED'").get().n,0)
  assert.ok(store.verifyAuditChain())
}))
