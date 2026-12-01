/** One staff login; old assessment bookmarks are a redirect, never another authentication realm. */
export function resolveStaffPostLoginPath(query: Record<string, unknown>): string {
  const raw = query.redirect
  if (typeof raw === 'string' && raw.length < 2048
      && raw.startsWith('/') && !raw.startsWith('//')
      && !raw.includes('\\') && !/[\u0000-\u001f]/.test(raw)
      && !/^\/(login|register|owner|saas\/register)(\/|\?|$)/.test(raw)) {
    return raw
  }
  return query.entry === 'assessment' ? '/rehab/assessment' : '/index'
}
