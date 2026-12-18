<template>
  <el-dialog
    v-model="visible"
    class="deleteProjectDialog"
    :title="dialogTitle"
    width="min(540px, 92vw)"
    alignCenter
    appendToBody
    :closeOnClickModal="!deleting"
    :closeOnPressEscape="!deleting"
    :showClose="!deleting"
  >
    <div v-loading="checking" class="deleteBody">
      <p class="deleteSummary">
        <template v-if="projects.length === 1 && projects[0]">
          确定要删除项目“<strong>{{ projects[0].name }}</strong>”吗？默认仅从项目列表中移除记录，不会删除本地文件。
        </template>
        <template v-else>
          确定要删除选中的 <strong>{{ projects.length }}</strong> 个项目吗？默认仅从项目列表中移除记录，不会删除本地文件。
        </template>
      </p>

      <el-scrollbar v-if="items.length" class="targetListScroll" maxHeight="196px">
        <ul class="targetList">
          <li v-for="item in items" :key="item.project.directory" class="targetItem">
            <div class="targetMain">
              <span class="targetName" :title="item.project.name">{{ item.project.name }}</span>
              <span v-if="!item.canDeleteDisk" class="targetBadge">{{ item.shortBadge }}</span>
              <span v-else-if="!item.inWorkspaceRoot" class="targetBadge external">工作区外</span>
            </div>
            <span class="targetPath" dir="ltr" :title="item.project.directory">{{ formatShortPath(item.project.directory, workspaceRoot) }}</span>
            <span v-if="!item.canDeleteDisk && item.note" class="targetNote">{{ item.note }}</span>
          </li>
        </ul>
      </el-scrollbar>

      <div class="diskOptionCard" :class="{ active: deleteFiles, disabled: !deletableItems.length }">
        <el-checkbox v-model="deleteFiles" :disabled="deleting || checking || !deletableItems.length">
          <span class="optionTitle">
            同时永久删除本地项目文件夹
            <template v-if="projects.length > 1 && deletableItems.length > 0 && deletableItems.length < projects.length">
              （仅 {{ deletableItems.length }} 个可删除目录，其余仅移除记录）
            </template>
          </span>
        </el-checkbox>
        <p v-if="!deletableItems.length && !checking" class="optionHint">
          所选项目的目录已不存在或属于受保护目录，本次仅从项目列表移除记录。
        </p>
        <p v-else-if="!deleteFiles" class="optionHint">
          保留磁盘文件夹，之后可随时通过“打开已有项目”重新导入。
        </p>
      </div>

      <el-alert
        v-if="deleteFiles && deletableItems.length"
        type="error"
        :closable="false"
        showIcon
        :title="deletableItems.length === 1 ? '警告：文件夹内的画布与所有素材将被永久删除且无法恢复' : `警告：以下 ${deletableItems.length} 个项目文件夹及其所有画布与素材将被永久删除且无法恢复`"
      />

      <div v-if="requiresTypedConfirmation" class="confirmInputBox">
        <label class="confirmLabel" for="deleteConfirmKeywordInput">
          包含默认工作区之外的自定义文件夹，请输入 <strong>{{ confirmKeyword }}</strong> 以确认永久删除：
        </label>
        <el-input
          id="deleteConfirmKeywordInput"
          v-model="confirmInput"
          :placeholder="confirmKeyword"
          :disabled="deleting"
          @keydown.enter.prevent="confirmDelete"
        />
      </div>

      <el-alert
        v-if="errorMessage"
        type="error"
        :closable="false"
        :title="errorMessage"
      />
    </div>

    <template #footer>
      <div class="dialogFooter">
        <el-button :disabled="deleting" @click="visible = false">取消</el-button>
        <el-button
          :type="deleteFiles ? 'danger' : 'primary'"
          :loading="deleting"
          :disabled="checking || !projects.length || (requiresTypedConfirmation && confirmInput.trim() !== confirmKeyword)"
          @click="confirmDelete"
        >
          {{ confirmButtonText }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import { t } from "@super-agent-tv/i18n/vue";
import { useWorkspaceStore, type Project } from "@/stores/workspace";
import {
  extractErrorMessage,
  formatShortPath,
  inspectWorkspaceProjects,
  isParentDirectoryOfAny,
  removeWorkspaceDirectory,
  type ProjectInspectInfo,
} from "@/lib/workspaceProjects";

const visible = defineModel<boolean>({ default: false });
const props = defineProps<{
  projects: Project[];
  inspectMap: Record<string, ProjectInspectInfo>;
  allDirectories: string[];
  workspaceRoot?: string;
}>();
const emit = defineEmits<{
  deleted: [directories: string[]];
}>();

const workspaceStore = useWorkspaceStore();
const deleteFiles = ref(false);
const confirmInput = ref("");
const checking = ref(false);
const deleting = ref(false);
const errorMessage = ref("");
const localInspectMap = ref<Record<string, ProjectInspectInfo>>({});
const confirmKeyword = "确认删除";
let controller = new AbortController();

onBeforeUnmount(() => controller.abort());

const dialogTitle = computed(() => props.projects.length > 1
  ? t`批量删除项目（${props.projects.length} 个）`
  : "删除项目");

const mergedInspectMap = computed<Record<string, ProjectInspectInfo>>(() => ({
  ...props.inspectMap,
  ...localInspectMap.value,
}));

const items = computed(() => props.projects.map(project => {
  const info = mergedInspectMap.value[project.directory];
  const containsChild = isParentDirectoryOfAny(project.directory, props.allDirectories);
  if (!info) {
    return {
      project,
      canDeleteDisk: false,
      inWorkspaceRoot: false,
      shortBadge: "检查中",
      note: "",
    };
  }
  if (!info.exists) {
    return {
      project,
      canDeleteDisk: false,
      inWorkspaceRoot: false,
      shortBadge: "目录失效",
      note: "文件夹不存在，仅从列表移除",
    };
  }
  if (!info.canDeleteDirectory) {
    return {
      project,
      canDeleteDisk: false,
      inWorkspaceRoot: info.inWorkspaceRoot,
      shortBadge: info.isWorkspaceRoot ? "工作区根目录" : "受保护目录",
      note: info.deleteReason || "受保护目录不能删除，仅从列表移除",
    };
  }
  if (containsChild) {
    return {
      project,
      canDeleteDisk: false,
      inWorkspaceRoot: info.inWorkspaceRoot,
      shortBadge: "含子项目",
      note: "该目录包含列表中的其他项目，为防误删仅从列表移除",
    };
  }
  return {
    project,
    canDeleteDisk: true,
    inWorkspaceRoot: info.inWorkspaceRoot,
    shortBadge: "",
    note: "",
  };
}));

const deletableItems = computed(() => items.value.filter(item => item.canDeleteDisk));
const hasExternalDeletable = computed(() => deletableItems.value.some(item => !item.inWorkspaceRoot));
const requiresTypedConfirmation = computed(() => deleteFiles.value && hasExternalDeletable.value);

const confirmButtonText = computed(() => {
  if (deleteFiles.value && deletableItems.value.length) {
    return props.projects.length > 1 ? `彻底删除（含 ${deletableItems.value.length} 个文件夹）` : "彻底删除（含文件）";
  }
  return props.projects.length > 1 ? `移除 ${props.projects.length} 个项目` : "仅从列表移除";
});

watch(visible, async opened => {
  if (!opened) {
    controller.abort();
    controller = new AbortController();
    return;
  }
  deleteFiles.value = false;
  confirmInput.value = "";
  errorMessage.value = "";
  localInspectMap.value = {};
  const missingDirs = props.projects
    .map(project => project.directory)
    .filter(directory => !props.inspectMap[directory]);
  if (!missingDirs.length) return;
  checking.value = true;
  try {
    const result = await inspectWorkspaceProjects(missingDirs, controller.signal);
    localInspectMap.value = result.items;
  } catch {
    // 补查失败时默认仅允许从列表移除，保证安全。
  } finally {
    checking.value = false;
  }
});

async function confirmDelete() {
  if (deleting.value || checking.value || !props.projects.length) return;
  if (requiresTypedConfirmation.value && confirmInput.value.trim() !== confirmKeyword) return;
  deleting.value = true;
  errorMessage.value = "";
  try {
    if (!deleteFiles.value || !deletableItems.value.length) {
      const removed = props.projects.map(project => project.directory);
      workspaceStore.removeProjects(removed);
      emit("deleted", removed);
      visible.value = false;
      ElMessage.success(removed.length > 1 ? t`已从列表移除 ${removed.length} 个项目` : "已从项目列表移除");
      return;
    }

    const removedDirectories: string[] = [];
    const failures: string[] = [];

    for (const item of items.value) {
      if (!item.canDeleteDisk) {
        removedDirectories.push(item.project.directory);
        continue;
      }
      try {
        await removeWorkspaceDirectory(item.project.directory, controller.signal);
        removedDirectories.push(item.project.directory);
      } catch (error) {
        if (controller.signal.aborted) return;
        failures.push(`${item.project.name}：${extractErrorMessage(error, "删除文件夹失败")}`);
      }
    }

    if (removedDirectories.length) {
      workspaceStore.removeProjects(removedDirectories);
      emit("deleted", removedDirectories);
    }

    if (failures.length) {
      errorMessage.value = failures.length === 1
        ? failures[0]!
        : `部分项目删除失败（${failures.length} 个）：${failures[0]}`;
      return;
    }

    visible.value = false;
    ElMessage.success(removedDirectories.length > 1
      ? t`已删除 ${removedDirectories.length} 个项目`
      : "项目及本地文件夹已删除");
  } finally {
    deleting.value = false;
  }
}
</script>

<style lang="scss" scoped>
.deleteBody {
  display: flex;
  flex-direction: column;
  gap: 14px;

  .deleteSummary {
    margin: 0;
    color: var(--el-text-color-regular);
    font-size: 14px;
    line-height: 1.7;
  }

  .targetListScroll {
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-extra-light);

    .targetList {
      margin: 0;
      padding: 6px;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 4px;

      .targetItem {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 8px 10px;
        border-radius: calc(var(--ui-radius) * 0.75);
        background: var(--el-bg-color-overlay);

        .targetMain {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;

          .targetName {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
            font-size: 13px;
            font-weight: 600;
            color: var(--el-text-color-primary);
          }

          .targetBadge {
            flex-shrink: 0;
            padding: 1px 6px;
            border-radius: 999px;
            background: var(--el-fill-color);
            color: var(--el-text-color-secondary);
            font-size: 11px;
            line-height: 1.5;

            &.external {
              background: var(--el-color-warning-light-9);
              color: var(--el-color-warning-dark-2);
            }
          }
        }

        .targetPath {
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: var(--el-text-color-secondary);
          font-family: var(--el-font-family-monospace, monospace);
          font-size: 12px;
          line-height: 1.5;
        }

        .targetNote {
          color: var(--el-color-warning-dark-2);
          font-size: 12px;
          line-height: 1.5;
        }
      }
    }
  }

  .diskOptionCard {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px 14px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-extra-light);
    transition: border-color 0.2s, background-color 0.2s;

    &.active {
      border-color: var(--el-color-danger-light-5);
      background: var(--el-color-danger-light-9);
    }

    &.disabled {
      opacity: 0.75;
    }

    .optionTitle {
      font-size: 13px;
      font-weight: 500;
      color: var(--el-text-color-primary);
    }

    .optionHint {
      margin: 0;
      padding-inline-start: 24px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.6;
    }
  }

  .confirmInputBox {
    display: flex;
    flex-direction: column;
    gap: 8px;

    .confirmLabel {
      color: var(--el-text-color-primary);
      font-size: 13px;
      line-height: 1.5;
    }
  }
}

.dialogFooter {
  display: flex;
  justify-content: flex-end;
  gap: 8px;

  .el-button {
    margin: 0;
  }
}
</style>
