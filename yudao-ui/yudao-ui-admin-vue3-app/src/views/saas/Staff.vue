<template>
  <section class="staff" v-loading="busy">
    <header><div><small>REHAB SAAS · 机构员工</small><h1>机构人员管理</h1><p>机构管理员发出邀请，受邀人激活或关联本机构原账号。邀请有效期 72 小时。</p></div><el-button @click="refresh">刷新</el-button></header>
    <el-alert title="当前获准自助邀请的岗位：康复治疗师（tenant_rehab_therapist）。临床审核、Owner 及更高权限岗位不可通过此邀请自动授予。邀请链接需通过可信渠道本人交付；当前未配置邮箱验证码。" type="info" :closable="false" />
    <h2>本机构人员</h2>
    <p>可自助变更为机构管理员或康复治疗师。临床签署、独立复核及其他受保护身份需单独审核。改岗或停用会撤销原会话；系统保留至少一名有效管理员。</p>
    <el-alert v-if="staffError" :title="staffError" type="error" :closable="false" />
    <div class="staff-cards">
      <p v-if="!members.length">暂无可读取的机构人员</p>
      <article v-for="row in members" :key="row.id">
        <strong>{{ row.nickname }}</strong><span>{{ row.status === 0 ? '启用' : '停用' }}</span>
        <p>{{ row.username }} · {{ row.roles.map(role => role === 'tenant_admin' ? '机构管理员' : role === 'tenant_rehab_therapist' ? '康复治疗师' : role).join('、') || '未分配' }}</p>
        <el-button v-if="canChangeRole(row)" :disabled="busy" @click="openRole(row)">变更岗位</el-button>
        <el-button v-if="row.status === 0" :disabled="busy" type="danger" plain @click="disable(row)">停用并撤销会话</el-button>
      </article>
    </div>
    <el-table class="staff-table" :data="members" empty-text="暂无可读取的机构人员">
      <el-table-column prop="nickname" label="员工姓名" /><el-table-column prop="username" label="登录账号" />
      <el-table-column label="岗位"><template #default="{ row }">{{ row.roles.join('、') || '未分配' }}</template></el-table-column>
      <el-table-column label="状态"><template #default="{ row }">{{ row.status === 0 ? '启用' : '停用' }}</template></el-table-column>
      <el-table-column label="人员操作" min-width="240"><template #default="{ row }">
        <el-button v-if="canChangeRole(row)" link type="primary" @click="openRole(row)">变更岗位</el-button>
        <el-button v-if="row.status === 0" link type="danger" @click="disable(row)">停用并撤销会话</el-button>
      </template></el-table-column>
    </el-table>
    <el-button v-if="members.length === 100" @click="loadMembers(members[members.length - 1].id)">下一页人员</el-button>
    <el-alert v-if="!desktopChannel" title="手机入口支持现有人员管理；员工邀请请在电脑端办理。" type="info" :closable="false" />
    <template v-else>
    <h2>发出员工邀请</h2>
    <el-form inline @submit.prevent="issue"><el-form-item label="工作岗位"><el-select model-value="therapist" disabled><el-option label="康复治疗师" value="therapist" /></el-select></el-form-item><el-form-item label="受邀员工邮箱"><el-input v-model="email" type="email" maxlength="50" placeholder="name@example.com" /></el-form-item><el-button native-type="submit" type="primary">创建岗位邀请</el-button></el-form>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <el-table :data="rows"><el-table-column prop="recipient_email" label="接收人" /><el-table-column prop="status" label="状态" /><el-table-column prop="expires_at" label="到期时间" /><el-table-column label="操作"><template #default="{ row }"><el-button v-if="row.status === 'pending'" link type="danger" @click="revoke(row.id)">撤销</el-button></template></el-table-column></el-table>
    <el-button v-if="rows.length === 100" @click="load(rows[rows.length - 1].id)">下一页</el-button>
    </template>
    <el-dialog v-model="showRole" title="变更员工岗位" width="min(480px, 92vw)">
      <p>员工：{{ selectedMember?.nickname }}。确认后将撤销其原会话；重新登录后按新岗位访问。涉及当前账号时需要重新登录。</p>
      <el-select v-model="selectedRole" aria-label="新岗位"><el-option label="康复治疗师" value="tenant_rehab_therapist" /><el-option label="机构管理员" value="tenant_admin" /></el-select>
      <template #footer><el-button @click="showRole = false">取消</el-button><el-button type="primary" :loading="busy" @click="saveRole">确认岗位变更</el-button></template>
    </el-dialog>
    <el-dialog v-model="showToken" title="邀请链接 · 仅显示一次" @closed="invitation = ''">
      <el-alert title="该链接包含一次性邀请密钥；仅交给受邀本人，不能放入公开群聊。已有同机构账号者请登录后选择“关联已有账号”。" type="warning" :closable="false" />
      <el-input :model-value="invitation" type="textarea" :rows="3" readonly />
    </el-dialog>
  </section>
</template>
<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import * as api from '@/api/system/saas'
import { getStaffMobileChannel } from '@/api/system/staffMobile'
const desktopChannel = ref(false)
const rows = ref<api.StaffInvitation[]>([]), email = ref(''), busy = ref(false), error = ref(''), invitation = ref(''), showToken = ref(false)
const members = ref<api.StaffMember[]>([]), staffError = ref(''), showRole = ref(false)
const selectedMember = ref<api.StaffMember>(), selectedRole = ref<api.ManagedStaffRole>('tenant_rehab_therapist')
const canChangeRole = (row: api.StaffMember) => row.roles.every(role => ['tenant_admin', 'tenant_rehab_therapist'].includes(role))
async function loadMembers(afterId = 0) {
  staffError.value = ''
  try { members.value = await api.getStaffMembers(afterId) }
  catch { members.value = []; staffError.value = '无法读取本机构人员，请核对管理员身份、机构订阅和网络。' }
}
async function refresh() {
  busy.value = true
  try {
    desktopChannel.value = await getStaffMobileChannel().then(v => v === false).catch(() => false)
    await Promise.allSettled([desktopChannel.value ? load() : Promise.resolve(), loadMembers()])
  }
  finally { busy.value = false }
}
function openRole(row: api.StaffMember) {
  selectedMember.value = row
  selectedRole.value = row.roles.includes('tenant_admin') ? 'tenant_admin' : 'tenant_rehab_therapist'
  showRole.value = true
}
async function saveRole() {
  if (!selectedMember.value || busy.value) return
  busy.value = true
  try {
    await api.changeStaffRole(selectedMember.value.id, selectedRole.value)
    showRole.value = false
    ElMessage.success('岗位已更新，原会话已撤销，请员工重新登录')
    await loadMembers()
  } catch { staffError.value = '岗位变更未确认，请刷新核对；受保护身份或最后有效管理员不能通过此操作移除。' }
  finally { busy.value = false }
}
async function disable(row: api.StaffMember) {
  if (busy.value) return
  try { await ElMessageBox.confirm(`确认停用 ${row.nickname} 并撤销原会话？最后有效管理员会被系统保护。`, '停用员工', { type: 'warning' }) }
  catch { return }
  if (busy.value) return
  busy.value = true
  try { await api.disableStaffMember(row.id); ElMessage.success('员工已停用，原会话已撤销'); await loadMembers() }
  catch { staffError.value = '停用未确认，请刷新核对；机构必须保留至少一名有效管理员。' }
  finally { busy.value = false }
}
async function load(afterId = 0) {
  busy.value = true; error.value = ''
  try { rows.value = await api.getStaffInvitations(afterId) }
  catch { rows.value = []; error.value = '无法读取邀请：请检查本机构管理员权限、订阅状态和网络。' }
  finally { busy.value = false }
}
async function issue() {
  busy.value = true
  try {
    const issued = await api.issueStaffInvitation(email.value)
    // The secret is in the URL fragment: no server request, Referer or API log receives it.
    invitation.value = `${location.origin}/saas/join#tenant=${issued.tenantId}&invite=${issued.token}`
    showToken.value = true
    await load()
  }
  catch { ElMessage.error('邀请创建失败，请确认邮箱格式与治疗师角色配置') }
  finally { busy.value = false }
}
async function revoke(id: number) { try { await ElMessageBox.confirm('撤销后该凭据立即失效，确认？', '撤销邀请'); await api.revokeStaffInvitation(id); await load() } catch { /* cancellation or shared API error */ } }
onMounted(() => refresh())
onUnmounted(() => { invitation.value = '' })
</script>
<style scoped>.staff{padding:28px;background:white;border-radius:14px}header{display:flex;justify-content:space-between;align-items:center}.el-alert,.el-form{margin:20px 0}small{color:#408679}p{color:#667b75}.staff-cards{display:none}
@media(max-width:700px){.staff{padding:12px}.staff-table{display:none}.staff-cards{display:grid;gap:12px}.staff-cards article{border:1px solid var(--el-border-color);border-radius:10px;padding:14px;overflow-wrap:anywhere}.staff-cards span{float:right;color:#667b75}.staff-cards .el-button{margin:4px 6px 4px 0;min-height:44px}header{align-items:flex-start;gap:10px}}
</style>
