import request from '@/config/axios'
import { getTenantId, getVisitTenantId } from '@/utils/auth'
import { useUserStoreWithOut } from '@/store/modules/user'
import {
  createReportIntentCoordinator,
  negotiateReportContract,
  reportAssessmentId,
  type ReportGenerationPayload
} from '@/utils/reportIntent'

export interface RehabReportPageReqVO {
  pageNo: number
  pageSize: number
  patientId?: number
  episodeId?: number
  assessmentId?: number
  keyword?: string
  reportType?: string
  reportStatus?: string
  generationMode?: string
  generatedBy?: number
  createTime?: string[]
}

export interface RehabReportPatientRespVO {
  dataOrigin?: string
  patientId: number
  patientNo: string
  patientName: string
  reportCount: number
  assessmentCount: number
  latestReportTime?: string
}

export const getRehabReportPage = async (params: RehabReportPageReqVO) => {
  return await request.get({ url: '/rehab/report/page', params })
}

export const getRehabReportPatientPage = async (params: RehabReportPageReqVO) => {
  return await request.get({ url: '/rehab/report/patient-page', params })
}

export const getRehabReport = async (id: number) => {
  return await request.get({ url: '/rehab/report/get', params: { id } })
}

export const generateRehabReport = async (data: ReportGenerationPayload) => {
  return await request.post({ url: '/rehab/report/generate', data, timeout: 60000 })
}

export const getReportClinicalFigureSupport = async () => {
  const result = await request.get({ url: '/rehab/report/generation-contract', optionalReportContractProbe: true })
  return result?.contract === 'report-idempotency-v1' && result?.ready === true && result?.clinicalFigures === true
}

export const getReportIntentContext = () => {
  let userId: string
  try {
    userId = reportAssessmentId(useUserStoreWithOut().getUser.id)
  } catch {
    return ''
  }
  return JSON.stringify([getTenantId() ?? null, getVisitTenantId() ?? null, userId])
}

export const reportGenerationIntents = createReportIntentCoordinator({
  context: getReportIntentContext,
  probe: () =>
    negotiateReportContract(() =>
      request.get({
        url: '/rehab/report/generation-contract',
        optionalReportContractProbe: true
      })
    ),
  send: generateRehabReport
})

export const getRehabEngineRehearsalReport = async () => {
  return await request.get({ url: '/rehab/report/engine-rehearsal', timeout: 60000 })
}

export const previewRehabReport = async (id: number) => {
  return await request.get({ url: '/rehab/report/preview', params: { id } })
}

export const reviewRehabReport = async (data: { id: number; remark?: string }) => {
  return await request.post({ url: '/rehab/report/review', data })
}

export const approveRehabReport = async (data: { id: number; remark?: string }) => {
  return await request.post({ url: '/rehab/report/approve', data })
}

export const lockRehabReport = async (data: { id: number; reason: string }) => {
  return await request.post({ url: '/rehab/report/lock', data })
}

export const unlockRehabReport = async (data: { id: number; reason: string }) => {
  return await request.post({ url: '/rehab/report/unlock', data })
}

export const exportRehabReportDocx = async (id: number) => {
  return await request.download({
    url: '/rehab/report/export-docx',
    params: { id },
    timeout: 120000
  })
}

export const exportRehabReportPdf = async (id: number) => {
  return await request.download({
    url: '/rehab/report/export-pdf',
    params: { id },
    timeout: 120000
  })
}

export const getRehabReportByAssessment = async (assessmentId: number) => {
  return await request.get({ url: '/rehab/report/by-assessment', params: { assessmentId } })
}

export const getRehabReportVersionPage = async (params: {
  reportId: number
  pageNo: number
  pageSize: number
}) => {
  return await request.get({ url: '/rehab/report/version/page', params })
}

export const getRehabReportAuditLogs = async (reportId: number) => {
  return await request.get({ url: '/rehab/report/audit-log', params: { reportId } })
}
