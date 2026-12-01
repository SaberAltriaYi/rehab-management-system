<template>
  <el-alert type="info" :closable="false" title="新运动报告在独立工作台签发、查看与下载。此处仅显示与当前患者、疗程和评估输入修订匹配的签发引用，不重复生成报告，也不替代原有 Core 临床签署。" />
  <div class="mt-12px mb-12px flex flex-wrap gap-8px">
    <el-button :loading="loading" @click="refresh">刷新签发记录</el-button>
    <el-button type="primary" :loading="launching" @click="launch">获取工作台报告入口</el-button>
    <el-link v-if="entry" :href="entry" target="_blank" rel="noopener noreferrer" type="primary">
      打开独立工作台（60秒内使用一次）
    </el-link>
  </div>
  <el-alert v-if="error" type="warning" :closable="false" :title="error" />
  <el-empty v-else-if="!loading && !reports.length" :description="bound ? '当前绑定尚无签发报告' : '尚未建立工作台绑定，请先从当前评估进入工作台'" />
  <el-table v-else v-loading="loading" :data="reports">
    <el-table-column prop="id" label="独立签发编号" min-width="200" show-overflow-tooltip />
    <el-table-column prop="data_revision" label="工作台数据修订" width="140" />
    <el-table-column label="签发时间" min-width="180">
      <template #default="{row}">{{ new Date(row.signed_at * 1000).toLocaleString() }}</template>
    </el-table-column>
    <el-table-column prop="layout_version" label="版式版本" min-width="140" />
    <el-table-column label="文件"><template #default>治疗师／沟通版 · Word／PDF</template></el-table-column>
  </el-table>
  <p class="text-sm text-gray-500">进入工作台后，在「签发历史」选择同一签发编号下载。旧 Core 报告仍可从下方历史入口查看。</p>
</template>
<script setup lang="ts">
import { MotionApi, type MotionAssessmentVO } from '@/api/rehab/motion'
const props = defineProps<{assessment: MotionAssessmentVO}>()
type Report = {id:string;signed_at:number;data_revision:number;layout_version:string}
const reports = ref<Report[]>([]), bound = ref(false), loading = ref(false), launching = ref(false), error = ref(''), entry = ref('')
let serial = 0
let launchSerial = 0
const identity = () => [props.assessment.id, props.assessment.inputRevision].join(':')
async function refresh() {
  const seq = ++serial, key = identity()
  loading.value = true; error.value = ''; reports.value = []; bound.value = false
  try {
    const result = await MotionApi.workspaceReportHistory(props.assessment.id)
    if (seq !== serial || key !== identity()) return
    reports.value = result.reports; bound.value = result.bound
  } catch {
    if (seq === serial && key === identity()) error.value = '独立工作台报告暂不可读取。请核对关联修订、服务状态及权限；旧报告未被删除。'
  } finally { if (seq === serial) loading.value = false }
}
async function launch() {
  const seq = ++launchSerial, key = identity()
  launching.value = true; entry.value = ''
  try {
    const result = await MotionApi.workspaceLaunch(props.assessment.id)
    if (seq !== launchSerial || key !== identity()) return
    entry.value = result.url
    setTimeout(() => { if (seq === launchSerial) entry.value = '' }, 60000)
  } finally { if (seq === launchSerial) launching.value = false }
}
watch(identity, () => { ++launchSerial; entry.value = ''; launching.value = false; refresh() }, {immediate:true})
onBeforeUnmount(() => { ++serial; ++launchSerial })
</script>
