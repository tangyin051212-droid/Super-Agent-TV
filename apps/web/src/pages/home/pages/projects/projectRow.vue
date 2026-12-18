<template>
  <div
    class="projectRow"
    :class="{ isSelected: selectable && selected, isMissing: missing, isPinned: pinned, isDisabled: disabled }"
    role="listitem"
  >
    <div v-if="selectable" class="rowCheckbox">
      <el-checkbox :modelValue="selected" :aria-label="`选择 ${project.name}`" @change="emit('toggleSelect')" />
    </div>
    <button
      v-else
      class="rowPinButton"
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

    <button
      class="rowMainButton"
      type="button"
      :disabled="disabled"
      :title="project.directory"
      @click="handleMainClick"
    >
      <projectCover :directory="project.directory" :missing="missing" :hasAssets="hasAssets" compact />
      <span class="rowInfo">
        <span class="rowTitleLine">
          <span class="rowName">
            <template v-for="(part, index) in nameParts" :key="index">
              <mark v-if="part.match" class="matchHighlight">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </span>
          <span v-if="missing" class="rowBadge warning">目录失效</span>
          <span v-else-if="canvasCount !== undefined && canvasCount > 0" class="rowBadge">{{ canvasCount }} 个画布</span>
        </span>
        <span class="rowPath" dir="ltr">
          <template v-for="(part, index) in pathParts" :key="index">
            <mark v-if="part.match" class="matchHighlight">{{ part.text }}</mark>
            <template v-else>{{ part.text }}</template>
          </template>
        </span>
      </span>
    </button>

    <span class="rowTime" :title="exactTime">{{ relativeTime }}</span>

    <div v-if="!selectable" class="rowActions">
      <el-button
        class="rowActionButton"
        text
        size="small"
        :icon="IconEdit"
        :disabled="disabled || actionsLoading"
        :aria-label="`重命名 ${project.name}`"
        title="重命名"
        @click.stop="emit('rename')"
      />
      <el-button
        class="rowActionButton deleteAction"
        text
        size="small"
        :icon="IconTrash"
        :disabled="disabled || actionsLoading"
        :aria-label="`删除 ${project.name}`"
        title="删除项目"
        @click.stop="emit('delete')"
      />
      <el-dropdown
        trigger="click"
        placement="bottom-end"
        :showArrow="false"
        :disabled="disabled"
      >
        <el-button
          class="rowActionButton"
          text
          size="small"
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
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { IconDotsVertical, IconEdit, IconFolderOpen, IconPin, IconPinFilled, IconTrash } from "@tabler/icons-vue";
import { locale } from "@super-agent-tv/i18n/vue";
import type { Project } from "@/stores/workspace";
import { formatRelativeTime, splitHighlightParts } from "@/lib/workspaceProjects";
import projectCover from "./projectCover.vue";

const props = defineProps<{
  project: Project;
  shortPath: string;
  disabled?: boolean;
  actionsLoading?: boolean;
  pinned?: boolean;
  missing?: boolean;
  hasAssets?: boolean;
  canvasCount?: number;
  highlightQuery?: string;
  selectable?: boolean;
  selected?: boolean;
}>();

const emit = defineEmits<{
  select: [];
  toggleSelect: [];
  togglePin: [];
  rename: [];
  delete: [];
}>();

const nameParts = computed(() => splitHighlightParts(props.project.name, props.highlightQuery));
const pathParts = computed(() => splitHighlightParts(props.shortPath, props.highlightQuery));
const exactTime = computed(() => new Date(props.project.lastOpenedAt).toLocaleString(locale.value, { hour12: false }));
const relativeTime = computed(() => formatRelativeTime(props.project.lastOpenedAt, locale.value));

function handleMainClick() {
  if (props.selectable) emit("toggleSelect");
  else emit("select");
}
</script>

<style lang="scss" scoped>
.projectRow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: calc(var(--ui-radius) * 1.5);
  background: color-mix(in srgb, var(--el-bg-color-overlay) 78%, transparent);
  transition: border-color 0.2s, background-color 0.2s, box-shadow 0.2s;

  &:hover {
    border-color: var(--el-border-color);
    background: var(--el-bg-color-overlay);
  }

  &.isPinned {
    border-color: color-mix(in srgb, var(--el-color-primary) 32%, var(--el-border-color-lighter));
  }

  &.isMissing {
    border-color: color-mix(in srgb, var(--el-color-warning) 40%, var(--el-border-color-lighter));
  }

  &.isSelected {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--el-color-primary) 18%, transparent);
  }

  .rowCheckbox {
    display: grid;
    place-items: center;
    width: 28px;
    flex-shrink: 0;
  }

  .rowPinButton {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    padding: 0;
    border: 0;
    border-radius: var(--ui-radius);
    background: transparent;
    color: var(--el-text-color-placeholder);
    cursor: pointer;
    transition: color 0.2s, background-color 0.2s;

    &.active {
      color: var(--el-color-primary);
    }

    &:hover:not(:disabled) {
      background: var(--el-fill-color);
      color: var(--el-color-primary);
    }

    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
  }

  .rowMainButton {
    display: flex;
    align-items: center;
    flex: 1;
    min-width: 0;
    gap: 12px;
    padding: 2px 4px;
    border: 0;
    border-radius: var(--ui-radius);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;

    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
    &:disabled { cursor: wait; opacity: 0.6; }

    .rowInfo {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-width: 0;
      gap: 2px;

      .rowTitleLine {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;

        .rowName {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          font-size: 14px;
          font-weight: 600;
          line-height: 1.5;
          color: var(--el-text-color-primary);
        }

        .rowBadge {
          flex-shrink: 0;
          padding: 0 6px;
          border-radius: 999px;
          background: var(--el-fill-color-light);
          color: var(--el-text-color-regular);
          font-size: 11px;
          line-height: 1.6;

          &.warning {
            background: var(--el-color-warning-light-9);
            color: var(--el-color-warning-dark-2);
            font-weight: 500;
          }
        }
      }

      .rowPath {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 1.4;
      }

      .matchHighlight {
        padding: 0 2px;
        border-radius: 3px;
        background: color-mix(in srgb, var(--el-color-primary) 24%, transparent);
        color: inherit;
      }
    }
  }

  .rowTime {
    flex-shrink: 0;
    min-width: 84px;
    text-align: end;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    white-space: nowrap;
  }

  .rowActions {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 2px;

    .rowActionButton {
      width: 30px;
      height: 30px;
      margin: 0;
      padding: 0;
      color: var(--el-text-color-secondary);

      &:hover:not(:disabled) {
        color: var(--el-text-color-primary);
      }

      &.deleteAction:hover:not(:disabled) {
        background: var(--el-color-danger-light-9);
        color: var(--el-color-danger);
      }
    }
  }

  @media (max-width: 680px) {
    .rowTime { display: none; }
  }
}

.projectActionMenu {
  min-width: 170px;

  :deep(.removeAction:not(.is-disabled)) {
    color: var(--el-color-danger);
  }
}
</style>
