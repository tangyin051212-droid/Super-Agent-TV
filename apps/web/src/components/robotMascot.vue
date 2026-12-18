<template>
  <picture class="robotMascot" aria-hidden="true">
    <source media="(prefers-reduced-motion: reduce)" :srcset="assetUrl(scene === 'mini' ? 'greetStill' : `${scene}Still`)" />
    <img :src="assetUrl(scene)" alt="" draggable="false" decoding="async" />
  </picture>
</template>

<script lang="ts">
import type { ComputedRef, InjectionKey } from "vue";

type RobotScene = "greet" | "wake" | "working" | "making" | "celebrate" | "mini";
export const canvasAgentSceneKey: InjectionKey<ComputedRef<RobotScene | undefined>> = Symbol("canvasAgentScene");
</script>

<script setup lang="ts">
defineProps<{ scene: RobotScene }>();

function assetUrl(name: string) {
  return new URL(`../assets/robot/${name}.webp`, import.meta.url).href;
}
</script>

<style scoped lang="scss">
.robotMascot {
  display: block;
  flex: none;
  aspect-ratio: 1;
  pointer-events: none;
  user-select: none;

  img { display: block; width: 100%; height: 100%; }
}
</style>
