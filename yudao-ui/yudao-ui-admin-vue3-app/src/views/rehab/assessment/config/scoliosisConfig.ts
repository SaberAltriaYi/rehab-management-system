// Source: 青少年脊柱侧弯专项评估表 V1, 2026-11-24.
export const measurementStates = [
  ['unmeasured', '未测'], ['insufficient', '资料不足'], ['unreadable', '不可判读'], ['measured', '实测']
] as const
export const scoliosisGroups = [
  { title: '基本信息与生长发育', fields: [
    ['visit', '来访情况、首次发现日期及途径'], ['birthAge', '出生日期／实足年龄（岁、月）'],
    ['heightHistory', '身高变化（既往及当前 cm、日期、来源）'], ['menarche', '初潮情况（适用时）'],
    ['history', '家族史、外伤、手术、相关疾病（无／未知另记）'], ['management', '既往管理、起始日期、支具实际小时／日及医嘱']
  ] },
  { title: '日常姿势、症状与胸廓', fields: [
    ['postures', '日常姿势习惯（久坐、伏案、偏侧负重等）'], ['pain', '疼痛状态、部位、侧别、起始时间、频率、性质'],
    ['breathing', '坐位呼吸模式及自然／深呼吸条件'], ['expansion', '两侧扩张部位、对称性及侧别'],
    ['forwardBend', '前屈体表表现、隆起部位与侧别、图像来源或缺项']
  ] },
  { title: '影像与人工核对', fields: [
    ['imaging', '影像日期、来源、体位、支具条件及比例核实'], ['stableVertebra', '稳定椎／不可判读'],
    ['pelvicReference', '骨盆测量基准及方向'], ['schroth', '施罗斯：弯长、Cobb 相对大小、腰弯顶椎与 CSVL、楔形变、ALS 型别及主弯凸侧'],
    ['riskFactor', '原表恶化因子人工核对记录（初始 Cobb、Risser、周岁、结果或资料不足）'],
    ['findings', '症状体征及进展线索（本次未发现／信息不足另记）'], ['disposition', '治疗师处置意见与依据'], ['pending', '待补资料及下次安排']
  ] }
] as const
export const palpationRegions = ['上斜方肌','中／下斜方肌','菱形肌','背阔肌','胸段竖脊肌','腰段竖脊肌／多裂肌区','腰方肌区']
export const measurementDefinitions = [
  ['atrThoracic','胸段 ATR','°'],['atrThoracolumbar','胸腰段 ATR','°'],['atrLumbar','腰段 ATR','°'],
  ['csvl','C7–CSVL 偏移','mm'],['pelvicAngle','骨盆倾斜','°'],['iliacHeight','髂嵴高差','mm'],
  ['risser','Risser 征','级 (0–5)'],['t2t5','上胸段 T2–T5','°'],['t5t12','胸段 T5–T12','°'],
  ['t10l2','胸腰段 T10–L2','°'],['t12s1','腰段 T12–S1','°'],['sva','C7 SVA','cm'],['tpa','TPA（可选）','°']
] as const
export type Measurement = { state: string; value: number | null; direction: string; date: string; method: string; source: string }
export const newMeasurement = (): Measurement => ({state:'unmeasured',value:null,direction:'',date:'',method:'',source:''})
export const newCurve = () => ({role:'其他',segment:'',convexity:'',upper:'',apex:'',lower:'',rotation:'', ...newMeasurement(), comparable:'未确认', comparisonNote:''})
export const newScoliosisRecord = () => ({
  schemaVersion: 'scoliosis-v1',
  fields: Object.fromEntries(scoliosisGroups.flatMap(g =>
    Array.from<readonly [string, string]>(g.fields,).map(([key]) => [key, ''] as const)
  )),
  palpation: palpationRegions.map(region=>({region,side:'未查',note:''})),
  measurements: Object.fromEntries(measurementDefinitions.map(([key])=>[key,newMeasurement()])),
  curves: [{...newCurve(),role:'主弯'},{...newCurve(),role:'次弯'}]
})
export const curveKey = (row: {segment?:string;convexity?:string}) =>
  row.segment?.trim() && ['左','右'].includes(row.convexity || '') ? row.segment.trim()+'|'+row.convexity : ''
export function matchingCurve(row: any, previous: any[]) {
  const key=curveKey(row)
  if (!key) return undefined
  const matches=previous.filter(p=>curveKey(p)===key)
  return matches.length===1 ? matches[0] : undefined
}
export function validMeasurement(m: Measurement) {
  if (!measurementStates.some(([code])=>code===m.state)) return false
  return m.state==='measured' ? typeof m.value==='number' && Number.isFinite(m.value) && !!m.date && !!m.method.trim() && !!m.source.trim() : m.value==null
}
