<template>
  <div v-loading="loading">
    <el-alert v-if="error" :title="error" type="warning" :closable="false" />
    <template v-if="ready">
      <el-alert type="info" :closable="false" title="患者主档案保留长期资料；以下为有日期的接诊补充。保存产生新版本，历史记录不覆盖。旧资料仅供核对，不代表今天重新测量。" />
      <el-descriptions v-if="base" title="已有患者资料（核对参考）" :column="2" border class="mt-12px">
        <el-descriptions-item label="主诉">{{base.chief_complaint || '未记'}}</el-descriptions-item>
        <el-descriptions-item label="既往疼痛">{{base.pain_area || '未记'}} · {{base.pain_score ?? '未评分'}}</el-descriptions-item>
        <el-descriptions-item label="身高／体重">{{base.height_cm ?? '未记'}} cm / {{base.weight_kg ?? '未记'}} kg</el-descriptions-item>
        <el-descriptions-item label="病史／伤病">{{base.medical_history || '未记'}} {{base.injury_history || ''}}</el-descriptions-item>
      </el-descriptions>
      <el-form label-position="top" :model="form" class="mt-12px" :disabled="saving || !canEdit || historical">
        <el-form-item label="本次接诊日期"><el-date-picker v-model="visitDate" type="date" value-format="YYYY-MM-DD" /></el-form-item>
        <el-collapse v-model="expanded">
          <el-collapse-item title="一 · 主要诉求与目标" name="goals">
            <el-form-item label="诉求（可多选）"><el-checkbox-group v-model="form.goals"><el-checkbox v-for="v in ['体态矫正','运动损伤恢复','慢性疼痛改善','运动能力提升','脊柱侧弯矫正']" :key="v" :label="v" :value="v" /></el-checkbox-group></el-form-item>
            <el-form-item label="首要诉求"><el-input v-model="form.primaryGoal" /></el-form-item>
            <el-form-item label="本人最希望改善的活动"><el-input v-model="form.activityGoal" /></el-form-item>
            <el-form-item label="家长另有关注点（选填）"><el-input v-model="form.parentGoal" /></el-form-item>
            <el-row :gutter="8"><el-col :span="8"><el-form-item label="本次身高 cm"><el-input-number v-model="form.heightCm" :min="0" :precision="1" /></el-form-item></el-col><el-col :span="8"><el-form-item label="身高测量日期"><el-date-picker v-model="form.heightDate" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col><el-col :span="8"><el-form-item label="体重 kg（选填）"><el-input-number v-model="form.weightKg" :min="0" :precision="1" /></el-form-item></el-col></el-row>
          </el-collapse-item>
          <el-collapse-item title="二 · 与诉求相关的日常场景" name="scenes">
            <el-checkbox-group v-model="form.scenes"><el-checkbox v-for="v in ['久坐学习／办公','屏幕使用','久站／通勤','搬抬／重复劳动','睡眠／起床','运动训练','无明显关联']" :key="v" :label="v" :value="v" /></el-checkbox-group>
            <el-form-item label="具体动作或情景"><el-input v-model="form.sceneDetail" /></el-form-item>
            <el-form-item label="多久后出现症状"><el-input v-model="form.sceneDuration" /></el-form-item>
          </el-collapse-item>
          <el-collapse-item title="三 · 疼痛简记" name="pain">
            <el-radio-group v-model="form.pain.state" @change="clearPain"><el-radio value="no">无</el-radio><el-radio value="yes">有</el-radio><el-radio value="unknown">未确认</el-radio></el-radio-group>
            <template v-if="form.pain.state==='yes'">
              <el-form-item label="部位（正／背面、具体点位及放射方向）"><el-input v-model="form.pain.region" type="textarea" /></el-form-item>
              <el-form-item label="侧别"><el-radio-group v-model="form.pain.side"><el-radio v-for="v in ['左','右','双侧','正中','未确认']" :key="v" :value="v">{{v}}</el-radio></el-radio-group></el-form-item>
              <el-form-item label="持续时间"><el-input v-model="form.pain.duration" /></el-form-item>
              <el-form-item label="诱发动作"><el-input v-model="form.pain.trigger" /></el-form-item>
              <el-form-item label="受影响的活动"><el-input v-model="form.pain.affectedActivity" /></el-form-item>
              <el-checkbox v-model="form.pain.unscored" @change="clearPain">本次未评分</el-checkbox>
              <el-row :gutter="12"><el-col :span="12"><el-form-item label="当前疼痛（0–10）"><el-input-number v-model="form.pain.current" :min="0" :max="10" :step="0.5" :disabled="form.pain.unscored" /></el-form-item></el-col><el-col :span="12"><el-form-item label="近一周最重（0–10）"><el-input-number v-model="form.pain.worst" :min="0" :max="10" :step="0.5" :disabled="form.pain.unscored" /></el-form-item></el-col></el-row>
            </template>
          </el-collapse-item>
          <el-collapse-item title="四 · 相关健康情况" name="health">
            <div v-for="item in form.health" :key="item.label" class="border p-8px mb-8px">
              <b>{{item.label}}</b>
              <el-radio-group v-model="item.state" class="ml-12px"><el-radio value="yes">有</el-radio><el-radio value="no">无</el-radio><el-radio value="unknown">不清楚</el-radio></el-radio-group>
              <el-input v-model="item.note" placeholder="部位、时间、目前状态或限制" />
            </div>
            <el-form-item label="其他影响训练的情况"><el-input v-model="form.otherHealth" type="textarea" /></el-form-item>
          </el-collapse-item>
          <el-collapse-item title="五 · 报告与影像" name="reports">
            <el-radio-group v-model="form.reportState"><el-radio v-for="v in ['已查看','待补','无相关资料','未确认']" :key="v" :value="v">{{v}}</el-radio></el-radio-group>
            <el-form-item label="资料要点及待补事项"><el-input v-model="form.reportNote" type="textarea" /></el-form-item>
          </el-collapse-item>
          <el-collapse-item title="六 · 首课安排与服务目标" name="first">
            <el-form-item label="工作人员确认"><el-radio-group v-model="form.firstClass"><el-radio v-for="v in ['按计划上课','调整首课内容','先补资料或专项评估','建议就医确认','未确认']" :key="v" :value="v">{{v}}</el-radio></el-radio-group></el-form-item>
            <el-form-item label="首阶段目标（参考现有疗程目标，记录本次确认）"><el-input v-model="form.stageGoal" /></el-form-item>
            <el-form-item label="限制、需调整内容及下一步"><el-input v-model="form.nextStep" type="textarea" /></el-form-item>
          </el-collapse-item>
        </el-collapse>
      </el-form>
      <div class="mt-12px">
        <el-button v-if="canEdit && !historical" type="primary" :loading="saving" @click="save">保存本次健康档案</el-button>
        <el-button v-if="canEdit && !historical && form.goals.includes('脊柱侧弯矫正')" :disabled="saving" @click="openScoliosis">开始侧弯专项评估</el-button>
        <el-button :disabled="saving" @click="reload">返回最新记录／刷新</el-button>
      </div>
      <el-divider>历史版本（最近 50 条）</el-divider>
      <el-table :data="history" border>
        <el-table-column label="记录日期" prop="visit_date" />
        <el-table-column label="版本编号" prop="id" />
        <el-table-column label="疗程" prop="episode_id" />
        <el-table-column label="首要诉求"><template #default="{row}">{{row.payload?.primaryGoal || '未记'}}</template></el-table-column>
        <el-table-column label="操作"><template #default="{row}"><el-button link :disabled="saving" @click="viewHistory(row)">只读查看</el-button></template></el-table-column>
      </el-table>
    </template>
  </div>
</template>
<script setup lang="ts">
import dayjs from 'dayjs'
import {getHealthIntake,saveHealthIntake} from '@/api/rehab/patient'
import {generateUUID} from '@/utils'
import {checkPermi} from '@/utils/permission'
const props=defineProps<{patientId:number;episodeId?:number}>()
const router=useRouter(), message=useMessage()
const canEdit=computed(()=>checkPermi(['rehab:patient:update']))
const fresh=()=>({goals:[] as string[],primaryGoal:'',activityGoal:'',parentGoal:'',heightCm:null as number|null,heightDate:'',weightKg:null as number|null,scenes:[] as string[],sceneDetail:'',sceneDuration:'',
  pain:{state:'unknown',region:'',side:'未确认',duration:'',trigger:'',affectedActivity:'',unscored:false,current:null as number|null,worst:null as number|null},
  health:['既往相关伤病／手术','正在接受治疗','相关疾病／健康情况','与运动有关的用药','医生告知的运动限制'].map(label=>({label,state:'unknown',note:''})),
  otherHealth:'',reportState:'未确认',reportNote:'',firstClass:'未确认',stageGoal:'',nextStep:''})
const form=reactive<Record<string,any>>(fresh()), visitDate=ref(dayjs().format('YYYY-MM-DD')), expanded=ref(['goals'])
const history=ref<any[]>([]), base=ref<any>(), loading=ref(false), saving=ref(false), ready=ref(false), historical=ref(false), error=ref('')
let version=0, requestId=generateUUID(), previousId:number|null=null
function clearPain(){if(form.pain.state!=='yes'||form.pain.unscored){form.pain.current=null;form.pain.worst=null}}
function apply(row?:any,readOnly=false){
  const d=fresh();Object.assign(form,d,row?.payload||{})
  form.pain={...d.pain,...row?.payload?.pain}
  historical.value=readOnly
  visitDate.value=row?.visit_date?String(row.visit_date).slice(0,10):dayjs().format('YYYY-MM-DD')
}
async function reload(){
  if(saving.value)return
  const token=++version;loading.value=true;ready.value=false;error.value=''
  try{const data=await getHealthIntake(props.patientId);if(token!==version)return
    history.value=data.history||[];base.value=data.patientBase;previousId=history.value[0]?.id??null
    apply(history.value[0]);requestId=generateUUID();ready.value=true
  }catch{if(token===version)error.value='无法读取健康档案，请检查权限或重试。'}finally{if(token===version)loading.value=false}
}
function viewHistory(row:any){apply(row,true)}
async function save(){
  if(saving.value||!canEdit.value||historical.value||!ready.value)return false
  if(!visitDate.value||((form.heightCm!==null&&form.heightCm!==undefined)&&!form.heightDate)){message.warning('填写接诊日期；记录身高时需填写测量日期。');return false}
  saving.value=true;error.value='';clearPain()
  try{
    await saveHealthIntake({patientId:props.patientId,episodeId:props.episodeId||null,visitDate:visitDate.value,requestId,previousId,payload:JSON.parse(JSON.stringify(form))})
    message.success('健康档案已保存，新版本保留')
  }catch{error.value='保存未确认，请保持原内容重试；若提示版本冲突，先刷新核对已保存记录。';return false}
  finally{saving.value=false}
  await reload();return true
}
async function openScoliosis(){if(await save())router.push({path:'/rehab/assessment/create',query:{patientId:String(props.patientId),assessmentType:'adolescent_scoliosis'}})}
onMounted(reload)
</script>
