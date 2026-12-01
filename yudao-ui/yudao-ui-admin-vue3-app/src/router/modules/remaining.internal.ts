import { Layout } from '@/utils/routerHelper'

const { t } = useI18n()

/**
 * 工作室内部生产版的固定路由。
 *
 * 数据库菜单仍由 routerHelper 动态加载；这里只保留登录、错误页、个人资料、
 * 康复业务与当前启用的 CRM/Infra 详情页。这样 AI、BPM、商城、支付和 IoT
 * 等已停用模块不会因为上游固定路由而被编译进发布产物。
 */
const ownerPortalRoutes: AppRouteRecordRaw[] = import.meta.env.VITE_PORTAL_MODE === 'owner' ? [
  { path: '/owner/login', name: 'OwnerLogin', component: () => import('@/views/owner/Login.vue'), meta: { hidden: true, noTagsView: true, title: '拥有者登录' } },
  { path: '/owner', name: 'OwnerConsole', component: () => import('@/views/owner/Console.vue'), meta: { hidden: true, noTagsView: true, title: '拥有者控制台' } }
] : []

const remainingRouter: AppRouteRecordRaw[] = [
  ...ownerPortalRoutes,
  { path: '/saas/register', name: 'SaasRegister', redirect: '/login?mode=register', meta: { hidden: true, noTagsView: true, title: '机构入驻' } },
  ...(import.meta.env.VITE_SAAS_ENABLE === 'true' ? [
    { path: '/saas/join', name: 'SaasJoin', component: () => import('@/views/saas/Join.vue'), meta: { hidden: true, noTagsView: true, title: '接受团队邀请' } },
    { path: '/saas/staff', name: 'SaasStaff', component: Layout, meta: { hidden: true }, children: [
      { path: '', name: 'SaasStaffInvitations', component: () => import('@/views/saas/Staff.vue'), meta: { title: '人员与权限', noCache: true } }
    ] },
    { path: '/system/staff-mobile', name: 'StaffMobileSettings', component: Layout, meta: { hidden: true }, children: [
      { path: '', name: 'StaffMobileSettingsPage', component: () => import('@/views/system/staffMobile/index.vue'), meta: { title: '员工手机访问', noCache: true } }
    ] },
    { path: '/saas/platform', name: 'SaasPlatform', component: Layout, meta: { hidden: true }, children: [
      { path: '', name: 'SaasPlatformConsole', component: () => import('@/views/saas/Platform.vue'), meta: { title: '平台管理', noCache: true } }
    ] }
  ] : []),
  {
    path: '/redirect',
    component: Layout,
    name: 'Redirect',
    children: [
      {
        path: '/redirect/:path(.*)',
        name: 'Redirect',
        component: () => import('@/views/Redirect/Redirect.vue'),
        meta: {}
      }
    ],
    meta: { hidden: true, noTagsView: true }
  },
  {
    path: '/',
    component: Layout,
    redirect: '/index',
    name: 'Home',
    meta: {},
    children: [
      {
        path: 'index',
        component: () => import('@/views/Home/Index.vue'),
        name: 'Index',
        meta: {
          title: t('router.home'),
          icon: 'ep:home-filled',
          noCache: false,
          affix: true
        }
      }
    ]
  },
  {
    path: '/user',
    component: Layout,
    name: 'UserInfo',
    meta: { hidden: true },
    children: [
      {
        path: 'profile',
        component: () => import('@/views/Profile/Index.vue'),
        name: 'Profile',
        meta: {
          canTo: true,
          hidden: true,
          noTagsView: false,
          icon: 'ep:user',
          title: t('common.profile')
        }
      },
      {
        path: 'notify-message',
        component: () => import('@/views/system/notify/my/index.vue'),
        name: 'MyNotifyMessage',
        meta: {
          canTo: true,
          hidden: true,
          noTagsView: false,
          icon: 'ep:message',
          title: '我的站内信'
        }
      }
    ]
  },
  {
    path: '/dict',
    component: Layout,
    name: 'dict',
    meta: { hidden: true },
    children: [
      {
        path: 'type/data/:dictType',
        component: () => import('@/views/system/dict/data/index.vue'),
        name: 'SystemDictData',
        meta: {
          title: '字典数据',
          noCache: true,
          hidden: true,
          canTo: true,
          icon: '',
          activeMenu: '/system/dict'
        }
      }
    ]
  },
  {
    path: '/studio',
    component: Layout,
    name: 'StudioLicenseLayout',
    meta: { hidden: true },
    children: [
      {
        path: 'license',
        component: () => import('@/views/system/studioLicense/index.vue'),
        name: 'StudioLicenseAndStaff',
        meta: {
          title: '工作室员工与许可证',
          icon: 'ep:office-building',
          noCache: true,
          canTo: true,
          hidden: true
        }
      }
    ]
  },
  {
    path: '/rehab',
    component: Layout,
    name: 'rehab',
    meta: { hidden: true },
    children: [
      {
        path: 'hep/console',
        component: () => import('@/views/rehab/hep-console/index.vue'),
        name: 'RehabHepIntegrationConsole',
        meta: {
          title: '家庭康复 HEP 联动',
          hidden: true,
          canTo: true,
          noCache: true,
          activeMenu: '/rehab/hep'
        }
      },
      {
        path: 'patient/detail/:id',
        component: () => import('@/views/rehab/patient/detail/index.vue'),
        name: 'RehabPatientDetail',
        meta: {
          title: '患者详情',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/patient'
        }
      },
      {
        path: 'motion/detail/:id',
        component: () => import('@/views/rehab/motion/detail/index.vue'),
        name: 'RehabMotionDetail',
        meta: {
          title: '动作评估详情',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/motion'
        }
      },
      {
        path: 'assessment/create',
        component: () => import('@/views/rehab/assessment/create/index.vue'),
        name: 'RehabAssessmentCreate',
        meta: {
          title: '新建评估',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/assessment'
        }
      },
      {
        path: 'assessment/edit/:id',
        component: () => import('@/views/rehab/assessment/create/index.vue'),
        name: 'RehabAssessmentEdit',
        meta: {
          title: '编辑评估',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/assessment'
        }
      },
      {
        path: 'assessment/detail/:id',
        component: () => import('@/views/rehab/assessment/detail/index.vue'),
        name: 'RehabAssessmentDetail',
        meta: {
          title: '评估详情',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/assessment'
        }
      },
      {
        path: 'plan/create',
        component: () => import('@/views/rehab/plan/create/index.vue'),
        name: 'RehabPlanCreate',
        meta: {
          title: '新建计划',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/plan'
        }
      },
      {
        path: 'plan/edit/:id',
        component: () => import('@/views/rehab/plan/edit/index.vue'),
        name: 'RehabPlanEdit',
        meta: {
          title: '编辑计划',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/plan'
        }
      },
      {
        path: 'plan/detail/:id',
        component: () => import('@/views/rehab/plan/detail/index.vue'),
        name: 'RehabPlanDetail',
        meta: {
          title: '计划详情',
          noCache: true,
          hidden: true,
          canTo: true,
          activeMenu: '/rehab/plan'
        }
      }
    ]
  },
  {
    path: '/codegen',
    component: Layout,
    name: 'CodegenEdit',
    meta: { hidden: true },
    children: [
      {
        path: 'edit',
        component: () => import('@/views/infra/codegen/EditTable.vue'),
        name: 'InfraCodegenEditTable',
        meta: {
          noCache: true,
          hidden: true,
          canTo: true,
          icon: 'ep:edit',
          title: '修改生成配置',
          activeMenu: 'infra/codegen/index'
        }
      }
    ]
  },
  {
    path: '/job',
    component: Layout,
    name: 'JobL',
    meta: { hidden: true },
    children: [
      {
        path: 'job-log',
        component: () => import('@/views/infra/job/logger/index.vue'),
        name: 'InfraJobLog',
        meta: {
          noCache: true,
          hidden: true,
          canTo: true,
          icon: 'ep:edit',
          title: '调度日志',
          activeMenu: 'infra/job/index'
        }
      }
    ]
  },
  {
    path: '/login',
    component: () => import('@/views/Login/Login.vue'),
    name: 'Login',
    meta: {
      hidden: true,
      title: t('router.login'),
      noTagsView: true
    }
  },
  {
    path: '/403',
    component: () => import('@/views/Error/403.vue'),
    name: 'NoAccess',
    meta: { hidden: true, title: '403', noTagsView: true }
  },
  {
    path: '/404',
    component: () => import('@/views/Error/404.vue'),
    name: 'NoFound',
    meta: { hidden: true, title: '404', noTagsView: true }
  },
  {
    path: '/500',
    component: () => import('@/views/Error/500.vue'),
    name: 'Error',
    meta: { hidden: true, title: '500', noTagsView: true }
  },
  {
    path: '/crm',
    component: Layout,
    name: 'CrmCenter',
    meta: { hidden: true },
    children: [
      {
        path: 'clue/detail/:id',
        name: 'CrmClueDetail',
        meta: {
          title: '线索详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/clue'
        },
        component: () => import('@/views/crm/clue/detail/index.vue')
      },
      {
        path: 'customer/detail/:id',
        name: 'CrmCustomerDetail',
        meta: {
          title: '客户详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/customer'
        },
        component: () => import('@/views/crm/customer/detail/index.vue')
      },
      {
        path: 'business/detail/:id',
        name: 'CrmBusinessDetail',
        meta: {
          title: '商机详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/business'
        },
        component: () => import('@/views/crm/business/detail/index.vue')
      },
      {
        path: 'contract/detail/:id',
        name: 'CrmContractDetail',
        meta: {
          title: '合同详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/contract'
        },
        component: () => import('@/views/crm/contract/detail/index.vue')
      },
      {
        path: 'receivable-plan/detail/:id',
        name: 'CrmReceivablePlanDetail',
        meta: {
          title: '回款计划详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/receivable-plan'
        },
        component: () => import('@/views/crm/receivable/plan/detail/index.vue')
      },
      {
        path: 'receivable/detail/:id',
        name: 'CrmReceivableDetail',
        meta: {
          title: '回款详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/receivable'
        },
        component: () => import('@/views/crm/receivable/detail/index.vue')
      },
      {
        path: 'contact/detail/:id',
        name: 'CrmContactDetail',
        meta: {
          title: '联系人详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/contact'
        },
        component: () => import('@/views/crm/contact/detail/index.vue')
      },
      {
        path: 'product/detail/:id',
        name: 'CrmProductDetail',
        meta: {
          title: '产品详情',
          noCache: true,
          hidden: true,
          activeMenu: '/crm/product'
        },
        component: () => import('@/views/crm/product/detail/index.vue')
      }
    ]
  },
  {
    path: '/:pathMatch(.*)*',
    component: () => import('@/views/Error/404.vue'),
    name: '',
    meta: {
      title: '404',
      hidden: true,
      breadcrumb: false
    }
  }
]

export default remainingRouter
