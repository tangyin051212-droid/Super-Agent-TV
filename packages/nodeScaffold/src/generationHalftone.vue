<template>
  <canvas ref="canvas" class="generationHalftone" aria-hidden="true" />
</template>

<script setup lang="ts">
import { inject, onMounted, onScopeDispose, ref, watch, type Ref } from "vue";
import { useVueFlow } from "@vue-flow/core";
import { acquireHalftone, drawFallback } from "./halftoneRenderer";

const canvas = ref<HTMLCanvasElement>();
const active = inject<Readonly<Ref<boolean>>>("canvasActive", ref(true));
const { viewport } = useVueFlow();
const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
const phase = Math.random() * 20;
let renderer: ReturnType<typeof acquireHalftone> | undefined;
let context: CanvasRenderingContext2D | null = null;
let visible = false;
let frame = 0;
let lastTime = 0;
let pitch = 0;
let ink: number[] = [];

function paint(timestamp: number) {
  frame = 0;
  if (!context || !renderer) return;
  if (!lastTime || timestamp - lastTime >= 1000 / 30 - 1) {
    lastTime = timestamp;
    const { width, height } = context.canvas;
    const time = phase + (motion.matches ? 0 : timestamp / 1000);
    context.clearRect(0, 0, width, height);
    if (!renderer.draw(context, pitch, time, ink)) drawFallback(context, pitch, time, ink);
  }
  if (!motion.matches) frame = requestAnimationFrame(paint);
}

function sync() {
  cancelAnimationFrame(frame);
  const element = canvas.value;
  if (!element || !context || !visible || document.hidden) return;
  const inDocument = !!element.closest(".documentNode");
  if (!active.value && !inDocument) return;
  const width = element.clientWidth;
  const height = element.clientHeight;
  if (!width || !height) return;
  renderer ??= acquireHalftone();
  const zoom = inDocument ? 1 : viewport.value.zoom;
  // 限制超大节点的像素和点数，缩小时保持点距，避免与画布网格形成摩尔纹。
  const scale = Math.min(2, window.devicePixelRatio * Math.max(0.5, zoom), 1536 / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  if (element.width !== w) element.width = w;
  if (element.height !== h) element.height = h;
  pitch = Math.max(2, 5.5 * scale, 3.5 * scale / zoom, Math.sqrt(w * h / 10000));
  const rgb = getComputedStyle(element).color.match(/\d+/g);
  ink = rgb && rgb.length >= 3 ? rgb.slice(0, 3).map(value => Number(value) / 255) : [0.8, 0.82, 0.86];
  lastTime = 0;
  paint(performance.now());
}

const bounds = new ResizeObserver(sync);
const intersection = new IntersectionObserver(([entry]) => {
  visible = !!entry?.isIntersecting;
  sync();
});
const theme = new MutationObserver(sync);
watch([active, () => viewport.value.zoom], sync, { flush: "post" });

onMounted(() => {
  const element = canvas.value!;
  context = element.getContext("2d");
  intersection.observe(element);
  bounds.observe(element);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "data-theme"] });
  motion.addEventListener("change", sync);
  document.addEventListener("visibilitychange", sync);
});

onScopeDispose(() => {
  cancelAnimationFrame(frame);
  bounds.disconnect();
  intersection.disconnect();
  theme.disconnect();
  motion.removeEventListener("change", sync);
  document.removeEventListener("visibilitychange", sync);
  renderer?.release();
  context = null;
});
</script>

<style scoped>
.generationHalftone {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  color: var(--nodeGenerationColor, var(--el-color-primary));
  pointer-events: none;
}
</style>
