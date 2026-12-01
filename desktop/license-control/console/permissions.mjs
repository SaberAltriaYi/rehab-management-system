// Owner MFA permission workspace. Browser state is deliberately ephemeral:
// no cookies, localStorage, Core tokens, raw SQL, or HTML injection.
const byId = id => document.getElementById(id)
const elem = (tag, text, cls) => {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = String(text)
  if (cls) node.className = cls
  return node
}
const sorted = items => [...items].sort((a, b) => Number(a) - Number(b))
const codeText = value => {
  const node = elem('code', value || '—')
  return node
}
const rangeText = items => items.length ? items.join('、') : '无'
const errorText = err => String(err?.message || '操作失败；请核对 Core 实际状态')
const hepStatus = {
  CORE_MODULE_MISSING:['服务未就绪','请由运维安装与迁移对应 Core 版本；安装后重新读取。'],
  SHARED_PACKAGE:['需独立套餐','平台先拆分共享套餐并核查其他机构，再审核此机构的 HEP 权限。'],
  PACKAGE_REQUIRED:['未开通套餐','请申请平台审核 HEP 功能上限；未批准或受保护权限不能作为普通菜单直接勾选。'],
  THERAPIST_REQUIRED:['缺治疗师权限','套餐已包含所需功能；请核验治疗师固定岗位的实际权限。'],
  INDEPENDENT_REVIEWER_REQUIRED:['缺独立复核员','需要与开方人不同的、经资质审批的临床复核员；不能由普通员工自助提升。'],
  READY_FOR_ASSIGNMENT:['具备岗位条件','机构功能及独立岗位条件已满足。接诊后仍须明确分配患者和当前疗程；不代表已签发处方。']
}

export function wirePermissionWorkspace({ api, strongOperation, getContext, askReason, onClose, onSnapshot, onManage }) {
  let snapshot = null
  let currentUuid = ''
  let stagedMenus = new Set()
  let stagedStaff = new Map()
  let stagedHep = new Map()
  let preview = null
  let busy = false
  let effectiveUser = null
  let generation=0
  let lastError=null
  let hepOnlyMode=false
  const renderAvailability=()=>{
    const unavailable=byId('permission-unavailable')
    unavailable.hidden=!lastError
    byId('permission-unavailable-reason').textContent=lastError?errorText(lastError):''
    byId('permission-advanced').hidden=Boolean(lastError)||hepOnlyMode
  }
  const panel = byId('permission-workspace')
  const feedback = (value, problem = false) => {
    const node = byId('permission-state')
    node.className = 'selection-status ' + (problem ? 'warning' : 'ready')
    node.textContent = value
  }
  const saveStatus = (value, problem = false) => {
    const node = byId('permission-save-status')
    node.className = 'selection-status ' + (problem ? 'warning' : 'ready')
    node.textContent = value
  }
  const run = async action => {
    if (busy) return
    busy = true
    panel.setAttribute('aria-busy', 'true')
    const buttons = [...panel.querySelectorAll('button')].map(item => ({
      item, wasDisabled: item.disabled
    }))
    for (const entry of buttons) entry.item.disabled = true
    try { await action() } catch (error) {
      snapshot=null;preview=null;lastError=error;onSnapshot?.(null)
      byId('permission-context').replaceChildren();byId('permission-features').replaceChildren();byId('permission-roles').replaceChildren();byId('permission-members').replaceChildren();byId('permission-effective').replaceChildren();byId('permission-impact').replaceChildren();byId('permission-history').replaceChildren()
      feedback(errorText(error), true)
      saveStatus('操作未确认成功：' + errorText(error) +
        '。若刚才保存出现网络中断，请先刷新审计，不要重复提交。', true)
    } finally {
      busy = false
      panel.setAttribute('aria-busy', 'false')
      for (const entry of buttons) entry.item.disabled = entry.wasDisabled
      byId('permission-commit').disabled = !preview
      byId('permission-preview').disabled = !snapshot
      renderHep()
      renderAvailability()
    }
  }
  const route = action => '/owner/v1/tenants/' + currentUuid + '/permissions/' + action
  const invalidatePreview = () => {
    preview = null
    byId('permission-commit').disabled = true
    byId('permission-impact').replaceChildren(elem('p', '已有预览失效。修改选择后必须重新预览影响。'))
    saveStatus('选择已改变，尚未保存。请重新预览，然后完成 Owner MFA。')
  }
  const menuById = () => new Map((snapshot?.catalog || []).map(item => [item.id, item]))
  const updateMenu = (id, selected) => {
    const catalog = menuById()
    const item = catalog.get(id)
    if (!item || item.protected) return
    if (selected) {
      stagedMenus.add(id)
      // A child without its parent is not a valid Core menu tree.
      const seen = new Set()
      let parent = item.parentId
      while (parent && !seen.has(parent)) {
        seen.add(parent)
        const p = catalog.get(parent)
        if (p) {
          if (p.protected && !stagedMenus.has(parent)) {
            stagedMenus.delete(id)
            feedback('需要的父级目录受保护且未获订购；无法自动选择。', true)
            break
          }
          stagedMenus.add(parent)
        }
        parent = p?.parentId || 0
      }
    } else {
      // Never implicitly remove a protected, selected child.
      const nested = []
      const descends = (x, root) => {
        let parent = x.parentId
        const seen = new Set()
        while (parent && !seen.has(parent)) {
          if (parent === root) return true
          seen.add(parent)
          parent = catalog.get(parent)?.parentId || 0
        }
        return false
      }
      for (const child of catalog.values()) {
        if (stagedMenus.has(child.id) && descends(child, id)) nested.push(child)
      }
      if (nested.some(child => child.protected)) {
        feedback('此目录含必须保持不变的受保护功能，不能取消。', true)
        renderFeatures()
        return
      }
      stagedMenus.delete(id)
      nested.forEach(child => stagedMenus.delete(child.id))
    }
    invalidatePreview()
    renderFeatures()
  }
  const renderFeatures = () => {
    const box = byId('permission-features')
    box.replaceChildren()
    if (!snapshot) return
    const search = byId('permission-search').value.trim().toLowerCase()
    const moduleFilter=byId('permission-module-filter').value
    const grouped = new Map()
    for (const item of snapshot.catalog) {
      if (moduleFilter && item.module!==moduleFilter) continue
      if (search && ![item.name,item.module,item.permission,String(item.id)]
        .some(part => String(part || '').toLowerCase().includes(search))) continue
      if (!grouped.has(item.module)) grouped.set(item.module,[])
      grouped.get(item.module).push(item)
    }
    for (const [group,items] of grouped) {
      const details = elem('details',undefined,'permission-group')
      details.open = Boolean(search) || [...grouped.keys()].length < 3
      details.append(elem('summary',group + ' · ' + items.length + ' 项'))
      for (const item of items) {
        const row = elem('label',undefined,'permission-item' + (item.protected?' protected':''))
        const checkbox = elem('input')
        checkbox.type = 'checkbox'
        checkbox.checked = stagedMenus.has(item.id)
        // The async loader builds these rows while busy=true. Do not make
        // editable rows permanently disabled after load completes.
        checkbox.disabled = item.protected
        checkbox.setAttribute('aria-label',item.name)
        checkbox.addEventListener('change', () => {
          if (busy) { renderFeatures(); return }
          updateMenu(item.id,checkbox.checked)
        })
        row.append(checkbox,elem('span',item.name))
        if (item.protected) row.append(elem('span','受保护 · 不可更改','muted'))
        const technical = elem('details')
        technical.append(elem('summary','技术标识'),codeText(item.permission),elem('small',' #'+item.id,'muted'))
        row.append(technical)
        details.append(row)
      }
      box.append(details)
    }
    if (!grouped.size) box.append(elem('p','没有匹配的业务功能'))
  }
  const renderRoles = () => {
    const box = byId('permission-roles')
    box.replaceChildren()
    if (!snapshot) return
    for (const role of snapshot.roles) {
      const card = elem('div',undefined,'permission-role')
      card.append(elem('strong',role.name + ' · 当前 ' + role.actualCount + ' 项菜单'))
      card.append(elem('p',role.templateFixed
        ? '系统固定岗位模板。每次调整套餐功能时，Core 按岗位白名单重算授权。'
        : '定制岗位的授权不得超出当前机构套餐。'))
      card.append(elem('small', '数据范围：' + (role.dataScope===5?'本人':role.dataScope===1?'本机构全部':'受控范围') +
        '；' + (role.assignable ? '允许由 Owner 调整人员治疗师岗位' : '此岗位不能在本工作区直接授予'),'muted'))
      const allowedNames = snapshot.catalog.filter(item=>role.menuIds.includes(item.id))
        .map(item=>item.name)
      card.append(elem('p','实际授权举例：' + rangeText(allowedNames.slice(0,10)) +
        (allowedNames.length>10 ? '……（完整权限见展开区）' : '')))
      const detail = elem('details')
      detail.append(elem('summary','展开完整业务权限及内部接口标识'))
      for (const mid of role.menuIds) {
        const item = snapshot.catalog.find(menu=>menu.id===mid)
        const row = elem('p',item?.name || '功能目录')
        row.append(elem('span',' · '),codeText(item?.permission || '仅作目录导航'),
          elem('small',' #'+mid,'muted'))
        detail.append(row)
      }
      card.append(detail)
      box.append(card)
    }
  }
  const renderEffective = () => {
    const box = byId('permission-effective')
    box.replaceChildren()
    const person = snapshot?.members.find(member => member.userId === effectiveUser)
    if (!person) {
      box.append(elem('p','请选择本机构的一位成员查看实际授权。'))
      return
    }
    box.append(elem('strong',person.nickname + '（' + person.username + '）'))
    box.append(elem('p','已赋岗位：' + rangeText(person.roleCodes) +
      '。当前实际菜单：' + person.effectiveMenuIds.length + ' 项；接口权限标识：' +
      person.effectivePermissions.length + ' 种。'))
    const entries = elem('div')
    const effective = new Set(person.effectiveMenuIds)
    for (const item of snapshot.catalog) {
      if (!stagedMenus.has(item.id) && !effective.has(item.id)) continue
      const current = effective.has(item.id)
      const line = elem('p',item.name + ' · ' + (current
        ? '当前已生效（套餐内 + 人员岗位允许）'
        : stagedMenus.has(item.id) ? '套餐包含，但本人员岗位未授权' : '当前未纳入套餐'))
      if (item.protected) line.append(elem('small',' · 受保护','muted'))
      entries.append(line)
    }
    const detail = elem('details')
    detail.append(elem('summary','展开实际接口权限串（仅用于排查）'),
      codeText(person.effectivePermissions.join(' / ')))
    box.append(detail,entries)
  }
  const renderMembers = () => {
    const box = byId('permission-members')
    box.replaceChildren()
    if (!snapshot) return
    const search = byId('permission-staff-search').value.trim().toLowerCase()
    for (const member of snapshot.members) {
      if (search && ![member.username,member.nickname,String(member.userId)]
        .some(part => String(part).toLowerCase().includes(search))) continue
      const card = elem('div',undefined,'permission-member')
      card.append(elem('strong',member.nickname + '（' + member.username + '）'))
      card.append(elem('small','当前岗位：' + rangeText(member.roleCodes),'muted'))
      const p=new Set(member.effectivePermissions||[])
      card.append(elem('p',!snapshot.hepReadiness?.serviceEnabled?'机构家庭训练尚未确认开通':!member.therapist?'未具备治疗师岗位':p.has('rehab:hep:prescription:create')?'具有家庭训练草拟权限':'治疗师岗位已具备，家庭训练权限仍不足'))
      card.append(elem('small','患者邀请：'+(p.has('rehab:patient:app-invite')?'有权限':'无权限')+'；草拟：'+(p.has('rehab:hep:prescription:create')?'有权限':'无权限')+'；签发：'+(p.has('rehab:hep:prescription:issue')?'有接口权限（仍须独立复核及疗程范围）':'无权限'),'muted'))
      const label = elem('label')
      const check = elem('input')
      check.type = 'checkbox'
      check.checked = stagedStaff.get(member.userId) === true
      check.addEventListener('change', () => {
        stagedStaff.set(member.userId,check.checked)
        invalidatePreview()
      })
      label.append(check,elem('span','康复治疗师岗位（可调整；管理员与临床审核人保持原有分离）'))
      card.append(label)
      if (typeof member.hepGranted === 'boolean') {
        const hepLabel=elem('label')
        const hepCheck=elem('input')
        hepCheck.type='checkbox'
        hepCheck.checked=stagedHep.get(member.userId)===true
        hepCheck.disabled=!member.hepGranted&&(!member.therapist||!snapshot.hepReadiness?.serviceEnabled||snapshot.hepReadiness?.hepRoleTemplateReady!==true)
        hepCheck.addEventListener('change',()=>{
          stagedHep.set(member.userId,hepCheck.checked)
          invalidatePreview()
        })
        hepLabel.append(hepCheck,elem('span','家庭训练业务权限（独立授权；不包含临床签发）'))
        card.append(hepLabel)
      }
      const button = elem('button','查看实际生效权限','outline')
      button.type = 'button'
      button.addEventListener('click', () => {
        effectiveUser = member.userId
        renderEffective()
        byId('permission-effective').scrollIntoView({block:'center',behavior:'smooth'})
      })
      card.append(button)
      box.append(card)
    }
    if (!box.children.length) box.append(elem('p','没有匹配的机构员工'))
  }
  const renderContext = () => {
    const box = byId('permission-context')
    box.replaceChildren()
    if (!snapshot) return
    const facts = [
      '机构：' + snapshot.organization,
      '机构编号：' + snapshot.tenantId,
      '开通状态：ACTIVE',
      '计划：' + snapshot.planId,
      '套餐：' + snapshot.packageName + '（#' + snapshot.packageId + '）',
      '当前功能：' + snapshot.features.length,
      '绑定该套餐的机构数：' + snapshot.packageUsedByTenants
    ]
    facts.forEach(fact => box.append(elem('span',fact)))
    if (snapshot.packageUsedByTenants > 1) {
      box.append(elem('p','共享套餐不能在此直接变更。请先创建独立套餐并审查所有受影响机构。'))
    }
  }
  const renderHep = () => {
    const data=snapshot?.hepReadiness
    const known=hepStatus[data?.status]
    const status=byId('hep-status')
    const request=byId('hep-request')
    const box=byId('hep-conditions')
    box.replaceChildren()
    status.textContent=lastError?(lastError.code==='TENANT_SCOPE_MISMATCH'?'机构身份待核验':'连接异常'):
      data?.serviceEnabled?(data.authorCount===0?'已开通但未配置人员':'已开通且具备业务人员'):
      data?.eligibleToEnable?'可开通':data?.status==='PACKAGE_REQUIRED'?'缺少套餐授权':known?.[0] || '未核验'
    status.classList.toggle('ready',data?.serviceEnabled===true)
    byId('hep-next').textContent=lastError?errorText(lastError)+' 当前不能核验 HEP 是否已开通。':data?.serviceEnabled?(data.authorCount===0?'机构已开通，尚未配置可使用人员。':'机构已开通，可管理人员。')+' 独立复核及签发另行授权。':data?.eligibleToEnable?'符合既有套餐上限，可预览开通。不会授予签发。':known?.[1] || '当前 Core 没有返回开通核验结果，请更新受支持版本并检查 Owner → Core 权限通道。'
    const previous=snapshot?.hepRequest
    byId('hep-request-status').textContent=!snapshot?'审核申请状态未核验':previous
      ? '最近审核申请：'+previous.requestId+' · '+new Date(previous.requestedAt).toLocaleString('zh-CN')+
        (previous.version===snapshot.version?' · 已记录，非已开通':' · Core 状态已变化，需重新核对')
      : '暂无开通审核申请'
    if (known) {
      if(data.hepRoleTemplateReady===true)box.append(elem('p','家庭训练业务岗位模板已就绪。须先具备治疗师岗位，再单独授权；不会授予临床签发权限。'))
      else if(data.therapistTemplateReady===false)box.append(elem('p','当前固定治疗师岗位模板不包含全部家庭训练权限。仅分配治疗师岗位不能完成开通；需平台按既有审批规则核验岗位模板。','selection-status warning'))
      box.append(elem('p','机构套餐：'+(data.missingPackage.length?'缺少 '+data.missingPackage.length+' 项必需功能':'包含全部必需功能')),
        elem('p','具备所需接口权限的治疗师：'+data.authorCount+' 人；复核员：'+data.reviewerCount+' 人'),
        elem('p','不同人员组合：'+(data.independentPair?'已满足':'尚未满足')))
      if (data.missingPackage.length) {
        const details=elem('details')
        details.append(elem('summary','缺少的必需功能（'+data.missingPackage.length+' 项）'))
        for (const item of data.missingPackage) details.append(elem('p',item))
        box.append(details)
      }
    }
    request.disabled=busy || !known || data.status==='CORE_MODULE_MISSING' ||
      data.status==='READY_FOR_ASSIGNMENT' || previous?.version===snapshot.version
    byId('hep-enable').disabled=busy||data?.eligibleToEnable!==true||data?.serviceEnabled===true
    byId('hep-enable').hidden=!snapshot||data?.serviceEnabled===true
    byId('hep-manage').disabled=busy||data?.serviceEnabled!==true
    byId('hep-manage').hidden=!snapshot
    request.hidden=!snapshot||data?.serviceEnabled===true||data?.eligibleToEnable===true
  }
  const load = async () => {
    const epoch=generation,uuid=currentUuid
    const [fresh,hist] = await Promise.all([
      api(route('snapshot')),
      api(route('history'))
    ])
    if(epoch!==generation||uuid!==currentUuid)throw Error('机构上下文已变化，请重新打开。')
    if (fresh.tenantUuid !== currentUuid || fresh.source !== 'CORE_DB_036') {
      throw Error('Core 返回的机构上下文不匹配；拒绝显示或提交。')
    }
    snapshot = fresh
    lastError=null
    const filter=byId('permission-module-filter');const previousFilter=filter.value;filter.replaceChildren(elem('option','全部模块'));filter.firstChild.value=''
    for(const name of [...new Set(fresh.catalog.map(item=>item.module))].sort()){const option=elem('option',name);option.value=name;filter.append(option)}
    if([...filter.options].some(o=>o.value===previousFilter))filter.value=previousFilter
    stagedMenus = new Set(fresh.features)
    stagedStaff = new Map(fresh.members.map(m => [m.userId,m.therapist===true]))
    stagedHep = new Map(fresh.members.map(m => [m.userId,m.hepGranted===true]))
    effectiveUser = fresh.members[0]?.userId || null
    invalidatePreview()
    renderContext()
    renderFeatures()
    renderRoles()
    renderMembers()
    renderEffective()
    renderHistory(hist)
    renderHep()
    onSnapshot?.(fresh)
    feedback('已从 Core 回读 ' + fresh.organization + ' 的实际权限，可开始编辑。')
  }
  const renderHistory = history => {
    const box = byId('permission-history')
    box.replaceChildren()
    for (const event of history.events || []) {
      const card = elem('div',undefined,'permission-history-entry')
      card.append(elem('strong','操作人：' + event.actor + ' · ' + event.at))
      card.append(elem('p','新增功能 ' + (event.added||[]).length +
        ' 项，移除功能 ' + (event.removed||[]).length +
        ' 项，人员岗位调整 ' + (event.staffDeltas||[]).length + ' 人，家庭训练授权调整 ' +
        (event.hepStaffDeltas||[]).length + ' 人'))
      const btn = elem('button',event.canRestore?'预览恢复此次变更':'存在后续变更或依赖，暂不可直接恢复',
        event.canRestore?'outline':'')
      btn.type = 'button'
      btn.disabled = !event.canRestore
      btn.addEventListener('click', () => void run(async () => {
        const response = await api(route('restore-preview'), {
          method: 'POST', body: { operationId:event.operationId,requestId:crypto.randomUUID() }
        })
        showPreview(response,'受控恢复：' + event.operationId)
      }))
      card.append(btn)
      box.append(card)
    }
    if (!box.children.length) box.append(elem('p','暂无通过此工作区提交的 Core 权限审计。'))
  }
  const showPreview = (response,title='本次变更影响') => {
    preview = response
    const impact = response.impact
    const box = byId('permission-impact')
    box.replaceChildren(elem('strong',title))
    box.append(elem('p','套餐功能新增 ' + impact.addedMenuIds.length +
      ' 项，移除 ' + impact.removedMenuIds.length +
      ' 项；受影响成员 ' + impact.affectedUsersCount + ' 人。'))
    const businessName = mid => snapshot?.catalog.find(item=>item.id===mid)?.name ||
      '业务菜单 #'+mid
    if (impact.addedMenuIds.length) box.append(elem('p','新增功能：'+
      rangeText(impact.addedMenuIds.map(businessName))))
    if (impact.removedMenuIds.length) box.append(elem('p','移除功能：'+
      rangeText(impact.removedMenuIds.map(businessName))))
    for (const member of impact.affectedUsers) {
      box.append(elem('p',member.username + '：增加菜单 ' +
        member.addedMenuIds.length + '，减少 ' + member.removedMenuIds.length +
        '，继续保有 ' + member.continuedCount + '。'))
      if (member.addedMenuIds.length) box.append(elem('p','新增个人权限：'+
        rangeText(member.addedMenuIds.slice(0,20).map(businessName))))
      if (member.removedMenuIds.length) box.append(elem('p','移除个人权限：'+
        rangeText(member.removedMenuIds.slice(0,20).map(businessName))))
    }
    box.append(elem('p','预览有效期约 ' + response.expiresInSeconds +
      ' 秒；Core 提交时还会重新比较真实版本。提交后重新读取权限，必要时重新登录。'))
    byId('permission-commit').disabled = false
    saveStatus('预览已生成，尚未保存。请核对差异，然后完成 Owner MFA 二次确认。')
  }
  const currentChange = () => {
    const changes=[]
    const hepChanges=[]
    for (const member of snapshot.members) {
      if (stagedStaff.get(member.userId)!==member.therapist) {
        changes.push({userId:member.userId,therapist:stagedStaff.get(member.userId)===true})
      }
      if(typeof member.hepGranted==='boolean' && stagedHep.get(member.userId)!==member.hepGranted)
        hepChanges.push({userId:member.userId,enabled:stagedHep.get(member.userId)===true})
    }
    return {version:snapshot.version,menuIds:sorted(stagedMenus),
      staffChanges:changes,...(hepChanges.length?{hepStaffChanges:hepChanges}:{}),requestId:crypto.randomUUID()}
  }
  const reset = () => {
    generation++
    lastError=null
    currentUuid=''
    snapshot=null
    preview=null
    stagedMenus=new Set()
    stagedStaff=new Map()
    stagedHep=new Map()
    panel.hidden=true
    byId('permission-context').replaceChildren()
    byId('permission-features').replaceChildren()
    byId('permission-history').replaceChildren()
    byId('permission-members').replaceChildren();byId('permission-roles').replaceChildren();byId('permission-effective').replaceChildren();byId('permission-impact').replaceChildren()
    renderHep()
  }
  const openWorkspace = (hepOnly) => void run(async () => {
    hepOnlyMode=hepOnly
    const info = getContext()
    if (!info || info.licenseStatus!=='ACTIVE' || info.provisioningStatus!=='ACTIVE') {
      reset()
      panel.hidden=false
      lastError=Error('机构许可证或主系统尚未启用，请返回服务概览核对。')
      byId('permission-advanced').hidden=true
      byId('hep-module').hidden=false
      feedback('该机构尚未满足开通条件。请返回概览核对许可证与主系统激活状态。',true)
      byId('hep-reload').disabled=true
      byId('module-entry-status').textContent='请先在已批准机构列表点击“维护”，确保许可证和主系统均已开通。'
      return
    }
    if (currentUuid!==info.tenantUuid) reset()
    currentUuid=info.tenantUuid
    panel.hidden=false
    byId('permission-advanced').hidden=hepOnly
    byId('hep-module').hidden=!hepOnly
    byId('hep-reload').disabled=false
    byId('module-entry-status').textContent='当前机构：'+info.organization+'。状态以 Core 回读为准。'
    byId('permission-advanced').open=!hepOnly
    feedback('正在核对 Core 机构、套餐、人员与权限…')
    await load()
    ;(hepOnly?byId('hep-module'):panel).scrollIntoView({block:'start',behavior:'smooth'})
  })
  byId('permission-open').addEventListener('click',()=>openWorkspace(false))
  byId('hep-open').addEventListener('click',()=>openWorkspace(true))
  byId('hep-reload').addEventListener('click',()=>void run(load))
  byId('hep-manage').addEventListener('click',()=>onManage?.())
  byId('hep-enable').addEventListener('click',()=>void run(async()=>{
    const data=snapshot?.hepReadiness
    if(!data?.eligibleToEnable||data.serviceEnabled||!Array.isArray(data.enableMenuIds))throw Error('当前机构不具备开通资格。')
    const result=await api(route('preview'),{method:'POST',body:{change:{version:snapshot.version,menuIds:sorted(data.enableMenuIds),staffChanges:[],requestId:crypto.randomUUID()}}})
    const impact=result.impact
    const labels=(impact.addedMenuIds||[]).map(id=>snapshot.catalog.find(x=>x.id===id)?.name||'菜单 #'+id)
    let saved
    const ok=await strongOperation(async()=>{saved=await api(route('commit'),{method:'POST',body:{previewToken:result.previewToken}})},'为 '+snapshot.organization+' 开通家庭训练。新增：'+labels.join('、')+'；受影响成员：'+impact.affectedUsersCount+' 人。不授予独立临床签发。')
    if(!ok)return
    snapshot=null;onSnapshot?.(null)
    try{await load();if(!snapshot?.hepReadiness?.serviceEnabled||snapshot.version!==saved.version)throw Error('回读未确认已开通');feedback('家庭训练已从 Core 回读开通，人员权限请单独管理。')}
    catch(error){snapshot=null;onSnapshot?.(null);feedback('Core 已报告保存，但回读未确认：'+errorText(error)+'。请核对记录，不要重复提交。',true)}
  }))
  byId('hep-request').addEventListener('click',()=>void run(async()=>{
    if (!snapshot || !hepStatus[snapshot.hepReadiness?.status] ||
        ['CORE_MODULE_MISSING','READY_FOR_ASSIGNMENT'].includes(snapshot.hepReadiness.status)) return
    const version=snapshot.version
    const reason=await askReason('填写 HEP 开通审核理由（不含患者资料）。')
    if(reason===null)return
    if(reason.trim().length<5||reason.trim().length>240)throw Error('请填写5–240字审核理由')
    const confirmed=await strongOperation(()=>api('/owner/v1/tenants/'+currentUuid+'/hep-enable-request',{
      method:'POST',body:{version,reason:reason.trim()}
    }),'记录 '+snapshot.organization+' 的 HEP 开通审核申请（不授予权限）')
    if(!confirmed)return
    await load()
    feedback('已记录 HEP 开通审核申请；请有权平台管理者核验。当前开通状态以 Core 回读为准。')
  }))
  byId('permission-close').addEventListener('click',()=>{if(!busy){reset();onClose?.()}})
  byId('permission-reload').addEventListener('click',() => void run(load))
  byId('permission-history-refresh').addEventListener('click',() => void run(async () => {
    const history=await api(route('history'))
    renderHistory(history)
    feedback('Core 变更审计已刷新。')
  }))
  byId('permission-retry').addEventListener('click',()=>openWorkspace(hepOnlyMode))
  byId('permission-module-filter').addEventListener('change',renderFeatures)
  byId('permission-search').addEventListener('input',renderFeatures)
  byId('permission-staff-search').addEventListener('input',renderMembers)
  byId('permission-preview').addEventListener('click',() => void run(async () => {
    if (!snapshot) throw Error('请先载入 Core 最新版本。')
    if (snapshot.packageUsedByTenants!==1) throw Error('套餐由多个机构使用，必须先拆分套餐。')
    const response=await api(route('preview'), {
      method:'POST',body:{change:currentChange()}
    })
    showPreview(response)
  }))
  byId('permission-commit').addEventListener('click',() => void run(async () => {
    if (!preview) throw Error('必须先完成预览。')
    const frozen=preview
    let saved
    const confirmed=await strongOperation(async () => {
      saved=await api(route('commit'), {
        method:'POST',body:{previewToken:frozen.previewToken}
      })
    },'将所选机构权限变更正式写入 Core？提交后必须回读核验。')
    if (!confirmed) return
    // A failed reload is not permission failure; the transaction may already
    // have committed. Never automatically re-submit the saved preview token.
    preview=null
    byId('permission-commit').disabled=true
    saveStatus('Core 已返回 '+saved.status+'，操作编号：'+saved.operationId+
      '。正在重新读取实际权限与审计…')
    try {
      await load()
      if (snapshot.version!==saved.version) {
        throw Error('保存完成但回读版本不一致，请查看审计并重新核对。')
      }
      saveStatus('保存成功且已从 Core 回读核对生效。请刷新 Core 页面；如菜单仍是旧状态，请退出重登。')
    } catch (error) {
      saveStatus('Core 已报告保存，但重新读取失败：'+errorText(error)+
        '。请刷新审计，不要重复点击保存。',true)
    }
  }))
  const readSummary=()=>void run(async()=>{
    const info=getContext()
    if(!info||info.licenseStatus!=='ACTIVE'||info.provisioningStatus!=='ACTIVE'){onSnapshot?.(null);return}
    reset();currentUuid=info.tenantUuid
    await load();panel.hidden=true
  })
  return {reset,isBusy:()=>busy,readSummary}
}
