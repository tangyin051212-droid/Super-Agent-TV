<template>
  <el-button v-if="!hideTrigger" class="workspaceButton" :class="{ hasSelection: !!selectedDirectory }" text :icon="IconFolder" :loading="selecting" :disabled="loading || disabled" :title="selectedDirectory || '选择工作目录'" aria-label="选择工作目录" @click="chooseDirectory()">
    <span class="directoryName">{{ selectedDirectory ? selectedDirectory.split(/[\\/]/).filter(Boolean).at(-1) || selectedDirectory : '工作目录' }}</span>
    <component :is="dialogVisible ? IconChevronUp : IconChevronDown" :size="14" aria-hidden="true" />
  </el-button>
  <el-dialog v-model="dialogVisible" :title="dialogTitle" width="min(740px, 94vw)" appendToBody :closeOnClickModal="!editing" :closeOnPressEscape="!editing" :showClose="!editing" @close="finishSelection?.(null)">
    <div class="workspaceBrowser">
      <div v-if="listing?.localBrowser && listing.quickLocations.length" class="quickBar" role="navigation" aria-label="快速访问位置">
        <button
          v-for="item in listing.quickLocations"
          :key="item.absolutePath"
          class="quickChip"
          :class="{ active: isCurrentLocation(item.absolutePath) }"
          type="button"
          :disabled="loading || editing"
          :title="item.absolutePath"
          @click="loadDirectory({ absolutePath: item.absolutePath })"
        >
          <icon-device-desktop v-if="item.kind === 'drive'" :size="14" aria-hidden="true" />
          <icon-home v-else-if="item.kind === 'workspace'" :size="14" aria-hidden="true" />
          <icon-folder v-else :size="14" aria-hidden="true" />
          <span>{{ item.label }}</span>
        </button>
      </div>
      <div class="directoryHeader">
        <el-button
          :icon="IconArrowLeft"
          circle
          :disabled="loading || editing || !canGoUp"
          aria-label="上一级目录"
          title="上一级目录"
          @click="goParentDirectory"
        />
        <el-input
          v-if="listing?.localBrowser"
          v-model="addressInput"
          class="addressInput"
          dir="ltr"
          placeholder="输入或粘贴完整文件夹路径，回车跳转"
          aria-label="当前文件夹路径"
          :disabled="loading || editing"
          @keydown.enter.prevent="jumpToAddress"
        >
          <template #append>
            <el-button :disabled="loading || editing || !addressInput.trim()" @click="jumpToAddress">前往</el-button>
          </template>
        </el-input>
        <el-text v-else class="directoryPath" truncated :title="listing?.absolutePath">
          {{ !publicWeb && isLocalMobile ? '手机工作区' : '服务器工作区' }}{{ listing?.path ? ` / ${listing.path}` : '' }}
        </el-text>
        <el-button :icon="IconFolderPlus" :disabled="loading || editing || !listing || !!browseError" @click="manageEntry('mkdir')">新建文件夹</el-button>
      </div>
      <el-alert v-if="browseError" type="error" :closable="false"><template #title><errorNotice :message="browseError" /></template></el-alert>
      <el-table
        v-loading="loading"
        class="directoryTable"
        :data="listing?.entries ?? []"
        :rowClassName="getRowClassName"
        height="320"
        emptyText="当前目录为空"
        @rowClick="handleRowClick"
        @rowDblclick="handleRowDblclick"
      >
        <el-table-column label="名称（单击选中，双击进入文件夹）" minWidth="220">
          <template #default="{ row }">
            <div v-if="row.type === 'directory'" class="folderRowCell" :class="{ isSelected: isEntrySelected(row as WorkspaceEntry) }" :title="row.name">
              <icon-folder-filled v-if="isEntrySelected(row as WorkspaceEntry)" class="folderIcon active" :size="18" aria-hidden="true" />
              <icon-folder v-else class="folderIcon" :size="18" aria-hidden="true" />
              <span class="folderLabel">{{ row.name }}</span>
              <span v-if="isEntrySelected(row as WorkspaceEntry)" class="selectedPill">
                <icon-check :size="12" aria-hidden="true" />
                <span>已选中</span>
              </span>
            </div>
            <span v-else class="fileName" :title="row.name"><icon-file :size="18" aria-hidden="true" /><span>{{ row.name }}</span></span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="180" align="right">
          <template #default="{ row }">
            <el-button v-if="row.type === 'directory'" link type="primary" :disabled="loading || editing" :aria-label="`进入 ${row.name}`" @click.stop="enterDirectory(row as WorkspaceEntry)">进入</el-button>
            <el-button link :disabled="loading || editing" :aria-label="`重命名 ${row.name}`" @click.stop="manageEntry('rename', row as WorkspaceEntry)">重命名</el-button>
            <el-button link type="danger" :disabled="loading || editing" :aria-label="`删除 ${row.name}`" @click.stop="manageEntry('remove', row as WorkspaceEntry)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="listing && !browseError" class="selectionStatus" :class="{ hasEntry: !!selectedEntry }">
        <span class="selectionTag">{{ selectedEntry ? "已选文件夹" : "当前目录" }}</span>
        <code class="selectionPath" dir="ltr" :title="confirmTargetPath">{{ confirmTargetPath }}</code>
        <el-button v-if="selectedEntry" link size="small" :disabled="loading || editing" @click="selectedEntryPath = ''">取消选中</el-button>
      </div>
    </div>
    <template #footer>
      <el-button :disabled="editing" @click="dialogVisible = false">取消</el-button>
      <el-button type="primary" :disabled="loading || editing || !listing || !!browseError" @click="confirmDirectory">
        {{ selectedEntry ? `选择“${selectedEntry.name}”` : "选择当前目录" }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import axios from "axios";
import { translate } from "@super-agent-tv/i18n/vue";
import { computed, onBeforeUnmount, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import {
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconDeviceDesktop,
  IconFile,
  IconFolder,
  IconFolderFilled,
  IconFolderPlus,
  IconHome,
} from "@tabler/icons-vue";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import { actualPlatform, isLocalMobile } from "@/lib/platform";
import { publicWeb } from "@/stores/multiTenant";
import { joinPreviewPath, normalizePathForCompare } from "@/lib/workspaceProjects";

type WorkspaceEntry = { name: string; path: string; type: "file" | "directory" };
type QuickLocation = { label: string; absolutePath: string; kind: "workspace" | "folder" | "drive" };
type DirectoryListing = {
  path: string;
  absolutePath: string;
  parent: string | null;
  parentAbsolutePath?: string | null;
  localBrowser?: boolean;
  workspaceRoot?: string;
  quickLocations: QuickLocation[];
  entries: WorkspaceEntry[];
};

const selectedDirectory = defineModel<string>({ default: "" });
const props = defineProps<{ disabled?: boolean; hideTrigger?: boolean }>();
const dialogVisible = ref(false);
const selecting = ref(false);
const loading = ref(false);
const editing = ref(false);
const listing = ref<DirectoryListing>();
const addressInput = ref("");
const selectedEntryPath = ref("");
const browseError = ref("");
let finishSelection: ((directory: string | null) => void) | undefined;
onBeforeUnmount(() => finishSelection?.(null));
defineExpose({ chooseDirectory, selecting });

const dialogTitle = computed(() => {
  if (listing.value?.localBrowser) return "选择本地文件夹";
  return !publicWeb.value && isLocalMobile ? "选择手机工作目录" : "选择服务器工作目录";
});

const canGoUp = computed(() => {
  if (!listing.value) return false;
  if (listing.value.localBrowser) return Boolean(listing.value.parentAbsolutePath);
  return Boolean(listing.value.path);
});

const selectedEntry = computed(() => {
  if (!selectedEntryPath.value || !listing.value) return null;
  return listing.value.entries.find(entry => entry.type === "directory" && entry.path === selectedEntryPath.value) ?? null;
});

const confirmTargetPath = computed(() => {
  if (!listing.value) return "";
  if (selectedEntry.value) return joinPreviewPath(listing.value.absolutePath, selectedEntry.value.name);
  return listing.value.absolutePath;
});

function isCurrentLocation(absolutePath: string) {
  if (!listing.value?.absolutePath) return false;
  return normalizePathForCompare(listing.value.absolutePath) === normalizePathForCompare(absolutePath);
}

function isEntrySelected(entry: WorkspaceEntry) {
  return entry.type === "directory" && selectedEntryPath.value === entry.path;
}

function getRowClassName({ row }: { row: WorkspaceEntry }) {
  if (row.type !== "directory") return "fileEntryRow";
  return isEntrySelected(row) ? "folderEntryRow selectedEntryRow" : "folderEntryRow";
}

function handleRowClick(row: WorkspaceEntry) {
  if (loading.value || editing.value || row.type !== "directory") return;
  selectedEntryPath.value = selectedEntryPath.value === row.path ? "" : row.path;
}

function handleRowDblclick(row: WorkspaceEntry) {
  if (loading.value || editing.value || row.type !== "directory") return;
  enterDirectory(row);
}

async function chooseDirectory(initialDirectory?: string): Promise<string | null> {
  if (selecting.value || loading.value || props.disabled) return null;
  selecting.value = true;
  const startDir = typeof initialDirectory === "string" && initialDirectory.trim()
    ? initialDirectory.trim()
    : selectedDirectory.value.trim();
  try {
    if (!publicWeb.value && actualPlatform.isLocalDesktop) {
      const { data } = await axios.post<{ data: { directory: string | null } }>("/api/desktop/selectDirectory", null, { headers: { "x-super-agent-tv-desktop": "1" } });
      if (data.data.directory) selectedDirectory.value = data.data.directory;
      return data.data.directory;
    }
    if (!publicWeb.value) {
      const { data } = await axios.post<{ code: number; data: { native: boolean; directory: string | null } }>(
        "/api/workspaces/selectDirectory",
        startDir ? { initialDirectory: startDir } : {},
        { headers: { "x-super-agent-tv-workspace": "1" } },
      );
      if (data.data.native) {
        if (data.data.directory) selectedDirectory.value = data.data.directory;
        return data.data.directory;
      }
    }
    selectedEntryPath.value = "";
    dialogVisible.value = true;
    void loadInitialDirectory(startDir);
    return await new Promise<string | null>(resolve => { finishSelection = resolve; });
  } catch (error) {
    ElMessage.error(axios.isAxiosError<{ message?: string }>(error) ? error.response?.data?.message || "无法打开文件夹选择器，请重试" : "无法打开文件夹选择器，请重试");
    return null;
  }
  finally { selecting.value = false; finishSelection = undefined; }
}

async function loadInitialDirectory(startDir: string) {
  if (startDir && !publicWeb.value) {
    const ok = await loadDirectory({ absolutePath: startDir }, true);
    if (ok) return;
  }
  await loadDirectory({ path: "" });
}

async function loadDirectory(target: { path?: string; absolutePath?: string }, silentFallback = false, selectFolderName?: string): Promise<boolean> {
  if (loading.value) return false;
  loading.value = true;
  browseError.value = "";
  selectedEntryPath.value = "";
  try {
    const params = target.absolutePath ? { absolutePath: target.absolutePath } : { path: target.path ?? "" };
    const { data } = await axios.get<{ code: number; data: Omit<DirectoryListing, "entries">; message: string }>("/api/workspaces/list", {
      params,
      headers: { "x-super-agent-tv-workspace": "1" },
    });
    if (data.code !== 200) throw new Error(data.message);
    const meta = {
      ...data.data,
      quickLocations: data.data.quickLocations ?? [],
    };
    listing.value = { ...meta, entries: [] };
    addressInput.value = meta.absolutePath;
    const { entries } = await useWorkspaceFiles(meta.absolutePath).list();
    const sortedEntries = entries.sort((a, b) => Number(b.type === "directory") - Number(a.type === "directory") || a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    listing.value = { ...meta, entries: sortedEntries };
    if (selectFolderName) {
      const matched = sortedEntries.find(item => item.type === "directory" && item.name === selectFolderName);
      if (matched) selectedEntryPath.value = matched.path;
    }
    return true;
  } catch (err) {
    if (!silentFallback) {
      browseError.value = axios.isAxiosError<{ message?: string }>(err) ? err.response?.data?.message || "读取目录失败，请重试" : "读取目录失败，请重试";
    }
    return false;
  } finally { loading.value = false; }
}

function goParentDirectory() {
  if (!listing.value || !canGoUp.value) return;
  const previousFolderName = listing.value.absolutePath.split(/[\\/]/).filter(Boolean).at(-1);
  if (listing.value.localBrowser && listing.value.parentAbsolutePath) {
    void loadDirectory({ absolutePath: listing.value.parentAbsolutePath }, false, previousFolderName);
  } else {
    void loadDirectory({ path: listing.value.parent ?? "" }, false, previousFolderName);
  }
}

function enterDirectory(entry: WorkspaceEntry) {
  if (!listing.value) return;
  if (listing.value.localBrowser) {
    void loadDirectory({ absolutePath: joinPreviewPath(listing.value.absolutePath, entry.name) });
  } else {
    void loadDirectory({ path: [listing.value.path, entry.path].filter(Boolean).join("/") });
  }
}

function jumpToAddress() {
  const target = addressInput.value.trim();
  if (!target || loading.value || editing.value) return;
  void loadDirectory({ absolutePath: target });
}

async function manageEntry(action: "mkdir" | "rename" | "remove", entry?: WorkspaceEntry) {
  const directory = listing.value;
  if (!directory || loading.value || editing.value || browseError.value || (action !== "mkdir" && !entry)) return;
  const files = useWorkspaceFiles(directory.absolutePath);
  editing.value = true;
  let highlightAfterReload: string | undefined;
  try {
    if (action === "remove" && entry) {
      await ElMessageBox.confirm(entry.type === "directory"
        ? `确定删除文件夹“${entry.name}”及其全部内容？此操作无法撤销。`
        : `确定删除文件“${entry.name}”？此操作无法撤销。`, "删除确认", {
        type: "warning", confirmButtonText: "删除", cancelButtonText: "取消",
      });
      await files.remove(entry.path, entry.type === "directory");
    } else {
      const { value } = await ElMessageBox.prompt("请输入名称", action === "mkdir" ? "新建文件夹" : "重命名", {
        inputValue: entry?.name ?? "新建文件夹",
        inputValidator: value => {
          const name = value?.trim();
          return !!name && name !== "." && name !== ".." && !/[\\/:*?"<>|\u0000-\u001f]/.test(name) || translate("请输入有效的单个文件或文件夹名称");
        },
        confirmButtonText: action === "mkdir" ? "创建" : "保存", cancelButtonText: "取消",
      });
      const name = value.trim();
      if (action === "mkdir") {
        await files.mkdir(name);
        highlightAfterReload = name;
      } else if (entry && name !== entry.name) {
        await files.rename(entry.path, name);
        if (entry.type === "directory") highlightAfterReload = name;
      } else {
        return;
      }
    }
    if (entry?.type === "directory") {
      const path = `${directory.absolutePath.replaceAll("\\", "/").replace(/\/$/, "")}/${entry.path}`;
      const selected = selectedDirectory.value.replaceAll("\\", "/").replace(/\/$/, "");
      if (selected === path || selected.startsWith(`${path}/`)) selectedDirectory.value = "";
    }
    if (directory.localBrowser) await loadDirectory({ absolutePath: directory.absolutePath }, false, highlightAfterReload);
    else await loadDirectory({ path: directory.path }, false, highlightAfterReload);
  } catch (error) {
    if (error !== "cancel" && error !== "close") ElMessage.error(axios.isAxiosError<{ message?: string }>(error)
      ? error.response?.data?.message || "操作失败，请重试" : error instanceof Error ? error.message : "操作失败，请重试");
  } finally { editing.value = false; }
}

function confirmDirectory() {
  if (loading.value || editing.value || !listing.value || browseError.value) return;
  const target = confirmTargetPath.value;
  if (!target) return;
  selectedDirectory.value = target;
  finishSelection?.(target);
  dialogVisible.value = false;
}
</script>

<style lang="scss" scoped>
.workspaceButton {
  max-width: min(340px, 100%);

  &.hasSelection {
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    color: var(--el-color-primary);
    font-weight: 500;
  }

  :deep(> span) { min-width: 0; gap: 6px; }
  .directoryName { overflow: hidden; text-overflow: ellipsis; }
  svg { flex-shrink: 0; }
}

.workspaceBrowser {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .quickBar {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;

    .quickChip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 28px;
      padding: 0 10px;
      border: 1px solid var(--el-border-color-lighter);
      border-radius: 999px;
      background: var(--el-fill-color-light);
      color: var(--el-text-color-regular);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      transition: border-color 0.15s, background-color 0.15s, color 0.15s;

      &:hover:not(:disabled) {
        border-color: var(--el-color-primary-light-5);
        color: var(--el-color-primary);
      }

      &.active {
        border-color: var(--el-color-primary);
        background: var(--el-color-primary-light-9);
        color: var(--el-color-primary);
        font-weight: 500;
      }

      &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
      &:disabled { opacity: 0.6; cursor: not-allowed; }
    }
  }

  .directoryHeader {
    display: flex;
    align-items: center;
    gap: 10px;

    .addressInput { flex: 1; min-width: 0; }
    .directoryPath { flex: 1; min-width: 0; }
    > .el-button { flex-shrink: 0; margin: 0; }
  }

  .directoryTable {
    :deep(.folderEntryRow) {
      cursor: pointer;
      user-select: none;
      transition: background-color 0.15s;
    }

    :deep(.selectedEntryRow > td.el-table__cell) {
      background: color-mix(in srgb, var(--el-color-primary) 14%, var(--el-bg-color-overlay)) !important;
    }

    :deep(.selectedEntryRow > td.el-table__cell:first-child) {
      box-shadow: inset 3px 0 0 var(--el-color-primary);
    }

    :deep(.selectedEntryRow:hover > td.el-table__cell) {
      background: color-mix(in srgb, var(--el-color-primary) 20%, var(--el-bg-color-overlay)) !important;
    }

    .folderRowCell {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      color: var(--el-text-color-regular);

      .folderIcon {
        flex-shrink: 0;
        color: var(--el-text-color-secondary);

        &.active {
          color: var(--el-color-primary);
        }
      }

      .folderLabel {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      &.isSelected {
        color: var(--el-color-primary);
        font-weight: 600;
      }

      .selectedPill {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        gap: 3px;
        padding: 1px 7px;
        border-radius: 999px;
        background: var(--el-color-primary);
        color: var(--el-color-white);
        font-size: 11px;
        font-weight: 500;
        line-height: 1.5;
      }
    }
  }

  .fileName {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--el-text-color-secondary);
    svg { flex-shrink: 0; color: var(--el-text-color-placeholder); }
    span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  }

  .selectionStatus {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-extra-light);

    &.hasEntry {
      border-color: var(--el-color-primary-light-5);
      background: color-mix(in srgb, var(--el-color-primary) 10%, var(--el-bg-color-overlay));

      .selectionTag {
        background: var(--el-color-primary);
        color: var(--el-color-white);
      }
    }

    .selectionTag {
      flex-shrink: 0;
      padding: 1px 8px;
      border-radius: 999px;
      background: var(--el-fill-color);
      color: var(--el-text-color-secondary);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.6;
    }

    .selectionPath {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--el-text-color-primary);
      font-family: var(--el-font-family-monospace, monospace);
      font-size: 12px;
    }

    .el-button {
      flex-shrink: 0;
      margin: 0;
    }
  }
}
</style>
