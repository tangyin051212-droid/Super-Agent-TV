<template>
  <template v-for="button in buttons" :key="button">
    <el-tooltip v-if="button === 'add'" content="添加节点" :placement="placement" :showArrow="false" :hideAfter="0" :enterable="false" :triggerKeys="[]">
      <el-button class="toolButton addNodeButton" :class="{ sideAddButton: placement === 'right' }" :disabled="!ready" aria-label="添加节点" aria-haspopup="menu" @click="emit('add')">
        <icon-plus :size="18" aria-hidden="true" />
      </el-button>
    </el-tooltip>
    <el-tooltip v-else-if="button === 'pointer'" :content="toolHint" :placement="placement" :showArrow="false" :hideAfter="0" :enterable="false" :triggerKeys="[]">
      <el-button class="toolButton" text :type="selectedTool === 'hand' ? 'primary' : 'default'" :aria-label="toolHint" @click="selectedTool = selectedTool === 'hand' ? 'move' : 'hand'">
        <component :is="currentTool.icon" :size="18" aria-hidden="true" />
      </el-button>
    </el-tooltip>
    <el-tooltip v-else-if="button === 'search'" content="搜索节点" :placement="placement" :showArrow="false" :hideAfter="0" :enterable="false" :triggerKeys="[]">
      <el-button class="toolButton" text :disabled="!ready" aria-label="搜索节点" @click="emit('search')">
        <icon-search :size="18" aria-hidden="true" />
      </el-button>
    </el-tooltip>
    <el-tooltip v-else-if="button === 'assets' && hasCanvas && currentUser?.role !== 'user'" :content="assetsVisible ? '关闭素材库' : '打开素材库'" :placement="placement" :showArrow="false" :hideAfter="0" :enterable="false" :triggerKeys="[]">
      <el-button class="toolButton" text :type="assetsVisible ? 'primary' : 'default'" :aria-pressed="assetsVisible" aria-label="素材库" @click="assetsVisible = !assetsVisible">
        <icon-folders :size="18" aria-hidden="true" />
      </el-button>
    </el-tooltip>
  </template>
</template>

<script setup lang="ts">
import { markMessages, translate } from "@super-agent-tv/i18n/vue";
import { computed } from "vue";
import { IconPointer, IconHandStop, IconPlus, IconSearch, IconFolders } from "@tabler/icons-vue";
import { currentUser } from "@/stores/multiTenant";

export type CanvasToolButton = "add" | "pointer" | "search" | "assets";
export type CanvasPointerTool = "move" | "hand";
const props = withDefaults(defineProps<{
  buttons: readonly CanvasToolButton[];
  placement?: "top" | "right" | "bottom";
  ready?: boolean;
  hasCanvas?: boolean;
}>(), { placement: "top" });
const emit = defineEmits<{ add: []; search: [] }>();
const selectedTool = defineModel<CanvasPointerTool>("selectedTool", { default: "move" });
const assetsVisible = defineModel<boolean>("assetsVisible", { default: false });
// 移动与选择已合并：拖动节点或空白处平移视角，按住 Ctrl 拖动框选。
const canvasTools = markMessages({
  move: { label: "移动（拖动节点、拖动空白平移、Ctrl 拖动框选）", icon: IconPointer },
  hand: { label: "抓手工具", icon: IconHandStop },
} as const);
const currentTool = computed(() => canvasTools[selectedTool.value]);
const toolHint = computed(() => selectedTool.value === "hand" ? translate("抓手工具 → 移动") : translate("移动 → 抓手工具"));
</script>

<style scoped lang="scss">
.toolButton.el-button {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  margin: 0;
  padding: 0;

  &.addNodeButton {
    margin-right: 6px;
    color: var(--el-bg-color);
    background: var(--el-text-color-primary);
    border-color: transparent;

    &.sideAddButton { margin: 0 0 6px; }
    &:hover { opacity: 0.85; }
    &.is-disabled { opacity: 0.45; }
  }

  @media (any-pointer: coarse) {
    width: 36px;
    height: 36px;
  }
}
</style>
