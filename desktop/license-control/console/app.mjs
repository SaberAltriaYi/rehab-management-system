import { approvedProvisionState, diffSignedPolicy, formatOwnerSubmissionTime,
  onlySeatLimitPolicy, parsePolicy, policyFromExistingTenant, requireUuid,
  redactAuditItem, sortOwnerApplicationsNewestFirst } from './policy.mjs'
import { wirePermissionWorkspace } from './permissions.mjs'
import { maintenancePresentation, STATUS_TTL_MS } from './maintenance.mjs'

// Dedicated owner application: NO localStorage, sessionStorage, cookies or
// reuse of the clinic's Vue admin bearer. Every owner API call is server MFA.
let session = null
let selected = null
let selectedTenant = null
let currentApplications = []
let provisioningConfigured = null
let activationEmailConfigured = false
let recoveryWindowEnabled = false
let operationBusy = false
let permissionWorkspace = null
let currentView = 'overview'
let detailApp = null
let detailMode = 'summary'
let auditRows=[]
let loginStage=1
let currentSnapshot=null
let retainedLicenseModules=[]
let maintenanceView=null,maintenanceLast={},maintenanceTimer=null,maintenanceReadId=0
const $ = (id) => document.getElementById(id)
const formData = (id) => Object.fromEntries(new FormData($(id)))
const errorLabels = {
  OWNER_STEP_UP_REQUIRED: '高风险操作需要重新验证 TOTP。',
  INVALID_RECOVERY_CHALLENGE: '请使用桌面启动器当前生成的 43 位设备挑战码。',
  INVALID_RECOVERY_CONFIRMATION: '管理员密码恢复确认信息不正确。',
  RECOVERY_RATE_LIMITED: '管理员恢复授权过于频繁，请稍后再试。',
  INVALID_RECOVERY_AUTHORIZATION: '恢复授权码已失效或已使用，请重新获取。',
  CROSS_ORIGIN_FORBIDDEN: '登录地址与 Owner 服务允许的 HTTPS 来源不一致。请在本机浏览器地址栏直接打开 https://127.0.0.1:9444/owner/console 后重新登录；不要从主系统、端口转发或不受信任的域名提交。',

  OWNER_UNAUTHORIZED: '所有者会话已失效，请重新登录。',
  INVALID_OWNER_CREDENTIALS: '登录未通过。请核对入口、账号密码和认证器时间，等新验证码后再试。',
  MAINTENANCE_WRITE_FROZEN: '当前环境已冻结写入，请勿重复提交。',
  PERMISSION_BRIDGE_NOT_CONFIGURED: 'Owner → Core 权限通道尚未配置，无法读取或修改机构实际权限。',
  PERMISSION_CORE_RESULT_UNKNOWN: 'Core 未返回可确认的结果，请核验连接及审计，勿重复提交。',
  PERMISSION_TENANT_NOT_ACTIVE: '机构许可证或主系统开通状态不满足权限管理条件。',
  TENANT_SCOPE_MISMATCH: '机构身份待核验：Owner 的机构编号与 Core 的 UUID 无法精确对应。请核验原绑定，禁止重新开户或按名称重绑。',
  OWNER_PERMISSION_MACHINE_UNAUTHORIZED: 'Core 拒绝权限管理机器身份，请检查独立权限通道配置。',
  TENANT_SUBSCRIPTION_INACTIVE: 'Core 中的机构订阅未处于有效状态，请核验套餐与订阅。',
  TENANT_PACKAGE_INACTIVE: 'Core 中的机构套餐未处于有效状态，请核验套餐配置。',
  RATE_LIMITED: '请求过于频繁，请停止重试，至少一分钟后再试。',
  APPLICATION_NOT_PENDING: '此申请已经处理，先刷新申请列表。',
  APPLICATION_HAS_LICENSE: '申请已关联许可证或设备，不能按待审申请删除。',
  APPLICATION_NOT_APPROVED: '只有已授权申请才可以重试主系统开通。',
  PROVISIONING_NOT_CONFIGURED: '本地尚未配置主系统自动开通，先完成许可授权即可。',
  PROVISIONING_ALREADY_ACTIVE: '主系统已在开通中或已经开通，不允许再次用此表单覆盖管理员密码。',
  MAIN_SYSTEM_NOT_AUTHORIZED: '许可证未勾选「授权主系统」，请先在续期/扩容策略中勾选并保存。',
  MAIN_SYSTEM_REVOCATION_REQUIRES_SYNC: '主系统已开通，取消授权必须先同步停用主系统，不能只修改许可证。',
  MAIN_SYSTEM_NOT_ACTIVE: '此机构的主系统尚未开通，不允许发送登录通知。',
  CONTACT_EMAIL_MISSING: '申请未提供合法邮箱，无法发送开通通知。',
  TENANT_NOT_APPROVED: '租户尚未处于可维护状态。',
  TENANT_NOT_ACTIVE: '租户当前未处于启用状态。',
  NO_STATUS_CHANGE: '租户已经是目标状态，不需要重复操作。',
  REVOKED_IS_FINAL: '已撤销的租户不能恢复。',
  UNKNOWN_TENANT: '找不到这个租户，请从申请列表选择“维护”。',
  ENTITLEMENT_NOT_FOUND: '没有找到该租户的授权记录。',
  INVALID_UUID: '租户编号无效，请从申请列表点击“维护”自动带入。',
  INVALID_REASON: '审核理由长度或内容不符合要求。',
  INVALID_EXPIRY: '到期时间必须晚于当前时间。',
  INVALID_SEATS: '员工席位必须是正整数，或选择无限席位。',
  INVALID_INSTALLATIONS: '部署实例数必须是 1–100000 的整数。',
  INVALID_MODULES: '授权模块名称无效或重复。'
}
function normalizeTotp(value) {
  return String(value ?? '').replace(/[^0-9]/g, '').slice(0, 6)
}
const node = (tag, value, className) => {
  const result = document.createElement(tag)
  if (value !== undefined) result.textContent = String(value)
  if (className) result.className = className
  return result
}
function feedback(message, isError = false) {
  const element = $('feedback')
  element.textContent = message
  element.classList.toggle('error', isError)
  element.hidden = !message
}
function inlineResult(id, message, warning = false) {
  const element = $(id)
  element.textContent = message
  element.className = 'selection-status' + (warning ? ' warning' : ' ready')
  element.hidden = false
}
const pendingApplication = app => ['PENDING','NEEDS_INFO'].includes(app.status)
const approvedApplication = app => app.status === 'APPROVED'
const activeApplication = app => approvedApplication(app) && app.provisioningStatus === 'ACTIVE'
const activationApplication = app => approvedApplication(app) && !activeApplication(app)
const views = {
  overview:['机构管理','选择机构，查看服务及实际授权。','机构列表'],
  pending:['待办','处理申请与开通异常。','待处理机构'],
  organizations:['机构管理','选择机构，维护授权、席位和业务功能。','已批准机构'],
  audit:['操作记录','核对所有者授权操作与审计链。',''],
  settings:['系统维护','仅在需要时执行设备及安全维护。','']
}
function renderListFilter() {
  const filter = $('institution-filter').value
  const query = $('institution-search').value.trim().toLowerCase()
  const matches = {all:()=>true,pending:pendingApplication,approved:approvedApplication,
    activation:activationApplication,active:activeApplication,rejected:a=>a.status==='REJECTED'}
  let count = 0
  const cards=$('institution-cards');cards.replaceChildren()
  for (const row of $('applications').children) {
    const app = currentApplications.find(a=>a.id===row.dataset.applicationId)
    if (!app) {row.hidden=true;continue}
    const scope = currentView==='pending'?(pendingApplication(app)||activationApplication(app)||app.coreSyncStatus==='FAILED'):true
    row.hidden = !(scope && matches[filter](app) &&
      (!query || [app.organization,app.contactName,app.contactEmail,app.contactPhone,
        app.tenantId,app.mainTenantId,app.region].some(x=>String(x??'').toLowerCase().includes(query))))
    if (!row.hidden) {
      count++
      const card=node('button',undefined,'institution-card');card.type='button'
      card.setAttribute('aria-pressed',String(detailApp?.id===app.id))
      const info=node('span',undefined,'org-info');info.append(node('strong',app.organization),node('small',(app.contactName||'负责人未记录')+' · '+(app.mainTenantId?'Core #'+app.mainTenantId:app.tenantId?.slice(0,8)||'未分配编号')))
      if(currentView==='pending')info.append(node('small',formatOwnerSubmissionTime(app.submittedAt)),node('small',provisioningStatusLabel[app.provisioningStatus]||'等待处理'))
      card.append(node('span',app.organization?.slice(0,1)||'机','org-mark'),info,node('span',pendingApplication(app)?'待审批':activeApplication(app)?'已激活记录':approvedApplication(app)?'待开通':applicationStatusLabel[app.status]||app.status,'status-chip '+(pendingApplication(app)?'pending':activeApplication(app)?'approved':'neutral')))
      card.addEventListener('click',()=>navigate(()=>openApplication(app,row)))
      cards.append(card)
    }
  }
  $('empty-list').hidden = count!==0
  $('application-count').textContent = '待审核 ' + currentApplications.filter(pendingApplication).length +
    ' 条 / 共 ' + currentApplications.length + ' 条 · 当前 ' + count + ' 条'
}
function openApplication(app,row){
  if(detailApp?.id===app.id&&!$('detail-page').hidden){$('institution-workspace').classList.add('narrow-detail');return}
  const action=row.querySelector('button')
  if(action&&(pendingApplication(app)||approvedApplication(app)))action.click()
  else {selected=null;selectedTenant=null;permissionWorkspace?.reset();showDetail(app,'rejected')}
}
function renderServices(snapshot=null){
  currentSnapshot=snapshot
  const tenant=selectedTenant, app=detailApp
  const verified=Boolean(snapshot&&snapshot.tenantUuid===app?.tenantId)
  const valid=tenant?.status==='ACTIVE'&&Date.parse(tenant.expiresAt)>Date.now()
  const states=app?.serviceStates||{}
  const allReady=app?.provisioningStatus==='ACTIVE'&&states.core==='ACTIVE'&&states.motion==='PREPARED'&&states.hep==='PREPARED'
    &&verified&&snapshot.hepReadiness?.serviceEnabled===true
    &&Array.isArray(snapshot.catalog)&&snapshot.catalog.some(m=>m.selected&&m.permission==='rehab:motion:workspace')
  const errors={NOT_CONFIGURED:'服务未配置',SCOPE_CONFLICT:'机构身份冲突',READBACK_FAILED:'服务回读失败',PREPARE_FAILED:'服务开通失败',NOT_FOUND:'服务未登记'}
  const row=(id,name,key)=>{
    const root=$(id);root.replaceChildren()
    const info=node('div',undefined,'service-text');info.append(node('strong',name))
    root.append(node('span',name.slice(0,1),'service-mark'),info)
    if(app?.provisioningStatus==='FAILED'&&errors[states[key]])root.append(node('span',errors[states[key]],'status-chip neutral'))
  }
  row('service-core','康复主系统','core')
  row('service-motion','运动评估','motion')
  row('service-hep','家庭训练','hep')
  const summary= !valid?'未启用或已到期':allReady?'已开通':
    app?.provisioningStatus==='ACTIVE'?'服务状态待回读':
    app?.provisioningStatus==='FAILED'?'开通失败：'+(app.provisioningError||'待回读'):
    app?.provisioningStatus==='PREPARED'&&!app.adminUsername?'待负责人身份绑定':'正在开通'
  const usage=verified&&Number.isInteger(snapshot.seatUsage?.used)?snapshot.seatUsage.used:'—'
  $('tenant-status').textContent=summary+' · 员工席位 '+usage+' / '+(tenant?tenant.seatLimit??'无限':'—')
  $('detail-meta').replaceChildren()
}
function renderMetrics() {
  const values = [currentApplications.filter(pendingApplication).length,
    currentApplications.filter(approvedApplication).length,
    currentApplications.filter(activationApplication).length,
    currentApplications.filter(activeApplication).length]
  ;['metric-pending','metric-approved','metric-activation','metric-active'].forEach((id,i)=>$(id).textContent=values[i])
  $('nav-pending').textContent=currentApplications.filter(a=>pendingApplication(a)||activationApplication(a)||a.coreSyncStatus==='FAILED').length
}
function showView(view, filter=null) {
  if (!views[view]) return
  currentView=view
  if(filter!==null)$('institution-filter').value=filter
  const [title,description,listTitle]=views[view]
  $('view-title').textContent=title
  $('breadcrumb').textContent=title
  $('view-description').textContent=description
  $('list-title').textContent=listTitle
  $('overview-stats').hidden=true
  $('institution-workspace').hidden=['audit','settings'].includes(view)
  $('institution-workspace').classList.remove('narrow-detail')
  $('list-page').hidden=['audit','settings'].includes(view)
  $('detail-page').hidden=!detailApp||['audit','settings'].includes(view)
  $('audit-page').hidden=view!=='audit'
  $('settings-page').hidden=view!=='settings'
  if(view==='settings'&&session)void refreshMaintenance()
  document.querySelectorAll('.owner-nav [data-view]').forEach(b=>{
    if(b.dataset.view===view)b.setAttribute('aria-current','page')
    else b.removeAttribute('aria-current')
  })
  renderListFilter()
}
function showDetail(app, mode) {
  detailApp=app
  $('overview-stats').hidden=true
  $('institution-workspace').hidden=false
  $('list-page').hidden=false
  $('institution-workspace').classList.add('narrow-detail')
  $('detail-page').hidden=false
  $('settings-page').hidden=true
  $('audit-page').hidden=true
  $('detail-name').textContent=app.organization
  $('detail-kind').textContent=mode==='review'?'入驻审批':'机构'
  $('detail-status').textContent=mode==='review'?(app.status==='NEEDS_INFO'?'待补充':'待审批'):'机构服务'
  $('detail-contact').replaceChildren()
  const contactFields=mode==='review'&&app.ruleVersion==='RULE_A_V1'?
    [['负责人账号',app.adminUsername||'原申请未绑定账号']]:
    [['机构类型',app.applicationKind==='PERSONAL_STUDIO'?'个人工作室':'机构'],
    ['联系人',app.contactName],['邮箱',app.contactEmail],['电话',app.contactPhone],
    ['地区',app.region],['Core 机构编号',app.mainTenantId],['租户 UUID',app.tenantId]]
  for(const [label,value] of contactFields) {
    if(value) {const item=node('div',undefined,'contact-fact');item.append(node('small',label),node('span',value));$('detail-contact').append(item)}
  }
  $('view-title').textContent=mode==='review'?'审核申请':'机构详情'
  $('breadcrumb').textContent=mode==='review'?'入驻审批 / 详情':'机构管理 / 详情'
  $('view-description').textContent=mode==='review'?'一次批准，自动开通三个板块。':'机构服务及席位统一管理。'
  $('applicant-binding-status').textContent=app.adminUsername?'负责人已设置登录账号。':'历史申请尚缺可靠账号绑定；批准后不会启用未绑定管理员。'
  $('review-extra').replaceChildren()
  if(mode==='review'||approvedApplication(app)){
    const source=[...$('applications').children].find(r=>r.dataset.applicationId===app.id)
    for(const original of [...(source?.querySelectorAll('button')||[])].slice(1)){
      if(app.ruleVersion==='RULE_A_V1'&&original.textContent!=='退回补充')continue
      const button=node('button',original.textContent,original.className);button.type='button';button.disabled=original.disabled;button.addEventListener('click',()=>original.click());$('review-extra').append(button)
    }
  }
  if(app.ruleVersion==='RULE_A_V1' && app.status==='APPROVED' && ['FAILED','NOT_CONFIGURED','PROVISIONING'].includes(app.provisioningStatus)) {
      const label='重试开通'
      const button=node('button',label,'outline');button.type='button'
      button.addEventListener('click',()=>void handle(async()=>{
        await strongOperation(async()=>{
          await api('/owner/v1/applications/'+requireUuid(app.id)+'/retry-provision',{method:'POST',body:{}})
        },label)
        await refreshAll()
        const fresh=currentApplications.find(a=>a.id===app.id)
        if(fresh){await loadTenantStatus(fresh.tenantId);showDetail(fresh,'summary')}
      }))
      $('review-extra').append(button)
  }
  $('review-extra').hidden=!$('review-extra').children.length
  renderServices();renderListFilter()
  selectDetail(mode)
}
function selectDetail(mode) {
  detailMode=mode
  const reviewing=mode==='review'
  const unified=detailApp?.ruleVersion==='RULE_A_V1'
  $('detail-tabs').hidden=reviewing||mode==='rejected'
  $('institution-history').hidden=mode!=='history'
  $('policy-panel').hidden=!(reviewing || mode==='license')
  $('tenant-panel').hidden=!(mode==='summary' || mode==='license')
  $('seat-panel').hidden=mode!=='summary'
  $('module-panel').hidden=mode!=='summary'
  $('lifecycle-panel').hidden=mode!=='license'
  $('tenant-facts').hidden=mode==='summary'
  $('tenant-action-guide').hidden=mode==='summary'
  $('unified-approval-summary').hidden=!(reviewing&&unified)
  $('legacy-policy-fields').hidden=reviewing&&unified
  $('selection-status').hidden=reviewing&&unified
  $('policy-heading').textContent=reviewing&&unified?'机构开通':reviewing?'审批授权条款':'编辑授权条款'
  $('use-default-policy').hidden=!reviewing||unified
  $('approve').hidden=!reviewing
  $('approve').textContent=reviewing&&detailApp?.ruleVersion==='RULE_A_V1'?'批准并开通':'批准申请'
  $('reject').hidden=!reviewing||unified
  $('update-policy').hidden=reviewing
  $('tenant-policy-result').hidden=reviewing
  $('approval-action-guide').hidden=!reviewing||unified
  $('tenant-status').hidden=mode!=='summary'
  document.querySelectorAll('[data-detail]').forEach(b=>{
    if(b.dataset.detail===mode)b.setAttribute('aria-current','page')
    else b.removeAttribute('aria-current')
  })
  if(mode==='history')renderAudit()
  if(mode==='hep'||mode==='permissions'){
    $(mode==='hep'?'hep-open':'permission-open').click()
  } else if(mode==='summary'){
    if(selectedTenant?.status==='ACTIVE'&&detailApp?.provisioningStatus==='ACTIVE')permissionWorkspace?.readSummary()
    else permissionWorkspace?.reset()
  } else permissionWorkspace?.reset()
}
function navigate(action) {
  if (operationBusy || permissionWorkspace?.isBusy()) {
    feedback('当前操作尚未结束，请完成或取消后再切换。',true)
    return
  }
  action()
}
document.querySelectorAll('[data-view]').forEach(b=>b.addEventListener('click',()=>navigate(()=>showView(b.dataset.view))))
document.querySelectorAll('[data-filter]').forEach(b=>b.addEventListener('click',()=>navigate(()=>showView('organizations',b.dataset.filter))))
document.querySelectorAll('[data-detail]').forEach(b=>b.addEventListener('click',()=>navigate(()=>selectDetail(b.dataset.detail))))
$('back-to-list').addEventListener('click',()=>navigate(()=>{$('institution-workspace').classList.remove('narrow-detail');$('institution-search').focus()}))
$('institution-search').addEventListener('input',renderListFilter)
$('institution-filter').addEventListener('change',renderListFilter)
async function tenantActionWithFeedback(id, action) {
  try { await action() } catch (error) {
    inlineResult(id, '无法执行：' + (error.message || '未通过 Owner 权限校验'), true)
    throw error
  }
}
function displaySession() {
  $('auth-panel').hidden = Boolean(session)
  $('owner-content').hidden = !session
  $('connection').textContent = session ? '所有者 MFA 会话已验证' : '尚未登录'
  document.body.classList.toggle('signed-in',Boolean(session))
  if (!session) {
    maintenanceReadId++
    clearTimeout(maintenanceTimer)
    maintenanceView=null;maintenanceLast={}
    renderMaintenance()
    $('maintenance-refresh').disabled=false
    $('login-form').reset()
    permissionWorkspace?.reset()
    recoveryWindowEnabled = false
    $('core-recovery-code').value = ''
    $('core-recovery-expiry').textContent = ''
    $('core-recovery-form').reset()
    provisioningConfigured = null
    selected = null
    selectedTenant = null
    currentApplications = []
    detailApp=null;currentSnapshot=null;auditRows=[]
    $('applications').replaceChildren();$('audit').replaceChildren();$('institution-audit').replaceChildren();$('detail-contact').replaceChildren()
    $('tenant-form').reset();$('offline-form').reset();$('policy-form').reset();$('institution-search').value='';$('institution-filter').value='all'
    setLoginStage(1)
    $('workflow-status').textContent = ''
    showView('overview')
  }
}
async function api(path, { method = 'GET', body, auth = true } = {}) {
  if (auth && !session) throw Error('请先完成所有者双因素登录')
  if (!/^\/(owner|license)\/v1\/[a-zA-Z0-9/_-]+$/.test(path)) throw Error('非法的授权操作')
  let res
  try {res = await fetch(path, {
    method, credentials: 'omit', mode: 'cors',
    cache: 'no-store', redirect: 'error',
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(auth ? { Authorization: 'Bearer ' + session.token } : {})
    },
    signal:AbortSignal.timeout(15000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })}catch{ $('connection-error').hidden=false;renderServices(null);throw Error('连接中断或请求超时。请重新读取状态和审计，不要重复提交。') }
  $('connection-error').hidden=true
  const result = await res.json()
  if (!res.ok) {
    if (result.error === 'OWNER_UNAUTHORIZED') {
      session = null
      displaySession()
    }
    const code = String(result.error || res.status)
    const error = Error(errorLabels[code] || '授权操作未完成：' + code)
    error.code = result.error
    throw error
  }
  return result
}
function renderMaintenance(){
  const display=maintenancePresentation(maintenanceView,maintenanceLast)
  maintenanceLast=display.last
  $('maintenance-progress').textContent=display.progress+' · '+display.count+'/4'
  $('maintenance-summary').textContent=display.message
  $('maintenance-operation').textContent=display.operation
  const body=$('maintenance-services')
  body.replaceChildren()
  for(const row of display.rows){
    const tr=node('tr')
    for(const value of [row.name,row.expectedVersion,row.runtimeVersion,row.mode+' / '+row.confirmation,'本次：'+row.latest+'；最后确认：'+row.lastConfirmed])tr.append(node('td',value))
    body.append(tr)
  }
  const staff=display.staff
  $('maintenance-staff').textContent=staff?'工作人员入口：'+staff.expectedVersion+'；'+
    (staff.buildObservation?staff.buildObservation.kind+' '+staff.buildObservation.id:'运行版本待核实')+'。'+staff.note:'工作人员入口：运行版本待核实。'
}
async function refreshMaintenance(){
  if(!session)return
  const id=++maintenanceReadId,button=$('maintenance-refresh')
  button.disabled=true
  clearTimeout(maintenanceTimer)
  maintenanceView=null;renderMaintenance()
  $('maintenance-progress').textContent='正在读取四端状态…'
  try{
    const view=await api('/owner/v1/maintenance-status')
    if(id!==maintenanceReadId||!session)return
    maintenanceView=view;renderMaintenance()
    maintenanceTimer=setTimeout(()=>{if(id===maintenanceReadId)renderMaintenance()},STATUS_TTL_MS+20)
  }catch{
    if(id===maintenanceReadId){maintenanceView=null;renderMaintenance()}
  }finally{if(id===maintenanceReadId)button.disabled=false}
}
$('maintenance-refresh').addEventListener('click',()=>void refreshMaintenance())
function operationDialog(title,message,{input=false,secret=false,validate=()=>true,fieldLabel='输入内容',confirmLabel='确认'}={}) {
  const dialog=$('operation-dialog'), field=$('dialog-input'), form=$('dialog-form')
  if(dialog.open)return Promise.resolve(null)
  $('dialog-title').textContent=title
  $('dialog-message').textContent=message
  $('dialog-field').hidden=!input
  $('dialog-field').firstChild.textContent=fieldLabel
  field.value=''
  field.type=secret?'password':'text'
  field.inputMode=secret?'numeric':'text'
  field.maxLength=secret?6:240
  $('dialog-error').textContent=''
  $('dialog-confirm').textContent=confirmLabel
  return new Promise(resolve=>{
    let result=null
    const cancel=()=>dialog.close()
    const submit=e=>{
      e.preventDefault()
      if(input&&!validate(field.value)){$('dialog-error').textContent=secret?'请输入六位数字验证码。':'请输入符合要求的内容。';field.focus();return}
      result=input?field.value:true
      dialog.close()
    }
    form.addEventListener('submit',submit)
    $('dialog-cancel').addEventListener('click',cancel)
    dialog.addEventListener('close',()=>{
      form.removeEventListener('submit',submit)
      $('dialog-cancel').removeEventListener('click',cancel)
      field.value=''
      resolve(result)
    },{once:true})
    dialog.showModal()
    if(input)field.focus()
    else $('dialog-cancel').focus()
  })
}
async function askReason(message) {
  return operationDialog('填写操作理由',message,{input:true,fieldLabel:'理由（5–240 字）',validate:v=>v.trim().length>=5&&v.trim().length<=240})
}
async function stepUp() {
  const totp = await operationDialog('MFA 再认证','请使用认证器新生成的验证码，不能重复使用登录时的验证码。',{input:true,secret:true,fieldLabel:'六位动态验证码',validate:v=>/^\d{6}$/.test(v),confirmLabel:'验证'})
  if (totp === null) throw Error('已取消高风险操作')
  if (!/^\d{6}$/.test(totp)) throw Error('动态口令必须是六位数字')
  await api('/owner/v1/step-up', { method: 'POST', body: { totp } })
  feedback('所有者高风险操作的 MFA 再认证已通过')
}
async function strongOperation(operation, label) {
  if (!await operationDialog('核对变更',label+'\n\n此操作会被审计，请核对对象与变更内容。',{confirmLabel:'确认并继续'})) return false
  try {
    await operation()
  } catch (error) {
    if (error.code !== 'OWNER_STEP_UP_REQUIRED') throw error
    await stepUp()
    await operation()
  }
  return true
}

function localDateTimeValue(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const pad = number => String(number).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function syncSeatMode() {
  const form = $('policy-form')
  const unlimited = form.elements.namedItem('unlimited').checked
  form.elements.namedItem('seats').disabled = unlimited
  $('seat-mode-status').textContent = unlimited
    ? '当前有效策略为无限员工席位；数字输入已禁用。需要定额席位时请先取消“无限”勾选。'
    : '当前为定额员工席位；请填写实际需要的正整数，提交前会列出条款差异。'
}
function fillModuleChoices(modules) {
  const form=$('policy-form')
  form.elements.namedItem('motionModule').checked=modules.includes('motion')
  form.elements.namedItem('reportModule').checked=modules.includes('report')
  retainedLicenseModules=modules.filter(m=>!['rehab','motion','report'].includes(m))
  const extra=$('existing-modules');extra.hidden=!retainedLicenseModules.length
  extra.textContent=retainedLicenseModules.length?'保留现有其他模块（本次不修改）：'+retainedLicenseModules.join('、'):''
}
function fillDefaultPolicy() {
  if (selectedTenant) throw Error('已载入正式租户，不能用新申请的标准策略覆盖已有合同。请使用右侧“仅调整员工席位”，或编辑并核对差异。')
  const form = $('policy-form')
  const expiry = new Date(Date.now() + 365 * 86400000)
  form.elements.namedItem('expiry').value = localDateTimeValue(expiry)
  form.elements.namedItem('seats').value = ''
  form.elements.namedItem('unlimited').checked = true
  syncSeatMode()
  form.elements.namedItem('installations').value = '1'
  form.elements.namedItem('mainSystem').checked = true
  fillModuleChoices(['motion','report'])
  if (provisioningConfigured !== null) setWorkflowStatus(provisioningConfigured, activationEmailConfigured)
  if (!String(form.elements.namedItem('reason').value || '').trim()) {
    form.elements.namedItem('reason').value = '按标准套餐批准机构开通。'
  }
  feedback('已填入标准策略；提交前仍可修改并需要所有者 MFA 再认证')
}

function fillPolicyFromTenant(tenant) {
  const form = $('policy-form')
  form.elements.namedItem('expiry').value = localDateTimeValue(tenant.expiresAt)
  form.elements.namedItem('unlimited').checked = tenant.seatLimit === null
  form.elements.namedItem('seats').value = tenant.seatLimit === null ? '' : String(tenant.seatLimit)
  syncSeatMode()
  form.elements.namedItem('installations').value = String(tenant.maxInstallations)
  form.elements.namedItem('mainSystem').checked = tenant.modules.includes('rehab')
  fillModuleChoices(tenant.modules)
  if (provisioningConfigured !== null) setWorkflowStatus(provisioningConfigured, activationEmailConfigured)
  form.elements.namedItem('reason').value = '已复核租户合同与用量，调整续期或扩容策略。'
}

function setTenantControls(status) {
  const active = status === 'ACTIVE'
  const suspended = status === 'SUSPENDED'
  const revoked = status === 'REVOKED'
  // Do not silently disable buttons. The click handlers below show the
  // missing tenant/status and never submit to Owner unless allowed.
  $('update-policy').disabled = false
  $('suspend').disabled = false
  $('resume').disabled = false
  $('revoke').disabled = false
  $('offline-form').querySelector('button[type="submit"]').disabled = !active
  $('tenant-action-guide').textContent = active
    ? '当前租户已启用：可按左侧策略续期/扩容或暂停。开通主系统请使用下方独立开通区域，不能通过“批准新申请”重复创建账号。'
    : suspended ? '当前租户已暂停：可恢复或撤销；先恢复为 ACTIVE 才能续期/扩容或开通主系统。'
      : revoked ? '当前租户已永久撤销：不能恢复或续期，不能开通主系统。'
        : '尚未载入租户：请先在上方已批准申请点“维护”，或输入 UUID 后点“查询当前许可”。'
  const explanation = revoked
    ? '永久撤销（REVOKED）不可恢复、续期或扩容。要继续使用需走新机构申请与审批流程。'
    : suspended ? '许可证已暂停（SUSPENDED）。需要先恢复为 ACTIVE 才能续期或开通。'
      : active ? '已载入 ACTIVE 许可证。可按左侧策略提交续期/扩容，仍需 Owner MFA。'
        : '请先选择已批准机构并查询许可证。'
  inlineResult('tenant-policy-result', explanation, !active)
  $('update-policy').title = explanation
}

function requireLoadedTenant(action) {
  const id = tenantId()
  if (!selectedTenant || selectedTenant.tenantId !== id) {
    throw Error('请先通过已批准申请的“维护”按钮或“查询当前许可”载入该租户，不能只填写租户编号。')
  }
  const status = selectedTenant.status
  if ((action === 'policy' || action === 'SUSPENDED') && status !== 'ACTIVE') {
    throw Error('只有 ACTIVE 的租户才能续期/扩容或暂停。当前状态：' + status)
  }
  if (action === 'ACTIVE' && status !== 'SUSPENDED') {
    throw Error('只有已暂停（SUSPENDED）的租户可以执行恢复。当前状态：' + status)
  }
  if (action === 'REVOKED' && status === 'REVOKED') {
    throw Error('此租户已经永久撤销，不能重复撤销。')
  }
  return id
}

function updateApprovedProvisionPanel() {
  const value = String($('tenant-form').elements.namedItem('tenantId').value || '').trim()
  const app = currentApplications.find(a => a.status === 'APPROVED' && a.tenantId === value)
  const state = approvedProvisionState(app, selectedTenant, provisioningConfigured)
  $('approved-provision-panel').hidden = !state.visible||app?.ruleVersion==='RULE_A_V1'
  $('approved-provision-status').textContent = state.message
}

function setWorkflowStatus(configured, emailConfigured) {
  provisioningConfigured = Boolean(configured)
  activationEmailConfigured = Boolean(emailConfigured)
  $('workflow-status').textContent = provisioningConfigured
    ? '三个板块统一开通通道已配置'
    : '主系统自动开通通道未配置 · 当前不能完成 Core 授权同步'
  if(!activationEmailConfigured) $('workflow-status').textContent += ' · 邮件通知未配置'
  $('workflow-status').classList.toggle('warning', !provisioningConfigured)
  updateApprovedProvisionPanel()
}

function refreshMainSystemOption() {
  const checked = $('policy-form').elements.namedItem('mainSystem').checked
  setWorkflowStatus(provisioningConfigured, activationEmailConfigured)
  $('selection-status').textContent = checked
    ? '授权主系统已勾选；实际创建机构账号仍取决于接口开通成功。'
    : '只签发其他模块许可，不会创建主系统机构或管理员账号。'
}

function setSelectionStatus(message, state = '') {
  const element = $('selection-status')
  element.textContent = message
  element.className = 'selection-status' + (state ? ' ' + state : '')
}

function setOperationBusy(value) {
  operationBusy = value
  $('owner-content').setAttribute('aria-busy', value ? 'true' : 'false')
}
function policyFromForm() {
  const field = $('policy-form')
  return parsePolicy({
    expiry: field.elements.namedItem('expiry').value,
    seats: field.elements.namedItem('seats').value,
    unlimited: field.elements.namedItem('unlimited').checked,
    installations: field.elements.namedItem('installations').value,
    modules: [...retainedLicenseModules, ...(field.elements.namedItem('motionModule').checked?['motion']:[]), ...(field.elements.namedItem('reportModule').checked?['report']:[])].join(','),
    mainSystem: field.elements.namedItem('mainSystem').checked
  })
}
const tenantId = () => requireUuid(String(formData('tenant-form').tenantId ?? '').trim())
const applicationStatusLabel = {
  PENDING: '待审核',
  NEEDS_INFO: '待补充',
  APPROVED: '已批准（许可证已签发）',
  REJECTED: '已驳回'
}
const provisioningStatusLabel = {
  NOT_AUTHORIZED: '未授权主系统（不会创建机构账号）',
  NOT_CONFIGURED: '许可证已批准；等待主系统开通配置',
  AWAITING_ADMIN_ACTIVATION: '已批准，等待负责人激活管理员',
  PROVISIONING: '主系统开通中',
  PREPARED: '待负责人身份绑定',
  ACTIVE: '已开通',
  FAILED: '主系统开通失败（不能登录）'
}
const notificationStatusLabel = {
  NOT_CONFIGURED: '开通邮件：未配置或未发送',
  SENDING: '开通邮件：提交服务商中',
  ACCEPTED: '开通邮件：服务商已接收（非送达确认）',
  FAILED: '开通邮件：发送失败'
}
const coreSyncStatusLabel = {
  PENDING: '主系统续期 / 席位同步中',
  ACTIVE: '主系统续期 / 席位已同步',
  NOT_CONFIGURED: '主系统续期 / 席位未同步（尚未配置接口）',
  FAILED: '主系统续期 / 席位同步失败'
}
function applyTenant(id, installationId = '') {
  $('tenant-form').elements.namedItem('tenantId').value = id
  $('offline-form').elements.namedItem('tenantId').value = id
  $('offline-form').elements.namedItem('installationId').value = installationId
}
async function loadTenantStatus(id, { updatePolicy = true } = {}) {
  const result = await api('/owner/v1/tenants/' + requireUuid(id))
  const tenant = result.tenant
  if (!tenant) {
    selectedTenant = null
    $('tenant-status').textContent = '没有已批准许可证'
    setTenantControls(null)
    updateApprovedProvisionPanel()
    setSelectionStatus('这个申请还没有已批准许可证，请先完成审批。', 'warning')
    return null
  }
  selectedTenant = tenant
  $('tenant-form').elements.namedItem('seatOnly').value = ''
  $('tenant-status').textContent = '状态：' + tenant.status + ' · 席位：' +
    (tenant.seatLimit === null ? '无限' : tenant.seatLimit) +
    ' · 部署实例：' + tenant.maxInstallations +
    ' · 撤销代际：' + tenant.revocationEpoch +
    ' · 合同截止：' + tenant.expiresAt
  $('tenant-facts').replaceChildren()
  for(const [label,value] of [['授权状态',({ACTIVE:'正常',SUSPENDED:'已暂停',REVOKED:'已撤销'})[tenant.status]||tenant.status],
    ['员工席位',tenant.seatLimit===null?'无限':tenant.seatLimit],['到期日期',tenant.expiresAt?.slice(0,10)||'—'],
    ['部署实例',tenant.maxInstallations],['许可证模块',tenant.modules.join(' / ')]]) {
    const fact=node('div',undefined,'tenant-fact');fact.append(node('small',label),node('strong',value));$('tenant-facts').append(fact)
  }
  setTenantControls(tenant.status)
  if (updatePolicy) fillPolicyFromTenant(tenant)
  updateApprovedProvisionPanel()
  setSelectionStatus(tenant.status === 'ACTIVE'
    ? '已载入 ' + tenant.tenantId + ' 的 ACTIVE 许可证，可以按策略续期 / 扩容。'
    : '已载入 ' + tenant.tenantId + '，当前状态 ' + tenant.status + '；操作受许可证状态限制。',
    tenant.status === 'ACTIVE' ? 'ready' : 'warning')
  return tenant
}
async function refreshApplications({ announce = true } = {}) {
  const result = await api('/owner/v1/applications')
  // Always expose the Owner MFA workflow and its current availability,
  // even after the time-limited maintenance window expires.
  recoveryWindowEnabled = result.adminRecoveryEnabled === true
  $('core-recovery-panel').hidden = false
  $('core-recovery-status').textContent = recoveryWindowEnabled
    ? '本机恢复维护窗口已开放。仍须在本机工具生成挑战码，再完成 Owner MFA 签发。'
    : '当前本机密码恢复维护窗口未开启或已到期。请先通过受控运维流程重新开通；这里不能绕过 MFA 或直接修改密码。'
  const applications = sortOwnerApplicationsNewestFirst(result.applications || [])
  currentApplications = applications
  const maintenance=$('maintenance-tenant'),previous=maintenance.value
  maintenance.replaceChildren(node('option','选择机构'))
  maintenance.firstChild.value=''
  for(const app of applications.filter(approvedApplication)){const option=node('option',app.organization);option.value=app.id;maintenance.append(option)}
  maintenance.value=previous
  setWorkflowStatus(result.provisioningConfigured, result.activationEmailConfigured)
  const body = $('applications')
  body.replaceChildren()
  $('application-count').textContent = '待审核 ' + applications.filter(app =>
    ['PENDING', 'NEEDS_INFO'].includes(app.status)).length + ' 条 / 共 ' + applications.length + ' 条'
  selected = selected && applications.some(x => x.id === selected.id && ['PENDING', 'NEEDS_INFO'].includes(x.status))
    ? applications.find(x => x.id === selected.id) : null
  selectedTenant = selectedTenant && applications.some(x => x.tenantId === selectedTenant.tenantId && x.status === 'APPROVED')
    ? selectedTenant : null
  updateApprovedProvisionPanel()
  for (const app of applications) {
    const row = node('tr')
    row.dataset.applicationId=app.id
    if (selected?.id === app.id || selectedTenant?.tenantId === app.tenantId) row.className = 'selected'
    const name = node('td')
    name.append(node('strong',app.organization),node('small',app.applicationKind==='PERSONAL_STUDIO'?'个人工作室':'机构','muted'))
    const submitted = node('td')
    submitted.append(node('div', formatOwnerSubmissionTime(app.submittedAt)))
    const ids = node('td')
    if(app.mainTenantId)ids.append(node('small','Core #'+app.mainTenantId))
    if (app.contactName || app.contactPhone || app.contactEmail) {
      ids.append(node('div', [app.contactName, app.contactPhone, app.contactEmail].filter(Boolean).join(' · '), 'muted'))
    }
    if (app.region) ids.append(node('div', app.region, 'muted'))
    const status = node('td')
    status.append(node('span',applicationStatusLabel[app.status] ?? app.status,'status-chip '+(pendingApplication(app)?'pending':approvedApplication(app)?'approved':'neutral')))
    if (app.provisioningStatus) status.append(node('div', provisioningStatusLabel[app.provisioningStatus] ?? app.provisioningStatus, 'muted'))
    if (app.provisioningError) status.append(node('small', app.provisioningError, 'muted'))
    if (app.provisioningStatus === 'ACTIVE') {
      status.append(node('small', notificationStatusLabel[app.notificationStatus] ?? '开通邮件：未发送', 'muted'))
      if (app.coreSyncStatus && app.coreSyncStatus !== 'NOT_REQUIRED') {
        status.append(node('div', coreSyncStatusLabel[app.coreSyncStatus] ?? app.coreSyncStatus, 'muted'))
      }
    }
    const actions = node('td')
    if (['PENDING', 'NEEDS_INFO'].includes(app.status)) {
      const choose = node('button', '审核')
      choose.type = 'button'
      choose.addEventListener('click', () => {
        if (operationBusy || permissionWorkspace?.isBusy()) return
        permissionWorkspace?.reset()
        selected = app
        selectedTenant = null
        applyTenant(app.tenantId)
        updateApprovedProvisionPanel()
        $('policy-form').elements.namedItem('reason').value=''
        fillDefaultPolicy()
        setTenantControls(null)
        setSelectionStatus('已选中 ' + app.organization + '：核实资料后可批准或要求补充。', 'ready')
        $('approval-action-guide').textContent = '已选中待审批申请：“' + app.organization + '”。核对授权策略和审核理由后批准；负责人管理员账号已在提交时绑定；Owner 一次批准后自动开通康复主系统、运动评估和家庭训练。'
        for (const tr of body.children) tr.classList.remove('selected')
        row.classList.add('selected')
        showDetail(app,'review')
        $('policy-form').scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
      actions.append(choose)
      const requestInfo = node('button', '退回补充')
      requestInfo.type = 'button'
      requestInfo.className = 'outline'
      requestInfo.addEventListener('click', () => void handle(async () => {
        const reason = await askReason('请填写需要机构补充的资料。')
        if (reason===null)return
        if (!reason || reason.trim().length < 5) throw Error('补充说明至少需要五个字符')
        await strongOperation(() => api('/owner/v1/applications/' + requireUuid(app.id) + '/request-info', {
          method: 'POST', body: { reason: reason.trim() }
        }), '要求机构补充资料')
        await refreshAll()
      }))
      actions.append(requestInfo)
      const remove = node('button', '删除申请')
      remove.type = 'button'
      remove.className = 'danger'
      remove.title = '仅删除未审批的申请；需删除理由及 Owner MFA，永久保留审计'
      remove.addEventListener('click', () => void handle(() =>
        tenantActionWithFeedback('pending-action-result', async () => {
        const reason = await askReason('永久删除待审申请“' + app.organization + '”。此操作不可撤销。')
        if (reason === null) return
        if (reason.trim().length < 5 || reason.length > 240) {
          throw Error('删除理由须为 5–240 个字符；未执行删除。')
        }
        const confirmed = await strongOperation(() => api(
          '/owner/v1/applications/' + requireUuid(app.id) + '/delete', {
            method: 'POST', body: { reason: reason.trim() }
          }), '永久删除未审批的申请“' + app.organization + '”（保留审计，不能撤回）')
        if (!confirmed) return
        if (selected?.id === app.id) selected = null
        await refreshAll()
        inlineResult('pending-action-result', '申请“' + app.organization + '”已从待审列表删除，审计记录已保存。')
        feedback('待审申请已删除；不会影响任何已批准许可证。')
      })))
      actions.append(remove)
    }
    if (app.status === 'APPROVED') {
      const manage = node('button', '维护')
      manage.type = 'button'
      manage.className = 'outline'
      manage.addEventListener('click', () => void handle(async () => {
        if(permissionWorkspace?.isBusy())throw Error('请先完成当前权限操作')
        permissionWorkspace?.reset()
        selected = null
        selectedTenant = null
        $('detail-page').hidden=true
        detailApp=null
        applyTenant(app.tenantId, app.installationId)
        $('approval-action-guide').textContent = '当前选中的是已批准租户：“' + app.organization + '”。不能重复点击批准；负责人账号状态可在原申请查询页读取；Owner 不重复批准。'
        const loaded = await loadTenantStatus(app.tenantId)
        if (!loaded) throw Error('此申请已批准，但当前未找到匹配的许可记录；不能执行租户维护，请先复核 Owner 许可证。')
        showDetail(app,'summary')
      }))
      actions.append(manage)
    }
    if (app.ruleVersion!=='RULE_A_V1' && app.status === 'APPROVED' && app.provisioningStatus === 'ACTIVE') {
      const email = node('button', '发送开通邮件')
      email.type = 'button'
      email.className = 'outline'
      email.disabled = !activationEmailConfigured || app.notificationStatus === 'ACCEPTED' ||
        app.notificationStatus === 'SENDING' || !app.contactEmail
      email.title = !activationEmailConfigured ? '先配置邮件发送渠道和机构可访问的 HTTPS 登录地址' :
        app.notificationStatus === 'ACCEPTED' ? '服务商已接收过此通知，不会重复发送' :
          '向机构申请邮箱发送不包含密码的开通通知'
      email.addEventListener('click', () => void handle(async () => {
        const confirmed = await strongOperation(async () => {
          const result = await api('/owner/v1/applications/' + requireUuid(app.id) + '/send-activation-email', {
            method: 'POST', body: {}
          })
          if (result.status !== 'ACCEPTED') throw Error('邮件尚未被服务商接收：' + result.status)
        }, '向机构联系人邮箱发送不包含密码的开通通知')
        if (!confirmed) return
        await refreshAll()
        feedback('开通邮件已被邮件服务商接受；实际送达需要在邮件服务商检查。')
      }))
      actions.append(email)
    }
    row.append(name, submitted, ids, status, actions)
    body.append(row)
  }
  $('approval-action-guide').textContent = selected
    ? '已选中待审批申请：“' + selected.organization + '”。批准将签发许可证；负责人账号已预绑定；批准后按三个板块回读并自动启用。'
    : '尚未选择待审申请。请先在上方列表点击某条待审核申请的“审核”；已批准机构只在右侧维护许可证。'
  renderMetrics()
  renderListFilter()
  if(detailApp && !applications.some(a=>a.id===detailApp.id&&a.status===detailApp.status)){detailApp=null;selectedTenant=null;permissionWorkspace?.reset();showView(currentView)}
  if (announce) feedback('申请与独立授权审计已刷新')
  return applications
}
async function refreshAudit(){const {audit}=await api('/owner/v1/audit');auditRows=audit;renderAudit()}
function renderAudit(){
  for(const root of [$('audit'),$('institution-audit')]){
    root.replaceChildren()
    for(const event of auditRows){
      if(root.id==='institution-audit'&&event.subject!==detailApp?.tenantId)continue
      const a=redactAuditItem(event),item=node('div',undefined,'event'),d=event.details||{}
      const labels={APPLICATION_APPROVED:'批准机构申请',APPLICATION_REJECTED:'驳回申请',ENTITLEMENT_UPDATED:'调整授权条款',OWNER_PERMISSION_COMMITTED:'保存机构权限',OWNER_HEP_ENABLEMENT_REQUESTED:'提交家庭训练审核',OWNER_LOGIN:'所有者登录',OWNER_LOGOUT:'所有者退出',CORE_ENTITLEMENT_SYNCED:'Core 条款同步'}
      item.append(node('strong',labels[a.action]||a.action),node('small',a.time+' · '+a.actor),node('div','对象：'+(currentApplications.find(x=>x.tenantId===a.subject)?.organization||a.subject)))
      if(Object.hasOwn(d,'seatLimit'))item.append(node('div','员工席位：'+(d.seatLimit??'无限')))
      if(typeof d.status==='string')item.append(node('div','结果：'+d.status))
      if(a.reason)item.append(node('div','审核理由：'+a.reason))
      const technical=node('details');technical.append(node('summary','审计标识'),node('small',a.chainHash));item.append(technical);root.append(item)
    }
    if(!root.children.length)root.append(node('p','暂无匹配操作记录','hint'))
  }
}
async function refreshAll() {
  const results = await Promise.allSettled([refreshApplications({ announce: false }), refreshAudit()])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  feedback('申请与独立授权审计已刷新')
}
async function handle(callback) {
  // Owner operations remain guarded by the existing MFA session.
  if (operationBusy || permissionWorkspace?.isBusy()) {
    feedback('已有操作正在处理，请等待当前状态刷新')
    return
  }
  setOperationBusy(true)
  feedback('正在处理，请稍候…')
  try { await callback() } catch (error) { feedback(error.message || '未知授权错误', true) }
  finally { setOperationBusy(false) }
}
function downloadLicense(signed, tenant, installation) {
  const safe = requireUuid(tenant) + '-' + requireUuid(installation)
  const contents = JSON.stringify(signed, null, 2)
  if (contents.length > 15000) throw Error('离线许可证文件超过限制')
  const objectUrl = URL.createObjectURL(new Blob([contents], { type: 'application/json' }))
  const link = document.createElement('a')
  link.download = safe + '.rehab-license'
  link.href = objectUrl
  link.click()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60000)
}

function setLoginStage(stage){
  loginStage=stage;const form=$('login-form');$('login-mfa').hidden=stage===1;$('login-back').hidden=stage===1;$('login-next').textContent=stage===1?'继续':'验证并登录';form.elements.namedItem('totp').required=stage===2
  for(const f of ['username','password'])form.elements.namedItem(f).closest('label').hidden=stage===2
  if(stage===1)form.elements.namedItem('totp').value='';else form.elements.namedItem('totp').focus()
}
$('login-back').addEventListener('click',()=>setLoginStage(1))
$('login-form').addEventListener('submit', event => {
  event.preventDefault()
  if(loginStage===1){setLoginStage(2);return}
  void handle(async () => {
    const data = formData('login-form')
    const totp = normalizeTotp(data.totp)
    if (totp.length !== 6) throw Error('TOTP 动态验证码必须是六位数字')
    const result = await api('/owner/v1/login', {
      method: 'POST', auth: false,
      body: { username: String(data.username), password: String(data.password), totp }
    })
    session = { token: result.token }
    const opened=session
    if(Number.isFinite(Date.parse(result.expiresAt)))setTimeout(()=>{if(session===opened){session=null;displaySession();feedback('会话已过期，请重新登录。',true)}},Math.max(0,Date.parse(result.expiresAt)-Date.now()))
    $('login-form').reset()
    displaySession()
    await refreshAll()
    const first=currentApplications.find(approvedApplication)||currentApplications[0]
    if(first){const row=[...$('applications').children].find(r=>r.dataset.applicationId===first.id);setTimeout(()=>{if(session&&row&&!detailApp)openApplication(first,row)},0)}
  })
})
$('login-form').elements.namedItem('totp').addEventListener('input', event => {
  event.target.value = normalizeTotp(event.target.value)
})
$('logout').addEventListener('click', () => void handle(async () => {
  try { await api('/owner/v1/logout', { method: 'POST' }) }
  finally { session = null; selected = null; selectedTenant = null; displaySession(); feedback('已注销此浏览器会话') }
}))
$('stepup').addEventListener('click', () => void handle(stepUp))
$('core-recovery-form').addEventListener('submit', event => {
  event.preventDefault()
  void handle(async () => {
    if (!recoveryWindowEnabled) {
      throw Error('本机恢复维护窗口尚未开放或已到期；请先通过受控运维重新开启窗口，不能通过普通租户审批替代。')
    }
    const field = $('core-recovery-form').elements.namedItem('deviceChallenge')
    const deviceChallenge = String(field.value ?? '').trim()
    if (!/^[A-Za-z0-9_-]{43}$/.test(deviceChallenge)) {
      throw Error('请从桌面启动器复制完整的 43 位设备挑战码')
    }
    $('core-recovery-code').value = ''
    $('core-recovery-expiry').textContent = ''
    let issued = null
    const confirmed = await strongOperation(async () => {
      issued = await api('/owner/v1/core-admin-recovery/authorize', {
        method: 'POST', body: { deviceChallenge, confirmation: 'RECOVER-CORE-ADMIN' }
      })
    }, '签发仅可恢复本机 Core admin 密码的一次性授权')
    if (!confirmed) return
    $('core-recovery-code').value = issued.authorizationCode
    $('core-recovery-expiry').textContent = '有效至 ' + issued.expiresAt + '；使用一次立即失效。'
    window.setTimeout(() => {
      if ($('core-recovery-code').value === issued.authorizationCode) {
        $('core-recovery-code').value = ''
        $('core-recovery-expiry').textContent = '恢复授权码已过期；如仍需要请重新 MFA 认证。'
      }
    }, Math.max(1000, Date.parse(issued.expiresAt) - Date.now()))
    feedback('已核验 Owner MFA。请立即复制授权码到启动器，所有者不会看到新 Core 密码。')
  })
})
$('refresh').addEventListener('click', () => void handle(async()=>{await refreshAll();if(detailApp&&approvedApplication(detailApp)){const fresh=currentApplications.find(a=>a.id===detailApp.id);if(fresh){detailApp=fresh;await loadTenantStatus(fresh.tenantId);showDetail(fresh,detailMode)}}}))
$('use-default-policy').addEventListener('click', () => void handle(async () => {
  fillDefaultPolicy()
  refreshMainSystemOption()
  setSelectionStatus('已填入标准策略。选择待审核申请后再点击批准。', 'ready')
}))
$('policy-form').elements.namedItem('unlimited').addEventListener('change', syncSeatMode)
syncSeatMode()
$('policy-form').elements.namedItem('mainSystem').addEventListener('change', refreshMainSystemOption)
$('approve').addEventListener('click', () => void handle(async () => {
  if (!selected) {
    setSelectionStatus('尚未选中待审核申请。请在上方申请列表点击待审核机构的“审核”，再批准；已批准机构请使用“维护”。', 'warning')
    throw Error('请先在上方“待审批工作室”列表选择状态为待审核的申请，不能只填写审批表单。')
  }
  const ruleA = selected.ruleVersion === 'RULE_A_V1'
  const enteredPolicy = policyFromForm()
  const policy = ruleA ? {...enteredPolicy,seatLimit:20,maxInstallations:1,modules:['hep','motion','rehab']} : enteredPolicy
  const reason = ruleA?'按标准套餐批准机构开通。':String(formData('policy-form').reason || '').trim()
  if (reason.length < 5) throw Error('人工批准必须填写至少五个字符的审核依据')
  const applicationId=selected.id
  let approved
  const commit=async()=>{approved=await api('/owner/v1/applications/'+requireUuid(applicationId)+'/approve',{method:'POST',body:{reason,policy}})}
  let confirmed=true
  if(ruleA){try{await commit()}catch(error){if(error.code!=='OWNER_STEP_UP_REQUIRED')throw error;await stepUp();await commit()}}
  else confirmed=await strongOperation(commit,'批准机构申请')
  if (!confirmed) return
  selected = null
  await refreshApplications({ announce: false })
  await refreshAudit()
  const fresh=currentApplications.find(a=>a.id===applicationId)
  if(fresh&&approvedApplication(fresh)){await loadTenantStatus(fresh.tenantId);showDetail(fresh,'summary')}
  feedback(ruleA?(approved?.provisioning==='ACTIVE'?'三个板块已开通。':approved?.provisioning==='PREPARED'?'审批完成，旧申请尚缺负责人身份绑定。':'审批已保存，开通状态请查看机构服务。'):'审批完成。')
}))
$('reject').addEventListener('click', () => void handle(async () => {
  if (!selected) {
    setSelectionStatus('请先从上方待审列表点击“审核”选中具体申请。', 'warning')
    throw Error('尚未选中待审批申请。')
  }
  const reason = String(formData('policy-form').reason || '').trim()
  if (reason.length < 5) throw Error('驳回需要填写清晰审核理由')
  const confirmed = await strongOperation(async () => {
    await api('/owner/v1/applications/' + requireUuid(selected.id) + '/reject', {
      method: 'POST', body: { reason }
    })
  }, '拒绝此工作室的申请')
  if (!confirmed) return
  selected = null
  await refreshAll()
}))
$('tenant-form').addEventListener('submit', event => {
  event.preventDefault()
  void handle(async () => {
    const id = tenantId()
    await loadTenantStatus(id)
  })
})
async function confirmUnchangedTenant(id) {
  const current = selectedTenant
  const loaded = (await api('/owner/v1/tenants/' + id)).tenant
  if (!current || !loaded || loaded.status !== 'ACTIVE' ||
      loaded.revocationEpoch !== current.revocationEpoch ||
      diffSignedPolicy(current, policyFromExistingTenant(loaded)).length) {
    throw Error('许可证已被其他操作更新。未提交任何变更，请点击“维护”重新载入最新状态。')
  }
  return loaded
}

async function finishPolicyUpdate(id, policy, result, messageId) {
  const saved = await loadTenantStatus(id)
  await refreshApplications({ announce: false })
  await refreshAudit()
  if (!saved || diffSignedPolicy(saved, policy).length) {
    throw Error('Owner 已接受变更，但回读条款不匹配。请停止重复提交并核对审计。')
  }
  const message = 'Owner 许可证已回读验证：员工席位 ' +
    (saved.seatLimit === null ? '无限' : saved.seatLimit) + '，部署实例 ' +
    saved.maxInstallations + '。旧租约已失效；Core 同步：' + result.coreSyncStatus +
    '（不代表主系统已开通）。'
  renderServices(currentSnapshot)
  inlineResult(messageId, message)
  feedback(message)
}

$('update-seats-only').addEventListener('click', () => void handle(() =>
  tenantActionWithFeedback('seat-only-result', async () => {
    const id = requireLoadedTenant('policy')
    const requested = $('tenant-form').elements.namedItem('seatOnly').value.trim()
    const before = selectedTenant
    const policy = onlySeatLimitPolicy(before, requested)
    const changes = diffSignedPolicy(before, policy)
    if (changes.length !== 1 || !changes[0].startsWith('员工席位：')) {
      throw Error('席位值未发生变化，未提交许可证更新。')
    }
    let result
    const confirmed = await strongOperation(async () => {
      const fresh = await confirmUnchangedTenant(id)
      const next = onlySeatLimitPolicy(fresh, requested)
      result = await api('/owner/v1/tenants/' + id + '/policy', {
        method: 'POST', body: { policy: next,
          reason: '仅调整员工席位，原到期时间、实例数和授权模块保持不变。' }
      })
    }, '只修改员工席位：\n' + changes.join('\n') +
      '\n到期时间、部署实例及授权模块维持当前许可证原值')
    if (!confirmed) return
    await finishPolicyUpdate(id, policy, result, 'seat-only-result')
  })))

$('update-policy').addEventListener('click', () => void handle(() =>
  tenantActionWithFeedback('tenant-policy-result', async () => {
  const id = requireLoadedTenant('policy')
  const policy = policyFromForm()
  const reason = String(formData('policy-form').reason || '').trim()
  if (reason.length < 5) throw Error('续期或扩容需要填写至少五个字符的变更理由')
  const changes = diffSignedPolicy(selectedTenant, policy)
  if (changes.length === 0) throw Error('左侧策略与当前许可证完全一致，未提交重复更新。')
  let result
  const confirmed = await strongOperation(async () => {
    await confirmUnchangedTenant(id)
    result = await api('/owner/v1/tenants/' + id + '/policy', {
      method: 'POST', body: { policy, reason }
    })
  }, '更新以下许可证条款：\n' + changes.join('\n') +
    '\n请确认所有字段均为你希望的变更')
  if (!confirmed) return
  await finishPolicyUpdate(id, policy, result, 'tenant-policy-result')
})))
for (const [id, status] of [['suspend', 'SUSPENDED'], ['resume', 'ACTIVE'], ['revoke', 'REVOKED']]) {
  $(id).addEventListener('click', () => void handle(async () => {
    const uuid = requireLoadedTenant(status)
    if (status === 'REVOKED' && await operationDialog('永久撤销授权',
      '撤销是不可逆操作。请核对机构并输入租户 UUID：'+uuid,
      {input:true,fieldLabel:'租户 UUID',validate:v=>v===uuid,confirmLabel:'继续撤销'}) !== uuid) throw Error('撤销确认编号不匹配')
    const confirmed = await strongOperation(() => api('/owner/v1/tenants/' + uuid + '/status', {
      method: 'POST', body: { status }
    }), status === 'REVOKED' ? '不可逆撤销租户授权' : '更改租户状态为 ' + status)
    if (!confirmed) return
    await loadTenantStatus(uuid, { updatePolicy: false })
    await refreshAudit()
  }))
}
$('offline-form').addEventListener('submit', event => {
  event.preventDefault()
  void handle(async () => {
    const data = formData('offline-form')
    const tenant = requireUuid(String(data.tenantId).trim())
    const installation = requireUuid(String(data.installationId).trim())
    await strongOperation(async () => {
      const issued = await api('/owner/v1/leases/offline', {
        method: 'POST', body: { tenantId: tenant, installationId: installation }
      })
      downloadLicense(issued.licenseFile, tenant, installation)
      feedback('所有者签署的短期离线许可证已生成；只能通过独立安全渠道交给该工作室')
    }, '为指定已批准设备签发 ≤72 小时离线许可证')
    await refreshAudit()
  })
})
$('replace-form').addEventListener('submit', event => {
  event.preventDefault()
  void handle(async () => {
    const text = String(formData('replace-form').request)
    if (text.length > 4096) throw Error('换机请求过大')
    const data = JSON.parse(text)
    const allowed = ['tenantId', 'oldInstallationId', 'newInstallationId', 'newPublicKeyPem', 'proof']
    if (Object.keys(data).length !== allowed.length || Object.keys(data).some(k => !allowed.includes(k))) {
      throw Error('换机请求字段无效')
    }
    for (const id of allowed.slice(0, 3)) requireUuid(data[id])
    await strongOperation(() => api('/owner/v1/installations/replace', { method: 'POST', body: data }),
      '将批准的新设备替换旧设备，并撤销旧租约代际')
    $('replace-form').reset()
    await refreshAudit()
  })
})
$('checkpoint').addEventListener('click', () => void handle(async () => {
  await strongOperation(async () => {
    const proof = await api('/owner/v1/audit/checkpoint', { method: 'POST', body: {} })
    await navigator.clipboard.writeText(JSON.stringify(proof))
    feedback('签名审计链头已复制；请存入独立 WORM 审计保留系统，不要只保留本浏览器副本')
  }, '生成所有者签名的审计链头')
}))
setTenantControls(null)
permissionWorkspace = wirePermissionWorkspace({
  api, strongOperation, askReason,onSnapshot:renderServices,onManage:()=>selectDetail('permissions'),
  onClose:()=>selectDetail('summary'),
  getContext: () => {
    const uuid = String($('tenant-form').elements.namedItem('tenantId').value || '').trim()
    const app = currentApplications.find(a => a.tenantId === uuid && a.status === 'APPROVED')
    if (!selectedTenant || selectedTenant.tenantId !== uuid || !app) return null
    return { tenantUuid: uuid, organization: app.organization,
      licenseStatus: selectedTenant.status, provisioningStatus: app.provisioningStatus }
  }
})
displaySession()

for(const [id,mode] of [['maintenance-permissions','permissions'],['maintenance-contract','license']]){
  $(id).addEventListener('click',()=>void handle(async()=>{
    const app=currentApplications.find(a=>a.id===$('maintenance-tenant').value&&approvedApplication(a))
    if(!app)throw Error('请先选择已批准机构。')
    permissionWorkspace?.reset();selected=null;applyTenant(app.tenantId,app.installationId)
    await loadTenantStatus(app.tenantId)
    showDetail(app,mode)
  }))
}
