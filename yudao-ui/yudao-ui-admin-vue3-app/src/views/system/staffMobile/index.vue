<template>
  <main class="mobile-settings">
    <header>
      <p class="eyebrow">系统设置 / 机构访问管理</p>
      <h1>员工手机访问</h1>
      <p>允许现有员工使用机构可信 Wi-Fi 和原账号访问主系统，不新增业务权限。</p>
    </header>
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
    <el-button v-if="!settings" :loading="busy" @click="load">重新读取设置</el-button>
    <template v-if="settings && draft">
      <section class="setting-card">
        <div class="setting-row">
          <div><h2>机构是否允许</h2><p>当前已保存：{{ settings.policy.enabled ? '允许' : '关闭' }}</p></div>
          <el-switch v-model="draft.enabled" :disabled="busy" aria-label="允许员工手机访问" />
        </div>
        <p>关闭或修改岗位后，已有手机会话在下一次受保护请求时失效，重新开启后需登录。电脑端与患者训练入口不受此开关影响。</p>
        <h3>允许使用的现有岗位</h3>
        <div class="roles"><el-checkbox v-model="draft.therapistAllowed" :disabled="busy">康复治疗师</el-checkbox>
          <el-checkbox v-model="draft.managerAllowed" :disabled="busy">机构管理人</el-checkbox></div>
        <p>仅收窄手机入口；不授予患者、报告、员工管理或其他业务权限。</p>
        <div class="actions">
          <el-button :disabled="busy" @click="load">刷新</el-button>
          <el-button type="primary" :loading="busy" :disabled="!changed || (draft.enabled && !draft.therapistAllowed && !draft.managerAllowed)" @click="save">保存设置</el-button>
        </div>
      </section>
      <section class="setting-card">
        <h2>网络入口</h2>
        <el-tag :type="settings.network.entry ? 'warning' : 'info'">{{ settings.network.entry ? '配置已核对 · 真机待验证' : '未就绪' }}</el-tag>
        <p>{{ settings.network.reason }}</p>
        <p>网络范围：机构可信 Wi-Fi。网络监听、证书和防火墙由本机维护流程独立配置，本页不会更改网络。</p>
        <template v-if="settings.policy.enabled && settings.network.entry">
          <div class="qr"><Qrcode :text="settings.network.entry" :width="180" /></div>
          <el-input :model-value="settings.network.entry" readonly aria-label="员工入口地址" />
          <el-button class="copy" @click="copy">复制链接</el-button>
          <p>请员工连接机构 Wi-Fi 后扫码，核对受信证书，再使用本人原有账号登录。</p>
        </template>
        <p v-else>入口未开放，不生成二维码。</p>
      </section>
    </template>
  </main>
</template>
<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Qrcode } from '@/components/Qrcode'
import { getStaffMobileSettings, updateStaffMobileSettings, type MobilePolicy, type MobileSettings } from '@/api/system/staffMobile'
const settings = ref<MobileSettings>(), draft = ref<MobilePolicy>()
const busy = ref(false), error = ref('')
const changed = computed(() => !!draft.value && !!settings.value && JSON.stringify(draft.value) !== JSON.stringify(settings.value.policy))
function apply(value: MobileSettings) { settings.value = value; draft.value = { ...value.policy } }
async function load() {
  if (busy.value) return
  busy.value = true; error.value = ''
  try { apply(await getStaffMobileSettings()) }
  catch { settings.value = undefined; draft.value = undefined; error.value = '无法读取设置：请从电脑端使用机构登记负责人账号登录，并核对网络。' }
  finally { busy.value = false }
}
async function save() {
  if (busy.value || !draft.value || !changed.value) return
  busy.value = true; error.value = ''
  try { apply(await updateStaffMobileSettings(draft.value)); ElMessage.success('设置已保存') }
  catch { error.value = '保存结果未确认。请刷新核对当前设置后再提交，不要重复点击。' }
  finally { busy.value = false }
}
async function copy() {
  if (!settings.value?.network.entry || !settings.value.policy.enabled) return
  try { await navigator.clipboard.writeText(settings.value.network.entry); ElMessage.success('入口地址已复制') }
  catch { ElMessage.warning('无法访问剪贴板，请手动复制地址') }
}
onMounted(load)
</script>
<style scoped>
.mobile-settings{max-width:850px;margin:0 auto;padding:24px;display:grid;gap:18px}
h1{font-size:26px;margin:6px 0}h2{font-size:18px;margin:0 0 8px}h3{font-size:15px;margin:20px 0 8px}
p{color:var(--el-text-color-secondary);line-height:1.6;margin:8px 0}
.eyebrow{font-size:13px}.setting-card{background:var(--el-bg-color);border:1px solid var(--el-border-color-light);border-radius:12px;padding:22px}
.setting-row,.actions,.roles{display:flex;gap:14px;align-items:center;flex-wrap:wrap}.setting-row{justify-content:space-between}.actions{margin-top:20px}
.qr{margin:18px 0}.copy{margin-top:12px}
@media(max-width:600px){.mobile-settings{padding:12px;gap:12px}.setting-card{padding:16px}.actions>*{min-height:44px}.roles{align-items:flex-start;flex-direction:column;gap:2px}}
</style>
