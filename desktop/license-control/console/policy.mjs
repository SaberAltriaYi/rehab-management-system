// Browser-only input normalization. Server performs authoritative validation.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// Owner API submittedAt is milliseconds since Unix epoch; Beijing is UTC+8
// year-round. Do not invent a submission date when legacy data lacks one.
export function formatOwnerSubmissionTime(submittedAt) {
  if (!Number.isSafeInteger(submittedAt) || submittedAt <= 0) return '日期未记录'
  const date = new Date(submittedAt + 8 * 60 * 60 * 1000)
  if (!Number.isFinite(date.getTime())) return '日期未记录'
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

export function sortOwnerApplicationsNewestFirst(applications) {
  return [...applications].sort((a, b) => {
    const timeA = Number.isSafeInteger(a?.submittedAt) ? a.submittedAt : -1
    const timeB = Number.isSafeInteger(b?.submittedAt) ? b.submittedAt : -1
    return timeB - timeA || String(b?.id ?? '').localeCompare(String(a?.id ?? ''))
  })
}

export function parsePolicy({ expiry, seats, unlimited, installations, modules, mainSystem }, nowMs = Date.now()) {
  const expiresAtMs = Date.parse(expiry)
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs ||
      expiresAtMs > nowMs + 5 * 366 * 86400000) throw Error('授权到期时间须在未来五年内')
  const seatLimit = unlimited ? null : Number(seats)
  if (!unlimited && (!/^\d+$/.test(String(seats)) || !Number.isSafeInteger(seatLimit) ||
      seatLimit < 1 || seatLimit > 2147483647)) throw Error('员工席位必须为正整数，或显式选择无限')
  if (!/^\d+$/.test(String(installations)) || !Number.isSafeInteger(Number(installations)) ||
      Number(installations) < 1 || Number(installations) > 100000) {
    throw Error('设备实例数须为 1–100000')
  }
  const raw = modules.split(/[\s,，]+/).filter(Boolean)
  // Existing callers with no explicit selection retain the historical rehab
  // module. When the checkbox is supplied it is the one source of truth.
  const list = mainSystem === undefined ? raw : [
    ...raw.filter(module => module !== 'rehab'), ...(mainSystem ? ['rehab'] : [])
  ]
  if (list.length < 1 || list.length > 64 ||
      list.some(s => !/^[a-z][a-z0-9_-]{0,31}$/.test(s)) ||
      new Set(list).size !== list.length) throw Error('模块名称无效或存在重复')
  return Object.freeze({
    expiresAtMs, seatLimit, maxInstallations: Number(installations), modules: list.sort()
  })
}
// Maintenance must always use the effective signed policy, never new-tenant defaults.
export function policyFromExistingTenant(tenant, seatLimit = tenant?.seatLimit) {
  if (!tenant || !Array.isArray(tenant.modules) ||
      !Number.isSafeInteger(Date.parse(tenant.expiresAt)) ||
      !Number.isSafeInteger(tenant.maxInstallations) ||
      (seatLimit !== null && (!Number.isSafeInteger(seatLimit) || seatLimit < 1 || seatLimit > 2147483647))) {
    throw Error('已批准租户策略无效，请刷新后重试')
  }
  return Object.freeze({
    expiresAtMs: Date.parse(tenant.expiresAt), seatLimit,
    maxInstallations: tenant.maxInstallations,
    modules: [...tenant.modules].sort()
  })
}

export function diffSignedPolicy(tenant, policy) {
  const original = policyFromExistingTenant(tenant)
  const time = n => new Date(n).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  }) + '（北京时间）'
  const seats = n => n === null ? '无限' : String(n)
  return [
    ['员工席位', seats(original.seatLimit), seats(policy.seatLimit)],
    ['到期时间', time(original.expiresAtMs), time(policy.expiresAtMs)],
    ['最大部署实例', String(original.maxInstallations), String(policy.maxInstallations)],
    ['授权模块', original.modules.join(', '), [...policy.modules].sort().join(', ')]
  ].filter(([, before, after]) => before !== after)
    .map(([label, before, after]) => `${label}：${before} → ${after}`)
}

export function onlySeatLimitPolicy(tenant, seats) {
  if (!/^[1-9]\d{0,9}$/.test(String(seats))) {
    throw Error('仅调整席位要求填写 1–2147483647 的整数')
  }
  return policyFromExistingTenant(tenant, Number(seats))
}

export function requireUuid(value) {
  if (!UUID.test(value ?? '')) throw Error('请输入合法的小写 UUID')
  return value
}
// Distinguish an approved license from an actually provisioned Rehab Core tenant.
// This controls presentation only; the Owner API independently authorizes MFA,
// the signed rehab module and provisioning eligibility on every POST.
export function approvedProvisionState(application, tenant, configured) {
  if (!application || application.status !== 'APPROVED' || !tenant ||
      application.tenantId !== tenant.tenantId) {
    return { visible: false, ready: false, message: '' }
  }
  if (tenant.status !== 'ACTIVE') {
    return { visible: true, ready: false, message: '许可证已停用或撤销，不能开通主系统。' }
  }
  if (!tenant.modules?.includes('rehab')) {
    return { visible: true, ready: false,
      message: '当前许可证没有主系统 rehab 权限。请先在左侧勾选「授权主系统」，按「续期 / 扩容」保存权限，再开通。' }
  }
  if (application.provisioningStatus === 'ACTIVE') {
    return { visible: true, ready: false,
      message: `主系统已开通（租户 ID：${application.mainTenantId ?? '待核实'}）。请从主系统登录，不要重复创建管理员账号。` }
  }
  if (application.provisioningStatus === 'PROVISIONING') {
    return { visible: true, ready: false, message: '负责人已提交管理员激活，主系统正在开通。请刷新查看状态，不能重复创建。' }
  }
  if (application.provisioningStatus === 'AWAITING_ADMIN_ACTIVATION') {
    return { visible: true, ready: false,
      message: '许可证已批准。请负责人回到公开申请页，使用申请编号和查询密钥设置管理员账号与密码；Owner 不收集负责人密码。' }
  }
  if (application.provisioningStatus === 'FAILED') {
    return { visible: true, ready: false,
      message: '上次管理员激活/机构开通失败。负责人可在申请查询页安全重试；不要重新提交机构申请。' }
  }
  if (application.provisioningStatus !== 'NOT_CONFIGURED') {
    return { visible: true, ready: false, message: '当前状态不允许重复开通主系统，请刷新机构状态。' }
  }
  if (!configured) {
    return { visible: true, ready: false,
      message: '当前未配置 Owner → Rehab Core 自动开通（接口地址、内部令牌、计划 ID、套餐 ID）。许可证已批准并包含 rehab 权限，但主系统机构账号尚未创建。请先完成本机主系统对接配置。' }
  }
  return { visible: true, ready: false,
    message: '许可证已批准且主系统对接已配置。请负责人使用原申请查询密钥完成管理员账号激活。' }
}
export function redactAuditItem(item) {
  // Display only recognized metadata; never render token, mfa, patient fields
  const details = item?.details && typeof item.details === 'object' ? item.details : {}
  const reason = typeof details.reason === 'string'
    ? details.reason.slice(0, 240) : ''
  return {
    eventId: String(item.eventId ?? ''),
    time: Number.isFinite(item.occurredAt) ? new Date(item.occurredAt).toLocaleString() : '未知',
    action: String(item.action ?? '').slice(0, 100),
    actor: String(item.actor ?? '').slice(0, 100),
    subject: String(item.subject ?? '').slice(0, 100),
    chainHash: String(item.chainHash ?? '').slice(0, 64),
    reason
  }
}
