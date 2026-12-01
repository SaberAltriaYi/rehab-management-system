<template>
  <div class="border p-12px mt-12px">
    <h3>本弯进展风险、矫正疗效与预后</h3>
    <el-alert type="info" :closable="false" title="先核对原始资料。以下为逐弯段人工转录；保存后由服务端计算。缺项可留空，治疗中不生成最终矫正率。" />
    <el-row :gutter="8">
      <el-col :span="12"><el-form-item label="上方本次Cobb的支具状态">
        <el-select :model-value="curve.braceState" @update:model-value="updateCurveField('braceState', $event)"><el-option label="未确认" value="unknown" /><el-option label="无／脱支具" value="out" /><el-option label="支具内" value="in" /></el-select>
      </el-form-item></el-col>
      <el-col :span="12"><el-form-item label="本次脱支具至成像间隔（小时，如适用）"><el-input-number :model-value="curve.outOfBraceHours" @update:model-value="updateCurveField('outOfBraceHours', $event)" :min="0" :precision="1" /></el-form-item></el-col>
    </el-row>
    <el-collapse>
      <el-collapse-item title="PF · 自然进展基线" name="pf">
        <PrognosisMeasurement :data="p.naturalBaseline" @update:data="updateMeasurement('naturalBaseline', $event)" title="未治疗时基线Cobb" natural />
        <PrognosisMeasurement :data="p.baselineRisser" @update:data="updateMeasurement('baselineRisser', $event)" title="基线同日Risser" risser />
        <p>PF=(Cobb−3×Risser)/周岁。仅算术参考；不显示风险分级或恶化概率。</p>
      </el-collapse-item>
      <el-collapse-item title="IBC · 支具即时矫正" name="ibc">
        <el-form-item label="是否使用支具"><el-select v-model="p.braceUse"><el-option label="未确认" value="unknown" /><el-option label="使用" value="yes" /><el-option label="未使用" value="no" /></el-select></el-form-item>
        <template v-if="p.braceUse==='yes'">
          <el-row :gutter="8">
            <el-col :span="12"><el-form-item label="支具编号／名称（区分不同支具）"><el-input v-model="p.braceId" /></el-form-item></el-col>
            <el-col :span="12"><el-form-item label="适配阶段编号／名称"><el-input v-model="p.fittingId" /></el-form-item></el-col>
            <el-col :span="12"><el-form-item label="类型"><el-input v-model="p.braceType" /></el-form-item></el-col>
            <el-col :span="12"><el-form-item label="实际佩戴时间（小时／日）"><el-input-number v-model="p.braceWearHours" :min="0" :max="24" :precision="1" /></el-form-item></el-col>
            <el-col :span="12"><el-form-item label="制作日期"><el-date-picker v-model="p.braceMadeDate" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
            <el-col :span="12"><el-form-item label="适配日期"><el-date-picker v-model="p.braceFitDate" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
          </el-row>
          <el-form-item label="依从性／记录时段及来源"><el-input v-model="p.braceAdherenceNote" type="textarea" /></el-form-item>
          <PrognosisMeasurement :data="p.preBrace" @update:data="updateMeasurement('preBrace', $event)" title="此支具适配前无支具基线" />
          <PrognosisMeasurement :data="p.inBrace" @update:data="updateMeasurement('inBrace', $event)" title="此支具内影像" />
          <el-checkbox v-model="p.braceComparable">已复核同弯段、适配阶段、端椎和测量条件</el-checkbox>
        </template>
      </el-collapse-item>
      <el-collapse-item title="阶段性／最终／随访矫正率" name="fcr">
        <PrognosisMeasurement :data="p.cycleBaseline" @update:data="updateMeasurement('cycleBaseline', $event)" title="完整治疗周期基线（无／脱支具）" />
        <el-row :gutter="8">
          <el-col :span="12"><el-form-item label="治疗开始日期"><el-date-picker v-model="p.cycleStart" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
          <el-col :span="12"><el-form-item label="治疗阶段"><el-select v-model="p.stage">
            <el-option label="未确认" value="unknown" /><el-option label="治疗中" value="ongoing" /><el-option label="治疗结束" value="ended" /><el-option label="停止后随访" value="followup" />
          </el-select></el-form-item></el-col>
          <template v-if="['ended','followup'].includes(p.stage)">
            <el-col :span="12"><el-form-item label="经确认的治疗结束日期"><el-date-picker v-model="p.cycleEnd" type="date" value-format="YYYY-MM-DD" /></el-form-item></el-col>
            <el-col :span="12"><el-checkbox v-model="p.endConfirmed">已核对治疗结束及停支具情况</el-checkbox></el-col>
          </template>
        </el-row>
        <el-form-item label="周期、停支具日期、PSSE及复查条件说明"><el-input v-model="p.cycleNote" type="textarea" /></el-form-item>
        <el-checkbox v-model="p.cycleComparable">已确认上方本次Cobb与疗程基线可比</el-checkbox>
        <template v-if="p.stage==='followup'">
          <PrognosisMeasurement :data="p.terminalMeasurement" @update:data="updateMeasurement('terminalMeasurement', $event)" title="原治疗结束测量（不以随访覆盖）" />
          <el-checkbox v-model="p.terminalComparable">已复核结束测量与基线可比</el-checkbox>
        </template>
      </el-collapse-item>
      <el-collapse-item title="TCP · 目标设置与证据适用性" name="tcp">
        <el-row :gutter="8">
          <el-col :span="8"><el-form-item label="目标比较符"><el-select v-model="p.goal.operator"><el-option label="严格低于" value="lt" /><el-option label="不超过" value="lte" /></el-select></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="目标Cobb（°）"><el-input-number v-model="p.goal.threshold" :min="0" :max="180" :precision="1" /></el-form-item></el-col>
          <el-col :span="8"><el-form-item label="目标业务日期"><el-date-picker v-model="p.goal.date" type="date" value-format="YYYY-MM-DD" class="!w-full" /></el-form-item></el-col>
        </el-row>
        <el-form-item label="治疗情景与评估时间点（目标为脱支具测量）"><el-input v-model="p.goal.treatmentScenario" type="textarea" /></el-form-item>
        <el-alert type="warning" :closable="false" title="当前证据不足，暂无法可靠计算个体达标概率。目标所需矫正率、实际矫正率及进度均不是概率。" />
      </el-collapse-item>
    </el-collapse>
  </div>
</template>
<script setup lang="ts">
import PrognosisMeasurement from './PrognosisMeasurement.vue'
const props=defineProps<{curve:Record<string,any>}>()
const emit=defineEmits<{(e:'update:curve',v:Record<string,any>):void}>()
const p=computed(()=>props.curve.prognosis)
const updateCurveField = (key: string, value: unknown) => {
  emit('update:curve', { ...props.curve, [key]: value })
}
const updateMeasurement = (key: string, value: Record<string, any>) => {
  emit('update:curve', { ...props.curve, prognosis: { ...props.curve.prognosis, [key]: value } })
}
</script>
