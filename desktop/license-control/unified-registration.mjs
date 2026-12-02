// Versioned public onboarding. Only synthetic tests invoke this by default.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
const hash = value => createHash('sha256').update(value).digest('hex')
const proofPattern = /^[A-Za-z0-9_-]{43}$/
const TTL = 15 * 60_000
export class RuleAError extends Error { constructor(code) { super(code); this.code=code } }
function fail(code) { throw new RuleAError(code) }
function normal(s) { if (s.v6Maintenance && s.v6Maintenance.current().mode !== 'NORMAL') fail('MAINTENANCE_WRITE_FROZEN') }
// ACCOUNT_BOUND_REGISTRATION.md: new applicants prove account control with
// the server-side prebinding and original login credentials, not a client
// "verified" flag. Historical unbound requests cannot invent that binding.
function historicalVerification(app,nowMs) {
  return Number.isSafeInteger(app.verified_at)&&app.verified_at>0&&app.verified_at<=nowMs&&
    typeof app.verification_ref==='string'&&app.verification_ref.trim().length>0&&
    typeof app.verification_channel==='string'&&app.verification_channel.trim().length>0
}
function requireApplicantBinding(app,nowMs) {
  if(app.bound_admin_username!=null||app.bound_admin_password_hash!=null) {
    if(!/^[A-Za-z0-9]{4,30}$/.test(app.bound_admin_username||'')||
      !/^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(app.bound_admin_password_hash||''))
      fail('APPLICANT_IDENTITY_BINDING_REQUIRED')
    return
  }
  if(!historicalVerification(app,nowMs))fail('APPLICANT_IDENTITY_BINDING_REQUIRED')
}
function proof(s, app, actor, nowMs) {
  const activationSecret = randomBytes(32).toString('base64url')
  s.db.prepare(`UPDATE applications SET activation_hash=?,activation_expires_at=?,activation_consumed_at=NULL,
    activation_failures=0 WHERE id=?`).run(hash(activationSecret),nowMs+TTL,app.id)
  s.store.audit({actor,action:'ACTIVATION_PROOF_ISSUED',subject:app.tenant_uuid,
    details:{applicationId:app.id,expiresAt:nowMs+TTL},nowMs})
  return {activationSecret,activationExpiresAt:nowMs+TTL}
}
function scope(app) { return {idempotencyKey:app.id,tenantUuid:app.tenant_uuid,ruleVersion:'RULE_A_V1'} }
async function machine(s, path, body) {
  const r = await s.coreTransport(`${s.provisioning.baseUrl}/admin-api/system/saas/internal/rule-a/${path}`, {
    method:'POST',redirect:'error',cache:'no-store',headers:{'content-type':'application/json',
      'x-rehab-provisioning-token':s.provisioning.token,
      'x-rehab-request-id':body.idempotencyKey},body:JSON.stringify(body),
    signal:AbortSignal.timeout(s.provisioning.timeoutMs)})
  const envelope=await r.json().catch(()=>({}))
  if(!r.ok || envelope.code!==0 || !envelope.data || envelope.data.tenant_uuid!==body.tenantUuid) fail('CORE_RULE_A_REQUIRES_REVIEW')
  return envelope.data
}
export async function bindApplicantCredential(s,credentials,scopeIds) {
  if(!/^[A-Za-z0-9]{4,30}$/.test(credentials?.username||'') ||
    typeof credentials?.password!=='string'||credentials.password.length<12||credentials.password.length>16||
    /[\x00-\x1f]/.test(credentials.password))fail('CORE_ACTIVATION_CREDENTIALS_REQUIRED')
  normal(s)
  if(!s.provisioningConfigured())fail('PROVISIONING_NOT_CONFIGURED')
  let result
  try {
    result=await machine(s,'credential-hash',{...scopeIds,ruleVersion:'RULE_A_V1',adminPassword:credentials.password})
  } catch {
    // The prebinding endpoint creates neither an Owner application nor a
    // Core tenant; this failure is before the local insert.
    fail('CORE_CREDENTIAL_PREBIND_UNAVAILABLE')
  }
  if(!/^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(result.password_hash||''))fail('CORE_CREDENTIAL_PREBIND_UNAVAILABLE')
  return {username:credentials.username,passwordHash:result.password_hash}
}
const serviceValues = new Set(['PREPARED','ACTIVE','NOT_FOUND','NOT_CONFIGURED','SCOPE_CONFLICT','READBACK_FAILED','PREPARE_FAILED','PENDING_VERIFICATION'])
export function normalizeRuleAStates(value) {
  let source=value
  if(typeof source==='string') {try{source=JSON.parse(source)}catch{source=null}}
  const result={}
  for(const key of ['core','motion','hep']) result[key]=serviceValues.has(source?.[key])?source[key]:'PENDING_VERIFICATION'
  return result
}
function allPrepared(states) {
  return ['PREPARED','ACTIVE'].includes(states.core)&&states.motion==='PREPARED'&&states.hep==='PREPARED'
}
function receipt(s,app,r,nowMs,claimKind='prepare',claimAt=nowMs) {
  if(!['PREPARED','ACTIVE'].includes(r.status) || !Number.isSafeInteger(r.tenant_id) || r.tenant_id<1 ||
    !Number.isSafeInteger(r.package_id) || r.package_id<=113 || r.plan_id!==2 || r.admin_bound!==true ||
    r.admin_enabled!==(r.status==='ACTIVE') || (app.main_tenant_id && app.main_tenant_id!==r.tenant_id) ||
    (app.dedicated_package_id && app.dedicated_package_id!==r.package_id)) fail('CORE_RULE_A_REQUIRES_REVIEW')
  const states=normalizeRuleAStates(r.service_states)
  if(states.core!==r.status || r.all_services_prepared!==allPrepared(states))fail('CORE_RULE_A_REQUIRES_REVIEW')
  const state=!allPrepared(states)?'FAILED':r.status
  const claimColumn=claimKind==='activate'?'activation_started_at':'provisioning_started_at'
  s.store.transaction(()=>{
    const changed=s.db.prepare(`UPDATE applications SET provisioning_status=?,main_tenant_id=?,dedicated_package_id=?,
      service_states_json=?,provisioning_started_at=NULL,activation_started_at=NULL,
      activation_consumed_at=CASE WHEN ?='ACTIVE' THEN COALESCE(activation_consumed_at,?) ELSE activation_consumed_at END,
      bound_admin_password_hash=CASE WHEN ?='ACTIVE' THEN NULL ELSE bound_admin_password_hash END,
      activation_hash=CASE WHEN ?='ACTIVE' AND bound_admin_username IS NOT NULL THEN NULL ELSE activation_hash END,
      provisioning_error=? WHERE id=? AND status='APPROVED' AND ${claimColumn}=?`)
      .run(state,r.tenant_id,r.package_id,JSON.stringify(states),state,nowMs,state,state,state==='FAILED'?'SERVICE_REGISTRATION_INCOMPLETE':null,app.id,claimAt)
    if(changed.changes!==1) fail('CORE_RULE_A_REQUIRES_REVIEW')
    s.store.audit({actor:'core-machine',action:'RULE_A_'+state,subject:app.tenant_uuid,
      details:{applicationId:app.id,tenantId:r.tenant_id,packageId:r.package_id,services:states},nowMs})
  })
  return {...r,status:state}
}
export async function prepareRuleA(s,app,nowMs) {
  normal(s)
  // ACTIVE already discarded its password hash by design. Never rebind it.
  if(app.provisioning_status==='ACTIVE')return {status:'ACTIVE'}
  requireApplicantBinding(app,nowMs)
  if(!s.provisioningConfigured() || s.provisioning.planId!==2 || s.provisioning.packageId!==113) {
    s.db.prepare("UPDATE applications SET provisioning_status='NOT_CONFIGURED' WHERE id=?").run(app.id)
    return {status:'NOT_CONFIGURED'}
  }
  const entitlement=s.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid)
  if(!entitlement || entitlement.status!=='ACTIVE' || entitlement.expires_at<=nowMs) fail('TENANT_NOT_ACTIVE')
  const claim=s.db.prepare(`UPDATE applications SET provisioning_status='PROVISIONING',provisioning_started_at=?
    WHERE id=? AND status='APPROVED' AND provisioning_status<>'ACTIVE' AND (activation_started_at IS NULL OR activation_started_at<=?) AND (provisioning_status<>'PROVISIONING' OR provisioning_started_at<=?)`).run(nowMs,app.id,nowMs-45000,nowMs-45000)
  if(claim.changes!==1) return {status:app.provisioning_status==='ACTIVE'?'ACTIVE':'PROVISIONING'}
  try {
    // Always reconcile before retrying; unavailable readback is never NOT_FOUND.
    let r=await machine(s,'readback',scope(app))
    if(r.status==='NOT_FOUND'||(['PREPARED','ACTIVE'].includes(r.status)&&!allPrepared(normalizeRuleAStates(r.service_states)))) {
      normal(s)
      r=await machine(s,'prepare',{...scope(app),organizationName:app.organization,contactName:app.contact_name,
        contactMobile:app.contact_phone,planId:2,packageId:113,seatLimit:20,expiresAt:entitlement.expires_at,
        approvalRef:`RULE_A_V1:${app.id}`})
    }
    if(r.status==='PREPARED'&&allPrepared(normalizeRuleAStates(r.service_states))&&app.bound_admin_username&&app.bound_admin_password_hash) {
      normal(s)
      r=await machine(s,'activate',{...scope(app),adminUsername:app.bound_admin_username,adminPasswordHash:app.bound_admin_password_hash})
    }
    return receipt(s,app,r,nowMs)
  } catch {
    s.db.prepare(`UPDATE applications SET provisioning_status='FAILED',provisioning_started_at=NULL,
      provisioning_error='CORE_RULE_A_REQUIRES_REVIEW' WHERE id=? AND provisioning_started_at=?`).run(app.id,nowMs)
    return {status:'FAILED'}
  }
}
export function decideRuleA(s,{token,applicationId,decision,reason='',policy,verification,nowMs}) {
  const actor=s.requireStrongOwner(token,nowMs);normal(s)
  if(!['APPROVED','REJECTED','NEEDS_INFO'].includes(decision) || typeof reason!=='string' || reason.length>240) fail('INVALID_DECISION')
  const app=s.store.transaction(()=>{
    const a=s.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
    if(!a)fail('APPLICATION_NOT_FOUND')
    if(a.status==='APPROVED' && decision==='APPROVED') {
      const e=s.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(a.tenant_uuid)
      if(!policy || e.expires_at!==policy.expiresAtMs || e.seat_limit!==policy.seatLimit || e.max_installations!==policy.maxInstallations ||
        JSON.stringify(JSON.parse(e.modules_json).sort())!==JSON.stringify([...policy.modules].sort())) fail('APPLICATION_NOT_PENDING')
      return {...a,replay:true}
    }
    if(!['PENDING','NEEDS_INFO'].includes(a.status)) fail('APPLICATION_NOT_PENDING')
    if(decision==='APPROVED') {
      // Must precede entitlement/installation inserts, including legacy
      // rows. No client-supplied verification is accepted as evidence.
      requireApplicantBinding(a,nowMs)
      if(!policy || !Number.isSafeInteger(policy.expiresAtMs) || policy.expiresAtMs<=nowMs || policy.seatLimit!==20 ||
        policy.maxInstallations!==1 || JSON.stringify([...policy.modules].sort())!==JSON.stringify(['hep','motion','rehab'])) fail('INVALID_RULE_A_POLICY')
      s.db.prepare(`INSERT INTO entitlements(tenant_uuid,expires_at,seat_limit,max_installations,modules_json,status,updated_at)
        VALUES(?,?,20,1,?,'ACTIVE',?)`).run(a.tenant_uuid,policy.expiresAtMs,JSON.stringify(['hep','motion','rehab']),nowMs)
      s.db.prepare("INSERT INTO installations(installation_uuid,tenant_uuid,public_pem,status,added_at) VALUES(?,?,?,'ACTIVE',?)")
        .run(a.installation_uuid,a.tenant_uuid,a.installation_public_pem,nowMs)
    } else {
      s.db.prepare(`UPDATE applications SET activation_hash=NULL,activation_expires_at=NULL,verified_at=NULL,
        verification_ref=NULL,verification_channel=NULL WHERE id=?`).run(a.id)
    }
    s.db.prepare(`UPDATE applications SET status=?,decision_at=?,decision_reason=?,provisioning_status=? WHERE id=?`)
      .run(decision,nowMs,reason,'NOT_CONFIGURED',a.id)
    s.store.audit({actor,action:'APPLICATION_'+decision,subject:a.tenant_uuid,
      details:{applicationId:a.id,ruleVersion:'RULE_A_V1',reason,
        mfa:true,applicantAccountBound:Boolean(a.bound_admin_username)},nowMs})
    return s.db.prepare('SELECT * FROM applications WHERE id=?').get(a.id)
  })
  if(app.replay && ['FAILED','NOT_CONFIGURED','PROVISIONING'].includes(app.provisioning_status))return prepareRuleA(s,app,nowMs).then(r=>({applicationId,status:decision,provisioning:r.status,idempotent:true}))
  if(app.replay || decision!=='APPROVED') return {applicationId,status:decision,provisioning:app.provisioning_status,...(app.replay?{idempotent:true}:{})}
  return prepareRuleA(s,app,nowMs).then(r=>({applicationId,status:decision,provisioning:r.status}))
}
export function manageActivationProof(s,{token,applicationId,action,nowMs}) {
  const actor=s.requireStrongOwner(token,nowMs);normal(s)
  return s.store.transaction(()=>{
    const app=s.db.prepare('SELECT * FROM applications WHERE id=?').get(applicationId)
    if(!app || app.rule_version!=='RULE_A_V1' || app.status!=='APPROVED' || app.activation_consumed_at || app.activation_started_at || app.provisioning_status==='ACTIVE' || !app.verified_at) fail('PROVISIONING_NOT_READY')
    if(action==='REISSUE') fail('APPLICANT_IDENTITY_BINDING_REQUIRED')
    if(action!=='REVOKE') fail('INVALID_ACTION')
    s.db.prepare('UPDATE applications SET activation_hash=NULL,activation_expires_at=NULL WHERE id=?').run(app.id)
    s.store.audit({actor,action:'ACTIVATION_PROOF_REVOKED',subject:app.tenant_uuid,details:{applicationId},nowMs})
    return {status:'REVOKED'}
  })
}
export async function activateRuleA(s,{applicationId,statusToken,activationSecret,credentials,nowMs}) {
  normal(s)
  if(!proofPattern.test(statusToken||'')) fail('APPLICATION_NOT_FOUND')
  const app=s.db.prepare('SELECT * FROM applications WHERE id=? AND status_token_hash=?').get(applicationId,hash(statusToken))
  if(!app) fail('APPLICATION_NOT_FOUND')
  if(app.bound_admin_username)fail('APPLICANT_IDENTITY_BINDING_REQUIRED')
  if(!historicalVerification(app,nowMs))fail('APPLICANT_IDENTITY_BINDING_REQUIRED')
  // Count failures outside a rollback so repeated wrong independent proofs lock the grant.
  const candidate=proofPattern.test(activationSecret||'') ? hash(activationSecret) : '0'.repeat(64)
  if(!app.activation_hash || !timingSafeEqual(Buffer.from(candidate),Buffer.from(app.activation_hash)) ||
    app.activation_expires_at<=nowMs || app.activation_failures>=5) {
    s.db.prepare('UPDATE applications SET activation_failures=activation_failures+1 WHERE id=?').run(app.id)
    fail('INVALID_ACTIVATION_PROOF')
  }
  if(app.status!=='APPROVED') fail('APPLICATION_NOT_APPROVED')
  if(app.activation_consumed_at && app.provisioning_status==='ACTIVE') return s.publicApplicationStatus({applicationId,statusToken,nowMs})
  if(!s.provisioningConfigured() || app.provisioning_status!=='PREPARED') fail('PROVISIONING_NOT_READY')
  if(app.activation_started_at) {
    // Even before the retry lease expires, a read is safe. Never resend a
    // credential mutation merely because the activation response was lost.
    let existing
    try { existing=await machine(s,'readback',scope(app)) } catch { fail('CORE_RULE_A_REQUIRES_REVIEW') }
    if(existing.status==='ACTIVE') {
      receipt(s,app,existing,nowMs,'activate',app.activation_started_at)
      return s.publicApplicationStatus({applicationId,statusToken,nowMs})
    }
    if(existing.status!=='PREPARED' || app.activation_started_at>nowMs-45000) fail('PROVISIONING_NOT_READY')
  }
  if(!/^[a-zA-Z0-9]{4,30}$/.test(credentials?.username||'') || typeof credentials?.password!=='string' ||
    credentials.password.length<12 || credentials.password.length>16) fail('CORE_ACTIVATION_CREDENTIALS_REQUIRED')
  const e=s.db.prepare('SELECT * FROM entitlements WHERE tenant_uuid=?').get(app.tenant_uuid)
  if(!e || e.status!=='ACTIVE' || e.expires_at<=nowMs) fail('TENANT_NOT_ACTIVE')
  if(!allPrepared(normalizeRuleAStates(app.service_states_json)))fail('PROVISIONING_NOT_READY')
  const claim=s.db.prepare(`UPDATE applications SET activation_started_at=? WHERE id=? AND provisioning_status='PREPARED'
    AND activation_hash=? AND activation_consumed_at IS NULL AND activation_failures<5 AND activation_expires_at>? AND (activation_started_at IS NULL OR activation_started_at<=?)`)
    .run(nowMs,app.id,app.activation_hash,nowMs,nowMs-45000)
  if(claim.changes!==1)fail('PROVISIONING_NOT_READY')
  try {
    const r=await machine(s,'activate',{...scope(app),adminUsername:credentials.username,adminPassword:credentials.password})
    receipt(s,app,r,nowMs,'activate')
    if(r.status!=='ACTIVE') fail('CORE_RULE_A_REQUIRES_REVIEW')
  } catch {
    // An uncertain response may have activated Core. Keep the claim until the
    // lease expires; a retry reuses the same proof and Core activation is idempotent.
    fail('CORE_RULE_A_REQUIRES_REVIEW')
  }
  return s.publicApplicationStatus({applicationId,statusToken,nowMs})
}
