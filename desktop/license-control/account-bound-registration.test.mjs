import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnerLicenseStore } from './store.mjs'
import { OwnerLicensingService } from './service.mjs'
import { SecretVault, totpAt } from './security.mjs'

test('public bound registration uses the same stable application and tenant identities for Core hash, approval and activation', async () => {
  const root=mkdtempSync(join(tmpdir(),'owner-account-bound-'))
  const store=new OwnerLicenseStore(join(root,'owner.sqlite'))
  const svc=new OwnerLicensingService(store,new SecretVault(randomBytes(32)))
  const originalFetch=globalThis.fetch
  const nowMs=Date.now()
  const ownerPassword='Synthetic-owner-only-456!'
  const applicantPassword='ClinicPass1234!'
  const bcrypt='$2b$12$' + '.'.repeat(53)
  const calls=[]
  try {
    const {mfaSecret}=await svc.provisionOwner({username:'syntheticowner',password:ownerPassword,nowMs})
    const {token}=await svc.login({username:'syntheticowner',password:ownerPassword,totp:totpAt(mfaSecret,Math.floor(nowMs/30000)),nowMs})
    svc.unifiedRegistrationEnabled=true
    svc.provisioning={enabled:true,baseUrl:'https://core.example.invalid',token:'synthetic-machine-token-32-characters',planId:2,packageId:113,timeoutMs:1000}
    svc.v6Maintenance={current:()=>({mode:'NORMAL'})}
    globalThis.fetch=async(url,options)=>{
      const body=JSON.parse(options.body)
      calls.push({url,body})
      if(url.endsWith('/credential-hash')) return {ok:true,json:async()=>({code:0,data:{tenant_uuid:body.tenantUuid,password_hash:bcrypt}})}
      if(url.endsWith('/readback')) return {ok:true,json:async()=>({code:0,data:{status:'NOT_FOUND',tenant_uuid:body.tenantUuid}})}
      if(url.endsWith('/prepare')) return {ok:true,json:async()=>({code:0,data:{
        status:'PREPARED',tenant_uuid:body.tenantUuid,tenant_id:88001,package_id:88002,plan_id:2,
        admin_bound:true,admin_enabled:false,service_states:{core:'PREPARED',motion:'PREPARED',hep:'PREPARED'},all_services_prepared:true
      }})}
      if(url.endsWith('/activate')) return {ok:true,json:async()=>({code:0,data:{
        status:'ACTIVE',tenant_uuid:body.tenantUuid,tenant_id:88001,package_id:88002,plan_id:2,
        admin_bound:true,admin_enabled:true,service_states:{core:'ACTIVE',motion:'PREPARED',hep:'PREPARED'},all_services_prepared:true
      }})}
      throw new Error('unexpected machine route')
    }
    const requestKey='A'.repeat(43)
    const input={organization:'合成康复机构',applicationKind:'ORGANIZATION',contactName:'合成负责人',
      contactEmail:'owner@example.invalid',contactPhone:'13800000000',region:'合成地区',
      requestKey,credentials:{username:'syntheticadmin',password:applicantPassword},nowMs}
    const submitted=await svc.submitBoundPublicApplication(input)
    const row=store.db.prepare('SELECT * FROM applications WHERE id=?').get(submitted.applicationId)
    const hashCall=calls.find(x=>x.url.endsWith('/credential-hash'))
    assert.ok(hashCall)
    assert.equal(hashCall.body.idempotencyKey,row.id)
    assert.equal(hashCall.body.tenantUuid,row.tenant_uuid)
    assert.equal(row.id,submitted.applicationId)
    assert.equal(row.tenant_uuid,submitted.tenantId)
    assert.equal(row.bound_admin_username,'syntheticadmin')
    assert.equal(row.bound_admin_password_hash,bcrypt)
    assert.equal(JSON.stringify(row).includes(applicantPassword),false)
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action='PUBLIC_APPLICATION_SUBMITTED'").get().n,1)

    const duplicate=await svc.submitBoundPublicApplication({...input,credentials:{username:'syntheticadmin',password:applicantPassword}})
    assert.equal(duplicate.idempotent,true)
    assert.equal(duplicate.applicationId,submitted.applicationId)
    assert.equal(calls.filter(x=>x.url.endsWith('/credential-hash')).length,1)

    const policy={expiresAtMs:nowMs+365*86400000,seatLimit:20,maxInstallations:1,modules:['hep','motion','rehab']}
    const approved=await svc.decideApplication({token,applicationId:submitted.applicationId,decision:'APPROVED',policy,nowMs})
    assert.equal(approved.provisioning,'ACTIVE')
    const activate=calls.find(x=>x.url.endsWith('/activate'))
    assert.ok(activate)
    assert.equal(activate.body.idempotencyKey,row.id)
    assert.equal(activate.body.tenantUuid,row.tenant_uuid)
    assert.equal(activate.body.adminUsername,'syntheticadmin')
    assert.equal(activate.body.adminPasswordHash,bcrypt)
    assert.equal(Object.hasOwn(activate.body,'adminPassword'),false)
    const status=svc.publicApplicationStatus({applicationId:submitted.applicationId,statusToken:requestKey,nowMs})
    assert.equal(status.ruleVersion,'RULE_A_V1')
    assert.equal(status.accountBound,true)
    assert.equal(status.provisioningStatus,'ACTIVE')
    assert.deepEqual(status.serviceStates,{core:'ACTIVE',motion:'PREPARED',hep:'PREPARED'})
    assert.equal(store.db.prepare('SELECT bound_admin_password_hash FROM applications WHERE id=?').get(submitted.applicationId).bound_admin_password_hash,null)
    assert.ok(store.verifyAuditChain())
  } finally {
    globalThis.fetch=originalFetch
    store.close()
    rmSync(root,{recursive:true,force:true})
  }
})

test('registration page collects credentials but does not store passwords in session storage', async()=>{
  const {readFileSync}=await import('node:fs')
  const html=readFileSync(new URL('./console/register.html',import.meta.url),'utf8')
  const js=readFileSync(new URL('./console/register.mjs',import.meta.url),'utf8')
  assert.match(html,/name="adminUsername"/)
  assert.match(html,/name="adminPassword"/)
  assert.match(html,/name="confirmPassword"/)
  assert.match(js,/data\.credentials = credentials/)
  assert.match(js,/delete fingerprintData\.adminPassword/)
  assert.match(js,/form\.elements\.namedItem\('adminPassword'\)\.value = ''/)
  assert.doesNotMatch(js,/sessionStorage\.setItem\([^\n]*(adminPassword|credentials)/)
})
