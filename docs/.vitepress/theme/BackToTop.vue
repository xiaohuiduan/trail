<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { useData } from 'vitepress'

const visible = ref(false)
let frame = 0

const { frontmatter } = useData()

function update() {
  frame = 0
  visible.value = window.scrollY > 480 && frontmatter.value.layout !== false
}

function onScroll() {
  if (!frame) frame = window.requestAnimationFrame(update)
}

function backToTop() {
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: 0, left: 0, behavior: reduceMotion ? 'auto' : 'smooth' })
}

onMounted(() => {
  update()
  window.addEventListener('scroll', onScroll, { passive: true })
})

onUnmounted(() => {
  window.removeEventListener('scroll', onScroll)
  if (frame) window.cancelAnimationFrame(frame)
})
</script>

<template>
  <Transition name="trail-top">
    <button
      v-if="visible"
      type="button"
      class="trail-back-to-top"
      aria-label="回到顶部"
      title="回到顶部"
      @click="backToTop"
    >
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path d="M12 19V5M6 11l6-6 6 6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span>顶部</span>
    </button>
  </Transition>
</template>

<style>
.trail-back-to-top {
  position: fixed;
  right: max(18px, calc((100vw - 1440px) / 2 + 18px));
  bottom: max(22px, env(safe-area-inset-bottom));
  z-index: 30;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 40px;
  padding: 8px 12px;
  border: 1px solid var(--trail-line);
  border-radius: 999px;
  background: var(--vp-c-bg-elv);
  color: var(--trail-ink);
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 6px 20px rgba(20, 40, 28, 0.14);
  cursor: pointer;
  transition: border-color 0.2s, color 0.2s, transform 0.2s;
}

.trail-back-to-top:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.trail-back-to-top:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 3px;
}

.trail-top-enter-active,
.trail-top-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.trail-top-enter-from,
.trail-top-leave-to {
  opacity: 0;
  transform: translateY(6px);
}

@media (max-width: 640px) {
  .trail-back-to-top {
    right: 14px;
    bottom: 16px;
    padding: 8px 10px;
  }
}

@media print {
  .trail-back-to-top {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .trail-back-to-top,
  .trail-top-enter-active,
  .trail-top-leave-active {
    transition: none;
  }
}
</style>
