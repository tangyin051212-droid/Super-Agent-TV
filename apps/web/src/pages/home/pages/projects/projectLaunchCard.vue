<template>
  <el-card class="projectLaunchCard" shadow="never" :bodyStyle="{ padding: '0', height: '100%' }">
    <button class="projectLaunch" type="button" :disabled="disabled || loading" :aria-busy="loading" title="输入名称一键新建项目" @click="emit('create')">
      <span class="launchArt">
        <robotMascot class="launchRobot" scene="greet" />
        <span class="launchIcon">
          <icon-loader-2 v-if="loading" class="isLoading" :size="19" aria-hidden="true" />
          <icon-plus v-else :size="19" aria-hidden="true" />
        </span>
      </span>
      <span class="launchText">
        <span class="launchTitle">新建项目</span>
        <span class="launchDescription">输入名称一键创建</span>
      </span>
    </button>
  </el-card>
</template>

<script setup lang="ts">
import robotMascot from "@/components/robotMascot.vue";

defineProps<{ disabled: boolean; loading: boolean }>();
const emit = defineEmits<{ create: [] }>();
</script>

<style lang="scss" scoped>
.projectLaunchCard {
  position: relative;
  border-radius: calc(var(--ui-radius) * 2.5);
  border-color: var(--el-border-color-lighter);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 70%, transparent);
  box-shadow: var(--el-box-shadow-lighter);

  &:focus-within {
    border-color: var(--el-color-primary-light-5);
  }

  .projectLaunch {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    width: 100%;
    height: 100%;
    min-height: 240px;
    padding: 20px;
    border: 0;
    border-radius: calc(var(--ui-radius) * 2.5);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: center;
    cursor: pointer;

    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
    &:disabled { cursor: wait; opacity: 0.6; }
    .launchArt {
      position: relative;
      width: 112px;
      background: radial-gradient(closest-side, #a886f52b, transparent);

      .launchRobot {
        width: 100%;
        filter: drop-shadow(0 5px 5px #381a6526);
      }

      .launchIcon {
        position: absolute;
        right: 0;
        bottom: 2px;
        display: grid;
        place-items: center;
        width: 28px;
        height: 28px;
        border: 2px solid var(--el-bg-color-overlay);
        border-radius: 50%;
        background: var(--el-color-primary);
        color: var(--el-color-white);
      }
    }

    @media (prefers-reduced-motion: no-preference) {
      .launchRobot { transition: transform 180ms ease-out; }
      &:is(:hover, :focus-visible):enabled .launchRobot { transform: translateY(-4px) rotate(-3deg); }
      .isLoading { animation: launchSpin 1.5s linear infinite; }
    }

    .launchText {
      display: flex;
      flex-direction: column;
      gap: 6px;

      .launchTitle { font-size: 15px; font-weight: 500; line-height: 1.8; }
      .launchDescription { color: var(--el-text-color-regular); font-size: 13px; line-height: 1.6; }
    }
  }
}
@keyframes launchSpin {
  to { transform: rotate(360deg); }
}
</style>
