<template>
  <div
    :class="prefixCls"
    class="relative h-[100%] lt-md:px-10px lt-sm:px-10px lt-xl:px-10px lt-xl:px-10px"
  >
    <div class="relative mx-auto h-full flex">
      <div
        :class="`${prefixCls}__left flex-1 bg-gray-500 bg-opacity-20 relative p-30px lt-xl:hidden overflow-x-hidden overflow-y-auto`"
      >
        <!-- 左上角的 logo + 系统标题 -->
        <div class="relative flex items-center text-white">
          <img alt="" class="mr-10px h-48px w-48px" src="@/assets/imgs/logo.png" />
          <span class="text-20px font-bold">
            {{ underlineToHump(appStore.getTitle) }}
            <small class="ml-6px text-12px font-normal">{{ softwareVersion }}</small>
          </span>
        </div>
        <!-- 左边的背景图 + 欢迎语 -->
        <div class="h-[calc(100%-60px)] flex items-center justify-center">
          <TransitionGroup
            appear
            enter-active-class="animate__animated animate__bounceInLeft"
            tag="div"
          >
            <img key="1" alt="" class="w-350px" src="@/assets/svgs/login-box-bg.svg" />
            <div key="2" class="text-3xl text-white">{{ t('login.welcome') }}</div>
            <div key="3" class="mt-5 text-14px font-normal text-white">
              {{ t('login.message') }}
            </div>
          </TransitionGroup>
        </div>
      </div>
      <div
        class="relative flex-1 p-30px dark:bg-[var(--login-bg-color)] lt-sm:p-10px overflow-x-hidden overflow-y-auto"
      >
        <!-- 右上角的主题、语言选择 -->
        <div
          class="flex items-center justify-between at-2xl:justify-end at-xl:justify-end"
          style="color: var(--el-text-color-primary);"
        >
          <div class="flex items-center at-2xl:hidden at-xl:hidden">
            <img alt="" class="mr-10px h-48px w-48px" src="@/assets/imgs/logo.png" />
            <span class="text-20px font-bold">
              {{ underlineToHump(appStore.getTitle) }}
              <small class="ml-6px text-12px font-normal">{{ softwareVersion }}</small>
            </span>
          </div>
          <div class="flex items-center justify-end space-x-10px h-48px">
            <ThemeSwitch />
            <LocaleDropdown />
          </div>
        </div>
        <!-- 右边的登录界面 -->
        <Transition appear enter-active-class="animate__animated animate__bounceInRight">
          <div
            class="m-auto h-[calc(100%-60px)] w-[100%] flex items-center at-2xl:max-w-500px at-lg:max-w-500px at-md:max-w-500px at-xl:max-w-500px"
          >
            <div class="auth-panel m-auto h-auto w-full p-20px lt-xl:(rounded-3xl light:bg-white)">
              <h1 class="staff-login-title">机构员工登录</h1>
              <LoginForm class="login-card" :default-redirect="defaultRedirect" />
              <p class="entry-hint">
                {{ defaultRedirect.startsWith('/rehab/assessment')
                  ? '登录后返回原运动评估页面。未授权账号不能查看评估资料。'
                  : '管理员和受邀员工使用同一机构账号登录，按岗位访问已授权功能。' }}
              </p>
              <div class="entry-links">
                <a class="register-entry" :href="ownerRegistrationUrl">注册开通（机构／工作室或个人执业）</a>
                <router-link class="register-entry" to="/saas/join">加入已有机构</router-link>
                <a class="register-entry" :href="patientHomeUrl" target="_blank" rel="noopener noreferrer">
                  {{ patientHomeLocalOnly ? '患者家庭训练入口（本机测试）' : '患者家庭训练入口' }}
                </a>
              </div>
            </div>
          </div>
        </Transition>
      </div>
    </div>
  </div>
</template>
<script lang="ts" setup>
import { computed, onMounted } from 'vue'
import { underlineToHump } from '@/utils'

import { useDesign } from '@/hooks/web/useDesign'
import { useAppStore } from '@/store/modules/app'
import { ThemeSwitch } from '@/layout/components/ThemeSwitch'
import { LocaleDropdown } from '@/layout/components/LocaleDropdown'

import { LoginForm } from './components'
import { resolveStaffPostLoginPath } from '@/utils/staffLoginEntry'

defineOptions({ name: 'Login' })

const { t } = useI18n()
const appStore = useAppStore()
const { getPrefixCls } = useDesign()
const softwareVersion = import.meta.env.VITE_APP_VERSION || 'V1.0'
const prefixCls = getPrefixCls('login')
const { currentRoute } = useRouter()
const defaultRedirect = computed(() => resolveStaffPostLoginPath(currentRoute.value.query))
const ownerRegistrationUrl = new URL('/owner/register',
  import.meta.env.VITE_OWNER_CONTROL_URL || 'https://127.0.0.1:9444/owner/console').toString()
// Localhost HEP is for the Mac1 test browser, not a QR-code destination for physical phones.
const patientHomeUrl = import.meta.env.VITE_HEP_PATIENT_ENTRY_URL || 'http://127.0.0.1:5191/'
const patientHomeLocalOnly = computed(() => {
  try {
    const url = new URL(patientHomeUrl)
    return url.protocol !== 'https:'
  } catch {
    return true
  }
})
onMounted(() => {
  // Legacy /saas/register and /login?mode=register remain navigable.
  if (currentRoute.value.query.mode === 'register') window.location.assign(ownerRegistrationUrl)
})
</script>

<style lang="scss" scoped>
$prefix-cls: #{$namespace}-login;

.#{$prefix-cls} {
  overflow: auto;

  &__left {
    &::before {
      position: absolute;
      top: 0;
      left: 0;
      z-index: -1;
      width: 100%;
      height: 100%;
      background-image: url('@/assets/svgs/login-bg.svg');
      background-position: center;
      background-repeat: no-repeat;
      content: '';
    }
  }
}

.auth-panel {
  max-width: 520px;
  border-radius: 24px;
  background: color-mix(in srgb, var(--el-bg-color) 94%, transparent);
  box-shadow: 0 20px 60px rgb(26 65 59 / 10%);
}

.login-card { padding: 0 !important; }
.entry-links { display: flex; flex-direction: column; align-items: center; gap: 10px; margin-top: 16px; }
.register-entry { font-size: 14px; color: var(--el-color-primary); text-decoration: underline; }
.staff-login-title { font-size: 20px; font-weight: 650; text-align: center; color: var(--el-text-color-primary); margin: 4px 0 14px; }
.entry-hint { margin: 14px 0 0; color: var(--el-text-color-secondary); font-size: 13px; text-align: center; }
</style>

<style lang="scss">
.dark .login-form {
  .el-divider__text {
    background-color: var(--login-bg-color);
  }

  .el-card {
    background-color: var(--login-bg-color);
  }
}
</style>
