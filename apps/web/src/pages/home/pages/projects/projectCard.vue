<template>
  <el-card
    class="projectCard"
    :class="{ isSelected: selectable && selected, isMissing: missing, isPinned: pinned, isSelectable: selectable }"
    shadow="never"
    :bodyStyle="{ padding: '0', height: '100%' }"
  >
    <button
      class="projectEntry"
      type="button"
      :disabled="disabled"
      :title="project.directory"
      :aria-label="selectable ? (selected ? `取消选择 ${project.name}` : `选择 ${project.name}`) : `${translate(actionLabel)} ${project.name}`"
      @click="handleMainClick"
    >
      <projectCover :directory="project.directory" :missing="missing" :hasAssets="hasAssets" />
      <span class="projectInfo">
        <span class="projectNameRow">
          <span class="projectName" :title="project.name">
            <template v-for="(part, index) in nameParts" :key="index">
              <mark v-if="part.match" class="matchHighlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </span>
          <span v-if="missing" class="missingTag">目录失效</span>
        </span>
        <span v-if="shortPath" class="projectPath" dir="ltr" :title="project.directory">
          <template v-for="(part, index) in pathParts" :key="index">
            <mark v-if="part.match" class="matchHighlight">{{ part.text }}</mark>
            <template v-else>{{ part.text }}</template>
          </template>
        </span>
        <span class="projectMeta">
          <span class="projectTime" :title="exactTime">{{ relativeTime }}</span>
          <span v-if="!missing && canvasCount !== undefined && canvasCount > 0" class="projectCanvasCount">{{ canvasCount }} 个画布</span>
        </span>
      </span>
    </button>

    <div v-if="selectable" class="selectIndicator" aria-hidden="true">
      <el-checkbox :modelValue="selected" tabindex="-1" @click.stop.prevent="emit('toggleSelect')" />
    </div>

    <button
      v-else-if="showPin"
      class="pinButton"
      :class="{ active: pinned }"
      type="button"
      :disabled="disabled"
      :title="pinned ? '取消置顶' : '置顶项目'"
      :aria-label="pinned ? `取消置顶 ${project.name}` : `置顶 ${project.name}`"
      @click.stop="emit('togglePin')"
    >
      <icon-pin-filled v-if="pinned" :size="15" aria-hidden="true" />
      <icon-pin v-else :size="15" aria-hidden="true" />
    </button>

    <div
      v-if="!selectable && ($slots.actions || showQuickDelete)"
      class="projectActions"
      :class="{ actionsVisible: menuVisible || actionsLoading }"
    >
      <el-button
        v-if="showQuickDelete"
        class="projectIconButton deleteButton"
        text
        :icon="IconTrash"
        :disabled="disabled || actionsLoading"
        :aria-label="`删除 ${project.name}`"
        title="删除项目"
        @click.stop="emit('delete')"
      />
      <el-dropdown
        v-if="$slots.actions"
        trigger="click"
        placement="bottom-end"
        :showArrow="false"
        :disabled="disabled"
        @visibleChange="menuVisible = $event"
      >
        <el-button
          class="projectIconButton projectMenuButton"
          text
          :icon="IconDotsVertical"
          :loading="actionsLoading"
          :disabled="disabled"
          aria-label="更多操作"
          title="更多操作"
          @click.stop
        />
        <template #dropdown>
          <el-dropdown-menu class="projectActionMenu" :aria-label="project.name">
            <el-dropdown-item :icon="IconFolderOpen" :disabled="disabled" @click="emit('select')">打开</el-dropdown-item>
            <slot name="actions" />
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
  </el-card>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { IconDotsVertical, IconFolderOpen, IconPin, IconPinFilled, IconTrash } from "@tabler/icons-vue";
import { locale, translate } from "@super-agent-tv/i18n/vue";
import type { Project } from "@/stores/workspace";
import { formatRelativeTime, splitHighlightParts } from "@/lib/workspaceProjects";
import projectCover from "./projectCover.vue";

const props = withDefaults(defineProps<{
  project: Project;
  disabled?: boolean;
  actionLabel?: string;
  actionsLoading?: boolean;
  pinned?: boolean;
  missing?: boolean;
  hasAssets?: boolean;
  canvasCount?: number;
  shortPath?: string;
  highlightQuery?: string;
  selectable?: boolean;
  selected?: boolean;
  showPin?: boolean;
  showQuickDelete?: boolean;
}>(), { actionLabel: "打开项目" });

const emit = defineEmits<{
  select: [];
  toggleSelect: [];
  togglePin: [];
  delete: [];
}>();

const menuVisible = ref(false);
const nameParts = computed(() => splitHighlightParts(props.project.name, props.highlightQuery));
const pathParts = computed(() => props.shortPath ? splitHighlightParts(props.shortPath, props.highlightQuery) : []);
const exactTime = computed(() => new Date(props.project.lastOpenedAt).toLocaleString(locale.value, { hour12: false }));
const relativeTime = computed(() => formatRelativeTime(props.project.lastOpenedAt, locale.value));

function handleMainClick() {
  if (props.selectable) emit("toggleSelect");
  else emit("select");
}
</script>

<style lang="scss" scoped>
.projectCard {
  position: relative;
  border-radius: calc(var(--ui-radius) * 2.5);
  border-color: var(--el-border-color-lighter);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 78%, transparent);
  box-shadow: var(--el-box-shadow-lighter);
  transition: border-color 0.2s, box-shadow 0.2s, transform 0.2s;

  &:hover:not(.isSelectable) {
    border-color: var(--el-border-color);
  }

  &:focus-within {
    border-color: var(--el-color-primary-light-5);
  }

  &.isPinned {
    border-color: color-mix(in srgb, var(--el-color-primary) 34%, var(--el-border-color-lighter));
  }

  &.isMissing {
    border-color: color-mix(in srgb, var(--el-color-warning) 42%, var(--el-border-color-lighter));
  }

  &.isSelected {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--el-color-primary) 20%, transparent);
  }

  .projectEntry {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
    min-height: 244px;
    padding: 0;
    border: 0;
    border-radius: calc(var(--ui-radius) * 2.5);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;

    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
    &:disabled { cursor: wait; opacity: 0.6; }

    .projectInfo {
      display: flex;
      flex-direction: column;
      gap: 4px;
      width: 100%;
      min-width: 0;
      margin-top: auto;
      padding: 12px 14px;
      border-top: 1px solid var(--el-border-color-lighter);
      background: transparent;

      .projectNameRow {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;

        .projectName {
          flex: 1;
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          font-size: 14px;
          font-weight: 600;
          line-height: 1.5;
        }

        .missingTag {
          flex-shrink: 0;
          padding: 1px 6px;
          border-radius: 999px;
          background: var(--el-color-warning-light-9);
          color: var(--el-color-warning-dark-2);
          font-size: 11px;
          font-weight: 500;
          line-height: 1.5;
        }
      }

      .projectPath {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 1.4;
      }

      .projectMeta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 2px;
        font-size: 12px;
        line-height: 1.5;
        color: var(--el-text-color-secondary);

        .projectTime {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        .projectCanvasCount {
          flex-shrink: 0;
          padding: 0 6px;
          border-radius: 999px;
          background: var(--el-fill-color-light);
          color: var(--el-text-color-regular);
          font-size: 11px;
          line-height: 1.6;
        }
      }

      .matchHighlight {
        padding: 0 2px;
        border-radius: 3px;
        background: color-mix(in srgb, var(--el-color-primary) 24%, transparent);
        color: inherit;
      }
    }
  }

  .selectIndicator {
    position: absolute;
    top: 10px;
    left: 10px;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border-radius: var(--ui-radius);
    background: color-mix(in srgb, var(--el-bg-color-overlay) 92%, transparent);
    box-shadow: var(--el-box-shadow-lighter);
  }

  .pinButton {
    position: absolute;
    top: 10px;
    left: 10px;
    display: grid;
    place-items: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    background: color-mix(in srgb, var(--el-bg-color-overlay) 90%, transparent);
    color: var(--el-text-color-regular);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s, color 0.2s, background-color 0.2s, border-color 0.2s;

    &.active {
      opacity: 1;
      pointer-events: auto;
      border-color: color-mix(in srgb, var(--el-color-primary) 45%, transparent);
      background: var(--el-color-primary);
      color: var(--el-color-white);
    }

    &:hover:not(:disabled):not(.active) {
      background: var(--el-bg-color-overlay);
      color: var(--el-color-primary);
      border-color: var(--el-color-primary-light-5);
    }

    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
  }

  .projectActions {
    position: absolute;
    top: 10px;
    right: 10px;
    display: flex;
    align-items: center;
    gap: 6px;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s;

    .projectIconButton {
      width: 30px;
      height: 30px;
      margin: 0;
      padding: 0;
      border: 1px solid var(--el-border-color-lighter);
      border-radius: var(--ui-radius);
      background: color-mix(in srgb, var(--el-bg-color-overlay) 92%, transparent);
      color: var(--el-text-color-regular);

      &:hover:not(:disabled), &[aria-expanded="true"] {
        background: var(--el-bg-color-overlay);
        color: var(--el-text-color-primary);
        border-color: var(--el-border-color);
      }

      &.deleteButton:hover:not(:disabled) {
        background: var(--el-color-danger-light-9);
        color: var(--el-color-danger);
        border-color: var(--el-color-danger-light-5);
      }

      &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
    }
  }

  &:hover .projectActions,
  &:focus-within .projectActions,
  .projectActions.actionsVisible,
  &:hover .pinButton,
  &:focus-within .pinButton {
    opacity: 1;
    pointer-events: auto;
  }

  @media (hover: none), (any-pointer: coarse) {
    .projectActions, .pinButton { opacity: 1; pointer-events: auto; }
  }

  @media (prefers-reduced-motion: reduce) {
    transition: none;
    .projectActions, .pinButton { transition: none; }
  }
}

.projectActionMenu {
  min-width: 170px;

  :deep(.removeAction:not(.is-disabled)) {
    color: var(--el-color-danger);
  }
}
</style>
