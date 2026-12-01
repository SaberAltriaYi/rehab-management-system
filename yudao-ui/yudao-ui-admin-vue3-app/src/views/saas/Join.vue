<template>
  <main class="join"><div class="card"><small>REHAB SAAS · 员工邀请</small><h1>加入康复团队</h1><p>邀请仅由机构管理员发放，请核对邀请来源后继续。已登录本机构员工可直接关联已有账号。</p>
    <el-alert v-if="done" title="邀请已接受。新员工请使用刚创建的账号登录；已有员工请继续使用原账号。" type="success" :closable="false" />
    <el-form v-else label-position="top" @submit.prevent="submit">
      <el-form-item label="机构编号"><el-input-number v-model="tenant" :min="1" :precision="0" /></el-form-item>
      <el-form-item label="一次性邀请凭据"><el-input v-model="form.token" type="password" autocomplete="off" maxlength="43" show-password /></el-form-item>
      <el-form-item label="登录账号（4–30 位字母或数字）"><el-input v-model="form.username" autocomplete="username" maxlength="30" /></el-form-item>
      <el-form-item label="姓名"><el-input v-model="form.nickname" maxlength="30" /></el-form-item>
      <el-form-item label="密码（12–16 位）"><el-input v-model="form.password" type="password" autocomplete="new-password" maxlength="16" show-password /></el-form-item>
      <el-alert v-if="error" :title="error" type="error" :closable="false" />
      <el-button native-type="submit" type="primary" :loading="busy">首次加入：激活新账号</el-button>
      <el-button v-if="loggedInSameTenant" type="success" plain :loading="busy" @click="linkExisting">
        已有账号：关联当前登录员工
      </el-button>
      <p class="hint">关联只适用于已登录的同机构账号，服务端会再次核对受邀邮箱。邀请密钥不能用于接管其他账号；普通员工不能通过此流程取得临床审核或平台管理权限。</p>
    </el-form><router-link to="/login">前往登录</router-link>
  </div></main>
</template>
<script setup lang="ts">
import { computed, reactive, ref, onMounted, onUnmounted } from 'vue'
import { acceptStaffInvitation, acceptExistingStaffInvitation } from '@/api/system/saas'
import { getAccessToken, getTenantId } from '@/utils/auth'
const tenant = ref(0), busy = ref(false), done = ref(false), error = ref('')
const form = reactive({ token: '', username: '', nickname: '', password: '' })
const loggedInSameTenant = computed(() => Boolean(getAccessToken()) &&
  Number(getTenantId()) === Number(tenant.value) && Number(tenant.value) > 0)
onMounted(() => {
  const hash = new URLSearchParams(window.location.hash.slice(1))
  const candidateTenant = hash.get('tenant')
  const candidateToken = hash.get('invite')
  if (candidateTenant && /^\d{1,18}$/.test(candidateTenant)) tenant.value = Number(candidateTenant)
  if (candidateToken && /^[A-Za-z0-9_-]{43}$/.test(candidateToken)) form.token = candidateToken
  // One-use invitation secret must not remain in browser history or URL copies.
  if (candidateToken) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
})
async function submit() {
  error.value = ''
  if (!Number.isSafeInteger(tenant.value) || tenant.value < 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(form.token) || !/^[a-zA-Z0-9]{4,30}$/.test(form.username) ||
      form.password.length < 12 || form.password.length > 16 || !form.nickname.trim()) {
    error.value = '请检查机构、邀请凭据、账号、姓名和密码长度'; return
  }
  busy.value = true
  try { await acceptStaffInvitation(tenant.value, { ...form }); done.value = true; form.token = '' }
  catch { error.value = '无法接受邀请：请核实机构编号、凭据有效期、账号是否占用及机构配额；如结果不确定，请先尝试登录。' }
  finally { form.password = ''; busy.value = false }
}
async function linkExisting() {
  error.value = ''
  if (!loggedInSameTenant.value || !/^[A-Za-z0-9_-]{43}$/.test(form.token)) {
    error.value = '请先使用收到邀请的本机构账号登录，再打开邀请链接'; return
  }
  busy.value = true
  try { await acceptExistingStaffInvitation(form.token); done.value = true; form.token = '' }
  catch { error.value = '无法关联：请核对受邀邮箱是否与当前账号一致，以及邀请是否过期或已撤销。' }
  finally { busy.value = false }
}
onUnmounted(() => { form.token = ''; form.password = '' })
</script>
<style scoped>.join{min-height:100vh;background:#eef4f1;display:grid;place-items:center;padding:24px}.card{width:min(440px,100%);background:#fff;padding:32px;border-radius:18px}small{color:#408679}p{color:#72857e}.el-button,.el-alert{margin:14px 0}a{display:block;margin-top:20px;color:#287767}</style>
