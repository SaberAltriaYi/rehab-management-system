import request from '@/config/axios'

export interface MobilePolicy {
  enabled: boolean
  therapistAllowed: boolean
  managerAllowed: boolean
  revision: number
}
export interface MobileSettings {
  policy: MobilePolicy
  network: { state: string; reason: string; entry: string | null }
}
const base = '/system/saas/staff-mobile'
export const getStaffMobileChannel = () => request.get<boolean>({ url: base + '/channel' })
export const getStaffMobileCapability = () => request.get<boolean>({ url: base + '/capability' })
export const getStaffMobileSettings = () => request.get<MobileSettings>({ url: base })
export const updateStaffMobileSettings = (policy: MobilePolicy) => request.put<MobileSettings>({
  url: base,
  data: { enabled: policy.enabled, therapistAllowed: policy.therapistAllowed,
    managerAllowed: policy.managerAllowed, expectedRevision: policy.revision }
})
