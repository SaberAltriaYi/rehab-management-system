<template>
  <el-card shadow="never">
    <el-alert type="info" :closable="false" title="记录原始资料；无影像可先保存草稿。所有分级及处置均由治疗师核对，不自动生成诊断或处方。" />
    <el-form label-position="top" :model="local">
      <el-divider>前次专项记录</el-divider>
      <el-button :loading="historyLoading" :disabled="!assessmentBaseInfo?.patientId" @click="loadPrevious">读取同一患者前次已完成记录</el-button>
      <p v-if="previousDate">前次评估：{{ previousDate }}（仅供对照，不复制为本次结果）</p>
      <el-alert v-if="historyMessage" :title="historyMessage" type="info" :closable="false" />
      <el-divider>进展风险、矫正疗效与预后 V1.0</el-divider>
      <el-button v-if="local.schemaVersion==='scoliosis-v1'" @click="enablePrognosis">启用本次评估的预后指标（保留原表）</el-button>
      <template v-if="local.schemaVersion==='scoliosis-v2'">
        <el-alert type="warning" :closable="false" title="结果保存后在评估详情查看；PF不代表恶化概率，TCP不输出未经验证的个体概率。旧已归档报告保持不变。" />
        <el-row :gutter="8">
          <el-col :span="12"><el-form-item label="已核实出生日期（按基线日计算周岁）"><el-date-picker v-model="local.prognosisContext.birthDate" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="出生日期来源"><el-input v-model="local.prognosisContext.birthDateSource" /></el-form-item></el-col>
          <el-col :span="24"><el-checkbox v-model="local.prognosisContext.birthDateConfirmed">已确认出生日期；如与患者档案冲突则不计算PF</el-checkbox></el-col>
          <el-col :span="12"><el-form-item label="按首次发现年龄分类"><el-select v-model="local.prognosisContext.onsetType">
            <el-option label="未确认" value="unknown" /><el-option label="婴幼儿型" value="infantile" /><el-option label="少年型 JIS" value="JIS" /><el-option label="青少年型 AIS" value="AIS" /><el-option label="成人型" value="adult" />
          </el-select></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="病因（已核实的诊断资料）"><el-select v-model="local.prognosisContext.etiology"><el-option label="未确认" value="unknown" /><el-option label="特发性" value="idiopathic" /><el-option label="非特发性" value="non_idiopathic" /></el-select></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="首次发现日期"><el-date-picker v-model="local.prognosisContext.onsetDate" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="Sanders分期（日期、来源）"><el-input v-model="local.prognosisContext.sanders" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="三放射软骨（日期、来源）"><el-input v-model="local.prognosisContext.triradiate" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="身高增长、PHV资料"><el-input v-model="local.prognosisContext.growthNote" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="初潮资料（如适用）"><el-input v-model="local.prognosisContext.menarcheNote" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="PSSE方案、实际剂量及依从性"><el-input v-model="local.prognosisContext.psseNote" /></el-form-item></el-col>
        </el-row>
      </template>
      <div v-for="group in scoliosisGroups" :key="group.title">
        <el-divider>{{ group.title }}</el-divider>
        <el-row :gutter="12">
          <el-col v-for="[key,label] in group.fields" :key="key" :xs="24" :lg="12">
            <el-form-item :label="label"><el-input v-model="local.fields[key]" type="textarea" :rows="2" /></el-form-item>
          </el-col>
        </el-row>
      </div>
      <el-divider>分区触诊</el-divider>
      <el-table :data="local.palpation" border>
        <el-table-column label="区域" prop="region" min-width="160" />
        <el-table-column label="压痛侧别" min-width="130"><template #default="{row}">
          <el-select v-model="row.side"><el-option v-for="v in ['左','右','双侧','无','未查']" :key="v" :value="v" /></el-select>
        </template></el-table-column>
        <el-table-column label="补充点位" min-width="200"><template #default="{row}"><el-input v-model="row.note" /></template></el-table-column>
      </el-table>
      <el-divider>分节段测量与来源</el-divider>
      <div v-for="[key,label,unit] in measurementDefinitions" :key="key" class="border p-12px mb-8px">
        <b>{{ label }}（{{ unit }}）</b>
        <el-row :gutter="8">
          <el-col :xs="12" :md="6"><el-form-item label="状态"><el-select v-model="local.measurements[key].state" @change="clearUnmeasured(local.measurements[key])"><el-option v-for="[code,name] in measurementStates" :key="code" :label="name" :value="code" /></el-select></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="数值"><el-input-number v-model="local.measurements[key].value" :disabled="local.measurements[key].state!=='measured'" :min="key==='risser'?0:undefined" :max="key==='risser'?5:undefined" :precision="key==='risser'?0:1" /></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="方向／侧别"><el-input v-model="local.measurements[key].direction" /></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="日期"><el-date-picker v-model="local.measurements[key].date" type="date" value-format="YYYY-MM-DD" class="!w-full" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="方法与条件"><el-input v-model="local.measurements[key].method" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="来源／缺项原因"><el-input v-model="local.measurements[key].source" /></el-form-item></el-col>
        </el-row>
      </div>
      <el-divider>冠状面弯曲及复评对照</el-divider>
      <div v-for="(curve,i) in local.curves" :key="i" class="border p-12px mb-12px">
        <el-row :gutter="8">
          <el-col :xs="12" :md="6"><el-form-item label="弯曲"><el-select v-model="curve.role"><el-option v-for="v in ['主弯','次弯','其他']" :key="v" :value="v" /></el-select></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="弯段（使用前次相同标识）"><el-input v-model="curve.segment" placeholder="如胸段 T5–T11" /></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="凸侧"><el-select v-model="curve.convexity" clearable><el-option value="左" /><el-option value="右" /></el-select></el-form-item></el-col>
          <el-col :xs="12" :md="6"><el-form-item label="顶椎旋转（原表 I–V／资料不足）"><el-input v-model="curve.rotation" /></el-form-item></el-col>
          <el-col v-for="[k,label] in [['upper','上端椎'],['apex','顶椎／椎间盘'],['lower','下端椎']]" :key="k" :span="8"><el-form-item :label="label"><el-input v-model="curve[k]" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="Cobb 测量状态"><el-select v-model="curve.state" @change="clearUnmeasured(curve)"><el-option v-for="[code,label] in measurementStates" :key="code" :label="label" :value="code" /></el-select></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="Cobb（°）"><el-input-number v-model="curve.value" :disabled="curve.state!=='measured'" :min="0" :precision="1" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="测量日期"><el-date-picker v-model="curve.date" value-format="YYYY-MM-DD" type="date" class="!w-full" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="方法、体位、支具条件"><el-input v-model="curve.method" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="影像来源／缺项原因"><el-input v-model="curve.source" /></el-form-item></el-col>
        </el-row>
        <div v-if="matchingCurve(curve,previousCurves)" class="scoliosis-previous-comparison p-8px">
          前次：{{ previousDate }} · {{ matchingCurve(curve,previousCurves)?.state==='measured' ? matchingCurve(curve,previousCurves)?.value+'°' : '无实测值' }}；
          测量日期 {{ matchingCurve(curve,previousCurves)?.date || '未记' }}；条件 {{ matchingCurve(curve,previousCurves)?.method || '未记' }}；来源 {{ matchingCurve(curve,previousCurves)?.source || '未记' }}
        </div>
        <div v-else class="text-gray-500">无唯一匹配的前次同弯段记录</div>
        <el-form-item label="可比性（人工确认）"><el-select v-model="curve.comparable"><el-option v-for="v in ['未确认','条件可比','条件不同','无可比原片']" :key="v" :value="v" /></el-select></el-form-item>
        <el-form-item label="端椎／体位／支具差异及不确定性"><el-input v-model="curve.comparisonNote" /></el-form-item>
        <template v-if="local.schemaVersion==='scoliosis-v2'">
          <el-button v-if="!curve.prognosis" @click="enableCurvePrognosis(curve)">为此弯段录入指标资料</el-button>
          <ScoliosisPrognosisInputs v-else :curve="curve" @update:curve="local.curves[i] = $event" />
        </template>
        <el-button v-if="i>1" link type="danger" @click="local.curves.splice(i,1)">移除此弯</el-button>
      </div>
      <el-button @click="local.curves.push(newCurve())">添加其他弯</el-button>
      <el-alert class="mt-16px" :closable="false" type="warning" title="仅供原表来源核对：恶化因子＝（初始 Cobb−3×Risser）÷周岁；SVA 4 cm、9.5 cm 分界为课件参考，相近分界见成人畸形分级；不得自动套用于青少年。" />
    </el-form>
  </el-card>
</template>
<script setup lang="ts">
import { getRehabAssessmentPage, getRehabAssessment } from '@/api/rehab/assessment'
import { scoliosisGroups, measurementDefinitions, measurementStates, newCurve, newScoliosisRecord, validMeasurement, matchingCurve, curveKey } from '../../config/scoliosisConfig'
import { prognosisContext, enableCurvePrognosis } from '../../config/scoliosisPrognosis'
import ScoliosisPrognosisInputs from './ScoliosisPrognosisInputs.vue'
const props=defineProps<{modelValue?:Record<string,any>; assessmentBaseInfo?:Record<string,any>}>()
const emit=defineEmits<{(e:'update:modelValue',v:Record<string,any>):void}>()
const clone=(x:any)=>JSON.parse(JSON.stringify(x))
const local=reactive<Record<string,any>>(newScoliosisRecord())
function enablePrognosis(){
  local.schemaVersion='scoliosis-v2'
  local.prognosisContext=prognosisContext()
}
const previousCurves=ref<any[]>([]), previousDate=ref(''), historyMessage=ref(''), historyLoading=ref(false)
let historyVersion=0
function normalize(value?:Record<string,any>) {
  const d=newScoliosisRecord()
  return {...d,...value,fields:{...d.fields,...value?.fields},measurements:{...d.measurements,...value?.measurements}}
}
watch(()=>props.modelValue,v=>{
  const next=normalize(v)
  if(JSON.stringify(local)!==JSON.stringify(next)) Object.assign(local,clone(next))
},{deep:true,immediate:true})
watch(local,()=>emit('update:modelValue',clone(local)),{deep:true})
watch(()=>props.assessmentBaseInfo?.patientId,()=>{historyVersion++;previousCurves.value=[];previousDate.value='';historyMessage.value='';historyLoading.value=false})
function clearUnmeasured(m:any){if(m.state!=='measured')m.value=null}
async function loadPrevious(){
  const patientId=Number(props.assessmentBaseInfo?.patientId), currentId=Number(props.assessmentBaseInfo?.assessmentId)
  const currentDate=String(props.assessmentBaseInfo?.assessment_date || '')
  if(!patientId)return
  const version=++historyVersion;historyLoading.value=true;previousCurves.value=[];previousDate.value=''
  try{
    const page=await getRehabAssessmentPage({patientId,assessmentType:'adolescent_scoliosis',pageNo:1,pageSize:50})
    const dateOf=(d:any)=>Array.isArray(d)?d.map((v:number,i:number)=>String(v).padStart(i===0?4:2,'0')).slice(0,3).join('-'):String(d||'')
    const prior=(page.list||[]).find((a:any)=>Number(a.patientId)===patientId&&Number(a.id)!==currentId&&['completed','reviewed'].includes(a.status)&&dateOf(a.assessmentDate)<=currentDate)
    if(!prior){if(version===historyVersion)historyMessage.value='最近 50 条中暂无符合日期的已完成专项记录。';return}
    const result=await getRehabAssessment(prior.id)
    if(version!==historyVersion)return
    if(Number(result.assessment?.patientId)!==patientId||result.assessment?.assessmentType!=='adolescent_scoliosis')throw Error('患者或类型不一致')
    const raw=result.moduleDataList?.find((m:any)=>m.moduleType==='scoliosis')?.dataJson
    const parsed=typeof raw==='string'?JSON.parse(raw):raw
    previousCurves.value=Array.isArray(parsed?.curves)?parsed.curves:[]
    previousDate.value=dateOf(result.assessment.assessmentDate); historyMessage.value=''
  }catch{if(version===historyVersion)historyMessage.value='未能读取前次专项记录，请在患者评估列表核对。'}
  finally{if(version===historyVersion)historyLoading.value=false}
}
function validate(){
  const curves=local.curves as any[]
  const keys=curves.map(curveKey).filter(Boolean)
  if(new Set(keys).size!==keys.length||!Object.values(local.measurements).every(m=>validMeasurement(m as any))||!curves.every(c=>validMeasurement(c)&&(c.state!=='measured'||(curveKey(c)&&c.upper&&c.apex&&c.lower&&c.value>=0)))){
    ElMessage.warning('请核对重复弯段及实测数值、来源、日期、方法；实测 Cobb 还需凸侧及端椎、顶椎。')
    return false
  }
  return true
}
defineExpose({validate,getFormData:()=>clone(local),reset:()=>Object.assign(local,newScoliosisRecord())})
</script>

<style scoped>
.scoliosis-previous-comparison {
  background-color: var(--el-fill-color-light);
  color: var(--el-text-color-primary);
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
}
</style>
