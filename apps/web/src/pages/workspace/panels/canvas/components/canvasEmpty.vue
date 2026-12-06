<template>
  <div class="canvasEmpty">
    <div class="emptyHint">
      <icon-photo-ai :size="26" aria-hidden="true" />
      <div><strong>从一张图片开始创作</strong><span>上传、生成，再添加参考图进行可控编辑</span></div>
    </div>
    <div class="emptyActions">
      <button class="emptyAction primaryAction" type="button" @pointerdown.stop @dblclick.stop @click.stop="emit('freeBoard')">
        <span class="actionIcon"><icon-layout-board :size="22" aria-hidden="true" /></span>
        <span><strong>自由画布</strong><small>摆放图片、框选区域，可控编辑生图</small></span>
      </button>
      <button class="emptyAction" type="button" @pointerdown.stop @dblclick.stop @click.stop="emit('upload')">
        <span class="actionIcon"><icon-upload :size="22" aria-hidden="true" /></span>
        <span><strong>上传图片</strong><small>拖入或选择本地图片</small></span>
      </button>
      <button
        v-for="item in actions"
        :key="item.type"
        class="emptyAction"
        type="button"
        :disabled="!availableNodes.some(node => node.type === item.type)"
        @pointerdown.stop
        @dblclick.stop
        @click.stop="emit('create', item.type)">
        <span class="actionIcon"><component :is="getNodeIcon(item.type) ?? IconBox" :size="22" aria-hidden="true" /></span>
        <span><strong>{{ item.label }}</strong><small>{{ item.hint }}</small></span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { IconBox, IconLayoutBoard, IconPhotoAi, IconUpload } from "@tabler/icons-vue";
import { getNodeIcon } from "../loadNodeComponent";

defineProps<{ availableNodes: { type: string }[] }>();
const emit = defineEmits<{ create: [type: string]; upload: []; freeBoard: [] }>();
const actions = [
  { type: "remote-imageGenerationNode", label: "新建图片", hint: "文生图或多图参考" },
  { type: "remote-videoGenerationNode", label: "图片转视频", hint: "以画面继续创作" },
];
</script>

<style scoped lang="scss">
.canvasEmpty {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 32px;
  padding: 24px;
  pointer-events: none;
  user-select: none;

  .emptyHint {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--el-text-color-secondary);
    font-size: 14px;
    font-weight: 500;

    > div { display: grid; gap: 6px; }
    strong { color: var(--el-text-color-primary); font-size: 20px; font-weight: 600; }
    span { font-size: 13px; font-weight: 400; }
  }

  .emptyActions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
    max-width: 100%;

    .emptyAction {
      display: flex;
      align-items: center;
      gap: 16px;
      width: 200px;
      max-width: 100%;
      min-height: 72px;
      padding: 10px 12px;
      border: 1px solid var(--el-border-color-light);
      border-radius: 16px;
      background: var(--el-fill-color-light);
      color: var(--el-text-color-primary);
      font: inherit;
      font-size: 14px;
      font-weight: 600;
      text-align: left;

      > span:last-child { display: grid; gap: 5px; }
      strong { font-size: 14px; }
      small { color: var(--el-text-color-secondary); font-size: 11px; font-weight: 400; }
      cursor: pointer;
      pointer-events: auto;
      transition: background-color 0.15s, border-color 0.15s;

      &:hover:not(:disabled) {
        background: var(--el-fill-color);
        border-color: var(--el-border-color-darker);
      }

      html.warm & {
        background: var(--el-bg-color-overlay);
        border-color: var(--el-border-color);
        box-shadow: var(--el-box-shadow-lighter);

        &:hover:not(:disabled) {
          background: var(--el-fill-color-extra-light);
          border-color: var(--el-color-primary);
        }

        .actionIcon {
          background: color-mix(in srgb, var(--ui-skill-color) 16%, #f5f3ee);
          color: var(--ui-skill-color);
        }
      }

      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
        outline-offset: 3px;
      }

      &:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }

      .actionIcon {
        display: flex;
        align-items: center;
        justify-content: center;
        flex: 0 0 40px;
        height: 40px;
        border-radius: 12px;
        background: var(--el-fill-color-darker);
      }
    }
  }
}
</style>
