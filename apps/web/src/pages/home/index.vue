<template>
  <div class="home" :class="{ sidebarCollapsed }" :inert="creating || opening || workspaceStore.projectLoadingVisible">
    <bg class="pageBackground" :scrollTop="backgroundScrollTop" />
    <aside id="homeSidebar" class="homeSidebar" aria-label="首页侧栏">
      <div class="sidebarHeader">
        <div class="sidebarBrand">
          <el-image class="sidebarLogo" :src="brandLogoUrl" fit="contain" alt="Super-Agent-TV" />
          <span class="brandName">Super-Agent-TV</span>
        </div>
        <button class="sidebarToggle" type="button" :aria-label="sidebarCollapsed ? '展开侧栏' : '收起侧栏'" :title="sidebarCollapsed ? '展开侧栏' : '收起侧栏'" :aria-expanded="!sidebarCollapsed" aria-controls="homeSidebar" @click="sidebarCollapsed = !sidebarCollapsed">
          <icon-layout-sidebar-left-expand v-if="sidebarCollapsed" :size="18" aria-hidden="true" />
          <icon-layout-sidebar-left-collapse v-else :size="18" aria-hidden="true" />
        </button>
      </div>
      <nav class="sidebarNav" aria-label="首页导航">
        <button v-for="section in homeSections" :key="section.id" class="sidebarItem" :class="{ active: activeSection === section.id }" type="button" :aria-current="activeSection === section.id ? 'page' : undefined" :aria-label="translate(section.label)" :title="translate(section.label)" @click="showSection(section.id)">
          <component :is="section.icon" :size="18" aria-hidden="true" />
          <span class="sidebarText">{{ translate(section.label) }}</span>
        </button>
        <button v-if="currentUser?.role !== 'user'" class="sidebarItem" :class="{ active: activeSection === 'assets' }" type="button" :aria-current="activeSection === 'assets' ? 'page' : undefined" aria-label="素材库" title="素材库" @click="showSection('assets')">
          <icon-library-photo :size="18" aria-hidden="true" />
          <span class="sidebarText">素材库</span>
        </button>
        <button v-if="!publicWeb" class="sidebarItem" :class="{ active: activeSection === 'pluginMarket' }" type="button" :aria-current="activeSection === 'pluginMarket' ? 'page' : undefined" aria-label="插件管理" title="插件管理" @click="showSection('pluginMarket')">
          <icon-building-store :size="18" aria-hidden="true" />
          <span class="sidebarText">插件管理</span>
        </button>
        <hr v-if="currentUser?.role !== 'user'" class="sidebarDivider" />
        <button class="sidebarItem" :class="{ active: activeSection === 'trumanMap' }" type="button" :aria-current="activeSection === 'trumanMap' ? 'page' : undefined" aria-label="白模预演 TrumanMap" title="白模预演 TrumanMap" @click="showSection('trumanMap')">
          <icon-cube :size="18" aria-hidden="true" />
          <span class="sidebarText">白模预演</span>
        </button>
      </nav>
      <div class="sidebarFooter">
        <homeAccount :collapsed="sidebarCollapsed" @openSettings="settingsVisible = true" />
      </div>
    </aside>
    <el-scrollbar v-show="activeSection !== 'assets'" ref="pageScroll" class="pageScroll" @scroll="backgroundScrollTop = $event.scrollTop">
      <div class="pageBody">
        <el-main class="pageContent">
          <homePage
            v-show="activeSection === 'home'"
            :disabled="creating || opening"
            :loading="creating"
            :workspaceRoot="workspaceRoot"
            :inspectMap="inspectMap"
            :exportingDirectory="exportingDirectory"
            :canRevealFolder="canRevealFolder"
            @create="createProject"
            @openExisting="openExistingProject"
            @open="openProject"
            @rename="renameProject"
            @export="exportProject"
            @reveal="revealProject"
            @relocate="relocateProject"
            @delete="requestDeleteProjects"
            @showSection="showSection"
          />
          <projectsPage
            v-show="activeSection === 'projects'"
            :disabled="creating || opening"
            :loading="creating || !!relocationPicker?.selecting"
            :inspecting="inspecting"
            :workspaceRoot="workspaceRoot"
            :inspectMap="inspectMap"
            :exportingDirectory="exportingDirectory"
            :canRevealFolder="canRevealFolder"
            @create="openCreateDialog"
            @openExisting="openExistingProject"
            @refresh="refreshProjectStates(true)"
            @open="openProject"
            @rename="renameProject"
            @export="exportProject"
            @reveal="revealProject"
            @relocate="relocateProject"
            @delete="requestDeleteProjects"
          />
          <section v-if="!publicWeb && activeSection === 'pluginMarket'" class="marketPage" aria-labelledby="marketTitle">
            <h2 id="marketTitle">插件管理</h2>
            <pluginMarket />
          </section>
          <trumanMapPage v-show="activeSection === 'trumanMap'" />
        </el-main>
      </div>
    </el-scrollbar>
    <!-- 素材库自带内部滚动，需要确定高度，所以与滚动区占同一格，而不放进滚动区。 -->
    <assetsPage v-if="currentUser?.role !== 'user'" v-show="activeSection === 'assets'" :active="activeSection === 'assets'" />
    <settings ref="settingsDialog" v-model="settingsVisible" />
    <workspacePicker ref="relocationPicker" hideTrigger />
    <createProjectDialog
      v-model="createDialogVisible"
      :workspaceRoot="workspaceRoot"
      :busy="creating || opening"
      @created="handleProjectCreated"
      @openExisting="openExistingProject"
    />
    <deleteProjectDialog
      v-model="deleteDialogVisible"
      :projects="deleteTargets"
      :inspectMap="inspectMap"
      :allDirectories="allProjectDirectories"
      :workspaceRoot="workspaceRoot"
      @deleted="handleProjectsDeleted"
    />
  </div>
</template>

<script setup lang="ts">
import { translate } from "@super-agent-tv/i18n/vue";
import axios from "axios";
import { computed, defineAsyncComponent, onMounted, onUnmounted, provide, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { ElMessage, ElMessageBox, type ScrollbarInstance } from "element-plus";
import { IconHome, IconFolder } from "@tabler/icons-vue";
import { brandLogoUrl } from "@/lib/appearance";
import { actualPlatform } from "@/lib/platform";
import { useWorkspaceStore, type Project } from "@/stores/workspace";
import { currentUser, publicWeb } from "@/stores/multiTenant";
import useWorkspaceFiles from "@/lib/workspaceFiles";
import {
  extractErrorMessage,
  inspectWorkspaceProjects,
  sanitizePromptProjectName,
  type ProjectInspectInfo,
} from "@/lib/workspaceProjects";
import saveFile from "@/lib/saveFile";
import { waitForControlValue } from "@/lib/mcpControl";
import settings from "@/components/settings/index.vue";
import bg from "./bg.vue";
import workspacePicker from "./workspacePicker.vue";
import homeAccount from "./homeAccount.vue";
import homePage from "./pages/home/index.vue";
import projectsPage from "./pages/projects/index.vue";
import createProjectDialog from "./pages/projects/createProjectDialog.vue";
import deleteProjectDialog from "./pages/projects/deleteProjectDialog.vue";
import assetsPage from "./pages/assets/index.vue";
import trumanMapPage from "./pages/trumanMap/index.vue";

const settingsVisible = ref(false);
const settingsDialog = ref<InstanceType<typeof settings>>();
provide("openSettingsPanel", (id: string) => settingsDialog.value?.openPanel(id));
const sidebarCollapsed = ref(false);
const pageScroll = ref<ScrollbarInstance>();
const backgroundScrollTop = ref(0);
const activeSection = ref("home");
const homeSections = [
  { id: "home", label: "首页", icon: IconHome },
  { id: "projects", label: "项目", icon: IconFolder },
];
const pluginMarket = defineAsyncComponent(() => import("@/components/settings/panels/pluginMarket/index.vue"));
const router = useRouter();
// 侧边浏览器可以直达本机账号面板。链接只打开界面，不触发登录、检测或生成。
watch([settingsDialog, () => router.currentRoute.value.query.settings], ([dialog, panel]) => {
  if ((panel === "doubao" || panel === "gemini") && !publicWeb.value && !actualPlatform.isRemoteConnection) dialog?.openPanel(panel);
}, { flush: "post" });
const pageLifetime = new AbortController();
const creating = ref(false);
const opening = ref(false);
const relocationPicker = ref<InstanceType<typeof workspacePicker>>();
const workspaceStore = useWorkspaceStore();
const workspaceRoot = ref("");
const inspectMap = ref<Record<string, ProjectInspectInfo>>({});
const inspecting = ref(false);
const exportingDirectory = ref("");
const createDialogVisible = ref(false);
const deleteDialogVisible = ref(false);
const deleteTargets = ref<Project[]>([]);
const canRevealFolder = computed(() => !publicWeb.value && !actualPlatform.isRemoteConnection && !actualPlatform.isMobile);
const allProjectDirectories = computed(() => workspaceStore.projectList.map(item => item.directory));
let inspectController = new AbortController();

onMounted(() => {
  // 已关闭官方促销/充值横幅拉取，保持首页纯本地离线展示。
  const querySection = router.currentRoute.value.query.section;
  if (typeof querySection === "string" && homeSections.some(item => item.id === querySection)) {
    activeSection.value = querySection;
  }
  void refreshProjectStates(true);
});

onUnmounted(() => {
  pageLifetime.abort();
  inspectController.abort();
  if (router.currentRoute.value.path !== "/workspace") workspaceStore.projectLoading = false;
});

watch(
  () => workspaceStore.projectList.map(item => item.directory).join("\0"),
  () => {
    const known = new Set(workspaceStore.projectList.map(item => item.directory));
    const pruned: Record<string, ProjectInspectInfo> = {};
    for (const [dir, info] of Object.entries(inspectMap.value)) {
      if (known.has(dir)) pruned[dir] = info;
    }
    inspectMap.value = pruned;
    const missingFromCache = workspaceStore.projectList
      .map(item => item.directory)
      .filter(dir => !Object.hasOwn(pruned, dir));
    if (missingFromCache.length) void refreshProjectStates(false, missingFromCache);
  },
);
watch([creating, opening], ([creating, opening]) => {
  if (creating || opening) {
    workspaceStore.projectLoadingDrawn = false;
    workspaceStore.projectLoading = true;
  } else if (router.currentRoute.value.path !== "/workspace") {
    workspaceStore.projectLoading = false;
  }
}, { flush: "sync" });
// 在设置里切换为子账号后素材库入口会隐藏，停留在素材库会让右侧空白。
watch(() => currentUser.value?.role, role => {
  if (role === "user" && activeSection.value === "assets") showSection("home");
});

function showSection(section: string) {
  activeSection.value = section;
  pageScroll.value?.setScrollTop(0);
}

async function enterWorkspace() {
  await waitForControlValue(() => workspaceStore.projectLoadingDrawn || undefined, pageLifetime.signal).catch(error => {
    if (!pageLifetime.signal.aborted) throw error;
  });
  if (pageLifetime.signal.aborted) return;
  if (!document.hidden) await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  if (pageLifetime.signal.aborted) return;
  await router.push("/workspace");
}

async function refreshProjectStates(full = false, onlyDirectories?: string[]) {
  if (pageLifetime.signal.aborted) return;
  const targets = onlyDirectories ?? workspaceStore.projectList.map(item => item.directory);
  if (full) {
    inspectController.abort();
    inspectController = new AbortController();
  }
  const signal = AbortSignal.any([pageLifetime.signal, inspectController.signal]);
  if (full) inspecting.value = true;
  try {
    const result = await inspectWorkspaceProjects(targets, signal);
    if (signal.aborted) return;
    workspaceRoot.value = result.workspaceRoot;
    inspectMap.value = full ? result.items : { ...inspectMap.value, ...result.items };
  } catch (error) {
    if (!signal.aborted && full) {
      ElMessage.warning(extractErrorMessage(error, "检查项目目录状态失败"));
    }
  } finally {
    if (full && !signal.aborted) inspecting.value = false;
  }
}

function openCreateDialog() {
  if (creating.value || opening.value) return;
  createDialogVisible.value = true;
}

async function handleProjectCreated() {
  if (creating.value || opening.value || pageLifetime.signal.aborted) return;
  creating.value = true;
  try {
    await enterWorkspace();
  } catch (err) {
    ElMessage.error(extractErrorMessage(err, "无法进入新建项目，请重试"));
  } finally {
    creating.value = false;
  }
}

async function openExistingProject() {
  if (creating.value || opening.value) return;
  const path = await relocationPicker.value?.chooseDirectory();
  if (!path || creating.value || opening.value || pageLifetime.signal.aborted) return;
  creating.value = true;
  try {
    const { directory, empty } = await useWorkspaceFiles(path).list();
    if (empty) await useWorkspaceFiles(directory).writeJson("画布1.json", { superAgentTvCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, true);
    await workspaceStore.openProject(directory);
    await enterWorkspace();
  } catch (err) {
    ElMessage.error(extractErrorMessage(err, "无法打开项目文件夹，请重试"));
  } finally {
    creating.value = false;
  }
}

async function openProject(project: Project) {
  if (creating.value || opening.value) return;
  opening.value = true;
  try {
    const directory = project.directory;
    try { await workspaceStore.openProject(directory); }
    catch (err) {
      if (!axios.isAxiosError(err) || err.response?.status !== 404) throw err;
      inspectMap.value = {
        ...inspectMap.value,
        [project.directory]: {
          directory: project.directory,
          exists: false,
          canDeleteDirectory: false,
          isWorkspaceRoot: false,
          inWorkspaceRoot: false,
          deleteReason: "工作目录不存在或无法访问",
          canvasCount: 0,
          updatedAt: null,
        },
      };
      const reselect = await ElMessageBox.confirm(`项目“${project.name}”的文件夹不存在，是否重新选择文件夹？`, "工作目录不存在", {
        confirmButtonText: "重新定位", cancelButtonText: "取消", type: "warning",
      }).then(() => true, () => false);
      if (!reselect) return;
      const nextDirectory = await relocationPicker.value?.chooseDirectory();
      if (!nextDirectory) return;
      await workspaceStore.openProject(nextDirectory, project.directory);
    }
    await enterWorkspace();
  } catch (err) {
    ElMessage.error(extractErrorMessage(err, "无法打开项目，请重试"));
  } finally { opening.value = false; }
}

async function relocateProject(project: Project) {
  if (creating.value || opening.value) return;
  const nextDirectory = await relocationPicker.value?.chooseDirectory();
  if (!nextDirectory || pageLifetime.signal.aborted) return;
  try {
    const updated = await workspaceStore.addProject(nextDirectory, project.name, pageLifetime.signal, project.directory);
    await refreshProjectStates(false, [updated.directory]);
    ElMessage.success("已重新定位项目目录");
  } catch (err) {
    ElMessage.error(extractErrorMessage(err, "重新定位项目目录失败"));
  }
}

async function renameProject(project: Project) {
  const result = await ElMessageBox.prompt("请输入项目名称", "重命名项目", {
    inputValue: project.name, confirmButtonText: "保存", cancelButtonText: "取消",
    inputValidator: value => !!value?.trim() || "项目名称不能为空",
  }).catch(() => null);
  if (result) workspaceStore.renameProject(project.directory, result.value);
}

async function revealProject(project: Project) {
  try {
    await useWorkspaceFiles(project.directory).reveal("");
  } catch (error) {
    ElMessage.error(extractErrorMessage(error, "无法打开项目所在文件夹"));
  }
}

async function exportProject(project: Project) {
  if (creating.value || opening.value || exportingDirectory.value) return;
  const directory = project.directory;
  exportingDirectory.value = directory;
  try {
    let name = project.name.replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, "_").slice(0, 120).replace(/[. ]+$/, "");
    if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = "Super-Agent-TV";
    const files = useWorkspaceFiles(directory);
    await saveFile(() => files.exportZip(pageLifetime.signal), `${name}.zip`);
  } catch (error) {
    if (pageLifetime.signal.aborted) return;
    let message = error instanceof Error ? error.message : translate("导出项目失败，请重试");
    if (axios.isAxiosError(error)) {
      const data = error.response?.data instanceof Blob
        ? await error.response.data.text().then(JSON.parse).catch(() => null) : error.response?.data;
      if (typeof data?.message === "string") message = data.message;
    }
    ElMessage.error(message);
  } finally {
    exportingDirectory.value = "";
  }
}

function requestDeleteProjects(projects: Project[]) {
  if (!projects.length || creating.value || opening.value) return;
  deleteTargets.value = projects;
  deleteDialogVisible.value = true;
}

function handleProjectsDeleted(directories: string[]) {
  const next = { ...inspectMap.value };
  for (const dir of directories) delete next[dir];
  inspectMap.value = next;
}

// 首页面板传入创作请求；点击新建卡片时不传参数，弹出新建项目弹窗。
async function createProject(request?: NonNullable<typeof workspaceStore.pendingAgentMessage>) {
  if (creating.value || opening.value) return;
  if (!request) {
    openCreateDialog();
    return;
  }
  creating.value = true;
  try {
    if (!request.directory) {
      const existingNames = workspaceStore.projectList.map(item => item.name);
      const baseName = sanitizePromptProjectName(request.prompt, existingNames);
      let created: Project;
      try {
        created = await workspaceStore.createProject(baseName, undefined, pageLifetime.signal);
      } catch (err) {
        if (!axios.isAxiosError(err) || err.response?.status !== 409) throw err;
        created = await workspaceStore.createProject(`${baseName}-${Date.now().toString().slice(-4)}`, undefined, pageLifetime.signal);
      }
      if (request.prompt.trim() || request.attachments?.length) {
        workspaceStore.pendingAgentMessage = { ...request, directory: created.directory };
      }
      await enterWorkspace();
      return;
    }
    const { directory, empty } = await useWorkspaceFiles(request.directory).list();
    if (!empty) {
      ElMessage.warning("该文件夹不为空，请重新选择空文件夹，或点击目录右侧清除按钮自动新建项目。");
      return;
    }
    await useWorkspaceFiles(directory).writeJson("画布1.json", { superAgentTvCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, true);
    await workspaceStore.openProject(directory);
    if (request.prompt.trim() || request.attachments?.length) {
      workspaceStore.pendingAgentMessage = { ...request, directory: workspaceStore.project!.directory };
    }
    await enterWorkspace();
  } catch (err) {
    ElMessage.error(extractErrorMessage(err, "无法打开或创建项目，请重试"));
  } finally {
    creating.value = false;
  }
}
</script>

<style lang="scss" scoped>
.home {
  --sidebarWidth: 240px;
  --sidebarMotion: 220ms;
  --sidebarFade: 140ms;
  position: relative;
  display: grid;
  grid-template-columns: var(--sidebarWidth) minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
  height: 100dvh;
  overflow: hidden;
  color: var(--el-text-color-primary);
  background: color-mix(in srgb, var(--el-bg-color) 96%, var(--el-text-color-primary));
  transition: grid-template-columns var(--sidebarMotion) ease;

  html.warm & {
    background: var(--el-bg-color);
  }

  @media (prefers-reduced-motion: reduce) { transition: none; }

  .topPromotion { grid-column: 1 / -1; grid-row: 1; z-index: 1; }

  .pageBackground {
    position: absolute;
    inset-block: 0;
    inset-inline-start: var(--sidebarWidth);
    width: calc(100% - var(--sidebarWidth));
    transition: inset-inline-start var(--sidebarMotion) ease, width var(--sidebarMotion) ease;

    @media (prefers-reduced-motion: reduce) { transition: none; }
  }

  &.sidebarCollapsed {
    --sidebarWidth: 72px;

    .homeSidebar {
      .sidebarPromotion { display: none; }
      .sidebarHeader {
        .sidebarBrand {
          gap: 0;

          .brandName { max-width: 0; opacity: 0; }
        }

        .sidebarToggle { inset-inline-start: 9px; opacity: 0; }

        @media (min-width: 901px) {
          &:hover, &:has(.sidebarToggle:focus-visible) {
            .sidebarLogo { opacity: 0; }
            .sidebarToggle { opacity: 1; }
          }
        }

        // 触屏没有悬停，收起后直接显示展开按钮。
        @media (min-width: 901px) and (any-pointer: coarse) {
          .sidebarLogo { opacity: 0; }
          .sidebarToggle { opacity: 1; }
        }
      }

      .sidebarItem {
        gap: 0;
        padding-inline: 14px;

        .sidebarText { max-width: 0; opacity: 0; }
      }
    }
  }

  .homeSidebar {
    position: relative;
    grid-column: 1;
    grid-row: 2;
    min-height: 0;
    display: flex;
    flex: 0 0 var(--sidebarWidth);
    flex-direction: column;
    width: var(--sidebarWidth);
    padding: 20px 12px 16px;
    overflow-x: hidden;
    overflow-y: auto;
    border-inline-end: 1px solid var(--el-border-color-lighter);
    background: inherit;
    transition: flex-basis var(--sidebarMotion) ease, width var(--sidebarMotion) ease;

    html.warm & {
      border-inline-end-color: var(--el-border-color);
      background: #efeae0;
    }

    .sidebarHeader {
      position: relative;
      display: flex;
      align-items: center;
      flex-shrink: 0;
      height: 30px;
      gap: 8px;
      margin-bottom: 24px;
      padding: 0 8px;

      .sidebarBrand {
        display: flex;
        align-items: center;
        min-width: 0;
        gap: 9px;
        overflow: hidden;
        transition: gap var(--sidebarMotion) ease;

        .sidebarLogo {
          flex-shrink: 0;
          width: 30px;
          height: 30px;
          transition: opacity var(--sidebarFade) ease;
        }

        .brandName {
          max-width: 156px;
          overflow: hidden;
          font-size: 17px;
          font-weight: 600;
          letter-spacing: -0.3px;
          white-space: nowrap;
          transition: max-width var(--sidebarMotion) ease, opacity var(--sidebarFade) ease;
        }
      }

      .sidebarToggle {
        position: absolute;
        top: 1px;
        inset-inline-start: calc(100% - 32px);
        display: grid;
        flex-shrink: 0;
        place-items: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: var(--ui-radius);
        background: transparent;
        color: var(--el-text-color-secondary);
        cursor: pointer;
        transition: inset-inline-start var(--sidebarMotion) ease, opacity var(--sidebarFade) ease;

        &:hover { background: var(--el-fill-color); color: var(--el-text-color-primary); }
        &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
        &:dir(rtl) svg { transform: scaleX(-1); }
      }
    }

    .sidebarItem {
      display: flex;
      align-items: center;
      flex-shrink: 0;
      min-height: 42px;
      width: 100%;
      gap: 10px;
      padding: 10px 12px;
      border: 0;
      border-radius: var(--ui-radius);
      background: transparent;
      color: var(--el-text-color-regular);
      font: inherit;
      font-size: 14px;
      line-height: 1.5;
      text-align: start;
      text-decoration: none;
      cursor: pointer;
      transition: gap var(--sidebarMotion) ease, padding var(--sidebarMotion) ease;

      > svg { flex-shrink: 0; }
      .sidebarText {
        min-width: 0;
        max-width: 180px;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
        transition: max-width var(--sidebarMotion) ease, opacity var(--sidebarFade) ease;
      }

      &:hover:not(:disabled) { background: var(--el-fill-color); color: var(--el-text-color-primary); }
      &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
      &:disabled { cursor: wait; opacity: 0.6; }
      &.active {
        background: var(--el-fill-color-darker);
        color: var(--el-text-color-primary);
        font-weight: 500;

        html.warm & {
          background: color-mix(in srgb, var(--el-color-primary) 16%, #fbf9f5);
          color: color-mix(in srgb, var(--el-color-primary) 78%, #1d1b16);
          box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--el-color-primary) 30%, transparent);
        }
      }
    }

    .sidebarNav, .sidebarFooter { display: flex; flex-direction: column; gap: 4px; }
    .sidebarNav {
      .sidebarDivider { margin: 12px 8px; border: 0; border-top: 1px solid var(--el-border-color-lighter); }
    }
    .sidebarFooter { margin-top: auto; padding-top: 24px; }

    @media (prefers-reduced-motion: reduce) {
      --sidebarMotion: 0ms;
      --sidebarFade: 0ms;
    }
  }

  .pageScroll {
    grid-column: 2;
    grid-row: 2;
    position: relative;
    flex: 1;
    min-width: 0;
    height: 100%;

    :deep(.el-scrollbar__view) { min-height: 100%; }

    .pageBody {
      position: relative;
      min-height: 100%;

      .pageContent {
        padding: 24px clamp(20px, 4vw, 56px) 56px;

        .marketPage {
          max-width: 1280px;
          margin-inline: auto;

          h2 { margin: 0 0 16px; font-size: 22px; font-weight: 600; line-height: 1.5; }
          :deep(.marketToolbar) { position: static; background: transparent; }
          :deep(.ffmpegPanel .advancedSettings) {
            --el-collapse-header-bg-color: transparent;
            --el-collapse-content-bg-color: transparent;
          }
        }
      }
    }
  }

  .assetsPanel {
    position: relative;
    grid-column: 2;
    grid-row: 2;
    padding: 24px clamp(20px, 4vw, 56px);
  }

  @media (max-width: 900px) {
    --sidebarWidth: 72px;

    .homeSidebar {
      .sidebarPromotion { display: none; }
      .sidebarHeader {
        .sidebarBrand {
          gap: 0;

          .brandName { max-width: 0; opacity: 0; }
        }

        .sidebarToggle { display: none; }
      }

      .sidebarItem {
        gap: 0;
        padding-inline: 14px;

        .sidebarText { max-width: 0; opacity: 0; }
      }
    }
  }

  @media (max-width: 560px) {
    .pageScroll .pageBody .pageContent { padding: 24px 16px 40px; }
    .assetsPanel { padding: 16px; }
    .homeSidebar .sidebarItem { min-height: 44px; }
  }
}
</style>
