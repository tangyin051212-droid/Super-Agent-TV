<template>
  <el-dialog
    v-model="visible"
    class="createProjectDialog"
    title="新建项目"
    width="min(560px, 92vw)"
    alignCenter
    appendToBody
    :closeOnClickModal="!submitting"
    :closeOnPressEscape="!submitting"
    :showClose="!submitting"
    @opened="focusNameInput"
  >
    <div class="dialogForm">
      <div class="fieldGroup">
        <label class="fieldLabel" for="createProjectNameInput">项目名称</label>
        <el-input
          id="createProjectNameInput"
          ref="nameInput"
          v-model="projectName"
          placeholder="输入项目名称，例如：第一集分镜"
          :maxlength="120"
          :disabled="submitting"
          clearable
          @input="userEditedName = true"
          @keydown.enter.prevent="submit"
        />
        <p v-if="nameError" class="fieldError" role="alert">{{ nameError }}</p>
      </div>

      <div class="fieldGroup">
        <div class="fieldHeader">
          <label class="fieldLabel" for="createProjectDirectoryInput">项目文件夹位置</label>
          <el-button
            v-if="usingCustomParent"
            link
            type="primary"
            size="small"
            :disabled="submitting"
            @click="resetToDefaultParent"
          >
            恢复默认工作区
          </el-button>
        </div>
        <div class="locationRow">
          <el-input
            id="createProjectDirectoryInput"
            v-model="directoryInput"
            class="locationInput"
            :class="{ isHighlighted: folderPickedHighlight }"
            dir="ltr"
            :prefixIcon="IconFolder"
            :placeholder="loadingRoot ? '正在读取默认工作区…' : (resolvedWorkspaceRoot || '点击右侧按钮打开资源管理器选择文件夹')"
            :disabled="submitting"
            clearable
            @keydown.enter.prevent="submit"
          />
          <el-button
            class="browseButton"
            :icon="IconFolderOpen"
            :loading="!!picker?.selecting"
            :disabled="submitting"
            @click="chooseParentDirectory"
          >
            打开资源管理器
          </el-button>
        </div>
        <el-checkbox
          v-if="canUseSelectedDirectly"
          v-model="createSubfolder"
          class="subfolderOption"
          :disabled="submitting"
        >
          在所选位置下自动创建同名项目文件夹（取消勾选则直接使用所选空文件夹）
        </el-checkbox>
      </div>

      <div class="previewBox" :class="{ isHighlighted: folderPickedHighlight }">
        <span class="previewLabel">
          {{ createSubfolder || !canUseSelectedDirectly ? "将自动创建项目文件夹并初始化默认画布：" : "将直接在所选空文件夹内初始化默认画布：" }}
        </span>
        <code class="previewPath" dir="ltr" :title="previewFullPath">{{ previewFullPath || "—" }}</code>
      </div>

      <p v-if="submitError" class="submitError" role="alert"><errorNotice :message="submitError" /></p>
    </div>

    <template #footer>
      <div class="dialogFooter">
        <el-button
          class="existingButton"
          link
          :icon="IconFolderUp"
          :disabled="submitting"
          @click="handleOpenExisting"
        >
          打开已有项目文件夹
        </el-button>
        <div class="primaryActions">
          <el-button :disabled="submitting" @click="visible = false">取消</el-button>
          <el-button type="primary" :loading="submitting" :disabled="!!nameError || !projectName.trim() || busy" @click="submit">
            创建并进入
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
  <workspacePicker ref="picker" hideTrigger />
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import type { InputInstance } from "element-plus";
import { IconFolder, IconFolderOpen, IconFolderUp } from "@tabler/icons-vue";
import { useWorkspaceStore, type Project } from "@/stores/workspace";
import {
  extractErrorMessage,
  inspectWorkspaceProjects,
  joinPreviewPath,
  normalizePathForCompare,
  suggestProjectName,
  validateProjectName,
} from "@/lib/workspaceProjects";
import workspacePicker from "../../workspacePicker.vue";

const visible = defineModel<boolean>({ default: false });
const props = defineProps<{
  workspaceRoot?: string;
  busy?: boolean;
}>();
const emit = defineEmits<{
  created: [project: Project];
  openExisting: [];
}>();

const workspaceStore = useWorkspaceStore();
const picker = ref<InstanceType<typeof workspacePicker>>();
const nameInput = ref<InputInstance>();
const projectName = ref("");
const directoryInput = ref("");
const createSubfolder = ref(true);
const userEditedName = ref(false);
const folderPickedHighlight = ref(false);
const fetchedWorkspaceRoot = ref("");
const loadingRoot = ref(false);
const submitting = ref(false);
const submitError = ref("");
const touched = ref(false);
let controller = new AbortController();

onBeforeUnmount(() => controller.abort());

const resolvedWorkspaceRoot = computed(() => props.workspaceRoot || fetchedWorkspaceRoot.value);
const effectiveDirectory = computed(() => directoryInput.value.trim() || resolvedWorkspaceRoot.value);
const usingCustomParent = computed(() => {
  const typed = directoryInput.value.trim();
  if (!typed) return false;
  if (!resolvedWorkspaceRoot.value) return true;
  return normalizePathForCompare(typed) !== normalizePathForCompare(resolvedWorkspaceRoot.value);
});
const canUseSelectedDirectly = computed(() => usingCustomParent.value);
const nameError = computed(() => {
  if (!touched.value && !projectName.value) return "";
  return validateProjectName(projectName.value) ?? "";
});
const previewFullPath = computed(() => {
  if (canUseSelectedDirectly.value && !createSubfolder.value) return effectiveDirectory.value;
  return joinPreviewPath(effectiveDirectory.value, projectName.value);
});

watch(projectName, () => {
  touched.value = true;
  if (submitError.value) submitError.value = "";
});

watch(directoryInput, () => {
  if (submitError.value) submitError.value = "";
  if (!canUseSelectedDirectly.value) createSubfolder.value = true;
});

watch(createSubfolder, useSubfolder => {
  if (submitError.value) submitError.value = "";
  if (!useSubfolder && !userEditedName.value && directoryInput.value.trim()) {
    const folderName = directoryInput.value.trim().split(/[\\/]/).filter(Boolean).at(-1);
    if (folderName && !validateProjectName(folderName)) {
      projectName.value = folderName;
    }
  }
});

watch(visible, async opened => {
  if (!opened) {
    controller.abort();
    controller = new AbortController();
    return;
  }
  submitError.value = "";
  touched.value = false;
  userEditedName.value = false;
  folderPickedHighlight.value = false;
  createSubfolder.value = true;
  projectName.value = suggestProjectName(workspaceStore.projectList.map(item => item.name), "未命名项目");
  directoryInput.value = workspaceStore.lastParentDirectory || resolvedWorkspaceRoot.value || "";
  if (!resolvedWorkspaceRoot.value) {
    loadingRoot.value = true;
    try {
      const result = await inspectWorkspaceProjects([], controller.signal);
      fetchedWorkspaceRoot.value = result.workspaceRoot;
      if (!directoryInput.value.trim()) directoryInput.value = result.workspaceRoot;
    } catch {
      // 读取失败不阻断创建，用户可直接通过资源管理器选择目录。
    } finally {
      loadingRoot.value = false;
    }
  }
});

async function focusNameInput() {
  await nextTick();
  nameInput.value?.focus();
  nameInput.value?.select();
}

async function chooseParentDirectory() {
  if (submitting.value) return;
  const directory = await picker.value?.chooseDirectory(effectiveDirectory.value);
  if (!directory) return;
  directoryInput.value = directory;
  folderPickedHighlight.value = true;
  submitError.value = "";
  if (!createSubfolder.value && !userEditedName.value) {
    const folderName = directory.split(/[\\/]/).filter(Boolean).at(-1);
    if (folderName && !validateProjectName(folderName)) projectName.value = folderName;
  }
}

function resetToDefaultParent() {
  directoryInput.value = resolvedWorkspaceRoot.value || "";
  folderPickedHighlight.value = false;
  createSubfolder.value = true;
  submitError.value = "";
}

function handleOpenExisting() {
  if (submitting.value) return;
  visible.value = false;
  emit("openExisting");
}

async function submit() {
  touched.value = true;
  if (submitting.value || props.busy) return;
  const validation = validateProjectName(projectName.value);
  if (validation) return;
  submitting.value = true;
  submitError.value = "";
  try {
    const parentToUse = usingCustomParent.value ? directoryInput.value.trim() : "";
    const useDirectly = canUseSelectedDirectly.value && !createSubfolder.value;
    const created = await workspaceStore.createProject(
      projectName.value.trim(),
      parentToUse || undefined,
      controller.signal,
      useDirectly,
    );
    if (!useDirectly) workspaceStore.lastParentDirectory = parentToUse;
    visible.value = false;
    emit("created", created);
  } catch (error) {
    if (controller.signal.aborted) return;
    submitError.value = extractErrorMessage(error, "创建项目失败，请重试");
  } finally {
    submitting.value = false;
  }
}
</script>

<style lang="scss" scoped>
.dialogForm {
  display: flex;
  flex-direction: column;
  gap: 18px;

  .fieldGroup {
    display: flex;
    flex-direction: column;
    gap: 8px;

    .fieldHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .fieldLabel {
      color: var(--el-text-color-primary);
      font-size: 13px;
      font-weight: 500;
      line-height: 1.4;
    }

    .fieldError {
      margin: 0;
      color: var(--el-color-danger);
      font-size: 12px;
      line-height: 1.5;
    }

    .locationRow {
      display: flex;
      align-items: center;
      gap: 8px;

      .locationInput {
        flex: 1;
        min-width: 0;

        &.isHighlighted :deep(.el-input__wrapper) {
          box-shadow: 0 0 0 1px var(--el-color-primary) inset, 0 0 0 3px color-mix(in srgb, var(--el-color-primary) 16%, transparent);
          background-color: color-mix(in srgb, var(--el-color-primary) 7%, var(--el-bg-color-overlay));
        }
      }

      .browseButton {
        flex-shrink: 0;
        margin: 0;
      }
    }

    .subfolderOption {
      height: auto;
      margin-top: 2px;

      :deep(.el-checkbox__label) {
        white-space: normal;
        font-size: 12px;
        line-height: 1.5;
        color: var(--el-text-color-secondary);
      }
    }
  }

  .previewBox {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px 12px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--ui-radius);
    background: var(--el-fill-color-extra-light);
    transition: border-color 0.2s, background-color 0.2s;

    &.isHighlighted {
      border-color: var(--el-color-primary-light-5);
      background: color-mix(in srgb, var(--el-color-primary) 9%, var(--el-bg-color-overlay));
    }

    .previewLabel {
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.5;
    }

    .previewPath {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--el-text-color-primary);
      font-family: var(--el-font-family-monospace, monospace);
      font-size: 12px;
      line-height: 1.6;
    }
  }

  .submitError {
    margin: 0;
    color: var(--el-color-danger);
    font-size: 13px;
    line-height: 1.6;
  }
}

.dialogFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;

  .existingButton {
    margin: 0;
    padding-inline: 2px;
  }

  .primaryActions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-inline-start: auto;

    .el-button {
      margin: 0;
    }
  }
}
</style>
