<script setup lang="ts">
const steps = [
  { label: 'brief', text: '把这次要做什么、不做什么写成一页' },
  { label: 'approve', text: '确认范围后才开始改代码' },
  { label: 'build', text: '按验收标准做可验证的小步' },
  { label: 'check', text: '运行验证，把结果写进检查报告' },
  { label: 'journal', text: '留下决定、坑和下次接得上的记录' },
]
</script>

<template>
  <div class="trail-path-wrap">
    <ol class="trail-path" aria-label="Trail 的一次工作路径">
      <li v-for="(step, index) in steps" :key="step.label">
        <span class="trail-path-index">{{ String(index + 1).padStart(2, '0') }}</span>
        <span class="trail-path-label">{{ step.label }}</span>
        <span class="trail-path-text">{{ step.text }}</span>
      </li>
    </ol>
    <p class="trail-path-note">
      这是 Standard 和 Deep 的完整路径；普通问答、实现和小修不走这套流程，直接做即可。
    </p>
  </div>
</template>
