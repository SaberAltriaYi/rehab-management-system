<template>
  <Dialog v-model="dialogVisible" :title="dialogTitle" width="900px" :before-close="beforeClose">
    <el-form
      ref="formRef"
      v-loading="formLoading"
      :disabled="formLoading"
      :model="formData"
      :rules="formRules"
      label-width="110px"
    >
      <el-row :gutter="12">
        <el-col :span="12">
          <el-form-item label="姓名" prop="name">
            <el-input v-model="formData.name" placeholder="请输入姓名" />
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="手机号" prop="phone">
            <el-input v-model="formData.phone" placeholder="请输入手机号" maxlength="20" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="12">
        <el-col :span="12">
          <el-form-item label="性别" prop="gender">
            <el-select v-model="formData.gender" placeholder="请选择性别" class="!w-full">
              <el-option
                v-for="dict in getIntDictOptions(DICT_TYPE.SYSTEM_USER_SEX)"
                :key="dict.value"
                :label="dict.label"
                :value="dict.value"
              />
            </el-select>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="年龄" prop="age">
            <el-input-number v-model="formData.age" :min="0" :max="120" class="!w-full" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="12">
        <el-col :span="12">
          <el-form-item label="当前阶段" prop="currentStage">
            <el-select v-model="formData.currentStage" placeholder="请选择阶段" class="!w-full" clearable>
              <el-option v-for="stage in stageOptions" :key="stage" :label="stage" :value="stage" />
            </el-select>
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="来源渠道" prop="sourceChannel">
            <el-select v-model="formData.sourceChannel" placeholder="请选择来源" class="!w-full" clearable>
              <el-option label="门诊" value="门诊" />
              <el-option label="转介绍" value="转介绍" />
              <el-option label="线上" value="线上" />
              <el-option label="其他" value="其他" />
            </el-select>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="12">
        <el-col :span="24">
          <el-form-item label="主诉" prop="chiefComplaint">
            <el-input v-model="formData.chiefComplaint" type="textarea" :rows="2" placeholder="请输入主诉" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="12">
        <el-col :span="12">
          <el-form-item label="疼痛部位" prop="painArea">
            <el-input v-model="formData.painArea" placeholder="请输入疼痛部位" />
          </el-form-item>
        </el-col>
        <el-col :span="12">
          <el-form-item label="疼痛评分" prop="painScore">
            <el-input-number v-model="formData.painScore" :min="0" :max="10" :step="0.5" class="!w-full" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-row v-if="formType === 'create'" :gutter="12">
        <el-col :span="12">
          <el-form-item label="初始化 Episode">
            <el-switch v-model="formData.initEpisode" :disabled="formData.selfResponsible" />
          </el-form-item>
        </el-col>
        <el-col :span="12" v-if="formData.initEpisode">
          <el-form-item label="Episode 类型">
            <el-select v-model="formData.episodeType" class="!w-full">
              <el-option label="initial" value="initial" />
              <el-option label="followup" value="followup" />
              <el-option label="maintenance" value="maintenance" />
              <el-option label="return_to_sport" value="return_to_sport" />
            </el-select>
          </el-form-item>
        </el-col>
      </el-row>
      <el-row v-if="formType === 'create' && formData.initEpisode" :gutter="12">
        <el-col :span="24">
          <el-form-item label="Episode 目标">
            <el-input v-model="formData.episodePrimaryGoal" placeholder="请输入本阶段主要目标" />
          </el-form-item>
        </el-col>
      </el-row>
      <el-row :gutter="12">
        <el-col :span="24">
          <el-form-item label="备注" prop="remark">
            <el-input v-model="formData.remark" type="textarea" :rows="2" placeholder="请输入备注" />
          </el-form-item>
        </el-col>
      </el-row>
    </el-form>
    <template #footer>
      <div v-if="formType === 'create' && canSelfResponsible" class="mb-12px text-left">
        <el-checkbox v-model="formData.selfResponsible" :disabled="formLoading" @change="ensureInitialEpisode">由我负责</el-checkbox>
        <div class="text-12px text-gray-500">保存后可直接为这位患者开始评估。</div>
      </div>
      <el-button type="primary" :loading="formLoading" @click="submitForm(false)">保存</el-button>
      <el-button v-if="formType === 'create'" v-hasPermi="['rehab:patient:detail']" :disabled="formLoading" @click="submitForm(true)">保存并查看档案</el-button>
      <el-button :disabled="formLoading" @click="dialogVisible = false">取 消</el-button>
    </template>
  </Dialog>
</template>

<script lang="ts" setup>
import { DICT_TYPE, getIntDictOptions } from '@/utils/dict'
import {
  createRehabPatient,
  getRehabPatient,
  RehabPatientCreateReqVO,
  updateRehabPatient
} from '@/api/rehab/patient'
import { FormRules } from 'element-plus'
import { useUserStore } from '@/store/modules/user'
import { generateUUID } from '@/utils'

defineOptions({ name: 'RehabPatientForm' })

const message = useMessage()
const { t } = useI18n()
const userStore = useUserStore()
const canSelfResponsible = computed(() =>
  userStore.getPermissions.has('rehab:patient:create') &&
  userStore.getRoles.some(role => ['rehab_therapist', 'tenant_rehab_therapist'].includes(role))
)

const stageOptions = [
  '初诊建档',
  '待评估',
  '评估中',
  '执行中',
  '复评中',
  '已结案',
  '已暂停',
  '已转诊'
]

const dialogVisible = ref(false)
const dialogTitle = ref('')
const formType = ref<'create' | 'update'>('create')
const formLoading = ref(false)
const beforeClose = (done: () => void) => {
  if (!formLoading.value) done()
}
const formRef = ref()
const formData = ref<RehabPatientCreateReqVO & { id?: number }>({
  name: '',
  phone: '',
  gender: undefined,
  age: undefined,
  chiefComplaint: '',
  painArea: '',
  painScore: undefined,
  sourceChannel: '',
  currentStage: '初诊建档',
  initEpisode: true,
  episodeType: 'initial',
  episodePrimaryGoal: '',
  remark: ''
})

const formRules = reactive<FormRules>({
  name: [{ required: true, message: '姓名不能为空', trigger: 'blur' }],
  phone: [
    {
      pattern: /^1[3-9]\d{9}$/,
      message: '请输入正确的手机号',
      trigger: 'blur'
    }
  ]
})

const ensureInitialEpisode = () => {
  if (formData.value.selfResponsible) formData.value.initEpisode = true
}

const resetForm = () => {
  formData.value = {
    name: '',
    phone: '',
    gender: undefined,
    age: undefined,
    chiefComplaint: '',
    painArea: '',
    painScore: undefined,
    sourceChannel: '',
    currentStage: '初诊建档',
    initEpisode: true,
    episodeType: 'initial',
    episodePrimaryGoal: '',
    remark: ''
  }
  formRef.value?.resetFields()
}

const open = async (type: 'create' | 'update', id?: number) => {
  if (formLoading.value) return
  dialogVisible.value = true
  formType.value = type
  dialogTitle.value = type === 'create' ? '新建患者' : '编辑患者'
  resetForm()
  if (type === 'create') {
    formData.value.selfResponsible = false
    formData.value.createRequestId = generateUUID()
  }
  if (type === 'update' && id) {
    formLoading.value = true
    try {
      const data = await getRehabPatient(id)
      formData.value = {
        ...formData.value,
        ...(data.patient || {}),
        id
      }
      formData.value.initEpisode = false
    } finally {
      formLoading.value = false
    }
  }
}

defineExpose({ open })

const emit = defineEmits<{ success: [patientId?: number, patientNo?: string, selfResponsible?: boolean] }>()

const submitForm = async (openAfterCreate = false) => {
  if (!formRef.value || formLoading.value) return
  formLoading.value = true
  try {
    const valid = await formRef.value.validate()
    if (!valid) return
    let nextPatientId: number | undefined
    let patientNo: string | undefined
    let selfResponsible: boolean | undefined
    if (formType.value === 'create') {
      if (formData.value.selfResponsible && !canSelfResponsible.value) {
        message.warning('当前账号已不具备本人接诊资格，请刷新后重试')
        return
      }
      const result = await createRehabPatient(formData.value)
      patientNo = result?.patientNo
      selfResponsible = formData.value.selfResponsible
      message.success(t('common.createSuccess'))
      if (result?.suspectedDuplicate) {
        message.warning('检测到疑似重复建档，请在详情页复核')
      }
      const id = Number(result?.id)
      if (openAfterCreate && Number.isSafeInteger(id) && id > 0) nextPatientId = id
    } else {
      await updateRehabPatient(formData.value as any)
      message.success(t('common.updateSuccess'))
    }
    dialogVisible.value = false
    emit('success', nextPatientId, patientNo, selfResponsible)
  } finally {
    formLoading.value = false
  }
}
</script>
