<template>
  <div v-loading="busy">
    <el-alert v-if="error" type="warning" :closable="false" :title="error" />
    <el-card v-if="canAssign" shadow="never" class="mb-12px" header="独立复核授权（不授予岗位）">
      <el-select v-model="reviewer" filterable placeholder="选择已有签发权限的员工">
        <el-option v-for="u in staff" :key="u.id" :value="u.id" :label="u.nickname" />
      </el-select>
      <el-checkbox v-model="allEpisodes" class="ml-12px">患者全部疗程</el-checkbox>
      <el-button type="primary" :disabled="!reviewer" @click="assign">授权复核</el-button>
      <el-table :data="grants">
        <el-table-column label="复核员"><template #default="{row}">{{row.reviewer_name || row.reviewer_user_id}}</template></el-table-column>
        <el-table-column label="范围"><template #default="{row}">{{row.episode_id || '全部疗程'}}</template></el-table-column>
        <el-table-column label="状态"><template #default="{row}">{{row.revoked_at ? '已撤销' : row.expires_at && dayjs(row.expires_at).isBefore(dayjs()) ? '已过期' : '已分配'}}</template></el-table-column>
        <el-table-column label="操作"><template #default="{row}"><el-button v-if="!row.revoked_at" type="danger" link @click="revoke(row.id)">撤销</el-button></template></el-table-column>
      </el-table>
    </el-card>
    <el-button v-if="canCreate" type="primary" @click="edit()">新建处方草稿</el-button>
    <el-button @click="load">刷新处方状态</el-button>
    <el-table :data="rows" class="mt-12px">
      <el-table-column label="处方编号" prop="prescription_no" min-width="200"/>
      <el-table-column label="状态"><template #default="{row}">{{labels[row.status] || row.status}}</template></el-table-column>
      <el-table-column label="草拟人"><template #default="{row}">{{row.author_name || row.therapist_user_id}}</template></el-table-column>
      <el-table-column label="签发人"><template #default="{row}">{{row.signer_name || row.issued_by || '—'}}</template></el-table-column>
      <el-table-column label="下一步" min-width="180"><template #default="{row}">{{nextHandler(row)}}</template></el-table-column>
      <el-table-column label="操作" min-width="280"><template #default="{row}">
        <el-button link type="primary" @click="inspect(row)">查看处方</el-button>
        <el-button v-if="isAuthor(row) && ['DRAFT','RETURNED'].includes(row.status)" link type="primary" @click="edit(row)">修改</el-button>
        <el-button v-if="isAuthor(row) && row.status==='DRAFT'" :disabled="!row.eligible_reviewers?.length" link type="primary" @click="transition(row,'submit')">提交复核</el-button>
        <el-button v-if="isAuthor(row) && row.status==='ISSUED'" link type="success" @click="deliver(row)">下发至家庭训练</el-button>
      </template></el-table-column>
    </el-table>
    <el-dialog v-model="detailOpen" title="处方核对" width="760px" destroy-on-close>
      <template v-if="selected">
        <p>患者 {{patientId}} · 疗程 {{episodeId}} · 处方 {{selected.prescription_no}} · 版本 {{selected.current_version_id}}</p>
        <p>{{dateLabel(selected.start_date)}} 至 {{dateLabel(selected.end_date)}} · {{labels[selected.status]}}</p>
        <el-table :data="selected.items">
          <el-table-column prop="name" label="动作"/>
          <el-table-column prop="training_day_no" label="训练日"/>
          <el-table-column prop="group_code" label="分组"/>
          <el-table-column prop="dosage_json" label="剂量" min-width="180"/>
          <el-table-column prop="instruction_text" label="说明"/>
          <el-table-column prop="pain_limit_rule" label="疼痛限制"/>
        </el-table>
        <el-table :data="selected.audit" class="mt-12px">
          <el-table-column prop="occurred_at" label="时间"/>
          <el-table-column label="操作者"><template #default="{row}">{{row.actor_name || row.actor_user_id}}</template></el-table-column>
          <el-table-column prop="action" label="操作"/>
          <el-table-column prop="reason" label="原因"/>
        </el-table>
        <template v-if="canIssue && !isAuthor(selected) && selected.status==='SUBMITTED'">
          <el-input v-model="reason" type="textarea" maxlength="1000" placeholder="退回时必须填写原因" class="mt-12px"/>
          <el-button type="success" :disabled="busy" @click="transition(selected,'issue')">确认并签发本版本</el-button>
          <el-button type="warning" :disabled="busy || !reason.trim()" @click="transition(selected,'return')">退回修改</el-button>
        </template>
      </template>
    </el-dialog>
    <el-dialog v-model="editorOpen" title="编辑处方草稿" width="760px" destroy-on-close>
      <el-form label-width="90px">
        <el-form-item label="开始日期"><el-date-picker v-model="draft.startDate" type="date" value-format="YYYY-MM-DD"/></el-form-item>
        <el-form-item label="结束日期"><el-date-picker v-model="draft.endDate" type="date" value-format="YYYY-MM-DD"/></el-form-item>
        <el-card v-for="(item,i) in draft.items" :key="i" shadow="never" class="mb-8px">
          <el-select v-model="item.exerciseId" filterable placeholder="已审核动作" style="width:100%">
            <el-option v-for="e in exercises" :key="e.id" :value="Number(e.id)" :label="e.name"/>
          </el-select>
          <div class="flex flex-wrap gap-8px mt-8px">
            <span>训练日</span><el-input-number v-model="item.trainingDayNo" :min="1" :max="31"/>
            <el-input v-model="item.groupCode" maxlength="64" style="width:90px" placeholder="分组"/>
            <el-button v-if="draft.items.length>1" type="danger" link @click="draft.items.splice(i,1)">删除动作</el-button>
          </div>
          <el-form-item label="剂量"><el-input v-model="item.dosageJson" placeholder='例如 {"sets":2,"reps":10,"allowedPain":3}'/></el-form-item>
          <el-form-item label="动作说明"><el-input v-model="item.instructionText"/></el-form-item>
          <el-form-item label="疼痛限制"><el-input v-model="item.painLimitRule"/></el-form-item>
        </el-card>
        <el-button :disabled="draft.items.length>=150" @click="draft.items.push(newItem())">添加动作</el-button>
        <el-form-item label="修改原因"><el-input v-model="draft.changeReason" maxlength="1000"/></el-form-item>
      </el-form>
      <template #footer><el-button type="primary" :loading="busy" @click="save">保存草稿</el-button></template>
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import dayjs from 'dayjs'
import { ElMessage, ElMessageBox } from 'element-plus'
import request from '@/config/axios'
import { useUserStore } from '@/store/modules/user'
import { getSimpleUserList } from '@/api/system/user'
const props=defineProps<{patientId:number;episodeId:number}>()
const store=useUserStore()
const allowed=(p:string)=>store.getPermissions.has(p)||store.getPermissions.has('*:*:*')
const canCreate=computed(()=>allowed('rehab:hep:prescription:create'))
const canIssue=computed(()=>allowed('rehab:hep:prescription:issue'))
const canAssign=computed(()=>allowed('rehab:patient:assign')&&store.getRoles.some(r=>['tenant_admin','super_admin'].includes(r)))
const isAuthor=(row:any)=>Number(row.therapist_user_id)===Number(store.getUser.id)
const rows=ref<any[]>([]), grants=ref<any[]>([]), staff=ref<any[]>([]), exercises=ref<any[]>([])
const reviewer=ref<number>(), allEpisodes=ref(false), busy=ref(false), error=ref('')
const selected=ref<any>(), reason=ref(''), detailOpen=ref(false), editorOpen=ref(false)
const editing=ref<any>()
const newItem=()=>({exerciseId:undefined as number|undefined,trainingDayNo:1,groupCode:'A',dosageJson:'{"sets":2,"reps":10,"allowedPain":3}',instructionText:'',painLimitRule:''})
const draft=ref({startDate:dayjs().format('YYYY-MM-DD'),endDate:dayjs().add(6,'day').format('YYYY-MM-DD'),items:[newItem()],changeReason:''})
const labels:Record<string,string>={DRAFT:'草稿 · 待提交',SUBMITTED:'待独立复核',RETURNED:'退回 · 待修改',ISSUED:'已签发'}
function nextHandler(row:any){
  if(row.status==='ISSUED') return '患者家庭训练'
  if(row.status==='RETURNED') return (row.author_name || row.therapist_user_id)+' 修改'
  const reviewers=(row.eligible_reviewers||[]).map((r:any)=>r.reviewer_name||r.reviewer_user_id).join('、')
  if(!reviewers) return '请机构管理员分配合格复核员'
  return row.status==='DRAFT'?'提交给 '+reviewers:reviewers+' 复核'
}
const dateLabel=(d:any)=>d?dayjs(d).format('YYYY-MM-DD'):'未设定'
const scope=()=>({patientId:props.patientId,episodeId:props.episodeId})
async function perform(action:()=>Promise<any>){
  busy.value=true;error.value=''
  try { await action() } catch(e:any) { error.value=e?.message || '操作失败，请核对权限及当前状态' }
  finally { busy.value=false }
}
async function load(){
  await perform(async()=>{
    if(canCreate.value||canIssue.value) rows.value=await request.get({url:'/rehab/hep/prescriptions',params:scope()})
    if(canAssign.value) {
      grants.value=await request.get({url:'/rehab/hep/reviewer-assignments',params:{patientId:props.patientId}})
      staff.value=await getSimpleUserList()
    }
  })
}
async function assign(){
  if(!reviewer.value)return
  await perform(async()=>{await request.post({url:'/rehab/hep/reviewer-assignments',params:{patientId:props.patientId,episodeId:allEpisodes.value?undefined:props.episodeId,reviewerUserId:reviewer.value}});await load()})
}
async function revoke(id:number){
  await ElMessageBox.confirm('撤销后该范围不再允许复核。','撤销授权',{type:'warning'})
  await perform(async()=>{await request.delete({url:'/rehab/hep/reviewer-assignments/'+id,params:{patientId:props.patientId}});await load()})
}
function inspect(row:any){selected.value=row;reason.value='';detailOpen.value=true}
async function edit(row?:any){
  await perform(async()=>{
    exercises.value=await request.get({url:'/rehab/hep/exercises'})
    editing.value=row
    draft.value=row?{startDate:dateLabel(row.start_date),endDate:row.end_date?dateLabel(row.end_date):'',changeReason:'',
      items:row.items.map((i:any)=>({exerciseId:Number(i.exercise_id),trainingDayNo:i.training_day_no,groupCode:i.group_code,dosageJson:i.dosage_json,instructionText:i.instruction_text||'',painLimitRule:i.pain_limit_rule||''}))}:
      {startDate:dayjs().format('YYYY-MM-DD'),endDate:dayjs().add(6,'day').format('YYYY-MM-DD'),items:[newItem()],changeReason:''}
    editorOpen.value=true
  })
}
async function save(){
  await perform(async()=>{
    const data={...scope(),...draft.value,endDate:draft.value.endDate||undefined}
    if(editing.value) await request.put({url:'/rehab/hep/prescriptions/'+editing.value.id,params:{versionId:editing.value.current_version_id},data})
    else await request.post({url:'/rehab/hep/prescriptions',data})
    editorOpen.value=false;await load();ElMessage.success('草稿已保存')
  })
}
async function transition(row:any,action:string){
  if(action==='issue') await ElMessageBox.confirm('确认已经核对本版本患者、疗程、动作及剂量？','独立签发',{type:'warning'})
  await perform(async()=>{
    await request.post({url:'/rehab/hep/prescriptions/'+row.id+'/'+action,params:{versionId:row.current_version_id},data:action==='return'?{reason:reason.value}:undefined})
    detailOpen.value=false;await load();ElMessage.success('操作已保存')
  })
}
async function deliver(row:any){
  // Core and HEP each validate the actor and same patient/episode on import.
  await perform(async()=>{
    const patients=await request.get({url:'/rehab/hep-workspace/therapist/patients'}) as any[]
    const matches=patients.filter(p=>String(p.corePatientId)===String(props.patientId)&&String(p.coreEpisodeId)===String(props.episodeId))
    if(matches.length!==1) throw Error('尚未找到本患者本疗程的家庭训练绑定，请先完成邀请激活')
    await request.post({url:'/rehab/hep-workspace/therapist/import-core',data:{patientId:matches[0].patientId,corePrescriptionId:row.id}})
    ElMessage.success('家庭训练计划已下发')
  })
}
onMounted(load)
</script>
