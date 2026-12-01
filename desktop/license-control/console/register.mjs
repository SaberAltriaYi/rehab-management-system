const form = document.getElementById('register-form')
const result = document.getElementById('result')
const continuation = document.getElementById('continuation')
const applicationIdInput = document.getElementById('application-id')
const statusTokenInput = document.getElementById('status-token')
const submit = document.getElementById('submit')
const activation = document.getElementById('activation')
const activationForm = document.getElementById('activation-form')
const statusMessage = document.getElementById('application-message')
const loginReady = document.getElementById('login-ready')
const coreLogin = document.getElementById('core-login')
const resubmission = document.getElementById('resubmission')
const resubmissionForm = document.getElementById('resubmission-form')
const SESSION_ID = 'rehab.owner.application.id'
const SESSION_TOKEN = 'rehab.owner.application.status-token'
const REQUEST_KEY = 'rehab.owner.application.request-key'
const REQUEST_FINGERPRINT = 'rehab.owner.application.request-fingerprint'
const REQUEST_STATE = 'rehab.owner.application.request-state'
const REQUEST_DRAFT = 'rehab.owner.application.request-draft'
const DRAFT_FIELDS = ['applicationKind','organization','contactName','adminUsername','contactEmail','contactPhone','region']
function saveDraft(data) {
  // Explicit allowlist; never serialize passwords, hashes, activation secrets
  // or request/status credentials as part of a form draft.
  const draft = Object.fromEntries(DRAFT_FIELDS.map(k => [k, String(data[k] || '')]))
  sessionStorage.setItem(REQUEST_DRAFT, JSON.stringify(draft))
}
function restoreDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(REQUEST_DRAFT) || 'null')
    if (!draft || !['ORGANIZATION','PERSONAL_STUDIO'].includes(draft.applicationKind)) return
    form.elements.namedItem('applicationKind').value = draft.applicationKind
    for (const field of DRAFT_FIELDS.filter(k => k !== 'applicationKind')) {
      if (typeof draft[field] === 'string') form.elements.namedItem(field).value = draft[field]
    }
    const personal = draft.applicationKind === 'PERSONAL_STUDIO'
    document.getElementById('organization-label').textContent = personal ? '个人工作室名称（选填）' : '机构名称'
    form.elements.namedItem('organization').required = !personal
    form.elements.namedItem('organization').placeholder = personal ? '留空时按负责人姓名生成' : '例如：启航运动康复中心'
  } catch {
    // A malformed local draft does not authorize a new submission.
  }
}
let applicationKnown = Boolean(sessionStorage.getItem(SESSION_ID))
const definiteRejections = new Set(['INVALID_ORGANIZATION','INVALID_CONTACT','INVALID_EMAIL',
  'INVALID_APPLICATION_KIND','INVALID_REQUEST_KEY','CORE_ACTIVATION_CREDENTIALS_REQUIRED',
  'CORE_CREDENTIAL_PREBIND_UNAVAILABLE','PROVISIONING_NOT_CONFIGURED','MAINTENANCE_WRITE_FROZEN'])

function show(message, type = 'success') {
  result.hidden = false
  result.className = 'register-result ' + type
  result.textContent = message
}
function newToken() {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const value of bytes) binary += String.fromCharCode(value)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}
async function fingerprint(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('')
}
async function api(path, body) {
  const response = await fetch(path, {
    method: 'POST', credentials: 'omit', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000)
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const messages = {
      INVALID_ORGANIZATION: '机构名称须为2–30字符，请修改。',
      INVALID_CONTACT: '联系人、联系电话或地区格式不符合要求，请检查。',
      INVALID_EMAIL: '联系邮箱格式不正确，请修改。',
      INVALID_APPLICATION_KIND: '请选择机构或个人工作室。',
      CORE_ACTIVATION_CREDENTIALS_REQUIRED: '请检查管理员账号和12–16位密码。',
      CORE_CREDENTIAL_PREBIND_UNAVAILABLE: '主系统凭据预绑定服务暂不可用，恢复后重新输入密码重试。',
      MAINTENANCE_WRITE_FROZEN: '系统目前处于维护状态，恢复后继续办理。',
      INVALID_ACTIVATION_PROOF: '独立激活秘密无效、过期、已撤销或尝试过多，请联系平台通过已核验渠道重发。',
      CORE_RULE_A_REQUIRES_REVIEW: '激活回执待核验，请先查询原申请；平台可回读续办。',
      APPLICATION_NOT_FOUND: '申请编号或查询密钥不正确。',
      PROVISIONING_NOT_CONFIGURED: '开通前置服务尚未配置，请联系平台。'
    }
    const error = new Error(messages[data.error] || '请求失败（HTTP ' + response.status + '）')
    error.code = data.error
    throw error
  }
  return data
}
function showContinuation(id, token) {
  continuation.hidden = false
  applicationIdInput.value = id || ''
  statusTokenInput.value = token || ''
  if (id) sessionStorage.setItem(SESSION_ID, id)
  if (token) sessionStorage.setItem(SESSION_TOKEN, token)
}
function rememberCreated(state, key) {
  applicationKnown = true
  sessionStorage.setItem(REQUEST_STATE, 'EXISTS')
  sessionStorage.removeItem(REQUEST_DRAFT)
  showContinuation(state.applicationId, key)
  submit.disabled = true
  if (state.provisioningStatus) renderStatus(state)
}
async function lookupSubmission(key) {
  if (!key) throw new Error('没有可查询的本次请求编号。')
  const state = await api('/public/v1/applications/submission-status', {requestKey:key})
  if (state.submissionState === 'EXISTS') {
    rememberCreated(state,key)
    show('已找到原申请，未重复创建。可继续查询或办理。')
    return true
  }
  if (state.submissionState !== 'NOT_FOUND') throw new Error('提交结果待确认。')
  return false
}
function clearLoginLink() {
  loginReady.hidden = true
  coreLogin.hidden = true
  coreLogin.removeAttribute('href')
}
function renderStatus(state) {
  statusMessage.textContent = (state.message || state.statusLabel || '状态已更新') +
    (state.ruleVersion==='RULE_A_V1' ? (state.accountBound
      ? ' 负责人账号已在提交时绑定；Owner 批准后将按三个板块的实际登记结果自动启用。'
      : ' 这是历史未绑定申请，继续按原有认证流程办理。') : '')
  const serviceStatus=document.getElementById('rule-a-service-status')
  serviceStatus.hidden=state.ruleVersion!=='RULE_A_V1'
  const labels={PREPARED:'登记已回读',ACTIVE:'账号已激活',NOT_FOUND:'未登记',NOT_CONFIGURED:'待配置',SCOPE_CONFLICT:'机构标识冲突',READBACK_FAILED:'回读失败',PREPARE_FAILED:'登记失败',PENDING_VERIFICATION:'待回读'}
  serviceStatus.textContent=state.serviceStates? [['康复主系统','core'],['运动评估','motion'],['家庭训练','hep']].map(([title,key])=>title+'：'+(labels[state.serviceStates[key]]||'待回读')).join('；'):''
  activation.hidden = !state.canActivate
  document.getElementById('activation-proof-label').hidden = !state.requiresActivationProof
  activationForm.elements.namedItem('activationSecret').required = Boolean(state.requiresActivationProof)
  resubmission.hidden = !state.canResubmit
  resubmissionForm.reset()
  document.getElementById('return-reason').textContent = ''
  if (state.canResubmit && state.applicationDetails) {
    document.getElementById('return-reason').textContent = state.decisionReason || '请核对并补充申请资料。'
    for (const field of ['organization', 'contactName', 'contactEmail', 'contactPhone', 'region']) {
      resubmissionForm.elements.namedItem(field).value = state.applicationDetails[field] || ''
    }
  }
  if (state.provisioningStatus === 'ACTIVE') {
    loginReady.hidden = false
    if (state.loginUrl) {
      coreLogin.href = state.loginUrl
      coreLogin.target = '_blank'
      coreLogin.rel = 'noopener'
      coreLogin.hidden = false
    } else {
      coreLogin.hidden = true
    }
  } else {
    clearLoginLink()
  }
}
async function refreshStatus() {
  const id = applicationIdInput.value.trim()
  const token = statusTokenInput.value.trim()
  if (!id || !token) throw new Error('请输入申请编号和查询密钥')
  resubmission.hidden = true
  resubmissionForm.reset()
  document.getElementById('return-reason').textContent = ''
  activation.hidden = true
  clearLoginLink()
  show('正在查询申请状态…')
  showContinuation(id, token)
  const state = await api('/public/v1/applications/status', {
    applicationId: id, statusToken: token
  })
  renderStatus(state)
  show('申请状态已更新。', 'success')
  return state
}

resubmissionForm.addEventListener('submit', async event => {
  event.preventDefault()
  const button = document.getElementById('resubmit')
  if (button.disabled) return
  button.disabled = true
  try {
    const state = await api('/public/v1/applications/resubmit', {
      ...Object.fromEntries(new FormData(resubmissionForm)),
      applicationId: applicationIdInput.value.trim(), statusToken: statusTokenInput.value.trim()
    })
    renderStatus(state)
    show('补充资料已提交，继续等待原申请审批。')
  } catch (error) {
    show('补充资料暂未确认：' + (error instanceof Error ? error.message : '网络错误') +
      ' 请重试或查询原申请状态。', 'error')
  } finally {
    button.disabled = false
  }
})

let autoWorkspaceName = ''
const workspaceName = form.elements.namedItem('organization')
const contactName = form.elements.namedItem('contactName')
function refreshPersonalName() {
  if (form.elements.namedItem('applicationKind').value !== 'PERSONAL_STUDIO') return
  if (!workspaceName.value.trim() || workspaceName.value === autoWorkspaceName) {
    const name = contactName.value.trim()
    autoWorkspaceName = name ? name.slice(0, 27) + '工作室' : ''
    workspaceName.value = autoWorkspaceName
  }
}
contactName.addEventListener('input', refreshPersonalName)
document.querySelectorAll('input[name="applicationKind"]').forEach(input => {
  input.addEventListener('change', () => {
    const personal = form.elements.namedItem('applicationKind').value === 'PERSONAL_STUDIO'
    document.getElementById('organization-label').textContent = personal
      ? '个人工作室名称（选填）' : '机构名称'
    const organization = form.elements.namedItem('organization')
    organization.required = !personal
    organization.placeholder = personal ? '留空时按负责人姓名生成' : '例如：启航运动康复中心'
    if (personal) refreshPersonalName()
    else if (autoWorkspaceName && workspaceName.value === autoWorkspaceName) {
      workspaceName.value = ''
      autoWorkspaceName = ''
    }
  })
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  if (submit.disabled) return
  submit.disabled = true
  result.hidden = true
  const data = Object.fromEntries(new FormData(form))
  let sent = false
  let previouslyUncertain = false
  let requestKey
  try {
    const credentials = {
      username: String(data.adminUsername || '').trim(),
      password: String(data.adminPassword || '')
    }
    if (!/^[A-Za-z0-9]{4,30}$/.test(credentials.username)) throw new Error('管理员账号须为4–30位字母或数字。')
    if (credentials.password.length < 12 || credentials.password.length > 16) throw new Error('管理员密码须为12–16位。')
    if (credentials.password !== data.confirmPassword) throw new Error('两次输入的管理员密码不一致。')
    const fingerprintData = { ...data, adminUsername: credentials.username }
    delete fingerprintData.adminPassword
    delete fingerprintData.confirmPassword
    const hash = await fingerprint(fingerprintData)
    requestKey = sessionStorage.getItem(REQUEST_KEY)
    previouslyUncertain = sessionStorage.getItem(REQUEST_STATE) === 'PENDING'
    if (applicationKnown) throw new Error('原申请已生成，请在下方继续办理。')
    if (requestKey && previouslyUncertain && sessionStorage.getItem(REQUEST_FINGERPRINT) !== hash) {
      if (await lookupSubmission(requestKey)) return
      throw new Error('上次提交仍待确认，请按原非密码字段重试或继续查询，避免创建第二笔申请。')
    }
    if (!requestKey) {
      requestKey = newToken()
      sessionStorage.setItem(REQUEST_KEY, requestKey)
    }
    sessionStorage.setItem(REQUEST_FINGERPRINT, hash)
    saveDraft(fingerprintData)
    sessionStorage.setItem(REQUEST_STATE, 'PENDING')
    delete data.adminUsername
    delete data.adminPassword
    delete data.confirmPassword
    data.credentials = credentials
    data.requestKey = requestKey
    sent = true
    const response = await api('/public/v1/applications', data)
    form.elements.namedItem('adminPassword').value = ''
    form.elements.namedItem('confirmPassword').value = ''
    rememberCreated(response, response.statusToken || requestKey)
    show(response.message || '申请已提交。请保存申请编号和查询密钥。负责人账号已绑定；重复提交不会修改原密码或创建重复机构。', 'success')
    try { await refreshStatus() }
    catch { show('申请已生成；暂时无法查询最新状态，请使用下方查询入口。','error') }
  } catch (error) {
    const reason = error instanceof Error ? error.message : '网络错误'
    if (!sent) {
      show(reason, 'error')
    } else {
      show('正在确认提交结果…','error')
      try {
        if (await lookupSubmission(requestKey)) return
        if (!previouslyUncertain && definiteRejections.has(error.code)) {
          sessionStorage.setItem(REQUEST_STATE, 'REJECTED')
          show('本次未生成申请：' + reason + ' 非密码字段已保留，请按提示修改或重试。','error')
        } else {
          show('正在确认提交结果：目前尚未查到申请。请保持原非密码字段，重新输入密码后安全重试，或点击下方查询最新状态。','error')
        }
      } catch {
        show('正在确认提交结果：暂时无法查询。请使用原请求重试或继续查询，不要新建申请。','error')
      }
    }
  } finally {
    form.elements.namedItem('adminPassword').value = ''
    form.elements.namedItem('confirmPassword').value = ''
    submit.disabled = applicationKnown
  }
})

document.getElementById('refresh-status').addEventListener('click', async () => {
  try {
    if (applicationIdInput.value.trim() && statusTokenInput.value.trim()) await refreshStatus()
    else if (!await lookupSubmission(sessionStorage.getItem(REQUEST_KEY))) {
      show('目前尚未查到原申请；提交结果仍待确认，请按原请求重试。','error')
    }
  }
  catch (error) { show(error instanceof Error ? error.message : '查询失败', 'error') }
})
document.getElementById('copy-credentials').addEventListener('click', async () => {
  const value = '申请编号：' + applicationIdInput.value + '\n查询密钥：' + statusTokenInput.value
  try {
    await navigator.clipboard.writeText(value)
    show('申请编号和查询密钥已复制。请保存在安全位置。')
  } catch {
    show('浏览器未允许自动复制，请手动复制上方两项。', 'error')
  }
})
activationForm.addEventListener('submit', async event => {
  event.preventDefault()
  if (document.getElementById('activate').disabled) return
  const data = Object.fromEntries(new FormData(activationForm))
  if (data.password !== data.confirmPassword) {
    show('两次输入的密码不一致。', 'error')
    return
  }
  if (!/^[A-Za-z0-9]{4,30}$/.test(data.username) || data.password.length < 12 || data.password.length > 16) {
    show('账号须为4–30位字母或数字，密码须为12–16位。', 'error')
    return
  }
  const button = document.getElementById('activate')
  button.disabled = true
  try {
    const state = await api('/public/v1/applications/activate', {
      applicationId: applicationIdInput.value.trim(),
      statusToken: statusTokenInput.value.trim(),
      activationSecret: data.activationSecret || undefined,
      credentials: { username: data.username, password: data.password }
    })
    renderStatus(state)
    show(state.message || '管理员激活请求已处理。')
  } catch (error) {
    show('管理员激活未完成：' + (error instanceof Error ? error.message : '网络错误') +
      '。请先查询最新状态；不要重新提交新的机构申请。', 'error')
  } finally {
    activationForm.reset()
    button.disabled = false
  }
})

const savedId = sessionStorage.getItem(SESSION_ID)
const savedToken = sessionStorage.getItem(SESSION_TOKEN)
if (!savedId && ['PENDING','REJECTED'].includes(sessionStorage.getItem(REQUEST_STATE))) restoreDraft()
if (savedId && savedToken) {
  submit.disabled = true
  showContinuation(savedId, savedToken)
  refreshStatus().catch(error => show('已恢复申请查询信息，但暂时无法查询：' +
    (error instanceof Error ? error.message : '网络错误'), 'error'))
} else if (sessionStorage.getItem(REQUEST_KEY) && sessionStorage.getItem(REQUEST_STATE) === 'PENDING') {
  show('正在确认上次提交结果…')
  lookupSubmission(sessionStorage.getItem(REQUEST_KEY))
    .then(found => { if (!found) show('目前尚未查到原申请，请按原请求重试或继续查询。','error') })
    .catch(() => show('上次提交结果暂时无法确认，请继续查询或安全重试。','error'))
}
