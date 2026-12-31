<template>
  <main class="workspacePage" :class="{ sideToolbar: activePanel === 'canvas' && canvasLayout.side }"
    :data-canvas-layout="activePanel === 'canvas' ? generalSettings.canvasLayoutMode : undefined"
    :data-agent-position="activePanel === 'canvas' ? canvasLayout.agent : undefined"
    :inert="workspaceStore.projectLoadingVisible" :style="{ '--agentWidth': `${agentVisible && !agentAnimating ? agentWidth : 0}px` }">
    <canvasPanel
      :key="workspaceStore.project?.directory"
      v-model:selectedTool="selectedTool"
      ref="canvasPanelRef"
      class="canvasPanel"
      :class="{ backgroundPanel: activePanel !== 'canvas' }"
      :inert="activePanel !== 'canvas'"
      :aria-hidden="activePanel !== 'canvas'"
      :active="activePanel === 'canvas'"
      :settingsVisible="workspaceDialogOpen" />
    <keep-alive :key="workspaceStore.project?.directory" :max="1">
      <documentPanel
        v-if="activePanel === 'document'"
        :key="workspaceStore.project?.directory"
        :ref="setDocumentPanel"
        :readNode="readDocumentNode"
        :readNodes="readDocumentNodes"
        :focusNode="focusDocumentNode"
        :mountNode="mountDocumentNode"
        :resolveNodeFile="resolveDocumentNodeFile"
        :observeNode="observeDocumentNode"
        :flushNodes="flushDocumentNodes"
        :fileAction="performFileAction"
        :saveNode="saveDocumentNode" />
    </keep-alive>
    <workspaceMenu class="workspaceMenu" @openSettings="settingsVisible = true" />
    <div class="workspaceTools">
      <el-segmented :modelValue="activePanel" class="panelSwitcher" :options="panelOptions" size="small" aria-label="切换面板" @change="switchPanel">
        <template #default="{ item }">
          <span class="panelOption">
            <component :is="item.icon" :size="15" aria-hidden="true" />
            {{ item.label }}
          </span>
        </template>
      </el-segmented>
      <el-card v-if="activePanel === 'canvas' && canvasLayout.cornerSearch && canvasPanelRef?.canvasId" class="cornerSearch" shadow="never" :bodyStyle="{ display: 'flex', padding: '2px' }">
        <canvasToolButtons :buttons="['search']" placement="bottom" :ready="canvasPanelRef?.canvasReady && !workspaceDialogOpen" @search="canvasPanelRef?.openNodeSearch()" />
      </el-card>
      <div class="bottomTools">
        <el-card v-if="activePanel === 'canvas'" class="toolMenu" shadow="never" :bodyStyle="{ padding: canvasLayout.side ? '4px 2px' : '2px 4px' }">
          <div class="toolMenuContent" role="toolbar" :aria-orientation="canvasLayout.side ? 'vertical' : 'horizontal'" aria-label="画布工具">
            <canvasToolButtons
              v-if="canvasPanelRef"
              v-model:selectedTool="selectedTool"
              v-model:assetsVisible="canvasPanelRef.assetsVisible"
              :buttons="canvasPanelRef.canvasId ? canvasLayout.primary : canvasLayouts.default.primary"
              :placement="canvasLayout.side ? 'right' : 'top'"
              :hasCanvas="!!canvasPanelRef.canvasId"
              :ready="canvasPanelRef.canvasReady && !workspaceDialogOpen"
              @add="canvasPanelRef?.addNodeAtPointer()"
              @search="canvasPanelRef?.openNodeSearch()" />
          </div>
        </el-card>
        <el-tooltip v-if="!agentVisible || agentAnimating" :disabled="agentAnimating" content="KuKu" :placement="activePanel === 'canvas' && canvasLayout.agent === 'topRight' ? 'bottom' : 'top'" :showArrow="false" :hideAfter="0">
          <el-button
            ref="agentButton"
            class="agentButton"
            :inert="agentVisible"
            :class="{ standalone: activePanel !== 'canvas' }"
            :aria-expanded="agentVisible"
            aria-label="KuKu"
            aria-controls="agentPanel"
            @click="agentVisible = !agentVisible">
            <robotMascot v-if="activePanel === 'canvas'" class="miniLogo" scene="mini" />
            <img v-else class="agentLogo" :src="brandLogoUrl" alt="" aria-hidden="true" />
          </el-button>
        </el-tooltip>
      </div>
    </div>
    <floatingAgent ref="agentPanel" v-model="agentVisible" :animating="agentAnimating" :inert="workspaceStore.projectLoadingVisible || !agentVisible" @resize="agentWidth = $event" />
    <settings ref="settingsDialog" v-model="settingsVisible" />
    <modelInstallDialog ref="modelInstaller" />
  </main>
</template>

<script setup lang="ts">
import { translate } from "@super-agent-tv/i18n/vue";
import { computed, defineAsyncComponent, nextTick, onMounted, onScopeDispose, provide, ref, shallowRef, watch, type ComponentPublicInstance } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import axios from "axios";
import { IconVector, IconFileText } from "@tabler/icons-vue";
import { ElMessage, ElMessageBox, type ButtonInstance } from "element-plus";
import settings from "@/components/settings/index.vue";
import modelInstallDialog from "@/components/settings/panels/pluginMarket/modelInstallDialog.vue";
import { generalSettings } from "@/stores/settings";
import { brandLogoUrl } from "@/lib/appearance";
import robotMascot, { canvasAgentSceneKey } from "@/components/robotMascot.vue";
import { canvasLayouts } from "@/lib/canvasLayouts";
import { useWorkspaceStore } from "@/stores/workspace";
import { registerWorkspaceControl, waitForControlValue } from "@/lib/mcpControl";
import anonymousData from "@/lib/anonymousData";
import canvasPanel from "./panels/canvas/canvasHost.vue";
import type { DocumentNodeOptions } from "./panels/canvas/canvasFiles";
import workspaceMenu from "./components/workspaceMenu.vue";
import canvasToolButtons, { type CanvasPointerTool } from "./components/canvasToolButtons.vue";
import floatingAgent from "./components/floatingAgent.vue";
import { createAgentMotion } from "./components/agentMotion";

const documentPanel = defineAsyncComponent(() => import("./panels/document/index.vue"));

const activePanel = ref<"canvas" | "document">("canvas");
const canvasLayout = computed(() => canvasLayouts[generalSettings.value.canvasLayoutMode]);
const selectedTool = ref<CanvasPointerTool>("move");const sideButtonEvents = ["mousedown", "mouseup", "auxclick"] as const;
// 鼠标侧键会直接触发原生历史导航，需在 DOM 事件阶段拦截，避免生成中的工作区被误关闭。
function preventSideButtonNavigation(event: MouseEvent) {
  if (event.button === 3 || event.button === 4) event.preventDefault();
}
onMounted(() => {
  anonymousData.track("workspace.canvas");
  for (const eventName of sideButtonEvents) window.addEventListener(eventName, preventSideButtonNavigation, true);
});
onScopeDispose(() => {
  for (const eventName of sideButtonEvents) window.removeEventListener(eventName, preventSideButtonNavigation, true);
});
const workspaceStore = useWorkspaceStore();
const panelOptions = [
  { label: "画布", value: "canvas", icon: IconVector },
  { label: "文档", value: "document", icon: IconFileText },
];
const agentVisible = ref(true);
const agentWidth = ref(0);
const agentButton = ref<ButtonInstance>();
const agentPanel = ref<InstanceType<typeof floatingAgent>>();
const agentAnimating = ref(false);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let agentAnimations: Animation[] = [];

function finishAgentMotion() {
  for (const animation of agentAnimations) {
    animation.onfinish = null;
    animation.cancel();
  }
  agentAnimations = [];
  agentAnimating.value = false;
}

watch(agentVisible, async open => {
  const keyboard = open ? agentButton.value?.ref?.matches(":focus-visible") : agentPanel.value?.panel?.querySelector(":focus-visible");
  // 开合期间保留两端，按收起后的全宽布局测量头像；关闭仍立即停用对话输入。
  agentAnimating.value = !reducedMotion.matches && !!Element.prototype.animate;
  await nextTick();
  const button = agentButton.value?.ref;
  const panel = agentPanel.value?.panel;
  if (keyboard) (open ? panel : button)?.focus({ preventScroll: true });
  if (!agentAnimating.value || !button || !panel) return finishAgentMotion();
  if (agentAnimations.length) {
    for (const animation of agentAnimations) animation.reverse();
    return;
  }
  agentAnimations = createAgentMotion(panel, button, open);
  const [motion] = agentAnimations;
  if (!motion) return finishAgentMotion();
  motion.onfinish = finishAgentMotion;
});
watch([activePanel, canvasLayout, () => workspaceStore.projectLoadingVisible], finishAgentMotion);
window.addEventListener("resize", finishAgentMotion);
reducedMotion.addEventListener("change", finishAgentMotion);
onScopeDispose(() => {
  finishAgentMotion();
  window.removeEventListener("resize", finishAgentMotion);
  reducedMotion.removeEventListener("change", finishAgentMotion);
});

const settingsVisible = ref(false);
const settingsDialog = ref<InstanceType<typeof settings>>();
const modelInstaller = ref<InstanceType<typeof modelInstallDialog>>();
const workspaceDialogOpen = computed(() => settingsVisible.value || !!modelInstaller.value?.visible);
provide("openSettingsPanel", (id: string) => settingsDialog.value?.openPanel(id));
provide("openModelInstaller", (id: string) => modelInstaller.value?.open(id));
const canvasPanelRef = ref<InstanceType<typeof canvasPanel>>();
const logoMoment = ref<"wake" | "celebrate">();
let logoTimer: number | undefined;
function playLogoMoment(scene?: "wake" | "celebrate") {
  window.clearTimeout(logoTimer);
  logoMoment.value = scene;
  if (scene) logoTimer = window.setTimeout(() => { logoMoment.value = undefined; }, scene === "wake" ? 2125 : 5000);
}
watch(() => activePanel.value === "canvas" && agentVisible.value && !workspaceStore.projectLoadingVisible,
  open => playLogoMoment(open ? "wake" : undefined), { immediate: true });
onScopeDispose(() => window.clearTimeout(logoTimer));
provide("celebrateInAgent", () => {
  if (activePanel.value === "canvas" && agentVisible.value) playLogoMoment("celebrate");
});
provide(canvasAgentSceneKey, computed(() => {
  if (activePanel.value !== "canvas") return undefined;
  if (canvasPanelRef.value?.hasActiveTasks) return "making";
  return logoMoment.value ?? "mini";
}));
watch(() => canvasPanelRef.value?.canvasListReady, ready => {
  workspaceStore.projectLoading = !ready;
}, { immediate: true });
onScopeDispose(() => { workspaceStore.projectLoading = false; });
const documentPanelCache = shallowRef<{ directory: string; instance: InstanceType<typeof documentPanel> }>();
const documentPanelRef = computed(() => documentPanelCache.value?.directory === workspaceStore.project?.directory ? documentPanelCache.value?.instance : undefined);
watch(() => workspaceStore.project?.directory, () => {
  documentPanelCache.value?.instance.cancelSave();
  documentPanelCache.value = undefined;
}, { flush: "sync" });
function setDocumentPanel(value: Element | ComponentPublicInstance | null) {
  const directory = workspaceStore.project?.directory;
  // KeepAlive 失活会清空模板 ref，保留同一工作区实例以协调后台文档保存和文件操作。
  if (value && directory) documentPanelCache.value = { directory, instance: value as InstanceType<typeof documentPanel> };
}
provide("canvas", () => canvasPanelRef.value?.getCanvasContext());
provide("mentionCanvas", () => canvasPanelRef.value?.mentionSource);
provide("activateCanvasPanel", () => switchPanel("canvas"));
provide("performWorkspaceFileAction", (directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, entryType: "canvas" | "directory" = "canvas") =>
  documentPanelRef.value ? documentPanelRef.value.performFileAction(directory, action, path, target, entryType) : performFileAction(directory, action, path, target));

const controlLifetime = new AbortController();
onScopeDispose(() => {
  controlLifetime.abort(new Error("工作区已关闭"));
  // 离开守卫已完成保存，先释放文档观察者，避免画布卸载被当成节点删除。
  documentPanelRef.value?.cancelSave();
});
registerWorkspaceControl({
  getState: () => ({
    directory: workspaceStore.project?.directory ?? null,
    canvasId: canvasPanelRef.value?.canvasId || null,
    canvasIds: canvasPanelRef.value?.canvasIds ?? [],
    panel: activePanel.value,
    tools: canvasPanelRef.value?.canvasReady ? canvasPanelRef.value.getCanvasContext()?.tools ?? [] : [],
    document: documentPanelRef.value?.getDocument(false),
  }),
  flushSave,
  async call(request, signal) {
    const directory = workspaceStore.project?.directory;
    if (!directory) throw new Error("请先打开工作区");
    const callSignal = AbortSignal.any([signal, controlLifetime.signal]);
    const checkDirectory = () => {
      callSignal.throwIfAborted();
      if (directory !== workspaceStore.project?.directory) throw new Error("工作区已切换，本次调用已停止");
    };
    checkDirectory();
    if (request.name === "switchPanel") {
      if (request.args.panel !== "canvas" && request.args.panel !== "document") throw new Error("未知面板");
      if (!(await switchPanel(request.args.panel))) throw new Error("面板切换失败，请检查文档是否保存成功");
      if (request.args.panel === "document") await waitForControlValue(() => documentPanelRef.value?.ready ? documentPanelRef.value : undefined, callSignal);
      checkDirectory();
      return { panel: activePanel.value };
    }
    if (["getDocument", "openDocument", "writeDocument"].includes(request.name)) {
      if (!(await switchPanel("document"))) throw new Error("文档面板无法打开");
      const panel = await waitForControlValue(() => documentPanelRef.value?.ready ? documentPanelRef.value : undefined, callSignal);
      checkDirectory();
      if (request.name === "openDocument") await panel.openDocument(request.args, callSignal);
      if (request.name === "writeDocument") await panel.writeDocument(request.args, callSignal);
      checkDirectory();
      return panel.getDocument();
    }
    const context = request.canvasId ? await canvasPanelRef.value?.resolveCanvasContext(request.canvasId, callSignal) : await waitForControlValue(
      () => (canvasPanelRef.value?.canvasReady || (!canvasPanelRef.value?.canvasId && canvasPanelRef.value?.canvasListReady) ? canvasPanelRef.value.getCanvasContext() : undefined),
      callSignal
    );
    checkDirectory();
    if (!context) throw new Error("目标画布不可用");
    return context.call({ name: request.name, args: request.args }, callSignal);
  },
});

async function flushSave() {
  await documentPanelRef.value?.flushSave();
  await canvasPanelRef.value?.flushSave();
}

onBeforeRouteLeave(async () => {
  if (canvasPanelRef.value?.saveBusy) {
    ElMessage.warning("画布操作尚未完成，请稍后退出");
    return false;
  }
  try {
    await flushSave();
    return true;
  } catch (error) {
    const message = axios.isAxiosError<{ message?: string }>(error)
      ? error.response?.data?.message || error.message
      : error instanceof Error
      ? error.message
      : translate("项目保存失败");
    const leave = await ElMessageBox.confirm(`无法保存项目：${message}。文件或目录可能已被移动或删除。仍然退出将丢弃尚未保存的修改。`, "项目未保存", {
      type: "warning",
      confirmButtonText: "仍然退出",
      cancelButtonText: "留在项目",
      closeOnClickModal: false,
    }).then(
      () => true,
      () => false
    );
    if (leave) {
      documentPanelRef.value?.cancelSave();
      canvasPanelRef.value?.cancelSave();
    }
    return leave;
  }
});

async function switchPanel(value: string | number | boolean) {
  if (value !== "canvas" && value !== "document") return false;
  try {
    if (activePanel.value === "document") await documentPanelRef.value?.flushSave();
    const changed = activePanel.value !== value;
    activePanel.value = value;
    await nextTick();
    if (changed) anonymousData.track(value === "canvas" ? "workspace.canvas" : "workspace.document");
    return true;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "文本保存失败");
    return false;
  }
}

function readDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.readDocumentNode(directory, canvasPath, nodeId);
}

function readDocumentNodes(directory: string, options?: DocumentNodeOptions) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.readDocumentNodes(directory, options);
}

async function focusDocumentNode(directory: string, canvasPath: string, nodeId: string) {
  if (!directory || workspaceStore.project?.directory !== directory) throw new Error("工作目录已切换，请重新选择节点");
  if (!await switchPanel("canvas")) throw new Error("画布面板无法打开");
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  await canvasPanelRef.value.focusDocumentNode(directory, canvasPath, nodeId);
}

function mountDocumentNode(directory: string, canvasPath: string, nodeId: string, target: HTMLElement) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.mountDocumentNode(directory, canvasPath, nodeId, target);
}

function resolveDocumentNodeFile(directory: string, path: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.resolveDocumentNodeFile(directory, path);
}

function observeDocumentNode(directory: string, canvasPath: string, nodeId: string, onState: (state: { dirty: boolean; error: string; deleted: boolean }) => void) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.observeDocumentNode(directory, canvasPath, nodeId, onState);
}

async function flushDocumentNodes() {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  await canvasPanelRef.value.flushSave();
}

function performFileAction(directory: string, action: "copy" | "rename" | "move" | "delete", path: string, target?: string, nodeId?: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.performFileAction(directory, action, path, target, nodeId);
}

function saveDocumentNode(directory: string, canvasPath: string, nodeId: string, handleId: string, text: string, expectedText?: string) {
  if (!canvasPanelRef.value) throw new Error("画布尚未就绪");
  return canvasPanelRef.value.saveDocumentNode(directory, canvasPath, nodeId, handleId, text, expectedText);
}
</script>

<style scoped lang="scss">
.workspacePage {
  position: relative;
  width: 100%;
  height: 100dvh;
  background-color: var(--el-bg-color);

  :deep(.workspaceMenu > .el-card),
  :deep(.canvasMenu),
  :deep(.canvasControlsCard),
  .panelSwitcher,
  .cornerSearch,
  .toolMenu {
    background: color-mix(in srgb, var(--el-bg-color-overlay) 70%, transparent);
    backdrop-filter: blur(6px);
    border-color: var(--el-border-color-light);
    box-shadow: var(--el-box-shadow-light);

    html.warm & {
      background: var(--el-bg-color-overlay);
      backdrop-filter: none;
      border-color: var(--el-border-color);
      box-shadow: var(--el-box-shadow-light);
    }
  }

  .canvasPanel {
    position: absolute;
    inset: 0;
    width: calc(100% - var(--agentWidth, 0px));
    container: canvasWorkspace / inline-size;

    &.backgroundPanel {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
    }
  }

  .workspaceMenu {
    position: absolute;
    top: 15px;
    left: 15px;
    z-index: 5;
  }

  &.sideToolbar {
    .workspaceTools .bottomTools {
      display: contents;

      .toolMenu {
        position: absolute;
        top: 50%;
        left: 15px;
        z-index: 5;
        transform: translateY(-50%);

        .toolMenuContent {
          flex-direction: column;
        }
      }

      .agentButton {
        right: 15px;
        bottom: 15px;
        left: auto;
        z-index: 5;
      }
    }

    :deep(.menuExtension) {
      left: 54px;
      .assetLibrary { max-width: calc(100cqw - 84px); }
    }
  }

  &[data-agent-position="topRight"] {
    .workspaceTools .bottomTools .agentButton { top: 15px; bottom: auto; }
  }

  @container workspaceTools (max-width: 390px) {
    &[data-agent-position="bottomRight"] .workspaceTools .bottomTools .agentButton { bottom: 65px; }
  }

  .workspaceTools {
    position: absolute;
    inset: 0;
    width: calc(100% - var(--agentWidth, 0px));
    container: workspaceTools / inline-size;
    pointer-events: none;

    .cornerSearch {
      position: absolute;
      top: 15px;
      right: 15px;
      z-index: 5;
      pointer-events: auto;
    }

    .panelSwitcher {
      --el-border-radius-base: var(--ui-radius-large);
      --el-segmented-color: var(--el-text-color-secondary);
      --el-segmented-item-selected-color: var(--el-color-white);
      --el-segmented-item-selected-bg-color: var(--el-color-primary);
      --el-segmented-item-hover-bg-color: color-mix(in srgb, var(--el-color-primary) 10%, transparent);
      position: absolute;
      top: 15px;
      left: 50%;
      z-index: 5;
      min-height: 28px;
      padding: 2px;
      border: 1px solid var(--el-border-color-light);
      font-size: 12px;
      transform: translateX(-50%);
      pointer-events: auto;

      .panelOption {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 0 2px;
        line-height: 22px;
        font-weight: 500;
      }
    }

    .bottomTools {
      position: absolute;
      bottom: 15px;
      left: 50%;
      z-index: 5;
      display: flex;
      align-items: center;
      gap: 8px;
      transform: translateX(-50%);
      pointer-events: auto;

      .toolMenu {
        flex-shrink: 0;
        transition: none;

        .toolMenuContent {
          display: flex;
          align-items: center;
          gap: 2px;
        }
      }

      .agentButton {
        position: absolute;
        left: calc(100% + 8px);
        width: 34px;
        height: 34px;
        flex-shrink: 0;
        margin: 0;
        padding: 0;
        border: 1px solid color-mix(in srgb, #6edfdc 30%, var(--el-border-color-light));
        border-radius: 50%;
        background: linear-gradient(145deg, color-mix(in srgb, #96f9f0 15%, var(--el-bg-color-overlay)), var(--el-bg-color-overlay) 65%,
          color-mix(in srgb, #8588ff 18%, var(--el-bg-color-overlay)));
        box-shadow: inset 0 1px 0 #ffffff52;
        color: #f4fffe;
        overflow: hidden;
        isolation: isolate;
        transition: transform 180ms ease, box-shadow 180ms ease, border-color 180ms ease;

        &.standalone {
          position: relative;
          left: auto;
        }

        &:not(.standalone) {
          width: 42px;
          height: 42px;
          border: none;
          overflow: visible;
          background: transparent;
          box-shadow: none;

          &::before, &::after { content: none; }

          .miniLogo {
            width: 42px;
            filter: drop-shadow(0 2px 3px rgb(50 26 90 / 24%));
          }
        }

        &::before,
        &::after {
          content: "";
          position: absolute;
          inset: 4px;
          border-radius: 50%;
          pointer-events: none;
        }

        &::before {
          z-index: -2;
          background: radial-gradient(ellipse at 22% 15%, #adfff0, transparent 50%), radial-gradient(ellipse at 85% 85%, #b29aff, transparent 55%),
            radial-gradient(ellipse at 85% 20%, #25dccc, transparent 50%), linear-gradient(150deg, #10aec1, #3765c6 60%, #765bd3);
          animation: agentFlow 5.4s linear infinite;
          filter: saturate(1.05);
          transition: filter 180ms ease;
        }

        &::after {
          z-index: -1;
          background: radial-gradient(ellipse 12% 18% at 50% 50%, #ffffffa6, #d3fff773 35%, transparent 80%),
            radial-gradient(ellipse at 32% 18%, #ffffff99, transparent 42%), radial-gradient(ellipse at 65% 95%, #17246070, transparent 65%);
          background-size: 160% 160%, 100% 100%, 100% 100%;
          background-position: 75% 85%, 0 0, 0 0;
          background-repeat: no-repeat;
          box-shadow: inset 0 0 0 1px #ffffff52, inset 0 2px 3px #ffffff80, inset 0 -3px 6px #16305b73;
          animation: agentShine 3.2s linear infinite;
        }

        &:hover::before {
          filter: saturate(1.2);
        }

        &:hover {
          transform: translateY(-1px);
          border-color: #87f2eb99;
          box-shadow: inset 0 1px 0 #ffffff70;
        }

        &:active {
          transform: scale(0.95);
        }

        &:focus-visible {
          outline: 2px solid var(--el-color-primary);
          outline-offset: 3px;
        }

        .agentLogo {
          width: 24px;
          height: 24px;
          flex-shrink: 0;
          object-fit: contain;
        }

        html.warm &.standalone {
          border-color: color-mix(in srgb, #da7756 58%, #cbc2b2);
          background: linear-gradient(145deg, #fbf3ea, #f5e6d8 65%, #eed4c2);
          box-shadow: 0 4px 12px rgb(29 27 22 / 14%), inset 0 1px 0 #fffaf4;
          color: #fffaf4;

          &::before {
            background: radial-gradient(ellipse at 24% 18%, #fde2c4, transparent 52%),
              radial-gradient(ellipse at 85% 84%, #a84d30, transparent 58%),
              radial-gradient(ellipse at 82% 22%, #f09e77, transparent 50%),
              linear-gradient(150deg, #e7966e, #da7756 56%, #b65436);
          }

          &::after {
            background: radial-gradient(ellipse 14% 18% at 50% 50%, #fff7eb99, #fde0c366 36%, transparent 80%),
              radial-gradient(ellipse at 30% 18%, #fffbf599, transparent 44%),
              radial-gradient(ellipse at 65% 95%, #5b251470, transparent 65%);
            box-shadow: inset 0 0 0 1px #fff7eb66, inset 0 2px 3px #fffaf480, inset 0 -3px 6px #6b2d1a66;
          }

          &:hover {
            border-color: #da7756;
            box-shadow: 0 6px 16px rgb(218 119 86 / 26%), inset 0 1px 0 #fffdf9;
          }

          .agentLogo {
            width: 17px;
            height: 17px;
            filter: drop-shadow(0 1px 2px rgb(68 27 14 / 38%));
          }
        }

        @media (prefers-reduced-motion: reduce) {
          transition: none;

          &::before,
          &::after {
            animation: none;
          }
        }
      }
    }
  }
}

@keyframes agentFlow {
  from {
    transform: rotate(0deg) scale(1);
  }
  25% {
    transform: rotate(90deg) scale(1.06, 1.02);
  }
  50% {
    transform: rotate(180deg) scale(1.02, 1.06);
  }
  75% {
    transform: rotate(270deg) scale(1.05, 1.03);
  }
  to {
    transform: rotate(360deg) scale(1);
  }
}

@keyframes agentShine {
  0%,
  100% {
    background-size: 160% 160%, 100% 100%, 100% 100%;
    background-position: 75% 85%, 0 0, 0 0;
  }
  12.5% {
    background-position: 40% 98%, 0 0, 0 0;
  }
  25% {
    background-size: 180% 140%, 100% 100%, 100% 100%;
    background-position: 10% 75%, 0 0, 0 0;
  }
  37.5% {
    background-position: 2% 40%, 0 0, 0 0;
  }
  50% {
    background-size: 160% 160%, 100% 100%, 100% 100%;
    background-position: 25% 10%, 0 0, 0 0;
  }
  62.5% {
    background-position: 60% 2%, 0 0, 0 0;
  }
  75% {
    background-size: 140% 180%, 100% 100%, 100% 100%;
    background-position: 95% 25%, 0 0, 0 0;
  }
  87.5% {
    background-position: 98% 60%, 0 0, 0 0;
  }
}
</style>
