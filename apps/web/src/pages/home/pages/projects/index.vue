<template>
  <section class="projectsPage" aria-labelledby="projectListTitle">
    <header class="projectsHeader">
      <div class="headerTitleGroup">
        <h2 id="projectListTitle" class="projectListTitle">项目</h2>
        <span class="projectCountBadge">{{ countSummary }}</span>
      </div>
      <div class="headerActions">
        <el-tooltip content="刷新目录状态" placement="bottom" :showArrow="false">
          <el-button
            class="refreshButton"
            :icon="IconRefresh"
            :loading="inspecting"
            :disabled="disabled"
            aria-label="刷新项目目录状态"
            @click="emit('refresh')"
          />
        </el-tooltip>
        <el-button
          :icon="IconFolderOpen"
          :disabled="disabled || loading"
          @click="emit('openExisting')"
        >
          打开已有项目
        </el-button>
        <el-button
          type="primary"
          :icon="IconPlus"
          :loading="loading"
          :disabled="disabled"
          @click="emit('create')"
        >
          新建项目
        </el-button>
      </div>
    </header>

    <div v-if="workspaceStore.projectList.length" class="projectsToolbar">
      <el-input
        v-model="searchQuery"
        class="searchInput"
        :prefixIcon="IconSearch"
        placeholder="搜索项目名称或路径…"
        aria-label="搜索项目"
        clearable
        @keydown.esc="searchQuery = ''"
      />

      <div class="toolbarControls">
        <div class="filterTabs" role="tablist" aria-label="项目筛选">
          <button
            class="filterTab"
            :class="{ active: activeFilter === 'all' }"
            type="button"
            role="tab"
            :aria-selected="activeFilter === 'all'"
            @click="activeFilter = 'all'"
          >
            <span>全部</span>
            <span class="tabCount">{{ workspaceStore.projectList.length }}</span>
          </button>
          <button
            class="filterTab"
            :class="{ active: activeFilter === 'pinned' }"
            type="button"
            role="tab"
            :aria-selected="activeFilter === 'pinned'"
            @click="activeFilter = 'pinned'"
          >
            <span>已置顶</span>
            <span class="tabCount">{{ pinnedCount }}</span>
          </button>
          <button
            v-if="missingProjects.length"
            class="filterTab warning"
            :class="{ active: activeFilter === 'missing' }"
            type="button"
            role="tab"
            :aria-selected="activeFilter === 'missing'"
            @click="activeFilter = 'missing'"
          >
            <span>目录失效</span>
            <span class="tabCount">{{ missingProjects.length }}</span>
          </button>
        </div>

        <el-select v-model="sortMode" class="sortSelect" aria-label="排序方式">
          <el-option value="lastOpened" label="最近打开" />
          <el-option value="name" label="名称 A → Z" />
          <el-option value="created" label="最近创建" />
        </el-select>

        <div class="viewSwitch" role="group" aria-label="视图切换">
          <button
            class="viewButton"
            :class="{ active: viewMode === 'grid' }"
            type="button"
            title="网格视图"
            aria-label="网格视图"
            :aria-pressed="viewMode === 'grid'"
            @click="setViewMode('grid')"
          >
            <icon-layout-grid :size="17" aria-hidden="true" />
          </button>
          <button
            class="viewButton"
            :class="{ active: viewMode === 'list' }"
            type="button"
            title="列表视图"
            aria-label="列表视图"
            :aria-pressed="viewMode === 'list'"
            @click="setViewMode('list')"
          >
            <icon-list :size="17" aria-hidden="true" />
          </button>
        </div>

        <el-button
          class="batchToggleButton"
          :type="batchMode ? 'primary' : undefined"
          :icon="IconChecklist"
          :disabled="disabled"
          @click="toggleBatchMode"
        >
          {{ batchMode ? "退出批量" : "批量管理" }}
        </el-button>
      </div>
    </div>

    <div v-if="missingProjects.length && !batchMode && !dismissMissingNotice" class="missingBanner" role="status">
      <div class="bannerContent">
        <icon-alert-triangle :size="18" aria-hidden="true" />
        <span>检测到 <strong>{{ missingProjects.length }}</strong> 个项目的本地文件夹已不存在或被移动，可重新定位或一键清理列表记录。</span>
      </div>
      <div class="bannerActions">
        <el-button v-if="activeFilter !== 'missing'" size="small" text @click="activeFilter = 'missing'">查看失效项</el-button>
        <el-button size="small" type="warning" plain :disabled="disabled" @click="cleanMissingProjects">一键清理失效记录</el-button>
        <el-button size="small" text :icon="IconX" aria-label="忽略提示" @click="dismissMissingNotice = true" />
      </div>
    </div>

    <div v-if="batchMode" class="batchBar" role="region" aria-label="批量操作栏">
      <div class="batchSelection">
        <el-checkbox
          :modelValue="allVisibleSelected"
          :indeterminate="someVisibleSelected"
          :disabled="!filteredProjects.length"
          @change="toggleSelectAllVisible"
        >
          全选当前结果
        </el-checkbox>
        <span class="selectedSummary">已选 <strong>{{ selectedProjects.length }}</strong> 项</span>
        <el-button v-if="selectedDirectories.length" link size="small" @click="clearSelection">清空选择</el-button>
      </div>
      <div class="batchActions">
        <el-button
          size="small"
          :icon="IconPin"
          :disabled="!selectedProjects.length || disabled"
          @click="batchTogglePin"
        >
          {{ allSelectedPinned ? "取消置顶" : "批量置顶" }}
        </el-button>
        <el-button
          size="small"
          type="danger"
          :icon="IconTrash"
          :disabled="!selectedProjects.length || disabled"
          @click="emit('delete', selectedProjects)"
        >
          删除所选 ({{ selectedProjects.length }})
        </el-button>
        <el-button size="small" @click="exitBatchMode">完成</el-button>
      </div>
    </div>

    <div v-if="!workspaceStore.projectList.length" class="emptyState">
      <div class="emptyIcon">
        <icon-folder-plus :size="36" aria-hidden="true" />
      </div>
      <h3>还没有项目</h3>
      <p>输入项目名称即可自动在工作区中创建新项目，也可以直接打开电脑上已有的项目文件夹。</p>
      <div class="emptyActions">
        <el-button type="primary" :icon="IconPlus" :loading="loading" :disabled="disabled" @click="emit('create')">新建第一个项目</el-button>
        <el-button :icon="IconFolderOpen" :disabled="disabled || loading" @click="emit('openExisting')">打开已有项目</el-button>
      </div>
    </div>

    <div v-else-if="!filteredProjects.length" class="emptyState compact">
      <div class="emptyIcon">
        <icon-search-off :size="32" aria-hidden="true" />
      </div>
      <h3>未找到匹配的项目</h3>
      <p>
        <template v-if="searchQuery.trim()">没有名称或路径包含“{{ searchQuery.trim() }}”的项目。</template>
        <template v-else-if="activeFilter === 'pinned'">还没有已置顶的项目，可点击项目左上角图钉按钮置顶常用项目。</template>
        <template v-else>当前筛选条件下暂无项目。</template>
      </p>
      <el-button @click="resetFilters">清空搜索与筛选</el-button>
    </div>

    <div v-else-if="viewMode === 'grid'" class="projectItems">
      <projectLaunchCard
        v-if="!batchMode && !searchQuery.trim() && activeFilter === 'all'"
        :disabled="disabled"
        :loading="loading"
        @create="emit('create')"
      />
      <projectCard
        v-for="project in filteredProjects"
        :key="project.directory"
        :project="project"
        :disabled="disabled"
        :actionsLoading="exportingDirectory === project.directory"
        :pinned="!!project.pinned"
        :missing="isProjectMissing(project.directory)"
        :hasAssets="inspectMap[project.directory]?.hasAssets"
        :canvasCount="inspectMap[project.directory]?.canvasCount"
        :shortPath="formatShortPath(project.directory, workspaceRoot)"
        :highlightQuery="searchQuery"
        :selectable="batchMode"
        :selected="selectedSet.has(project.directory)"
        showPin
        showQuickDelete
        @select="emit('open', project)"
        @toggleSelect="toggleSelectProject(project.directory)"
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

    <div v-else class="projectListRows" role="list" aria-label="项目列表">
      <projectRow
        v-for="project in filteredProjects"
        :key="project.directory"
        :project="project"
        :shortPath="formatShortPath(project.directory, workspaceRoot)"
        :disabled="disabled"
        :actionsLoading="exportingDirectory === project.directory"
        :pinned="!!project.pinned"
        :missing="isProjectMissing(project.directory)"
        :hasAssets="inspectMap[project.directory]?.hasAssets"
        :canvasCount="inspectMap[project.directory]?.canvasCount"
        :highlightQuery="searchQuery"
        :selectable="batchMode"
        :selected="selectedSet.has(project.directory)"
        @select="emit('open', project)"
        @toggleSelect="toggleSelectProject(project.directory)"
        @togglePin="workspaceStore.togglePinProject(project.directory)"
        @rename="emit('rename', project)"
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
      </projectRow>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { t } from "@super-agent-tv/i18n/vue";
import {
  IconAlertTriangle,
  IconChecklist,
  IconEdit,
  IconExternalLink,
  IconFileZip,
  IconFolderOpen,
  IconFolderPlus,
  IconFolderSearch,
  IconLayoutGrid,
  IconList,
  IconPin,
  IconPinnedOff,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSearchOff,
  IconTrash,
  IconX,
} from "@tabler/icons-vue";
import { useWorkspaceStore, type Project } from "@/stores/workspace";
import { formatShortPath, type ProjectInspectInfo } from "@/lib/workspaceProjects";
import projectCard from "./projectCard.vue";
import projectLaunchCard from "./projectLaunchCard.vue";
import projectRow from "./projectRow.vue";

const viewModeStorageKey = "superAgentTv.projectsViewMode";
type FilterMode = "all" | "pinned" | "missing";
type SortMode = "lastOpened" | "name" | "created";
type ViewMode = "grid" | "list";

const props = defineProps<{
  disabled: boolean;
  loading: boolean;
  inspecting: boolean;
  workspaceRoot: string;
  inspectMap: Record<string, ProjectInspectInfo>;
  exportingDirectory: string;
  canRevealFolder: boolean;
}>();

const emit = defineEmits<{
  create: [];
  openExisting: [];
  refresh: [];
  open: [project: Project];
  rename: [project: Project];
  export: [project: Project];
  reveal: [project: Project];
  relocate: [project: Project];
  delete: [projects: Project[]];
}>();

const workspaceStore = useWorkspaceStore();
const searchQuery = ref("");
const activeFilter = ref<FilterMode>("all");
const sortMode = ref<SortMode>("lastOpened");
const viewMode = ref<ViewMode>(readSavedViewMode());
const batchMode = ref(false);
const selectedDirectories = ref<string[]>([]);
const dismissMissingNotice = ref(false);

function readSavedViewMode(): ViewMode {
  try {
    return localStorage.getItem(viewModeStorageKey) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function setViewMode(mode: ViewMode) {
  viewMode.value = mode;
  try {
    localStorage.setItem(viewModeStorageKey, mode);
  } catch {
    // 存储受限时忽略。
  }
}

function isProjectMissing(directory: string) {
  const info = props.inspectMap[directory];
  return info !== undefined && !info.exists;
}

const pinnedCount = computed(() => workspaceStore.projectList.filter(item => item.pinned).length);
const missingProjects = computed(() => workspaceStore.projectList.filter(item => isProjectMissing(item.directory)));

watch(() => missingProjects.value.length, count => {
  if (count === 0) {
    dismissMissingNotice.value = false;
    if (activeFilter.value === "missing") activeFilter.value = "all";
  }
});

watch(() => workspaceStore.projectList, list => {
  const existing = new Set(list.map(item => item.directory));
  selectedDirectories.value = selectedDirectories.value.filter(directory => existing.has(directory));
  if (!list.length) batchMode.value = false;
}, { deep: false });

const filteredProjects = computed(() => {
  const query = searchQuery.value.trim().toLowerCase();
  const list = workspaceStore.projectList.filter(project => {
    if (activeFilter.value === "pinned" && !project.pinned) return false;
    if (activeFilter.value === "missing" && !isProjectMissing(project.directory)) return false;
    if (!query) return true;
    const shortPath = formatShortPath(project.directory, props.workspaceRoot).toLowerCase();
    return project.name.toLowerCase().includes(query)
      || project.directory.toLowerCase().includes(query)
      || shortPath.includes(query);
  });

  return [...list].sort((left, right) => {
    const pinDiff = Number(!!right.pinned) - Number(!!left.pinned);
    if (pinDiff !== 0) return pinDiff;
    if (sortMode.value === "name") {
      return left.name.localeCompare(right.name, "zh-CN", { numeric: true });
    }
    if (sortMode.value === "created") {
      return (right.createdAt ?? right.lastOpenedAt) - (left.createdAt ?? left.lastOpenedAt);
    }
    return right.lastOpenedAt - left.lastOpenedAt;
  });
});

const countSummary = computed(() => {
  const total = workspaceStore.projectList.length;
  const shown = filteredProjects.value.length;
  if (searchQuery.value.trim() || activeFilter.value !== "all") return `${shown} / ${total}`;
  return `${total}`;
});

const selectedSet = computed(() => new Set(selectedDirectories.value));
const selectedProjects = computed(() => workspaceStore.projectList.filter(item => selectedSet.value.has(item.directory)));
const allVisibleSelected = computed(() => filteredProjects.value.length > 0 && filteredProjects.value.every(item => selectedSet.value.has(item.directory)));
const someVisibleSelected = computed(() => {
  if (!filteredProjects.value.length) return false;
  const selectedCount = filteredProjects.value.filter(item => selectedSet.value.has(item.directory)).length;
  return selectedCount > 0 && selectedCount < filteredProjects.value.length;
});
const allSelectedPinned = computed(() => selectedProjects.value.length > 0 && selectedProjects.value.every(item => item.pinned));

function toggleBatchMode() {
  if (batchMode.value) exitBatchMode();
  else batchMode.value = true;
}

function exitBatchMode() {
  batchMode.value = false;
  selectedDirectories.value = [];
}

function clearSelection() {
  selectedDirectories.value = [];
}

function toggleSelectProject(directory: string) {
  if (selectedSet.value.has(directory)) {
    selectedDirectories.value = selectedDirectories.value.filter(item => item !== directory);
  } else {
    selectedDirectories.value = [...selectedDirectories.value, directory];
  }
}

function toggleSelectAllVisible() {
  const visibleDirs = filteredProjects.value.map(item => item.directory);
  if (allVisibleSelected.value) {
    const removeSet = new Set(visibleDirs);
    selectedDirectories.value = selectedDirectories.value.filter(item => !removeSet.has(item));
  } else {
    selectedDirectories.value = [...new Set([...selectedDirectories.value, ...visibleDirs])];
  }
}

function batchTogglePin() {
  if (!selectedProjects.value.length) return;
  const nextPinned = !allSelectedPinned.value;
  workspaceStore.setPinnedProjects(selectedProjects.value.map(item => item.directory), nextPinned);
  ElMessage.success(nextPinned ? "已批量置顶选中项目" : "已取消选中项目置顶");
}

function resetFilters() {
  searchQuery.value = "";
  activeFilter.value = "all";
}

async function cleanMissingProjects() {
  const targets = missingProjects.value;
  if (!targets.length || props.disabled) return;
  const confirmed = await ElMessageBox.confirm(
    `确定一键移除 ${targets.length} 个目录已失效的项目记录吗？此操作仅清理列表中的无效记录。`,
    "清理失效项目",
    { type: "warning", confirmButtonText: "一键清理", cancelButtonText: "取消" },
  ).then(() => true, () => false);
  if (!confirmed) return;
  workspaceStore.removeProjects(targets.map(item => item.directory));
  ElMessage.success(t`已清理 ${targets.length} 个失效项目记录`);
}
</script>

<style lang="scss" scoped>
.projectsPage {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 1280px;
  margin: 0 auto;

  .projectsHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;

    .headerTitleGroup {
      display: flex;
      align-items: center;
      gap: 10px;

      .projectListTitle {
        margin: 0;
        font-size: 22px;
        font-weight: 600;
        line-height: 1.4;
      }

      .projectCountBadge {
        padding: 2px 9px;
        border-radius: 999px;
        background: var(--el-fill-color);
        color: var(--el-text-color-secondary);
        font-size: 12px;
        font-weight: 500;
        font-variant-numeric: tabular-nums;
        line-height: 1.5;
      }
    }

    .headerActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;

      .el-button {
        margin: 0;
      }

      .refreshButton {
        width: 34px;
        padding: 0;
      }
    }
  }

  .projectsToolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;

    .searchInput {
      flex: 1 1 240px;
      max-width: 360px;
    }

    .toolbarControls {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;

      .filterTabs {
        display: inline-flex;
        align-items: center;
        padding: 2px;
        border: 1px solid var(--el-border-color-lighter);
        border-radius: var(--ui-radius);
        background: var(--el-fill-color-light);

        .filterTab {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          height: 28px;
          padding: 0 10px;
          border: 0;
          border-radius: calc(var(--ui-radius) - 2px);
          background: transparent;
          color: var(--el-text-color-secondary);
          font: inherit;
          font-size: 13px;
          cursor: pointer;
          transition: background-color 0.15s, color 0.15s;

          .tabCount {
            font-size: 11px;
            font-variant-numeric: tabular-nums;
            opacity: 0.8;
          }

          &:hover:not(.active) {
            color: var(--el-text-color-primary);
          }

          &.active {
            background: var(--el-bg-color-overlay);
            color: var(--el-text-color-primary);
            font-weight: 500;
            box-shadow: var(--el-box-shadow-lighter);
          }

          &.warning {
            color: var(--el-color-warning-dark-2);

            &.active {
              background: var(--el-color-warning-light-9);
              color: var(--el-color-warning-dark-2);
            }
          }

          &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -1px; }
        }
      }

      .sortSelect {
        width: 124px;
      }

      .viewSwitch {
        display: inline-flex;
        align-items: center;
        padding: 2px;
        border: 1px solid var(--el-border-color-lighter);
        border-radius: var(--ui-radius);
        background: var(--el-fill-color-light);

        .viewButton {
          display: grid;
          place-items: center;
          width: 28px;
          height: 28px;
          padding: 0;
          border: 0;
          border-radius: calc(var(--ui-radius) - 2px);
          background: transparent;
          color: var(--el-text-color-secondary);
          cursor: pointer;
          transition: background-color 0.15s, color 0.15s;

          &:hover:not(.active) {
            color: var(--el-text-color-primary);
          }

          &.active {
            background: var(--el-bg-color-overlay);
            color: var(--el-text-color-primary);
            box-shadow: var(--el-box-shadow-lighter);
          }

          &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -1px; }
        }
      }

      .batchToggleButton {
        margin: 0;
      }
    }
  }

  .missingBanner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px;
    padding: 10px 14px;
    border: 1px solid var(--el-color-warning-light-5);
    border-radius: calc(var(--ui-radius) * 1.5);
    background: var(--el-color-warning-light-9);
    color: var(--el-color-warning-dark-2);
    font-size: 13px;

    .bannerContent {
      display: flex;
      align-items: center;
      gap: 8px;
      line-height: 1.5;

      svg { flex-shrink: 0; }
    }

    .bannerActions {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-inline-start: auto;

      .el-button { margin: 0; }
    }
  }

  .batchBar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    padding: 10px 14px;
    border: 1px solid var(--el-color-primary-light-5);
    border-radius: calc(var(--ui-radius) * 1.5);
    background: color-mix(in srgb, var(--el-color-primary-light-9) 80%, var(--el-bg-color-overlay));

    .batchSelection {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;

      .selectedSummary {
        color: var(--el-text-color-regular);
        font-size: 13px;
      }

      .el-button { margin: 0; }
    }

    .batchActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;

      .el-button { margin: 0; }
    }
  }

  .emptyState {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 64px 24px;
    border: 1px dashed var(--el-border-color);
    border-radius: calc(var(--ui-radius) * 2.5);
    background: color-mix(in srgb, var(--el-bg-color-overlay) 55%, transparent);
    text-align: center;

    &.compact {
      padding: 48px 24px;
    }

    .emptyIcon {
      display: grid;
      place-items: center;
      width: 64px;
      height: 64px;
      border-radius: 50%;
      background: var(--el-fill-color-light);
      color: var(--el-text-color-secondary);
    }

    h3 {
      margin: 4px 0 0;
      font-size: 17px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    p {
      max-width: 420px;
      margin: 0 0 8px;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 1.7;
    }

    .emptyActions {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      justify-content: center;
      gap: 10px;

      .el-button { margin: 0; }
    }
  }

  .projectItems {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr));
    grid-auto-rows: 1fr;
    gap: 18px;
  }

  .projectListRows {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  @media (max-width: 640px) {
    .projectsToolbar {
      .searchInput {
        max-width: none;
        flex-basis: 100%;
      }

      .toolbarControls {
        width: 100%;
        justify-content: space-between;
      }
    }
  }
}
</style>
