<template>
  <div>
    <el-alert v-if="assessment.stale" type="warning" :closable="false" title="输入已变化，请重新分析后查看本次试次结果。" />
    <el-empty v-else-if="!trialNames.length" description="暂无曲线（需完成分析）" />
    <template v-else>
      <div class="toolbar">
        <el-select v-model="trialName" style="width: 220px" @change="loadSeries">
          <el-option v-for="n in trialNames" :key="n" :label="n" :value="n" />
        </el-select>
        <el-select v-model="selected" multiple collapse-tags :max-collapse-tags="3" filterable style="width: 460px" placeholder="选择坐标">
          <el-option v-for="c in coordinates" :key="c" :label="c + (units[c] ? ' (' + units[c] + ')' : '')" :value="c" />
        </el-select>
        <span class="muted">{{ data?.note }}{{ data?.decimation > 1 ? `（每 ${data.decimation} 帧取 1）` : '' }}</span>
      </div>
      <el-alert v-if="seriesError" type="warning" :closable="false" :title="seriesError" />
      <div v-if="trial" class="muted">已选试次：{{ trial.trialKey }} · 第 {{ trial.attemptNo || '-' }} 次 · {{ trial.side || '-' }} · {{ trial.conditionCode || '条件未记录' }}</div>
      <LineChart v-if="data" :time="data.time_s || []" :series="chartSeries" :bands="bands" />
      <div v-if="trial" class="muted">
        分期检测：{{ phaseInfo }}
      </div>
    </template>

    <el-divider content-position="left">视频（仅授权后可见）</el-divider>
    <div v-if="!assessment.videoConsent" class="muted">未取得视频授权：系统不上传、不保存、不展示视频。</div>
    <template v-else>
      <div v-if="!videos.length" class="muted">当前试次没有明确关联且可播放的授权视频，不以其他试次视频代替。</div>
      <div class="toolbar">
        <el-select v-model="videoId" placeholder="选择当前试次视频" :disabled="!videos.length || assessment.stale" clearable style="width: 460px" @change="playVideo">
          <el-option v-for="v in videos" :key="v.id" :label="v.relativePath" :value="v.id" />
        </el-select>
      </div>
      <video v-if="videoUrl" :src="videoUrl" controls class="video"></video>
    </template>
  </div>
</template>

<script lang="ts" setup>
import { MotionApi, MotionAssessmentVO, MotionFileVO } from '@/api/rehab/motion'
import LineChart from './LineChart.vue'
import { currentTrialRequest, uniqueTrial, videosForTrial } from '../trialSelection'

const props = defineProps<{ assessment: MotionAssessmentVO; result: any }>()
const trialNames = ref<string[]>([])
const trialName = ref<string>()
const data = ref<any>()
const selected = ref<string[]>([])
const allFiles = ref<MotionFileVO[]>([])
const seriesError = ref('')
const videoId = ref<number>()
const videoUrl = ref<string>()
let catalogRequest = 0
let seriesRequest = 0
let videoRequest = 0
const trial = computed<any>(() => uniqueTrial(props.result?.trials || [], trialName.value))
const videos = computed(() => videosForTrial(allFiles.value, trial.value && trialName.value,
  props.assessment.videoConsent === true && !props.assessment.stale))

const coordinates = computed(() => Object.keys(data.value?.coordinates || {}))
const units = computed<Record<string, string>>(() => data.value?.units || {})
const chartSeries = computed(() =>
  selected.value.map((c) => ({ name: c, unit: units.value[c], values: data.value?.coordinates?.[c] || [] }))
)
const parse = (s: any) => {
  try {
    return typeof s === 'string' ? JSON.parse(s) : s
  } catch {
    return null
  }
}
const bands = computed(() =>
  (parse(trial.value?.phasesJson) || [])
    .filter((p: any) => typeof p.start_s === 'number' && typeof p.end_s === 'number')
    .map((p: any) => ({ code: p.code, start: p.start_s, end: p.end_s === p.start_s ? p.end_s + 0.02 : p.end_s, rep: p.rep }))
)
const phaseInfo = computed(() => {
  const d = parse(trial.value?.phaseDetectionJson) || {}
  return [d.strategy, d.driver ? '驱动信号 ' + d.driver : '', d.repetitions !== undefined ? '重复 ' + d.repetitions : '']
    .filter(Boolean)
    .join('，')
})

const DEFAULTS = ['knee_angle_r', 'knee_angle_l', 'hip_flexion_r', 'hip_flexion_l', 'pelvis_ty']
const clearVideo = () => {
  videoRequest++
  videoId.value = undefined
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  videoUrl.value = undefined
}
const loadSeries = async () => {
  const request = ++seriesRequest
  const name = trialName.value
  const assessmentId = props.assessment.id
  clearVideo()
  data.value = undefined
  selected.value = []
  seriesError.value = ''
  if (!name || props.assessment.stale) return
  if (!trial.value) {
    seriesError.value = '该曲线名称无法唯一对应本评估的已保存试次，请核对 Trial 映射。'
    return
  }
  try {
    const response = await MotionApi.series(assessmentId, name)
    if (assessmentId !== props.assessment.id || props.assessment.stale ||
        !currentTrialRequest(request, seriesRequest, name, trialName.value)) return
    if (!response?.time_s?.length || !Object.keys(response?.coordinates || {}).length) {
      seriesError.value = '当前试次暂无有效曲线'
      return
    }
    data.value = response
    const cs = coordinates.value
    selected.value = DEFAULTS.filter((c) => cs.includes(c)).slice(0, 4)
    if (!selected.value.length) selected.value = cs.slice(0, 3)
  } catch {
    if (currentTrialRequest(request, seriesRequest, name, trialName.value)) seriesError.value = '当前试次曲线读取失败，请重新选择'
  }
}

const playVideo = async () => {
  const request = ++videoRequest
  const fileId = videoId.value
  const name = trialName.value
  if (videoUrl.value) URL.revokeObjectURL(videoUrl.value)
  videoUrl.value = undefined
  if (!name || !fileId || !videos.value.some(v => v.id === fileId)) return
  const blob: any = await MotionApi.downloadFile(fileId)
  if (!currentTrialRequest(request, videoRequest, name, trialName.value) ||
      videoId.value !== fileId || !videos.value.some(v => v.id === fileId)) return
  videoUrl.value = URL.createObjectURL(blob)
}

const loadCatalog = async () => {
  const request = ++catalogRequest
  ++seriesRequest
  const previous = trialName.value
  data.value = undefined
  trialNames.value = []
  trialName.value = undefined
  allFiles.value = []
  clearVideo()
  if (props.assessment.stale) return
  try {
    const assessmentId = props.assessment.id
    const r: any = await MotionApi.series(assessmentId)
    if (request !== catalogRequest || assessmentId !== props.assessment.id || props.assessment.stale) return
    trialNames.value = Array.isArray(r?.trials) ? r.trials : []
    trialName.value = previous && trialNames.value.includes(previous) ? previous : trialNames.value[0]
    await loadSeries()
    if (request !== catalogRequest || assessmentId !== props.assessment.id || props.assessment.stale) return
    if (props.assessment.videoConsent) {
      const files = await MotionApi.listFiles(assessmentId)
      if (request === catalogRequest && props.assessment.videoConsent) allFiles.value = files || []
    }
  } catch {
    if (request === catalogRequest) seriesError.value = '试次目录读取失败'
  }
}
watch(() => [props.assessment.id, props.assessment.analyzedRevision, props.assessment.stale,
  props.assessment.videoConsent, props.result?.trials], loadCatalog, { immediate: true })
onBeforeUnmount(() => { catalogRequest++; seriesRequest++; clearVideo() })
</script>

<style scoped>
.toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}
.muted {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.video {
  max-width: 100%;
  max-height: 420px;
  margin-top: 8px;
}
</style>
