export function rehabWorkspaceEntries(permissions: ReadonlySet<string>, roles: readonly string[], patientTotal?: number) {
  const entries: { path: string; label: string }[] = []
  if (permissions.has('rehab:patient:view')) {
    entries.push({ path: '/rehab/patient', label: patientTotal === 0 && permissions.has('rehab:patient:create') ? '建立首位患者' : '患者管理' })
  }
  if (roles.includes('tenant_admin')) entries.push({ path: '/saas/staff', label: '人员与权限 · 邀请同事' })
  if (permissions.has('rehab:motion:query')) entries.push({ path: '/rehab/motion', label: '运动评估' })
  if (permissions.has('rehab:hep:workspace:view')) entries.push({ path: '/rehab/hep', label: '家庭训练（HEP）' })
  return entries
}
