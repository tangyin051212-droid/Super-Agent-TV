<template>
  <div class="orderList" role="list" @dragleave="leaveList">
    <div
      v-for="(item, index) in items"
      :key="item.key"
      role="listitem"
      class="orderRow"
      :class="{
        selected: selectedKey === item.key,
        dragging: dragging === item.key,
        dropBefore: dragOver === item.key && sourceIndex > index,
        dropAfter: dragOver === item.key && sourceIndex < index,
      }"
      @dragover="previewDrop($event, item.key)"
      @drop="drop($event, index)">
      <span
        v-if="sortable"
        class="dragHandle"
        :draggable="!disabled"
        title="拖拽调整顺序"
        aria-hidden="true"
        @dragstart="startDrag($event, item.key)"
        @dragend="endDrag">
        <icon-grip-vertical :size="16" />
      </span>
      <span class="rankIndex" aria-hidden="true">{{ index + 1 }}</span>
      <slot :item="item" />
      <div v-if="sortable" class="orderButtons">
        <button type="button" title="置顶" :aria-label="`置顶 ${item.label}`" :disabled="disabled" @click="pin(item.key)">
          <icon-arrow-bar-to-up :size="15" />
        </button>
        <button type="button" title="上移" :aria-label="`上移 ${item.label}`" :disabled="disabled || !index" @click="move(index, index - 1)">
          <icon-arrow-up :size="15" />
        </button>
        <button type="button" title="下移" :aria-label="`下移 ${item.label}`" :disabled="disabled || index === items.length - 1" @click="move(index, index + 1)">
          <icon-arrow-down :size="15" />
        </button>
      </div>
      <slot name="after" :item="item" />
    </div>
  </div>
</template>

<script setup lang="ts" generic="T extends { key: string; label: string }">
import { computed, ref, watch } from "vue";
import { IconArrowBarToUp, IconArrowDown, IconArrowUp, IconGripVertical } from "@tabler/icons-vue";

const props = defineProps<{ items: T[]; selectedKey?: string; filtered: boolean; disabled: boolean }>();
const emit = defineEmits<{ reorder: [keys: string[]]; pin: [key: string] }>();
// 置顶要跨分区生效，所以单个模型的分区也要能置顶。
const sortable = computed(() => !props.filtered);
// 每个列表只接受自己发起的拖动，模型不能跨区，也不能拖到分区列表。
const dragging = ref("");
const dragOver = ref("");
const sourceIndex = computed(() => props.items.findIndex(item => item.key === dragging.value));

function move(from: number, to: number) {
  if (!sortable.value || props.disabled || from < 0 || from === to || to < 0 || to >= props.items.length) return;
  const keys = props.items.map(item => item.key);
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved!);
  emit("reorder", keys);
}

function pin(key: string) {
  if (props.disabled) return;
  emit("pin", key);
}

function startDrag(event: DragEvent, key: string) {
  if (props.disabled || !sortable.value || !event.dataTransfer) return;
  dragging.value = key;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", key);
}

function previewDrop(event: DragEvent, key: string) {
  if (!dragging.value) return;
  event.preventDefault();
  dragOver.value = key;
}

function leaveList(event: DragEvent) {
  if (!(event.relatedTarget instanceof Node) || !(event.currentTarget as HTMLElement).contains(event.relatedTarget)) dragOver.value = "";
}

function drop(event: DragEvent, index: number) {
  if (!dragging.value) return;
  event.preventDefault();
  move(sourceIndex.value, index);
  endDrag();
}

function endDrag() {
  dragging.value = "";
  dragOver.value = "";
}

watch(() => props.items, endDrag);
</script>

<style scoped lang="scss">
.orderList {
  .orderRow {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px;
    border-block-start: 1px solid var(--el-border-color-lighter);

    &:hover {
      background: var(--el-fill-color-lighter);
    }

    &.selected {
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);
    }

    &.dragging {
      opacity: 0.45;
    }

    &.dropBefore {
      box-shadow: inset 0 2px var(--el-color-primary);
    }

    &.dropAfter {
      box-shadow: inset 0 -2px var(--el-color-primary);
    }

    .dragHandle {
      display: inline-flex;
      padding-block: 5px;
      flex: none;
      color: var(--el-text-color-secondary);
      cursor: grab;

      &:active {
        cursor: grabbing;
      }
    }

    .rankIndex {
      min-width: 1.4em;
      text-align: center;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }

    @container (max-width: 390px) {
      flex-wrap: wrap;
      row-gap: 2px;
    }

    .orderButtons {
      display: flex;
      flex: none;
      margin-inline-start: auto;

      button {
        display: grid;
        place-items: center;
        width: 26px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: var(--el-border-radius-small);
        color: var(--el-text-color-regular);
        background: transparent;
        cursor: pointer;

        &:enabled:hover {
          color: var(--el-color-primary);
          background: var(--el-fill-color);
        }

        &:focus-visible {
          outline: 2px solid var(--el-color-primary);
        }

        &:disabled {
          color: var(--el-text-color-placeholder);
          cursor: default;
        }
      }
    }
  }
}
</style>
