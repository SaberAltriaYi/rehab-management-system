// Independent restored synthetic application; no signer and no genesis.
import {readFileSync} from 'node:fs'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {OwnerLicenseStore} from './store.mjs'
import {totpAt} from './security.mjs'
if(process.env.RULE_A_SYNTHETIC_ONLY!=='true'||process.env.QA_RELAY06_RESTORE_APP!=='true'||
   !/^R41_SYNTHETIC_[A-F0-9]+$/.test(process.env.REHAB_MAINTENANCE_V2_DEPLOYMENT??''))
  throw Error('SYNTHETIC_RESTORE_SCOPE_REQUIRED')
const actor=JSON.parse(readFileSync('/qa-recovery-auth/actor.json','utf8'))
const key=readFileSync('/qa-recovery-auth/vault-key')
const store=new OwnerLicenseStore('/qa-data/owner.sqlite')
const mark=(label,ok)=>{if(!ok)throw Error(label);console.log('PASS '+label)}
let child,exited,stage='restore-before-start'
async function call(origin,path,body,headers={}){
  const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',
    headers:{...headers,...(body===undefined?{}:{'content-type':'application/json'})},
    body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(15000)})
  return {status:r.status,ok:r.ok,b:await r.json().catch(()=>null)}
}
const owner='https://127.0.0.1:9444',core='https://127.0.0.1:18443'
try{
  const last=store.db.prepare('SELECT seq,chain_hash FROM audit_events ORDER BY seq DESC LIMIT 1').get()
  mark('restore-original-audit-history',store.verifyAuditChain()&&last.chain_hash===actor.auditHead&&
    store.db.prepare('SELECT COUNT(*) n FROM audit_events').get().n===actor.auditCount)
  child=fork(new URL('./r41-synthetic-http-worker.mjs',import.meta.url),[],{stdio:['ignore','inherit','inherit','ipc']})
  exited=once(child,'exit')
  const ready=once(child,'message');child.send({vault:key.toString('base64')});key.fill(0)
  const [result]=await Promise.race([ready,exited.then(()=>{throw Error('worker exit')}),
    new Promise((_,reject)=>{const t=setTimeout(()=>reject(Error('worker timeout')),10000);t.unref()})])
  mark('restore-owner-http-new-process',result.ready===true)
  stage='restore-status'
  const rows=[]
  for(const [service,origin] of [['owner',owner],['core','http://127.0.0.1:48080'],['hep','http://127.0.0.1:8088'],['motion','http://127.0.0.1:8806']]){
    const r=await call(origin,'/internal/v6/maintenance/status')
    mark('restore-'+service+'-trusted-frozen',r.ok&&r.b.mode==='FROZEN'&&r.b.trusted===true&&
      r.b.deployment===process.env.REHAB_MAINTENANCE_V2_DEPLOYMENT&&r.b.revision===actor.revision&&
      r.b.digest===actor.digest&&r.b.operation_id===actor.operationId)
    rows.push({service,...r.b})
  }
  console.log('V2_RESTORED_APP_STATUS '+JSON.stringify(rows))
  stage='restore-actual-owner-auth'
  const step=Number(store.db.prepare('SELECT last_mfa_step FROM owner_identity WHERE id=1').get().last_mfa_step)
  while(Math.floor(Date.now()/30000)<=step)await new Promise(r=>setTimeout(r,250))
  const auth=await call(owner,'/owner/v1/login',{username:'syntheticowner',password:actor.ownerPass,
    totp:totpAt(actor.mfaSecret,Math.floor(Date.now()/30000))})
  mark('restore-owner-actual-auth',auth.ok&&typeof auth.b?.token==='string')
  const state=await call(owner,'/public/v1/applications/status',actor.original)
  mark('restore-owner-original-application',state.ok&&state.b.mainTenantId===actor.tenant&&state.b.provisioningStatus==='ACTIVE')
  stage='restore-actual-core-auth'
  const login=await call(core,'/admin-api/system/auth/login',{username:'synthetica',password:process.env.QA_ADMIN_A_PASSWORD},{'tenant-id':String(actor.tenant)})
  mark('restore-existing-core-admin-login',login.ok&&login.b?.code===0&&typeof login.b?.data?.accessToken==='string')
  const headers={'tenant-id':String(actor.tenant),authorization:'Bearer '+login.b.data.accessToken}
  if(actor.patientId!==null){
    const detail=await call(core,'/admin-api/rehab/patient/get?id='+actor.patientId,undefined,headers)
    mark('restore-admin-patient-readback',detail.ok&&detail.b?.code===0&&detail.b.data?.patient?.id===actor.patientId)
    if(actor.episodeId!==null)mark('restore-same-patient-episode',detail.b.data.currentEpisode?.id===actor.episodeId)
  }
  stage='restore-independent-business-registries'
  const scope={idempotencyKey:actor.applicationId,tenantUuid:actor.tenantUuid,ruleVersion:'RULE_A_V1'}
  const c=await call(core,'/admin-api/system/saas/internal/rule-a/readback',scope,{'x-rehab-provisioning-token':process.env.REHAB_MAIN_PROVISIONING_TOKEN})
  mark('restore-core-active-tenant',c.ok&&c.b?.code===0&&c.b.data?.tenant_id===actor.tenant&&c.b.data.status==='ACTIVE')
  const query=new URLSearchParams({applicationId:actor.applicationId,tenantUuid:actor.tenantUuid,tenantId:String(actor.tenant)})
  const h=await call('http://127.0.0.1:8088','/internal/rule-a/readback?'+query,undefined,{'X-HEP-ONBOARDING-TOKEN':process.env.HEP_ONBOARDING_TOKEN})
  const m=await call('http://127.0.0.1:8806','/internal/rule-a/readback?'+query,undefined,{authorization:'Bearer '+process.env.REHAB_CORE_BRIDGE_TOKEN})
  mark('restore-hep-original-registry',h.ok&&h.b?.tenantUuid===actor.tenantUuid&&h.b.state==='PREPARED')
  mark('restore-motion-original-registry',m.ok&&m.b?.tenantUuid===actor.tenantUuid&&m.b.state==='PREPARED')
  const refused=await call(core,'/admin-api/system/saas/staff-invitations',{email:'restore-frozen@example.invalid'},headers)
  mark('restore-normal-admin-write-still-denied',refused.status===503)
  mark('restore-audit-chain-continuous',store.verifyAuditChain()&&
    store.db.prepare('SELECT chain_hash FROM audit_events WHERE seq=?').get(last.seq).chain_hash===actor.auditHead)
  console.log('V2_RESTORED_APP_RECEIPT '+JSON.stringify({tenant:actor.tenant,patientId:actor.patientId,
    episodeId:actor.episodeId,revision:actor.revision,operationId:actor.operationId,auditCount:actor.auditCount,mode:'FROZEN'}))
}catch(error){console.log('STOP RESTORED_APP '+stage+' '+error.name);process.exitCode=1}
finally{
  if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exited}
  key.fill(0);store.close()
}
