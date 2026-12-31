<template>
  <button
    type="button"
    class="dawnSwitch"
    role="switch"
    aria-label="开启 MCP"
    aria-keyshortcuts="ArrowLeft ArrowRight Home End Space Enter"
    :aria-checked="modelValue"
    :aria-disabled="busy"
    :aria-busy="busy"
    :style="{ backgroundPositionY: `${frame / lastFrame * 100}%` }"
    @click="onClick"
    @keydown="onKey"
    @pointerdown="startDrag"
    @pointermove="moveDrag"
    @pointerup="endDrag"
    @pointercancel="cancelDrag"
    @lostpointercapture="cancelDrag"
    @blur="cancelDrag()" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";

const props = defineProps<{ modelValue: boolean; busy: boolean }>();
const emit = defineEmits<{ change: [enabled: boolean] }>();

// 「一室晨昏」的 33 帧透明切片。仅在操作时播放，不在设置页维持 WebGL 渲染循环。
const lastFrame = 32;
const frame = ref(props.modelValue ? lastFrame : 0);
let target = props.modelValue;
let animation = 0;
let drag: { id: number; startX: number; startY: number; offset: number; width: number } | undefined;
let suppressClick = false;

function slide(enabled: boolean) {
  cancelAnimationFrame(animation);
  target = enabled;
  const from = frame.value;
  const to = enabled ? lastFrame : 0;
  if (from === to || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    frame.value = to;
    return;
  }
  const start = performance.now();
  const duration = 120 + 320 * Math.abs(to - from) / lastFrame;
  function step(now: number) {
    const t = Math.min(1, Math.max(0, (now - start) / duration));
    frame.value = Math.round(from + (to - from) * t * (2 - t));
    if (t < 1) animation = requestAnimationFrame(step);
  }
  animation = requestAnimationFrame(step);
}

function choose(enabled: boolean) {
  if (props.busy || drag) return;
  slide(enabled);
  if (enabled !== props.modelValue) emit("change", enabled);
}

// 保存期间保留视觉反馈，失败时回到实际值；ARIA 始终报告已保存的开关状态。
watch(() => [props.modelValue, props.busy], () => {
  if (!props.busy && !drag && target !== props.modelValue) slide(props.modelValue);
});

function startDrag(event: PointerEvent) {
  if (props.busy || drag || !event.isPrimary || event.button !== 0) return;
  const button = event.currentTarget as HTMLButtonElement;
  const { left, width } = button.getBoundingClientRect();
  // 原图宽 204，旋钮中心的行程为 34.5 → 169.5。抓住旋钮时保留按下位置。
  const knob = 34.5 + 135 * frame.value / lastFrame;
  const x = (event.clientX - left) * 204 / width;
  const offset = Math.abs(x - knob) <= 17 ? x - knob : 0;
  drag = { id: event.pointerId, startX: event.clientX, startY: event.clientY, offset: left + (34.5 + offset) * width / 204, width: 135 * width / 204 };
  suppressClick = false;
  if (event.isTrusted) button.setPointerCapture(event.pointerId);
}

function moveDrag(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return;
  if (!suppressClick) {
    const dx = Math.abs(event.clientX - drag.startX);
    const dy = Math.abs(event.clientY - drag.startY);
    if (Math.max(dx, dy) < 5) return;
    if (dy > dx) return cancelDrag();
    suppressClick = true;
    cancelAnimationFrame(animation);
  }
  const progress = (event.clientX - drag.offset) / drag.width;
  frame.value = Math.round(Math.min(1, Math.max(0, progress)) * lastFrame);
}

function endDrag(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return;
  moveDrag(event);
  if (!drag) return;
  drag = undefined;
  if (suppressClick) choose(frame.value >= lastFrame / 2);
}

function cancelDrag(event?: PointerEvent) {
  if (!drag || (event && event.pointerId !== drag.id)) return;
  drag = undefined;
  suppressClick = true;
  slide(props.modelValue);
}

function onClick(event: MouseEvent) {
  // 拖动释放也会触发 click；键盘和辅助技术触发的点击不受影响。
  if (!suppressClick || event.detail === 0) choose(!props.modelValue);
}

function onKey(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  const enable = ["ArrowRight", "ArrowUp", "End"].includes(event.key);
  if (!enable && !["ArrowLeft", "ArrowDown", "Home"].includes(event.key)) return;
  event.preventDefault();
  choose(enable);
}

onBeforeUnmount(() => cancelAnimationFrame(animation));
</script>

<style lang="scss" scoped>
.dawnSwitch {
  display: block;
  flex: none;
  width: min(204px, 100%);
  aspect-ratio: 204 / 78;
  padding: 0;
  border: 0;
  border-radius: 999px;
  color: inherit;
  background: transparent url("./dawnFrames.webp") center top / 100% 3300% no-repeat;
  box-shadow: 0 3px 4px -2px #17132952, 0 9px 17px -7px #31224f59;
  cursor: grab;
  touch-action: pan-y;
  user-select: none;
  -webkit-tap-highlight-color: transparent;

  &:active { cursor: grabbing; }
  &[aria-disabled="true"] { cursor: progress; }
  &:focus-visible { outline: 2px solid currentColor; outline-offset: 4px; }
  @media (forced-colors: active) { forced-color-adjust: none; }
}
</style>
