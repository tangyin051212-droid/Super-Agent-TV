<template>
  <div class="homePanel">
    <section class="previewSection" aria-labelledby="homeProjectsTitle">
      <div class="sectionHeader">
        <h2 id="homeProjectsTitle">项目</h2>
        <div class="sectionActions">
          <el-button size="small" text :icon="IconFolderOpen" :disabled="disabled || loading" @click="emit('openExisting')">打开已有项目</el-button>
          <button class="moreButton" type="button" @click="emit('showSection', 'projects')">
            管理全部<span v-if="workspaceStore.projectList.length" class="moreCount">{{ workspaceStore.projectList.length }}</span><icon-chevron-right :size="16" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div class="previewGrid">
        <projectLaunchCard :disabled="disabled" :loading="loading" @create="emit('create')" />
        <projectCard
          v-for="project in recentProjects"
          :key="project.directory"
          :project="project"
          :disabled="disabled"
          :actionsLoading="exportingDirectory === project.directory"
          :pinned="!!project.pinned"
          :missing="isProjectMissing(project.directory)"
          :hasAssets="inspectMap[project.directory]?.hasAssets"
          :canvasCount="inspectMap[project.directory]?.canvasCount"
          :shortPath="formatShortPath(project.directory, workspaceRoot)"
          showPin
          showQuickDelete
          @select="emit('open', project)"
          @togglePin="workspaceStore.togglePinProject(project.directory)"
          @delete="emit('delete', [project])"
        >
          <template #actions>
            <el-dropdown-item :icon="project.pinned ? IconPinnedOff : IconPin" :disabled="disabled" @click="workspaceStore.togglePinProject(project.directory)">
              {{ project.pinned ? "取消置顶" : "置顶项目" }}
            </el-dropdown-item>
            <el-dropdown-item :icon="IconEdit" :disabled="disabled || exportingDirectory === project.directory" @click="emit('rename', project)">重命名</el-dropdown-item>
            <el-dropdown-item
              v-if="isProjectMissing(project.directory)"
              :icon="IconFolderSearch"
              :disabled="disabled"
              @click="emit('relocate', project)"
            >
              重新定位文件夹
            </el-dropdown-item>
            <el-dropdown-item
              v-else-if="canRevealFolder"
              :icon="IconExternalLink"
              :disabled="disabled"
              @click="emit('reveal', project)"
            >
              打开所在文件夹
            </el-dropdown-item>
            <el-dropdown-item
              v-if="!isProjectMissing(project.directory)"
              :icon="IconFileZip"
              :disabled="disabled || !!exportingDirectory"
              @click="emit('export', project)"
            >
              打包导出 ZIP
            </el-dropdown-item>
            <el-dropdown-item
              class="removeAction"
              :icon="IconTrash"
              divided
              :disabled="disabled || exportingDirectory === project.directory"
              @click="emit('delete', [project])"
            >
              删除项目…
            </el-dropdown-item>
          </template>
        </projectCard>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import {
  IconChevronRight,
  IconEdit,
  IconExternalLink,
  IconFileZip,
  IconFolderOpen,
  IconFolderSearch,
  IconPin,
  IconPinnedOff,
  IconTrash,
} from "@tabler/icons-vue";
import type { AgentAttachment } from "@/components/agent/types";
import { useWorkspaceStore, type Project } from "@/stores/workspace";
import { formatShortPath, type ProjectInspectInfo } from "@/lib/workspaceProjects";
import projectCard from "../projects/projectCard.vue";
import projectLaunchCard from "../projects/projectLaunchCard.vue";

const props = defineProps<{
  disabled: boolean;
  loading: boolean;
  workspaceRoot: string;
  inspectMap: Record<string, ProjectInspectInfo>;
  exportingDirectory: string;
  canRevealFolder: boolean;
}>();
const emit = defineEmits<{
  create: [request?: { directory: string; prompt: string; attachments: AgentAttachment[]; model: string; reasoningEffort: string }];
  openExisting: [];
  open: [project: Project];
  rename: [project: Project];
  export: [project: Project];
  reveal: [project: Project];
  relocate: [project: Project];
  delete: [projects: Project[]];
  showSection: [section: string];
}>();
const workspaceStore = useWorkspaceStore();
const recentProjects = computed(() => [...workspaceStore.projectList]
  .sort((left, right) => Number(!!right.pinned) - Number(!!left.pinned) || right.lastOpenedAt - left.lastOpenedAt)
  .slice(0, 7));

function isProjectMissing(directory: string) {
  const info = props.inspectMap[directory];
  return info !== undefined && !info.exists;
}
</script>

<style lang="scss" scoped>
.homePanel {
  max-width: 1040px;
  margin: clamp(12px, 3vh, 28px) auto 0;

  .previewSection {
    margin-bottom: 40px;

    .sectionHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 16px;

      h2 {
        margin: 0;
        font-size: 18px;
        font-weight: 600;
        line-height: 1.5;
      }

      .sectionActions {
        display: flex;
        align-items: center;
        gap: 8px;

        .el-button { margin: 0; }
      }

      .moreButton {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        gap: 4px;
        min-height: 32px;
        padding: 0 10px 0 12px;
        border: 0;
        border-radius: calc(var(--ui-radius) * 2);
        background: var(--el-color-primary-light-9);
        color: var(--el-color-primary);
        font: inherit;
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
        transition: background-color 0.2s;

        .moreCount {
          font-size: 12px;
          font-variant-numeric: tabular-nums;
          opacity: 0.8;
        }

        &:hover { background: var(--el-color-primary-light-8); }
        &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
        &:dir(rtl) svg { transform: scaleX(-1); }

        @media (prefers-reduced-motion: reduce) { transition: none; }
      }
    }

    .previewGrid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 200px), 1fr));
      gap: 16px;

      &.exploreGrid { grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); }
    }
  }
}
</style>
