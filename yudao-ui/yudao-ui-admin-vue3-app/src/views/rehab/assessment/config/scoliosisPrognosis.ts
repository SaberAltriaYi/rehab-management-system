import { generateUUID } from '@/utils'

export const prognosisMeasurement = () => ({
  state: 'unmeasured', value: null, date: '', method: '', source: '',
  braceState: 'unknown', sameCurveConfirmed: false, untreatedConfirmed: false,
  upper: '', lower: '', outOfBraceHours: null, system: 'unknown'
})

export const prognosisContext = () => ({
  birthDate: '', birthDateSource: '', birthDateConfirmed: false,
  onsetType: 'unknown', etiology: 'unknown', onsetDate: '',
  sanders: '', triradiate: '', growthNote: '', menarcheNote: '', psseNote: ''
})

export function enableCurvePrognosis(curve: Record<string, any>) {
  if (curve.prognosis) return
  curve.curveId = generateUUID()
  curve.braceState = 'unknown'
  curve.outOfBraceHours = null
  curve.prognosis = {
    naturalBaseline: prognosisMeasurement(), baselineRisser: prognosisMeasurement(),
    preBrace: prognosisMeasurement(), inBrace: prognosisMeasurement(),
    cycleBaseline: prognosisMeasurement(), terminalMeasurement: prognosisMeasurement(),
    braceUse: 'unknown', braceId: '', fittingId: '', braceType: '',
    braceMadeDate: '', braceFitDate: '', braceWearHours: null, braceAdherenceNote: '',
    braceComparable: false, cycleComparable: false, terminalComparable: false,
    cycleStart: '', cycleEnd: '', stage: 'unknown', endConfirmed: false, cycleNote: '',
    goal: { threshold: null, operator: 'lt', date: '', condition: 'out', treatmentScenario: '' }
  }
}

export const prognosisLabels: Record<string, string> = {
  pf: 'PF · 脊柱侧弯恶化因子（算术参考）',
  ibc: 'IBC · 支具内即时矫正率',
  stageCorrection: '阶段性脱支具矫正率',
  fcr: 'FCR · 最终矫正率（项目内部指标）',
  followupCorrection: '随访矫正率',
  target: '目标所需矫正率（非概率）',
  tcp: 'TCP · 矫正目标达成概率（项目内部指标）'
}

export const prognosisStates: Record<string, string> = {
  calculated: '已计算', insufficient: '资料不足', pending: '待评估',
  not_applicable: '不适用', review_required: '待复核', model_unavailable: '无已启用适用模型'
}
