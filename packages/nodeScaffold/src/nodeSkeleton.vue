<template>
  <div v-if="documentTarget" class="nodeDocumentPlaceholder" :style="canvasSize" aria-hidden="true" />
  <teleport :to="documentTarget ?? 'body'" :disabled="!documentTarget">
  <div ref="skeletonElement" v-bind="$attrs" class="nodeSkeleton" :class="{ documentNode: documentTarget, resized: !!resizedStyle.height || !!mediaWidth, mediaSized: !!mediaWidth, resizing: !!resize }" :style="resizedStyle" @wheel.capture="zoomCanvas" @dblclick.stop="focusNode" @contextmenu="documentTarget && openMenu($event)">
    <el-dropdown
      v-if="interactive && menuAnchor"
      ref="menu"
      class="nodeContextMenu"
      trigger="contextmenu"
      virtualTriggering
      :virtualRef="menuAnchor"
      placement="bottom-start"
      :showArrow="false"
      :showTimeout="0"
      :hideTimeout="0"
      @command="handleCommand">
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item v-if="assetOutputs.length && saveNodeToAssets" command="saveAsset" :icon="IconFolderPlus">保存到素材库</el-dropdown-item>
          <el-dropdown-item :divided="!!(assetOutputs.length && saveNodeToAssets)" command="rename" :icon="IconPencil">重命名</el-dropdown-item>
          <el-dropdown-item command="copy" :icon="IconCopy">复制节点</el-dropdown-item>
          <el-dropdown-item command="duplicate" :icon="IconCopyPlus">创建副本</el-dropdown-item>
          <el-dropdown-item command="delete" :icon="IconTrash">删除节点</el-dropdown-item>
          <el-dropdown-item divided command="clipboard" :icon="IconCopy" :disabled="!copyNodeToClipboard || copyingToClipboard">
            复制到剪贴板
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
    <div
      v-if="interactive && (documentTarget || (topVisible && slotsVisible && !pickingImageReference))"
      class="floatingSlot topSlot nodrag nopan nowheel"
      :style="{ width: typeof topWidth === 'number' ? `${topWidth}px` : topWidth }"
      @pointerdown.stop
      @mousedown.stop
      @dblclick.stop
      @keydown.stop
      @contextmenu.stop>
      <slot name="top">
        <el-card class="mediaToolbar" shadow="never" :bodyStyle="{ padding: '6px' }">
          <el-button
            :icon="IconFolderPlus"
            :disabled="!assetOutputs.length || !saveNodeToAssets"
            text
            title="添加到素材库"
            aria-label="添加到素材库"
            @click.stop="handleCommand('saveAsset')">添加到素材库</el-button>
          <slot name="topActions" />
          <el-divider direction="vertical" />
          <slot name="topRightActions" />
          <el-button
            :tag="downloadUrl ? 'a' : 'button'"
            :href="downloadUrl || undefined"
            :download="downloadName"
            :icon="IconDownload"
            :disabled="!downloadUrl"
            :loading="downloading"
            :aria-busy="downloading"
            text
            :title="downloading ? '正在保存…' : '下载'"
            aria-label="下载"
            @downloadstate="downloading = $event.detail"
            @click.stop />
          <el-button
            v-if="fullscreenVisible"
            :icon="IconMaximize"
            :disabled="!downloadUrl"
            text
            title="全屏"
            aria-label="全屏"
            @click.stop="emit('fullscreen')" />
        </el-card>
      </slot>
    </div>
    <div
      v-if="interactive && $slots.bottom && (documentTarget || (bottomVisible && slotsVisible))"
      v-show="documentTarget || !pickingImageReference"
      class="floatingSlot bottomSlot nodrag nopan nowheel"
      :style="{ width: typeof bottomWidth === 'number' ? `${bottomWidth}px` : bottomWidth }"
      @pointerdown.stop
      @mousedown.stop
      @dblclick.stop
      @keydown.stop
      @contextmenu.stop>
      <slot name="bottom" />
    </div>
    <div v-show="!documentTarget" class="titleBar" :class="{ touchDetail: interactive && titleDetail && !node.selected }">
      <component :is="icon ?? IconBox" class="titleIcon" :size="16" aria-hidden="true" />
      <input
        v-if="editingLabel && interactive"
        ref="labelInput"
        v-model="labelDraft"
        class="labelInput nodrag nopan"
        aria-label="节点名称"
        @pointerdown.stop
        @mousedown.stop
        @dblclick.stop
        @keydown.stop
        @keydown.enter="confirmLabel"
        @keydown.esc.prevent="editingLabel = false"
        @blur="saveLabel" />
      <span
        v-else
        class="labelText"
        :tabindex="interactive ? 0 : undefined"
        :title="interactive ? `${label}（双击编辑名称）` : label"
        @dblclick="interactive && ($event.stopPropagation(), editLabel())"
        @keydown.enter.stop.prevent="editLabel">
        {{ label }}
      </span>
      <div v-if="$slots.titleActions && !readOnly && !documentTarget" class="titleActions"><slot name="titleActions" /></div>
      <span v-if="progress && !processingTask?.cancel" class="titleProgress" dir="ltr">{{ progress.text }}</span>
      <span v-else-if="titleDetail && !processingTask?.cancel" class="titleDetail" dir="ltr">{{ titleDetail }}</span>
      <div v-if="processingTask?.cancel" class="nodeActions processingActions nodrag nopan" @pointerdown.stop @mousedown.stop @dblclick.stop>
        <el-button text :icon="IconPlayerStop" :loading="processingTask.cancelling" :disabled="processingTask.cancelling"
          :title="processingTask.cancelling ? '正在取消…' : '取消处理'" :aria-label="processingTask.cancelling ? '正在取消…' : '取消处理'" @click.stop="processingTask.cancel()" />
      </div>
      <div v-else-if="interactive" class="nodeActions nodrag nopan" @pointerdown.stop @mousedown.stop @dblclick.stop>
        <el-button
          :icon="IconRefresh"
          :loading="loading || reloading"
          :disabled="loading || !reloadRemoteNode"
          text
          title="刷新节点"
          aria-label="刷新节点"
          @click.stop="reloadNode" />
        <el-button :icon="IconTrash" text title="移除节点" aria-label="移除节点" @click.stop="deleteNode" :loading="deleting" />
        <el-button class="moreAction" :icon="IconDots" text title="更多操作" aria-label="更多操作" aria-haspopup="menu" @click.stop="openMenu" />
      </div>
    </div>
    <div
      class="cardContainer"
      :class="{ targetZones: !readOnly && !loading && !documentTarget && !localStartHandle }"
      :style="mediaWidth ? { flex: 'none', height: `${(mediaWidth - 18) / mediaAspect! + 18}px` } : undefined">
      <slot v-if="documentTarget && !readOnly" name="titleActions" />
      <span v-if="documentTarget && titleDetail" class="documentDetail" dir="ltr">{{ titleDetail }}</span>
      <el-card
        v-loading="loadingOptions"
        class="contentCard"
        :class="{ selected: node.selected || connectionTarget, processingCard: !!processingTask }"
        :aria-busy="processing || generationStage ? true : undefined"
        :aria-label="processingTask?.text"
        shadow="never"
        :bodyStyle="{ padding: '8px' }"
        :style="{ minHeight: `${cardHeight}px` }">
        <div v-if="loading" class="loadingContent" role="status" aria-label="节点加载中">
          <icon-loader2 class="loadingIcon" :size="24" aria-hidden="true" />
          <span>加载中...</span>
        </div>
        <template v-else-if="previewReady || documentTarget">
          <div v-if="processingTask" class="processingContent" inert><slot /></div>
          <slot v-else />
        </template>
        <generationHalftone v-if="!progress && generationStage === 'generating'" class="streamingDots" />
        <div v-if="inlineErrorMessage && !progress" class="nodeInlineErrorBanner nodrag nopan nowheel" role="alert" @pointerdown.stop @mousedown.stop @dblclick.stop>
          <span class="inlineErrorText">{{ inlineErrorMessage }}</span>
          <button type="button" class="inlineErrorClose" aria-label="关闭错误提示" @click.stop="dismissInlineError">×</button>
        </div>
        <div v-if="progress && !loading" class="generationProgressOverlay" :class="{ generating: generationStage === 'generating' }" role="status" aria-live="polite">
          <generationHalftone v-if="generationStage === 'generating'" />
          <div class="progressCard" :class="{ hasReply: !!progress.replyText }">
            <div class="circularProgress" :class="{ indeterminate: progress.indeterminate }" role="img" :aria-label="progress.text">
              <svg viewBox="0 0 48 48" aria-hidden="true">
                <circle class="progressRingTrack" cx="24" cy="24" r="19" />
                <circle class="progressRingValue" cx="24" cy="24" r="19" :style="{ strokeDashoffset: `${119.38 * (1 - (progress.indeterminate ? 0.25 : Math.max(0, Math.min(100, progress.percent ?? 0)) / 100))}` }" />
              </svg>
              <span v-if="!progress.indeterminate && progress.percent !== undefined" class="progressPercent">{{ Math.round(progress.percent) }}<small>%</small></span>
              <icon-loader2 v-else class="progressRingIcon" :size="19" aria-hidden="true" />
            </div>
            <div class="progressHeader">
              <span class="progressText">{{ progress.text }}</span>
            </div>
            <div class="progressMeta">
              <span v-if="progress.detail" class="progressDetail" :title="progress.detail">{{ progress.detail }}</span>
              <span class="progressElapsed">{{ formatElapsed(progress.elapsedSec) }}</span>
            </div>
            <div v-if="progress.replyText" class="progressReplyBox nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @wheel.stop>
              <div class="progressReplyText">{{ progress.replyText }}</div>
            </div>
          </div>
        </div>
      </el-card>
      <div
        v-for="group in handleGroups"
        :key="group.type"
        class="handleLayer"
        :class="{ [group.position]: group.items.length && interactive && !loading && !documentTarget && !connectionStartHandle }">
        <handle
          v-for="(item, index) in group.items"
          :id="item.id"
          :key="item.id"
          v-show="!documentTarget"
          class="nodeHandle"
          :class="{
            connected: isHandleConnected(item),
            connectedNodeActive: isHandleNodeActive(item),
            linking: localStartHandle?.id === item.id && localStartHandle.type === group.type,
          }"
          :type="group.type"
          :connectable="interactive && !loading"
          :position="group.position"
          :isValidConnection="validateConnection"
          :data-connection-status="getHandleStatus(item)"
          :style="getHandleStyle(index, group.items.length)"
          :title="`${item.label ?? item.id} · ${Array.isArray(item.dataType) ? item.dataType.join(' / ') : item.dataType}`"
          :aria-label="`${item.label ?? item.id} · ${Array.isArray(item.dataType) ? item.dataType.join(' / ') : item.dataType}`"
          @pointermove="moveHandle"
          @pointerleave="resetHandle"
          @pointercancel="resetHandle">
          <component :is="isHandleConnected(item) ? IconCircleDot : IconCircleDashed" class="handleIcon" :size="18" aria-hidden="true" />
        </handle>
      </div>
      <button
        v-if="interactive && !loading && !documentTarget"
        class="resizeCorner nodrag nopan"
        type="button"
        aria-label="调整节点大小（方向键微调）"
        @pointerdown.stop.prevent="startResize"
        @pointermove.stop="moveResize"
        @pointerup.stop="finishResize"
        @pointercancel="finishResize"
        @lostpointercapture="finishResize"
        @keydown.stop="resizeWithKeyboard"
        @mousedown.stop
        @click.stop
        @dblclick.stop />
    </div>
  </div>
  </teleport>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onScopeDispose, onMounted, ref, shallowRef, watch, watchEffect, type Component, type ShallowRef } from "vue";
import { Handle, Position, getTransformForBounds, pointToRendererPoint, useNode, useVueFlow, wheelDelta } from "@vue-flow/core";
import {
  IconRefresh,
  IconTrash,
  IconCopy,
  IconCopyPlus,
  IconFolderPlus,
  IconDownload,
  IconMaximize,
  IconBox,
  IconCircleDashed,
  IconCircleDot,
  IconLoader2,
  IconPlayerStop,
  IconDots,
  IconPencil,
} from "@tabler/icons-vue";
import { ElCard, ElButton, ElDivider, ElDropdown, ElDropdownMenu, ElDropdownItem, ElLoading, ElMessage } from "element-plus";
import type { DropdownInstance } from "element-plus";
import generationHalftone from "./generationHalftone.vue";
import { getAssetOutputs, validateConnection } from "./connection";
import { useNodeEvent } from "./nodeEvent";
import type { NodeConnectionFeedback, NodeData, NodeHandle } from "./connection";
import type { NodeOutput } from "./values";
import type { NodeDocumentContext } from "./nodeDocument";
import type { NodeGenerationProgress } from "./nodeAi";

defineOptions({ inheritAttrs: false });

const topVisible = defineModel<boolean>("topVisible", { default: false });
const bottomVisible = defineModel<boolean>("bottomVisible", { default: false });
const emit = defineEmits<{ fullscreen: [] }>();
const vLoading = ElLoading.directive;
const downloading = ref(false);
const props = withDefaults(
  defineProps<
    NodeData & {
      icon?: Component;
      titleDetail?: string;
      loading?: boolean;
      processing?: boolean | { text: string; cancelling?: boolean; cancel?: () => void };
      taskActive?: boolean;
      streaming?: "submitting" | "generating";
      progress?: NodeGenerationProgress | null;
      readOnly?: boolean;
      previewReady?: boolean;
      topWidth?: string | number;
      bottomWidth?: string | number;
      downloadUrl?: string;
      downloadName?: string;
      fullscreenVisible?: boolean;
      mediaAspect?: number;
    }
  >(),
  {
    label: "未命名节点",
    handles: () => [],
    outputs: () => ({}),
    processing: false,
    previewReady: true,
    readOnly: false,
    fullscreenVisible: true,
    topWidth: "20vw",
    bottomWidth: "20vw",
  }
);
const processingTask = computed(() => typeof props.processing === "object" ? props.processing : undefined);
const interactive = computed(() => !props.readOnly && !processingTask.value);
// 有进度圆环时不再叠加旧的转圈遮罩，避免两套加载动画重叠。
const loadingOptions = computed(() => processingTask.value && !props.progress ? { text: processingTask.value.text } : props.progress ? false : props.processing);

function formatElapsed(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
const handleGroups = computed(() => [
  { type: "target" as const, position: Position.Left, items: props.handles.filter((item) => item.type === "target") },
  { type: "source" as const, position: Position.Right, items: props.handles.filter((item) => item.type === "source") },
]);
const cardHeight = computed(() =>
  Math.max(
    // 默认卡片按 440×272（原 220×136 的 2 倍）：标题栏约 28px + 卡片 244px = 272px。
    // 端口较多时按端口所需高度自动撑开。
    244,
    ...handleGroups.value.map((group) => (group.items.length + 1) * 44),
  ),
);
const { id: nodeId, node } = useNode();

// 节点内联错误：与 nodeShared/showNodeError.ts 通过 Symbol.for 共享全局 Map（跨 UMD 包通用），绝不弹 ElNotification。
const inlineErrorState = shallowRef<{ message: string; at: number } | null>(null);
function readInlineErrorMap(): Map<string, { message: string; title: string; at: number }> | undefined {
  return (globalThis as typeof globalThis & { [k: symbol]: Map<string, { message: string; title: string; at: number }> })[Symbol.for("superAgentTv.nodeInlineErrors.v1")];
}
function syncInlineError() {
  if (props.readOnly) { inlineErrorState.value = null; return; }
  const map = readInlineErrorMap();
  const entry = map?.get(nodeId);
  inlineErrorState.value = entry && Date.now() - entry.at < 15 * 60 * 1000 ? { message: entry.message, at: entry.at } : null;
}
let inlinePollTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  syncInlineError();
  inlinePollTimer = setInterval(syncInlineError, 800);
  (inlinePollTimer as unknown as { unref?: () => void }).unref?.();
});
onScopeDispose(() => { if (inlinePollTimer !== undefined) clearInterval(inlinePollTimer); });
watch(() => [props.progress, props.processing], () => {
  if (props.progress || props.processing) {
    const map = readInlineErrorMap();
    if (map?.delete(nodeId)) {
      inlineErrorState.value = null;
    }
  }
});
const inlineErrorMessage = computed(() => (props.progress || props.loading || documentTarget.value ? "" : inlineErrorState.value?.message || ""));
function dismissInlineError() {
  readInlineErrorMap()?.delete(nodeId);
  inlineErrorState.value = null;
}
const generationStage = computed(() => {
  if (props.readOnly || props.loading || processingTask.value?.cancelling) return undefined;
  return props.progress?.stage ?? props.streaming;
});
// 画布保活和入边动效独立更新，百分比变化不触发连线重绘。
function trackNode(key: string, active: () => boolean) {
  const nodes = inject<Set<string> | undefined>(key, undefined);
  if (!nodes) return;
  watch(active, (enabled, _, onCleanup) => {
    if (!enabled) return;
    nodes.add(nodeId);
    onCleanup(() => nodes.delete(nodeId));
  }, { immediate: true });
}
trackNode("activeTaskNodes", () => !props.readOnly && !props.loading && !!(props.taskActive || props.processing || props.progress || props.streaming));
trackNode("submittingNodes", () => generationStage.value === "preparing" || generationStage.value === "submitting");
const documentContext = inject<NodeDocumentContext | undefined>("nodeDocument", undefined);
const documentTarget = computed(() => interactive.value ? documentContext?.targets.get(nodeId) : undefined);
const skeletonElement = ref<HTMLElement>();
const canvasSize = shallowRef<{ width: string; height: string }>();
let documentLease: symbol | undefined;
function mountDocument(target: HTMLElement) {
  if (!interactive.value) throw new Error("只读节点不能挂载到工作区文档");
  const element = skeletonElement.value;
  if (!documentContext || !element || !target.isConnected) throw new Error("节点视图尚未就绪");
  if (!documentTarget.value) canvasSize.value = {
    width: `${element.offsetWidth || node.dimensions.width || 440}px`,
    height: `${element.offsetHeight || node.dimensions.height || 272}px`,
  };
  const lease = Symbol();
  documentLease = lease;
  // ACT: 只移动原节点的界面，保留画布中的运行实例和尺寸；同一节点仅允许一个文档显示位置。
  documentContext.targets.set(nodeId, target);
  return () => {
    if (documentLease !== lease) return;
    documentLease = undefined;
    documentContext.targets.delete(nodeId);
    void nextTick(() => {
      if (!documentTarget.value) updateNodeInternals([nodeId]);
    });
  };
}
watch(() => interactive.value && !props.loading, available => {
  if (!available) {
    if (documentContext?.mounts.get(nodeId) === mountDocument) documentContext.mounts.delete(nodeId);
  } else documentContext?.mounts.set(nodeId, mountDocument);
}, { immediate: true });
onScopeDispose(() => {
  documentLease = undefined;
  if (documentContext?.mounts.get(nodeId) !== mountDocument) return;
  documentContext.mounts.delete(nodeId);
  documentContext.targets.delete(nodeId);
});
const selectionConnection = inject<ShallowRef<NodeConnectionFeedback | undefined> | undefined>("selectionConnection", undefined);
const nodeEvent = useNodeEvent();
if (!props.readOnly) node.isValidTargetPos = (...args) => interactive.value && nodeEvent.emit("canConnect", ...args);
const {
  d3Zoom,
  d3Selection,
  zoomActivationKeyCode,
  zoomOnPinch,
  setViewport,
  minZoom,
  maxZoom,
  viewport,
  vueFlowRef,
  addNodes,
  addEdges,
  toObject,
  getNodes,
  getSelectedNodes,
  findNode,
  addSelectedNodes,
  removeSelectedElements,
  removeNodes,
  removeEdges,
  updateNodeInternals,
  screenToFlowCoordinate,
  connectionLookup,
  connectionStartHandle,
  connectionEndHandle,
  connectionStatus,
  onPaneClick,
  onPaneContextMenu,
  onSelectionContextMenu,
  onConnectStart,
  onMoveStart,
  onNodeContextMenu,
  onNodeDragStart,
  onNodeClick,
  onSelectionStart,
} = useVueFlow();
const batchHistory = inject<((action: () => Promise<void>) => Promise<void>) | undefined>("batchCanvasHistory", undefined);
// 卡片边框 2px 与内边距 16px 之外的内容区按媒体比例铺满；拖动卡片高度不能低于端口所需高度。
const mediaMinWidth = computed(() => Math.max(320, (cardHeight.value - 18) * (props.mediaAspect || 0) + 18));
// 媒体节点只取保存的宽度，高度由比例计算，未缩放时内容高 240。
// 高度写在 cardContainer：el-card 自带全属性过渡，直接改卡片高度会让缩放滞后。
const mediaWidth = computed(() => {
  const aspect = props.mediaAspect;
  if (!aspect || !Number.isFinite(aspect) || documentTarget.value) return;
  const style = typeof node.style === "function" ? node.style(node) : node.style;
  const width = props.readOnly ? NaN : Number.parseFloat(String(style?.width));
  return Math.max(mediaMinWidth.value, Number.isFinite(width) ? width : 240 * aspect + 18);
});
const resizedStyle = computed(() => {
  if (mediaWidth.value) return { width: `${mediaWidth.value}px` };
  const style = typeof node.style === "function" ? node.style(node) : node.style;
  return props.readOnly || documentTarget.value ? {} : {
    ...(style?.width ? { width: style.width } : {}),
    ...(style?.height ? { height: style.height } : {}),
  };
});
const resize = shallowRef<{
  element: HTMLElement;
  pointerId: number;
  point: { x: number; y: number };
  width: number;
  height: number;
  resolve: () => void;
}>();

function startResize(event: PointerEvent) {
  if (!interactive.value || props.loading || documentTarget.value || event.button !== 0 || resize.value) return;
  const element = event.currentTarget as HTMLElement;
  const skeleton = skeletonElement.value;
  if (!skeleton) return;
  const action = () => new Promise<void>(resolve => {
    resize.value = {
      element, pointerId: event.pointerId,
      point: screenToFlowCoordinate({ x: event.clientX, y: event.clientY }),
      width: skeleton.offsetWidth, height: skeleton.offsetHeight, resolve,
    };
    node.resizing = true;
    element.setPointerCapture(event.pointerId);
  });
  void (batchHistory ? batchHistory(action) : action()).catch(error => {
    finishResize();
    ElMessage.error(error instanceof Error ? error.message : "节点缩放失败");
  });
}

function setNodeSize(base: { width: number; height: number }, dx: number, dy: number) {
  const titleHeight = skeletonElement.value?.querySelector<HTMLElement>(".titleBar")?.offsetHeight ?? 32;
  const style = typeof node.style === "function" ? node.style(node) : node.style;
  const aspect = mediaWidth.value && props.mediaAspect;
  if (!aspect) {
    node.style = { ...style, width: `${Math.max(160, base.width + dx)}px`, height: `${Math.max(cardHeight.value + titleHeight, base.height + dy)}px` };
    return;
  }
  // 媒体节点锁定比例：按位移更大的方向换算宽度；保存高度供媒体清空后保持外框。
  const width = Math.max(mediaMinWidth.value, base.width + (Math.abs(dx) >= Math.abs(dy * aspect) ? dx : dy * aspect));
  node.style = { ...style, width: `${width}px`, height: `${(width - 18) / aspect + 18 + titleHeight}px` };
}

function moveResize(event: PointerEvent) {
  const state = resize.value;
  if (!state || event.pointerId !== state.pointerId) return;
  if (!interactive.value || props.loading || documentTarget.value || findNode(nodeId) !== node) return finishResize();
  const point = screenToFlowCoordinate({ x: event.clientX, y: event.clientY });
  setNodeSize(state, point.x - state.point.x, point.y - state.point.y);
}

function finishResize(event?: PointerEvent) {
  const state = resize.value;
  if (!state || (event && event.pointerId !== state.pointerId)) return;
  resize.value = undefined;
  node.resizing = false;
  if (state.element.hasPointerCapture(state.pointerId)) state.element.releasePointerCapture(state.pointerId);
  state.resolve();
}

function resizeWithKeyboard(event: KeyboardEvent) {
  if (!interactive.value || props.loading || documentTarget.value || resize.value) return;
  const skeleton = skeletonElement.value;
  if (!skeleton || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  const dx = event.key === "ArrowLeft" ? -10 : event.key === "ArrowRight" ? 10 : 0;
  const dy = event.key === "ArrowUp" ? -10 : event.key === "ArrowDown" ? 10 : 0;
  setNodeSize({ width: skeleton.offsetWidth, height: skeleton.offsetHeight }, dx, dy);
}

onScopeDispose(() => finishResize());
watch(() => [interactive.value, props.loading, documentTarget.value], () => finishResize());
const localStartHandle = computed(() => (connectionStartHandle.value?.nodeId === nodeId ? connectionStartHandle.value : undefined));
// 输入命中区按卡片高度均分，起点相对端口中心计算。
function getHandleStyle(index: number, count: number) {
  const position = (index + 1) / (count + 1);
  return {
    top: `${position * 100}%`,
    "--zoneTop": `${(index / count - position) * 100}cqh`,
    "--zoneHeight": `${100 / count}cqh`,
  };
}
const localEndHandle = computed(() => (connectionEndHandle.value?.nodeId === nodeId ? connectionEndHandle.value : undefined));
const localSelectionConnection = computed(() => (selectionConnection?.value?.nodeId === nodeId ? selectionConnection.value : undefined));
// 预连接（松手即可连上）时，卡片边框按选中样式高亮。
const connectionTarget = computed(() => (!!localEndHandle.value && connectionStatus.value === "valid") || localSelectionConnection.value?.status === "valid");
const connectedHandles = computed<Set<string>>((previous) => {
  const connected = new Set(
    props.handles.filter((item) => connectionLookup.value.get(`${nodeId}-${item.type}-${item.id}`)?.size).map((item) => `${item.type}-${item.id}`)
  );
  return previous?.size === connected.size && [...connected].every((key) => previous.has(key)) ? previous : connected;
});

async function focusNode(event: MouseEvent) {
  if (documentTarget.value || processingTask.value) return;
  const element = event.currentTarget as HTMLElement;
  await nextTick();
  const flowElement = vueFlowRef.value;
  if (!flowElement || !element.isConnected) return;
  const flowRect = flowElement.getBoundingClientRect();
  if (flowRect.width <= 0 || flowRect.height <= 0) return;
  const rects = [element, ...element.querySelectorAll<HTMLElement>(":scope > .floatingSlot")]
    .filter((item) => item.getClientRects().length)
    .map((item) => item.getBoundingClientRect());
  const left = Math.min(...rects.map((rect) => rect.left));
  const top = Math.min(...rects.map((rect) => rect.top));
  const origin = pointToRendererPoint({ x: left - flowRect.left, y: top - flowRect.top }, viewport.value);
  const targetViewport = getTransformForBounds(
    {
      ...origin,
      width: (Math.max(...rects.map((rect) => rect.right)) - left) / viewport.value.zoom,
      height: (Math.max(...rects.map((rect) => rect.bottom)) - top) / viewport.value.zoom,
    },
    flowRect.width, flowRect.height, minZoom.value, maxZoom.value, 0.2
  );
  await setViewport(targetViewport, { duration: 300 });
}

function zoomCanvas(event: WheelEvent) {
  if (documentTarget.value) return;
  if (document.fullscreenElement) return;
  if (!(zoomActivationKeyCode.value === true || (event.ctrlKey && zoomOnPinch.value)) || !d3Zoom.value || !d3Selection.value) return;
  const bounds = d3Selection.value.node()?.getBoundingClientRect();
  if (!bounds) return;
  event.preventDefault();
  event.stopPropagation();
  d3Zoom.value.scaleBy(d3Selection.value, 2 ** wheelDelta(event), [event.clientX - bounds.left, event.clientY - bounds.top]);
}

// 选图监听器位于底部编辑器，拾取期间只隐藏，不卸载，否则刚点「添加」就会退出拾取。
const pickingImageReference = inject("canvasImageReferencePicking", ref(false));
const slotsHiddenByInteraction = ref(false);
// ACT: 多选只操作节点；未选中的节点仍可通过 v-model 主动打开槽位。
const slotsVisible = computed(() => !slotsHiddenByInteraction.value && (!node.selected || getSelectedNodes.value.length <= 1));
onSelectionStart(() => {
  slotsHiddenByInteraction.value = true;
});
onNodeDragStart(({ nodes }) => {
  if (nodes.some((item) => item.id === nodeId)) slotsHiddenByInteraction.value = true;
});
onNodeClick(({ node: clickedNode }) => {
  if (clickedNode.id === nodeId) slotsHiddenByInteraction.value = false;
});
const editingLabel = ref(false);
const labelDraft = ref("");
const labelInput = ref<HTMLInputElement>();

const reloadRemoteNode = inject<((type: string) => Promise<void>) | undefined>("reloadRemoteNode", undefined);
const reloading = ref(false);
const deleting = ref(false);
const menu = ref<DropdownInstance>();
const menuAnchor = shallowRef<{ getBoundingClientRect: () => DOMRect }>();
onPaneClick(() => menu.value?.handleClose());
onPaneContextMenu(() => menu.value?.handleClose());
onSelectionContextMenu(() => menu.value?.handleClose());
onConnectStart(() => menu.value?.handleClose());
onMoveStart(() => menu.value?.handleClose());
onNodeContextMenu(({ event, node }) => {
  if (node.id === nodeId) void openMenu(event);
  else menu.value?.handleClose();
});

async function reloadNode() {
  if (!interactive.value || !reloadRemoteNode || reloading.value) return;
  reloading.value = true;
  try {
    await reloadRemoteNode(node.type);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "节点刷新失败");
  } finally {
    reloading.value = false;
  }
}

async function openMenu(event: MouseEvent | TouchEvent) {
  if (!interactive.value) return;
  event.preventDefault();
  if (documentTarget.value) event.stopPropagation();
  menu.value?.handleClose();
  const point = "changedTouches" in event ? event.changedTouches[0] : event;
  if (!point) return;
  menuAnchor.value = { getBoundingClientRect: () => new DOMRect(point.clientX, point.clientY, 0, 0) };
  await nextTick();
  menu.value?.handleOpen();
}

async function deleteNode() {
  if (!interactive.value || deleting.value) return;
  deleting.value = true;
  try {
    await nodeEvent.emit("delete");
    removeNodes(nodeId);
  } catch (error) {
    const message = (error as { response?: { data?: { message?: string } } })?.response?.data?.message;
    ElMessage.error(message || (error instanceof Error ? error.message : "节点删除失败"));
  } finally {
    deleting.value = false;
  }
}

const copyNodeToClipboard = inject<((node: { type?: string; data: NodeData }) => Promise<void>) | undefined>("copyNodeToClipboard", undefined);
const copyingToClipboard = ref(false);
const saveNodeToAssets = inject<((label: string, outputs: { label: string; output: NodeOutput }[]) => void) | undefined>(
  "saveNodeToAssets",
  undefined
);
const assetOutputs = computed(() => getAssetOutputs(props));

async function handleCommand(command: string) {
  if (!interactive.value) return;
  if (command === "saveAsset") saveNodeToAssets?.(props.label, assetOutputs.value);
  if (command === "rename") void editLabel();
  if (command === "clipboard" && copyNodeToClipboard && !copyingToClipboard.value) {
    copyingToClipboard.value = true;
    try {
      const patch = await nodeEvent.emit("copy");
      const data = { ...node.data, ...patch };
      await copyNodeToClipboard({ type: node.type, data });
      ElMessage.success("已复制到剪贴板");
    } catch (error) {
      ElMessage.error(error instanceof Error ? error.message : "节点复制失败");
    } finally {
      copyingToClipboard.value = false;
    }
  }
  if (command === "delete") void deleteNode();
  if (command === "copy" || command === "duplicate") {
    let data: NodeData;
    try {
      const patch = await nodeEvent.emit("copy");
      data = JSON.parse(JSON.stringify({ ...node.data, ...patch }));
    } catch (error) {
      ElMessage.error(error instanceof Error ? error.message : "节点复制失败");
      return;
    }
    if (findNode(nodeId) !== node) return;
    const id = crypto.randomUUID();
    const incomingEdges = command === "duplicate" ? toObject().edges.filter((edge) => edge.target === nodeId) : [];
    const copyPosition = { x: node.position.x, y: node.position.y + node.dimensions.height + 32 };
    const nearbyNodes = getNodes.value
      .filter(
        (item) =>
          item.parentNode === node.parentNode &&
          item.position.x < copyPosition.x + node.dimensions.width &&
          item.position.x + item.dimensions.width > copyPosition.x
      )
      .sort((a, b) => a.position.y - b.position.y);
    for (const item of nearbyNodes) {
      if (copyPosition.y < item.position.y + item.dimensions.height + 32 && copyPosition.y + node.dimensions.height + 32 > item.position.y)
        copyPosition.y = item.position.y + item.dimensions.height + 32;
    }
    removeSelectedElements();
    addNodes({
      id,
      zIndex: node.zIndex,
      type: node.type,
      position: copyPosition,
      data: { ...data, label: `${props.label} - 副本` },
      parentNode: node.parentNode,
    });
    await nextTick();
    addSelectedNodes([findNode(id)!]);
    addEdges(incomingEdges.map((edge) => ({ ...JSON.parse(JSON.stringify(edge)), id: crypto.randomUUID(), target: id, selected: false })));
  }
}

async function editLabel() {
  if (!interactive.value) return;
  labelDraft.value = props.label;
  editingLabel.value = true;
  await nextTick();
  labelInput.value?.select();
}

function saveLabel() {
  if (!interactive.value || !editingLabel.value) return;
  const label = labelDraft.value.trim();
  if (label) node.data.label = label;
  editingLabel.value = false;
}

function confirmLabel(event: KeyboardEvent) {
  if (!interactive.value || event.isComposing) return;
  event.preventDefault();
  saveLabel();
}

function moveHandle(event: PointerEvent) {
  if (event.pointerType === "touch" || connectionStartHandle.value) return;
  const element = event.currentTarget as HTMLElement;
  const rect = element.getBoundingClientRect();
  // 图标按固定 150% 屏幕尺寸显示，指针的屏幕距离也按同一比例换算。
  const x = (event.clientX - rect.left) / 1.5;
  const y = (event.clientY - rect.top) / 1.5;
  const strength = Math.min(0.3, 6 / (Math.hypot(x, y) || 1));
  element.style.setProperty("--handleX", `${x * strength}px`);
  element.style.setProperty("--handleY", `${y * strength}px`);
}

function resetHandle(event: PointerEvent) {
  const element = event.currentTarget as HTMLElement;
  element.style.removeProperty("--handleX");
  element.style.removeProperty("--handleY");
}

function isHandleConnected(item: NodeHandle) {
  return connectedHandles.value.has(`${item.type}-${item.id}`);
}

function isHandleNodeActive(item: NodeHandle) {
  const connections = connectionLookup.value.get(`${nodeId}-${item.type}-${item.id}`);
  if (!connections?.size) return false;
  if (node.selected || node.dragging) return true;
  for (const connection of connections.values()) {
    const otherNode = findNode(item.type === "source" ? connection.target : connection.source);
    if (otherNode?.selected || otherNode?.dragging) return true;
  }
  return false;
}

function getHandleStatus(item: NodeHandle) {
  const selection = localSelectionConnection.value;
  if (selection?.handles.some((handle) => handle.id === item.id && handle.type === item.type)) return selection.status;
  const target = localEndHandle.value;
  return target?.id === item.id && target.type === item.type ? connectionStatus.value : null;
}

watchEffect(() => {
  if (props.readOnly || props.loading) return;
  // 仅同步端口快照供跨节点校验；端口状态由具体 node 维护。
  if (JSON.stringify(node.data.handles) !== JSON.stringify(props.handles)) node.data.handles = props.handles.map((item) => ({ ...item }));
});
watchEffect(() => {
  if (props.readOnly || props.loading) return;
  // 输出由 node 持有，画布仅共享当前值；不使用 JSON 比较或触发端口重测。
  node.data.outputs = props.outputs;
});
// 比较内容，避免内联数组的新引用触发渲染循环。
watch(
  () => JSON.stringify([props.label, props.handles, props.readOnly]),
  () => {
    if (props.readOnly || props.loading) return;
    removeEdges((edges) =>
      edges.filter(
        (edge) =>
          (edge.source === nodeId && !props.handles.some((item) => item.type === "source" && item.id === edge.sourceHandle)) ||
          (edge.target === nodeId && !props.handles.some((item) => item.type === "target" && item.id === edge.targetHandle))
      )
    );
    if (!documentTarget.value) updateNodeInternals([nodeId]);
  },
  { flush: "post" }
);
</script>

<style scoped>
/* ACT: VueFlow 会把保存的 style 宽高写到外层；媒体节点的尺寸由比例决定，外层随内容自适应，避免为旧尺寸改写画布和撤销历史。 */
:global(.vue-flow__node:has(> .nodeSkeleton.mediaSized)) {
  width: auto !important;
  height: auto !important;
}

.nodeSkeleton {
  position: relative;
  /* 默认卡片 440×272（原 220×136 的 2 倍），圆角使用节点专用大圆角。 */
  --node-card-radius: 16px;
  width: 440px;
  color: var(--el-text-color-primary);
  text-align: left;

  .nodeContextMenu { position: absolute; }

  &.floatingError .nodeInlineErrorBanner {
    position: absolute;
    inset: auto 12px 12px;
    z-index: 8;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    max-height: 75%;
    overflow: auto;
    padding: 10px 12px;
    border-radius: 10px;
    border: 1px solid var(--el-color-danger-light-5);
    background: var(--el-bg-color-overlay);
    font-size: 12px;
    line-height: 1.5;
    user-select: text;

    .inlineErrorText { flex: 1; overflow-wrap: anywhere; white-space: pre-wrap; }
    .inlineErrorClose { position: sticky; top: 0; cursor: pointer; border: 0; color: inherit; background: transparent; }
  }

  /* 新建节点默认就是圆角矩形，且不受 el-card 全局小圆角影响。 */
  .cardContainer .contentCard,
  .cardContainer .contentCard.el-card {
    border-radius: var(--node-card-radius);
    overflow: hidden;
  }

  &.resized {
    display: flex;
    flex-direction: column;

    .titleBar { flex-shrink: 0; }
    .cardContainer {
      flex: 1;
      min-height: 0;

      .contentCard {
        height: 100%;
        box-sizing: border-box;

        :deep(.el-card__body) {
          height: 100%;
          box-sizing: border-box;
          overflow: auto;
        }
      }
    }
  }

  &.documentNode {
    display: flex;
    flex-direction: column;
    gap: 16px;
    width: 100% !important;
    min-width: 0;

    .floatingSlot {
      position: static;
      width: 100% !important;
      transform: none;

      &.topSlot { order: 0; }
      &.bottomSlot { order: 2; }
    }

    .cardContainer {
      order: 1;
      min-width: 0;
    }
  }

  &:hover .cardContainer .nodeHandle .handleIcon {
    opacity: 1;
  }

  /* 斜向接近连接点时，让卡片到端口中心的间隙也保持悬停。 */
  &:hover .cardContainer .handleLayer:is(.left, .right)::before {
    content: "";
    position: absolute;
    inset-block: 0;
    width: 12px;
    pointer-events: auto;
  }

  &:hover .titleBar,
  .titleBar:has(:focus-visible) {
    .nodeActions { visibility: visible; }
    .titleDetail:has(+ .nodeActions),
    .titleProgress:has(+ .nodeActions) { visibility: hidden; }
  }

  &:hover,
  &.resizing {
    .cardContainer .resizeCorner { opacity: 0.55; }
  }

  .floatingSlot {
    position: absolute;
    left: 50%;
    z-index: 2;
    transform: translateX(-50%);

    &.topSlot {
      bottom: calc(100% + 12px);
    }
    &.bottomSlot {
      top: calc(100% + 12px);
    }

    .mediaToolbar {
      &:deep(.el-button) {
        width: auto;
        min-width: 32px;
        height: 32px;
        margin: 0;
        padding: 0 8px;
        text-decoration: none;
      }
    }
  }

  .titleBar {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 6px;
    padding: 0 4px 8px;
    font-size: 14px;
    line-height: 20px;

    .titleActions:empty { display: none; }
    &:has(> .titleActions:not(:empty)) {
      grid-template-columns: auto minmax(0, 1fr) auto auto;
      &:has(> .labelText) {
        grid-template-columns: auto minmax(0, max-content) minmax(max-content, 1fr) auto;
        .titleActions { justify-self: start; }
      }
    }

    .labelText {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: grab;
      user-select: none;

      &:active {
        cursor: grabbing;
      }
    }

    .labelInput {
      box-sizing: border-box;
      min-width: 0;
      width: 100%;
      padding: 0 4px;
      border: 1px solid var(--el-color-primary);
      border-radius: var(--el-border-radius-small);
      outline: none;
      background: var(--el-bg-color);
      color: inherit;
      font: inherit;
      line-height: inherit;
    }

    .titleDetail,
    .titleProgress,
    .nodeActions {
      grid-area: 1 / -2;
      justify-self: end;
    }

    .titleProgress {
      padding: 1px 6px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--el-color-primary) 14%, transparent);
      color: var(--el-color-primary);
      font-size: 11px;
      font-weight: 500;
      line-height: 16px;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      pointer-events: none;
    }

    .nodeActions {
      visibility: hidden;
      display: flex;
      gap: 2px;

      &.processingActions { visibility: visible; }

      .el-button {
        width: 24px;
        height: 24px;
        margin: 0;
        padding: 0;
        transition-property: color, background-color, border-color;
      }

      .moreAction { display: none; }
    }
  }

  .cardContainer {
    position: relative;

    .documentDetail { display: block; text-align: end; }

    .handleLayer {
      position: absolute;
      inset: 0;
      container-type: size;
      pointer-events: none;

      &.left::before { right: 100%; }
      &.right::before { left: 100%; }
    }

    .resizeCorner {
      position: absolute;
      /* 拖柄内侧角轻贴圆角边框，主体留在边框外。 */
      right: calc(var(--ui-radius-large, var(--el-border-radius-base)) * 0.293 - 2px);
      bottom: calc(var(--ui-radius-large, var(--el-border-radius-base)) * 0.293 - 2px);
      transform: translate(50%, 50%);
      box-sizing: border-box;
      width: 4px;
      height: 4px;
      padding: 0;
      border: 1px solid var(--el-border-color);
      border-radius: 1px;
      background: var(--el-bg-color);
      opacity: 0;
      cursor: nwse-resize;
      touch-action: none;

      &::before {
        content: "";
        position: absolute;
        inset: -4px;
      }

      &:focus-visible { opacity: 1; }
    }

    .contentCard.selected {
      border-color: color-mix(in srgb, var(--el-color-primary) 50%, var(--el-border-color-light));
    }

    .contentCard > :deep(.el-loading-mask) {
      pointer-events: none;
    }

    .contentCard {
      position: relative;
    }

    /* 文本按流显示，在边缘保留点阵，不遮挡已经写出的内容。 */
    .streamingDots {
      z-index: 1;
      opacity: 0.45;
      mask-image: linear-gradient(to top, black, transparent 32%), linear-gradient(to left, black, transparent 12%);
    }

    .generationProgressOverlay {
      position: absolute;
      inset: 0;
      z-index: 6;
      display: flex;
      overflow: hidden;
      align-items: center;
      justify-content: center;
      padding: 12px;
      border-radius: inherit;
      background: color-mix(in srgb, var(--el-bg-color-overlay) 82%, transparent);
      backdrop-filter: blur(6px);
      pointer-events: none;

      &.generating {
        background: var(--el-bg-color-overlay);
        backdrop-filter: none;

        .generationHalftone {
          mask-image: radial-gradient(ellipse 148px 116px at center, transparent 14%, rgb(0 0 0 / 10%) 45%, black 100%);
        }

        .circularProgress { color: var(--nodeGenerationColor, var(--el-color-primary)); }
        .progressMeta { color: var(--el-text-color-regular); }
      }

      /* 删除额外矩形卡片：仅保留圆环、百分比与必要阶段说明，直接浮在遮罩上。 */
      .progressCard {
        position: relative;
        z-index: 1;
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 10px;
        width: min(280px, 100%);
      }

      .circularProgress {
        position: relative;
        display: grid;
        place-items: center;
        width: 64px;
        height: 64px;
        color: var(--el-color-primary);

        svg { width: 100%; height: 100%; transform: rotate(-90deg); overflow: visible; }
        circle { fill: none; stroke-width: 3; }
        .progressRingTrack { stroke: color-mix(in srgb, currentColor 16%, var(--el-fill-color-darker)); }
        .progressRingValue {
          stroke: currentColor;
          stroke-linecap: round;
          stroke-dasharray: 119.38;
          transition: stroke-dashoffset 320ms ease-out;
        }
        &.indeterminate .progressRingValue {
          transform-origin: center;
          animation: progressRingSpin 1.2s linear infinite;
        }
        .progressPercent { position: absolute; font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }
        .progressPercent small { font-size: 10px; font-weight: 400; }
        .progressRingIcon { position: absolute; animation: nodeLoading 1s linear infinite; }
        @media (prefers-reduced-motion: reduce) {
          .progressRingValue { transition: none; }
          &.indeterminate .progressRingValue, .progressRingIcon { animation: none; }
        }
      }

      .progressHeader {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        width: 100%;
        min-width: 0;
        text-align: center;
      }

      .progressSpinner {
        flex-shrink: 0;
        color: var(--el-color-primary);
        animation: nodeLoading 1s linear infinite;
        @media (prefers-reduced-motion: reduce) {
          animation: none;
        }
      }

      .progressText {
        font-size: 13px;
        font-weight: 600;
        color: var(--el-text-color-primary);
        font-variant-numeric: tabular-nums;
        overflow-wrap: anywhere;
      }

      .progressMeta {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        width: 100%;
        min-width: 0;
        font-size: 11px;
        color: var(--el-text-color-secondary);
        font-variant-numeric: tabular-nums;
      }

      .progressDetail {
        min-width: 0;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .progressElapsed {
        flex-shrink: 0;
      }

      .progressCard.hasReply {
        width: min(340px, 96%);
        max-height: 100%;
        gap: 7px;

        .circularProgress {
          width: 42px;
          height: 42px;
        }
        .circularProgress .progressPercent {
          font-size: 12px;
        }
      }

      .progressReplyBox {
        pointer-events: auto;
        width: 100%;
        max-height: 112px;
        overflow-y: auto;
        padding: 7px 9px;
        border-radius: 8px;
        background: var(--el-fill-color-light);
        border: 1px solid var(--el-border-color-lighter);
        cursor: text;
        user-select: text;
        text-align: left;
      }

      .progressReplyText {
        font-size: 12px;
        line-height: 1.5;
        color: var(--el-text-color-primary);
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        word-break: break-word;
      }
    }

    .processingCard {
      .processingContent { display: contents; }
      :deep(.el-loading-spinner) { margin-top: 0; transform: translateY(-50%); }
      :deep(.el-loading-text) { margin: 4px 8px 0; overflow-wrap: anywhere; }
    }

    .contentCard .loadingContent {
      display: flex;
      min-height: 84px;
      align-items: center;
      justify-content: center;
      gap: 8px;
      color: var(--el-text-color-secondary);
      font-size: 12px;

      .loadingIcon {
        color: var(--el-color-primary);
        animation: nodeLoading 1s linear infinite;
        @media (prefers-reduced-motion: reduce) {
          animation: none;
        }
      }
    }

    .nodeHandle {
      display: flex;
      align-items: center;
      justify-content: center;
      /* Vue Flow 用布局宽高和边界坐标定位连线。锚点始终留在圆心，只缩放图标和命中区。 */
      width: 0;
      height: 0;
      min-width: 0;
      min-height: 0;
      border: 0;
      background: transparent;
      color: var(--el-text-color-secondary);

      &.vue-flow__handle-left {
        left: -12px;
      }

      &.vue-flow__handle-right {
        right: -12px;
      }

      &::before {
        content: "";
        position: absolute;
        inset: -22px;
        border-radius: 50%;
        scale: min(1, calc(var(--canvasHandleScale, 1.5) / 1.5));
      }

      .handleIcon {
        flex: none;
        pointer-events: none;
        opacity: 0;
        scale: var(--canvasHandleScale, 1.5);
        transform: translate(var(--handleX, 0px), var(--handleY, 0px));
        transition: transform 120ms ease-out, opacity 120ms ease-out;
      }

      &.connected .handleIcon,
      &.linking .handleIcon,
      &.connecting .handleIcon,
      &[data-connection-status] .handleIcon {
        opacity: 1;
        border-radius: 50%;
        background: var(--canvasGridBackground, var(--el-bg-color));
      }

      &:is(.linking, .connecting, [data-connection-status]) .handleIcon {
        transform: none;
      }

      &:hover,
      &.linking,
      &.connecting,
      &[data-connection-status="valid"] {
        color: var(--el-color-primary);
      }

      &[data-connection-status="invalid"] {
        color: var(--el-color-danger);
        cursor: not-allowed;
      }

      @media (prefers-reduced-motion: reduce) {
        .handleIcon {
          transform: none;
          transition: none;
        }
      }
    }

    .connectingFromSource &.targetZones {
      .handleLayer { z-index: 10; }

      .nodeHandle.target {
        &::after {
          content: "";
          position: absolute;
          top: var(--zoneTop);
          left: 0;
          width: calc(100cqw + 12px);
          height: var(--zoneHeight);
        }
      }

      /* 严格模式下输出端不能作为输出连线的终点，避免右缘命中区盖住输入区。 */
      .nodeHandle.source {
        pointer-events: none;
      }
    }
  }

  .titleDetail,
  .documentDetail {
    color: var(--el-text-color-secondary);
    font-size: 10px;
    line-height: 14px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    pointer-events: none;
  }

  /* 纯触屏用点选节点切换尺寸和操作按钮。 */
  @media (any-pointer: coarse) and (hover: none) {
    .cardContainer .nodeHandle .handleIcon { opacity: 1; }

    .cardContainer .resizeCorner {
      width: 10px;
      height: 10px;
      opacity: 0.55;

      &::before { inset: -15px; }
    }

    .titleBar {
      .nodeActions {
        visibility: visible;

        .el-button { width: 32px; height: 32px; }
        .moreAction { display: inline-flex; }
      }

      .titleDetail:has(+ .nodeActions) { visibility: hidden; }
      &.touchDetail:not(:has(:focus-visible)) {
        .titleDetail { visibility: visible; }
        .nodeActions { visibility: hidden; }
      }
    }
  }
}
@keyframes nodeLoading {
  to {
    transform: rotate(360deg);
  }
}
@keyframes progressRingSpin {
  to { transform: rotate(360deg); }
}

@keyframes progressIndeterminate {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(260%);
  }
}
</style>
