<template>
  <div class="border p-12px mb-8px">
    <b>{{ title }}</b>
    <el-row :gutter="8">
      <el-col :xs="24" :md="8"><el-form-item label="资料状态">
        <el-select :model-value="data.state" @update:model-value="updateField('state', $event)">
          <el-option v-for="[code,label] in measurementStates" :key="code" :label="label" :value="code" />
        </el-select>
      </el-form-item></el-col>
      <el-col :xs="24" :md="8"><el-form-item :label="risser ? 'Risser（级）' : 'Cobb（°）'">
        <el-input-number :model-value="data.value" @update:model-value="updateField('value', $event)" :disabled="data.state!=='measured'" :min="0" :max="risser?5:180" :precision="risser?0:1" />
      </el-form-item></el-col>
      <el-col :xs="24" :md="8"><el-form-item label="实际测量日期">
        <el-date-picker :model-value="data.date" @update:model-value="updateField('date', $event)" type="date" value-format="YYYY-MM-DD" class="!w-full" />
      </el-form-item></el-col>
      <el-col :span="12"><el-form-item label="测量方法、体位与条件"><el-input :model-value="data.method" @update:model-value="updateField('method', $event)" /></el-form-item></el-col>
      <el-col :span="12"><el-form-item label="原始影像／记录来源（人工核对转录）"><el-input :model-value="data.source" @update:model-value="updateField('source', $event)" /></el-form-item></el-col>
      <el-col v-if="risser" :span="24"><el-form-item label="Risser分级体系">
        <el-select :model-value="data.system" @update:model-value="updateField('system', $event)">
          <el-option label="未知／待核实" value="unknown" /><el-option label="美国体系 US" value="US" />
          <el-option label="法国体系 French" value="French" /><el-option label="其他" value="other" />
        </el-select>
      </el-form-item></el-col>
      <template v-else>
        <el-col :xs="24" :md="8"><el-form-item label="支具条件">
          <el-select :model-value="data.braceState" @update:model-value="updateField('braceState', $event)"><el-option label="未确认" value="unknown" /><el-option label="无／脱支具" value="out" /><el-option label="支具内" value="in" /></el-select>
        </el-form-item></el-col>
        <el-col :xs="12" :md="8"><el-form-item label="上端椎"><el-input :model-value="data.upper" @update:model-value="updateField('upper', $event)" /></el-form-item></el-col>
        <el-col :xs="12" :md="8"><el-form-item label="下端椎"><el-input :model-value="data.lower" @update:model-value="updateField('lower', $event)" /></el-form-item></el-col>
        <el-col v-if="data.braceState==='out'" :span="24"><el-form-item label="脱支具至成像间隔（小时，如适用）"><el-input-number :model-value="data.outOfBraceHours" @update:model-value="updateField('outOfBraceHours', $event)" :min="0" :precision="1" /></el-form-item></el-col>
        <el-col :span="24"><el-checkbox :model-value="data.sameCurveConfirmed" @update:model-value="updateField('sameCurveConfirmed', $event)">已核对为此患者同一弯段的原始测量</el-checkbox></el-col>
        <el-col v-if="natural" :span="24"><el-checkbox :model-value="data.untreatedConfirmed" @update:model-value="updateField('untreatedConfirmed', $event)">确认是未治疗时的自然进展评估基线</el-checkbox></el-col>
      </template>
    </el-row>
  </div>
</template>
<script setup lang="ts">
import { measurementStates } from '../../config/scoliosisConfig'
const props = defineProps<{data: Record<string, any>; title: string; risser?: boolean; natural?: boolean}>()
const emit = defineEmits<{(e: 'update:data', value: Record<string, any>): void}>()
const updateField = (key: string, value: unknown) => {
  const next = { ...props.data, [key]: value }
  if (key === 'state' && value !== 'measured') next.value = null
  emit('update:data', next)
}
</script>
