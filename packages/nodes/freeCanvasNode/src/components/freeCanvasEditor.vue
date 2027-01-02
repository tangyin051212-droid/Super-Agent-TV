<template>
  <el-dialog
    v-model="visible"
    class="freeCanvasDialog"
    :fullscreen="isFullscreen"
    :title="title"
    width="min(1360px, 97vw)"
    top="2vh"
    alignCenter
    appendToBody
    draggable
    destroyOnClose
    @opened="editorOpened"
    :closeOnClickModal="false"
    :closeOnPressEscape="!sourceLoading && !isFullscreen"
    :showClose="!sourceLoading">
    <template #header="{ titleId, titleClass }">
      <div class="dialogHeader" @dblclick="handleHeaderDoubleClick">
        <span :id="titleId" :class="titleClass" class="dialogTitle">{{ title }}</span>
        <div v-if="baseChoices.length" class="baseImageIcons" role="toolbar" aria-label="输入图片（点击更换底图）">
          <button
            v-for="item in baseChoices"
            :key="item.key"
            type="button"
            class="baseImageIcon"
            :class="{ active: hasBaseImage && baseImageKey === item.key }"
            :title="`更换底图：${item.label}`"
            :aria-label="`更换底图：${item.label}`"
            :aria-pressed="hasBaseImage && baseImageKey === item.key"
            :disabled="busy"
            @pointerdown.stop
            @click="useBaseImage(item)">
            <img v-if="baseThumb(item.key)" :src="baseThumb(item.key)" alt="" draggable="false" />
            <icon-photo v-else :size="24" aria-hidden="true" />
          </button>
        </div>
        <div class="headerActions">
          <button
            type="button"
            class="fullscreenButton"
            :class="{ active: isFullscreen }"
            :title="isFullscreen ? '退出全屏（Esc）' : '全屏（窗口扩展至全屏）'"
            :aria-label="isFullscreen ? '退出全屏' : '全屏'"
            :aria-pressed="isFullscreen"
            @pointerdown.stop
            @click.stop="toggleFullscreen()"
          >
            <icon-minimize v-if="isFullscreen" :size="15" aria-hidden="true" />
            <icon-maximize v-else :size="15" aria-hidden="true" />
            <span>{{ isFullscreen ? '退出全屏' : '全屏' }}</span>
          </button>
        </div>
      </div>
    </template>
    <div ref="editorRoot" class="freeCanvasEditor" :aria-busy="busy">
      <aside class="toolRail" role="toolbar" aria-label="编辑工具">
        <button v-for="item in tools" :key="item.value" type="button" class="railButton" :class="{ active: tool === item.value }" :title="item.value === 'pan' ? '平移视口（也可按住空格或中键）' : item.label" :aria-label="item.label" :aria-pressed="tool === item.value" :disabled="busy" @click="selectTool(item.value)">
          <component :is="item.icon" :size="18" aria-hidden="true" />
        </button>
        <el-divider />
        <button type="button" class="railButton" title="撤销" aria-label="撤销" :disabled="busy || !canUndo" @click="undo"><icon-arrow-back-up :size="18" /></button>
        <button type="button" class="railButton" title="重做" aria-label="重做" :disabled="busy || !canRedo" @click="redo"><icon-arrow-forward-up :size="18" /></button>
        <button type="button" class="railButton" title="适应窗口" aria-label="适应窗口" @click="fitView"><icon-focus-centered :size="18" /></button>
      </aside>

      <section ref="stage" class="stage" :class="{ handTool, panning }" tabindex="0" aria-label="自由画布操作区"
        @wheel.prevent="zoomWheel" @keydown="stageKeyDown" @keyup="stageKeyUp" @focusout="stageFocusOut"
        @pointerdown.capture="startStagePan" @pointermove.capture="moveStageDrag" @pointerup.capture="finishStageDrag"
        @pointercancel.capture="cancelStageDrag" @lostpointercapture.capture="cancelStageDrag" @auxclick.middle.prevent>
        <div class="stageViewport" :style="{ transform: `translate(${viewOffset.x}px, ${viewOffset.y}px)` }">
          <img v-if="showResult && generatedResult" class="generatedPreview" :src="generatedResult.url" :style="{ width: `${generatedResult.width * zoom}px`, height: `${generatedResult.height * zoom}px` }" alt="完整生成结果" draggable="false" />
          <div v-show="!showResult" class="canvasShell" :style="canvasShellStyle">
            <canvas
              ref="canvasElement"
              class="paintSurface"
              :style="canvasStyle"
              :aria-label="`${toolLabel}画布`"
              @pointerdown.stop.prevent="startStroke"
              @pointermove.stop.prevent="moveStroke"
              @pointerup.stop.prevent="endStroke"
              @pointercancel.stop="cancelStroke"
              @lostpointercapture.stop="cancelStroke"
              @pointerenter="brushCursorVisible = true"
              @pointerleave="brushCursorVisible = false"
              @dblclick.stop="handleCanvasDoubleClick" />
            <!-- 画笔 / 橡皮擦的光标：原生 cursor 无法随笔刷大小缩放，用跟随指针的圆环显示实际笔刷范围。 -->
            <div
              v-if="tool === 'brush' || tool === 'eraser'"
              v-show="brushCursorVisible"
              class="brushCursor"
              :class="{ eraser: tool === 'eraser' }"
              :style="brushCursorStyle"
              aria-hidden="true" />
            <div
              v-for="item in textBoxes"
              :key="item.id"
              class="textBox"
              :class="{ active: activeTextBox === item.id, editing: editingTextBox === item.id }"
              :style="textBoxStyle(item)"
              @pointerdown.stop="beginTextBoxDrag($event, item)"
              @dblclick.stop="startEditTextBox(item)">
              <div
                v-if="editingTextBox === item.id"
                class="textBoxEditor"
                :contenteditable="true"
                :style="textBoxTextStyle(item)"
                @input="onTextBoxInput($event, item)"
                @blur="finishEditTextBox(item)"
                @keydown.stop
                @pointerdown.stop />
              <div v-else class="textBoxText" :style="textBoxTextStyle(item)">
                <template v-if="item.text">{{ item.text }}</template>
                <span v-else class="textPlaceholder">双击输入文字</span>
              </div>
            </div>
            <div v-for="(item, index) in regions" v-show="!isRegionHidden(item)" :key="item.id" class="regionOutline" :class="{ active: selection?.id === item.id, lockedRegion: isRegionLocked(item) }" :style="rectangleStyle(item)">
              <button type="button" class="regionNumber" :disabled="busy" :aria-label="`选择选区 ${index + 1}`" @pointerdown="startRegionMove($event, item)" @click="activateRegion(item.id)">{{ index + 1 }}</button>
            </div>
            <div v-if="marquee" class="marquee" :style="rectangleStyle(marquee)" />
            <div v-if="activeLayerOutline" class="layerMoveOutline" :style="rectangleStyle(activeLayerOutline)" aria-hidden="true" />
          </div>
        </div>
        <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择底图" @change="uploadImage" />
        <div v-if="!sourceUrl && !canvasWidth" class="stageEmpty">
          <icon-photo :size="48" stroke="1.25" aria-hidden="true" />
          <p>连接图片或上传图片后开始编辑，也可以直接新建空白画布</p>
          <div class="emptyActions">
            <el-button :icon="IconFilePlus" @click="newBlankCanvas(1280, 720)">新建 16:9 空白画布</el-button>
            <el-button :icon="IconUpload" @click="fileInput?.click()">上传图片</el-button>
          </div>
        </div>
      </section>

      <div class="panelColumn">
        <el-progress v-if="generating" class="panelProgress" :percentage="activeProgress?.percent ?? 0" :indeterminate="!!activeProgress?.indeterminate" :showText="false" :strokeWidth="4" aria-label="自由画布生成进度" />
      <aside class="panelRail">
        <div class="panelBlock">
          <div class="panelHeading"><h4>生图模型</h4><el-button link size="small" :disabled="busy || modelsLoading" @click="loadModels">刷新</el-button></div>
          <modelSelect
            :empty="!availableModels.length"
            :modelValue="selectedModel?.key ?? ''"
            class="modelSelect"
            size="small"
            filterable
            :loading="modelsLoading"
            :disabled="busy"
            placeholder="选择生图模型"
            aria-label="生图模型"
            :noDataText="noModelText"
            @update:modelValue="selectModel">
            <template #label="{ label }"><modelLabel :label="label" :providerId="selectedModel?.providerId" :modelId="selectedModel?.modelId" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option v-for="item in provider.models" :key="item.key" :label="item.label" :value="item.key">
                <modelLabel :label="item.label" :providerId="item.providerId" :modelId="item.modelId" />
              </el-option>
            </el-option-group>
          </modelSelect>
          <p v-if="modelError" class="panelHint modelError" role="alert"><errorNotice :message="modelError" /></p>
          <p v-if="modelHint" class="panelHint">{{ modelHint }}</p>
        </div>

        <div class="panelBlock outputSizeBlock">
          <h4>输出尺寸</h4>
          <div class="outputLabelsRow">
            <span class="fieldLabel">比例</span>
            <span class="fieldLabel">分辨率</span>
          </div>
          <div class="outputSelectsRow">
            <el-select v-model="outputRatio" size="small" aria-label="生成比例" :disabled="busy">
              <el-option value="canvas" label="自动（跟随画布）" />
              <el-option v-for="item in ratioOptions" :key="item" :label="item === 'auto' ? '平台自动' : item" :value="item" />
            </el-select>
            <el-select v-model="outputSize" size="small" aria-label="生成分辨率" :disabled="busy">
              <el-option v-for="item in sizeOptions" :key="item" :label="item === 'auto' ? '平台自动' : item" :value="item" />
            </el-select>
          </div>
        </div>

        <div v-if="comfyTextToImage" class="panelBlock mjOptionBlock">
          <label class="mjOption" :title="mjStyleAvailable ? '开启 Krea2 双采优化和放大' : '当前模型没有可用的 MJ 双采工作流'">
            <el-switch v-model="mjStyleEnabled" aria-label="MJ" size="small" :disabled="!mjStyleAvailable || busy" />
            <span>MJ</span>
          </label>
        </div>

        <div class="panelBlock">
          <div class="panelHeading">
            <h4>全局提示词</h4>
            <taskAccountButton />
          </div>
          <el-input v-model="globalPrompt" type="textarea" :autosize="{ minRows: 3, maxRows: 6 }" :maxlength="20000" size="small" placeholder="填写整张画面的内容和风格要求" aria-label="全局提示词" :disabled="busy" />
        </div>

        <div class="panelBlock">
          <div class="panelHeading">
            <h4>选区提示词 <span v-if="regions.length" class="regionCount">{{ regions.length }}</span></h4>
            <el-button link size="small" :disabled="busy || tool === 'select'" @click="selectTool('select')">选框工具</el-button>
          </div>
          <p v-if="!regions.length" class="panelHint">用选框工具连续拖出多个区域，再为每个区域填写提示词。</p>
          <div v-for="(item, index) in regions" :key="item.id" class="regionCard" :class="{ active: selection?.id === item.id }" :data-region-id="item.id">
            <div class="panelHeading">
              <button type="button" class="regionTitle" :disabled="busy" @click="activateRegion(item.id)"><span>{{ index + 1 }}</span>选区 {{ index + 1 }}（图层）</button>
              <el-button text circle size="small" :icon="IconTrash" :disabled="busy" :aria-label="`删除选区 ${index + 1}`" @click="removeRegion(item.id)" />
            </div>
            <el-input v-model="item.prompt" type="textarea" :autosize="{ minRows: 2, maxRows: 5 }" :maxlength="20000" size="small" :placeholder="isRegionLocked(item) ? '图层已锁定，解锁后可编辑提示词' : '在这个区域生成或修改什么？'" :aria-label="`选区 ${index + 1} 提示词`" :disabled="busy || isRegionLocked(item)" @focus="activateRegion(item.id)" />
            <el-switch v-if="nativeMossLayout" v-model="item.character" size="small" activeText="角色框" :disabled="busy || isRegionLocked(item)" aria-label="角色框" />
            <div v-if="selection?.id === item.id" class="regionFields">
              <label v-for="field in regionFields" :key="field.key"><span>{{ field.label }}</span><el-input-number :modelValue="item[field.key]" :aria-label="`选区 ${index + 1} ${field.label}`" :controls="false" size="small" :disabled="busy || isRegionLocked(item)" @change="value => updateRegion(item, field.key, value)" /></label>
            </div>
          </div>
          <p v-if="generationProblem" class="panelHint">{{ generationProblem }}</p>
        </div>

        <div v-if="tool === 'brush' || tool === 'eraser'" class="panelBlock">
          <h4>{{ tool === 'brush' ? '画笔' : '橡皮擦' }}</h4>
          <el-slider v-model="brushSize" :min="1" :max="200" size="small" aria-label="笔刷大小" />
          <div class="brushMeta"><span>{{ brushSize }} px</span><el-switch v-model="softBrush" size="small" activeText="柔边" inactiveText="硬边" aria-label="柔边笔刷" /></div>
          <div class="colorRow">
            <input v-model="color" type="color" class="colorInput" aria-label="前景色" />
            <input v-model="color" type="text" class="colorText" aria-label="颜色值" />
          </div>
        </div>

        <template v-if="tool === 'text'">
          <div class="panelBlock">
            <h4>文字</h4>
            <p class="panelHint">在画布上拖拽可创建文字框；直接点击可创建自动宽度的点文字。</p>
            <el-button size="small" class="blockButton" :icon="IconTextPlus" :disabled="busy" @click="createTextBox()">新建文字框</el-button>
          </div>
          <div v-if="currentText" class="panelBlock">
            <h4>文字样式</h4>
            <div class="fieldRow">
              <span class="fieldLabel">字号</span>
              <el-input-number :modelValue="textStyle.fontSize" :min="0" :max="400" :step="1" size="small" controlsPosition="right" aria-label="字号" :disabled="busy" @change="value => updateTextNumber('fontSize', value)" />
            </div>
            <div class="fieldRow">
              <span class="fieldLabel">字体</span>
              <el-select v-model="textStyle.fontFamily" clearable placeholder="未设置" size="small" aria-label="字体" :disabled="busy">
                <el-option v-for="item in fontOptions" :key="item.value" :label="item.label" :value="item.value" />
              </el-select>
            </div>
            <div class="fieldRow">
              <span class="fieldLabel">字间距</span>
              <el-input-number :modelValue="textStyle.letterSpacing" :min="-50" :max="200" :step="0.5" size="small" controlsPosition="right" aria-label="字间距" :disabled="busy" @change="value => updateTextNumber('letterSpacing', value)" />
            </div>
            <div class="fieldRow">
              <span class="fieldLabel">行距</span>
              <el-input-number :modelValue="textStyle.lineHeight" :min="0" :max="4" :step="0.05" size="small" controlsPosition="right" aria-label="行距" :disabled="busy" @change="value => updateTextNumber('lineHeight', value)" />
            </div>
            <div class="fieldRow">
              <span class="fieldLabel">对齐</span>
              <el-segmented v-model="textStyle.align" :options="alignOptions" size="small" aria-label="文字对齐" :disabled="busy" />
            </div>
            <div class="fieldRow">
              <span class="fieldLabel">颜色</span>
              <div class="textActions">
                <input :value="textStyle.color || previewTextStyle.color" type="color" class="colorInput" aria-label="文字颜色" :disabled="busy" @input="textStyle.color = ($event.target as HTMLInputElement).value" />
                <span class="fieldLabel">{{ textStyle.color || '未设置' }}</span>
              </div>
            </div>
            <div class="textActions">
              <el-button size="small" :disabled="busy" @click="resetTextStyle">重置样式</el-button>
              <el-button size="small" :icon="IconTrash" :disabled="busy" @click="removeTextBox(currentText)">删除文字</el-button>
            </div>
          </div>
        </template>

      </aside>
      <layerPanel
        :layers="layers"
        :activeLayer="activeLayer"
        :selectedLayerIds="selectedLayerIds"
        :shortcuts="layerShortcuts"
        :busy="busy"
        :previewVersion="layerPreviewVersion"
        :floatTarget="editorRoot"
        :regions="regions"
        :backgroundImage="linkedBackground"
        :stageCanvas="canvasElement"
        @rowSelect="handleLayerRowSelect"
        @selectIndices="handleSelectIndices"
        @add="handleAddLayer"
        @duplicate="handleDuplicateLayer"
        @remove="handleRemoveLayer"
        @reorder="handleReorderLayer"
        @toggleHidden="handleToggleLayerHidden"
        @toggleLock="handleToggleLayerLock"
        @renameLayer="handleRenameLayer"
        @beginAdjust="handleBeginLayerAdjust"
        @updateOpacity="handleUpdateLayerOpacity"
        @group="groupSelectedLayers"
        @ungroup="ungroupSelectedLayers"
        @ungroupGroup="ungroupSpecificGroup"
        @renameGroup="handleRenameGroup"
        @toggleGroupHidden="handleToggleGroupHidden"
        @mergeDown="handleMergeDown"
        @mergeSelected="mergeSelectedLayers"
        @mergeVisible="handleMergeVisible"
        @openShortcutSettings="handleOpenShortcutSettings"
        @fillPixels="handleFillLayerPixels"
        @erasePixels="handleEraseLayerPixels"
      />
      </div>
    </div>
    <template #footer>
      <div class="dialogFooter">
        <div v-if="props.downstreamResults?.length" class="downstreamStrip" role="listbox" aria-label="已生成的连线结果节点">
          <button
            v-for="item in props.downstreamResults"
            :key="item.nodeId"
            type="button"
            class="downstreamCard"
            :class="{ active: selectedDownstreamId === item.nodeId }"
            :title="item.label"
            @click="selectDownstreamResult(item)">
            <img v-if="downstreamThumbs[item.nodeId]" :src="downstreamThumbs[item.nodeId]" :alt="item.label" draggable="false" />
            <span class="downstreamLabel">{{ item.label }}</span>
          </button>
        </div>
        <span class="footerHint">{{ showResult && generatedResult ? `结果 ${generatedResult.width} × ${generatedResult.height}` : `布局 ${canvasWidth} × ${canvasHeight}` }}</span>
        <el-button v-if="generatedResult" :disabled="busy" @click="toggleResult">{{ showResult ? '返回底图' : '查看生成结果' }}</el-button>
        <el-button v-if="generating" :loading="stopping" :disabled="activeProgress?.stage === 'saving'" @click="stopWaiting()">停止等待</el-button>
        <el-button v-else type="primary" :icon="IconWand" :loading="generating" :disabled="!canGenerate" @click="generate">开始生图</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { computed, inject, nextTick, onScopeDispose, reactive, ref, shallowRef, watch } from "vue";
import { ElButton, ElDialog, ElDivider, ElInput, ElInputNumber, ElMessage, ElOption, ElOptionGroup, ElProgress, ElSegmented, ElSelect, ElSlider, ElSwitch } from "element-plus";
import { canvasWithContext, checkDimensions, drawLayer, editable, editBoard, editSchema, groupLayersInBoard, mergeLayerIndices, moveLayerTo, paint, revision, syncRegionLayers, ungroupLayersInBoard, viewSchema, type Board, type Layer } from "./canvasEditing";
import layerPanel from "./layerPanel.vue";
import { defaultLayerShortcuts, layerShortcutLabel, matchesLayerShortcut, normalizeLayerShortcuts, type FreeCanvasShortcuts } from "./layerShortcuts";
import { canvasImageBlob, useCanvasDraft } from "./canvasDraft";
import { nodeTools, z, getNodeModelIdentity, useNodeModelMemory, type NodeGenerationProgress, type NodeMediaModel, type NodeMediaProgressStage } from "@super-agent-tv/nodes-scaffold/runtime";
import { groupNodeModels, pickDefaultModel } from "@super-agent-tv/node-shared/groupNodeModels";
import modelLabel from "@super-agent-tv/node-shared/modelLabel";
import modelSelect from "@super-agent-tv/node-shared/modelSelect";
import taskAccountButton from "@super-agent-tv/node-shared/taskAccountButton";
import { mediaCanvasPrompt, modelsForCanvas, nearestCanvasRatio, runComfyCanvas, type ComfyCanvasModel, type MediaCanvasGeneration, type MediaCanvasProgress } from "./canvasGeneration";
import {
  IconBrush, IconEraser, IconMarquee, IconTypography, IconPhoto, IconUpload, IconArrowBackUp, IconArrowForwardUp,
  IconFocusCentered, IconTrash, IconFilePlus, IconWand, IconTextPlus, IconArrowsMove, IconHandMove, IconMaximize, IconMinimize,
} from "@tabler/icons-vue";

type DownstreamResult = { nodeId: string; label: string; path: string; mimeType: string };
const props = defineProps<{
  sourceUrl?: string;
  sourceKey?: string;
  references?: { key: string; label: string }[];
  downstreamResults?: DownstreamResult[];
  readReference: (key: string) => Promise<Blob>;
  readWorkspaceFile?: (path: string, mimeType?: string) => Promise<Blob>;
  title?: string;
  applyResult: (blob: Blob, action?: string) => Promise<string | { path: string; nodeId?: string }>;
  listMediaModels: (signal?: AbortSignal) => Promise<NodeMediaModel[]>;
  generateMediaImage: MediaCanvasGeneration;
  stopMedia: () => Promise<boolean>;
  hasDraft: boolean;
  parentBusy: boolean;
  pendingRecovery: boolean;
  mediaProgress?: MediaCanvasProgress;
}>();
const emit = defineEmits<{ progress: [value: NodeGenerationProgress | null] }>();
const visible = defineModel<boolean>("visible", { default: false });
const isFullscreen = ref(false);
const title = computed(() => props.title ?? "自由画布");

type Tool = "move" | "pan" | "brush" | "eraser" | "select" | "text";
const tools: { value: Tool; label: string; icon: typeof IconBrush }[] = [
  { value: "move", label: "移动图层", icon: IconArrowsMove },
  { value: "pan", label: "平移视口", icon: IconHandMove },
  { value: "brush", label: "画笔", icon: IconBrush },
  { value: "eraser", label: "橡皮擦", icon: IconEraser },
  { value: "select", label: "选框", icon: IconMarquee },
  { value: "text", label: "文字", icon: IconTypography },
];
const tool = ref<Tool>("select");
const toolLabel = computed(() => tools.find(item => item.value === tool.value)?.label ?? "编辑");
const canvasElement = ref<HTMLCanvasElement>();
const stage = ref<HTMLElement>();
const editorRoot = ref<HTMLElement>();
const fileInput = ref<HTMLInputElement>();
const generating = ref(false);
const sourceLoading = ref(false);
const busy = computed(() => generating.value || sourceLoading.value || draft.writing.value || props.parentBusy);
const brushSize = ref(24);
const softBrush = ref(true);
const color = ref("#ffffff");
const zoom = ref(1);
const viewOffset = ref({ x: 0, y: 0 });
const spacePressed = ref(false);
const handTool = computed(() => tool.value === "pan" || spacePressed.value);
const panning = ref(false);
const canvasWidth = ref(0);
const canvasHeight = ref(0);
type Rectangle = { x: number; y: number; width: number; height: number };
type Region = Rectangle & { id: string; prompt: string; character?: boolean; hidden?: boolean; locked?: boolean };
const baseImageKey = ref<string>();
const referenceThumbs = reactive<Record<string, string>>({});
const baseChoices = computed(() => {
  const list = (props.references ?? []).map(item => ({ key: item.key, label: item.label }));
  if (props.sourceUrl && props.sourceKey && !list.some(item => item.key === props.sourceKey)) {
    list.unshift({ key: props.sourceKey, label: "当前图片" });
  }
  return list;
});
const generatedResult = ref<{ url: string; width: number; height: number }>();
const showResult = ref(false);
const hasBaseImage = ref(false);
const regionFields = [
  { key: "x", label: "左" }, { key: "y", label: "上" }, { key: "width", label: "宽" }, { key: "height", label: "高" },
] as const;
const regions = ref<Region[]>([]);
const activeRegionId = ref("");
const selection = computed(() => regions.value.find(item => item.id === activeRegionId.value));
const statusText = ref("");
type LayerSnapshot = { kind: "pixels"; layer: Layer; pixels: ImageData; edited?: boolean };
type StructureLayerSnapshot = { fields: Omit<Layer, "canvas">; canvas: HTMLCanvasElement };
type StructureSnapshot = { kind: "structure"; layers: StructureLayerSnapshot[]; activeLayer: number; regions: Region[] };
type HistoryEntry = LayerSnapshot | StructureSnapshot;
const layers = ref<Layer[]>([]);
const activeLayer = ref(0);
const selectedLayerIds = ref<string[]>([]);
const layerPreviewVersion = ref(0);
const layerShortcuts = ref<FreeCanvasShortcuts>({ ...defaultLayerShortcuts });
const openSettingsPanel = inject<((id: string) => void) | undefined>("openSettingsPanel", undefined);
const history = ref<HistoryEntry[]>([]);
const redoStack = ref<HistoryEntry[]>([]);
const maxHistoryEntries = 30;
// 连线底图单独绘制，断开时保留笔迹、文字和选区，撤销也不会带回已断开的图片。
const linkedBackground = shallowRef<HTMLCanvasElement>();
const canUndo = computed(() => history.value.length > 0);
const canRedo = computed(() => redoStack.value.length > 0);

/** 文字框：框内文字用 DOM 渲染，导出时按同一套样式绘制到画布。 */
type TextBox = {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  autoWidth: boolean;
  style: TextStyle;
};
type TextAlignment = "left" | "center" | "right";
type TextStyle = {
  fontSize: number;
  fontFamily: string;
  letterSpacing: number;
  lineHeight: number;
  align: TextAlignment | "";
  color: string;
  bold: boolean;
};
const defaultTextStyle = (): TextStyle => ({
  fontSize: 0,
  fontFamily: "",
  letterSpacing: 0,
  lineHeight: 0,
  align: "",
  color: "",
  bold: false,
});
const previewTextStyle = { fontSize: 48, fontFamily: "system-ui", lineHeight: 1.4, align: "left", color: "#1d1b16" } as const;
const fontOptions = [
  { label: "系统字体", value: "system-ui" },
  { label: "黑体", value: "SimHei, Heiti SC, sans-serif" },
  { label: "宋体", value: "SimSun, Songti SC, serif" },
  { label: "楷体", value: "KaiTi, Kaiti SC, serif" },
  { label: "思源黑体", value: "Source Han Sans SC, Noto Sans SC, sans-serif" },
  { label: "Inter", value: "Inter, sans-serif" },
  { label: "Georgia", value: "Georgia, serif" },
];
const alignOptions = [
  { label: "未设置", value: "" },
  { label: "左", value: "left" },
  { label: "中", value: "center" },
  { label: "右", value: "right" },
];
const textBoxes = ref<TextBox[]>([]);
const activeTextBox = ref("");
const editingTextBox = ref("");
const textStyle = reactive<TextStyle>(defaultTextStyle());
const currentText = computed(() => textBoxes.value.find(item => item.id === activeTextBox.value));

const marquee = ref<Rectangle>();

const defaultRatios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];
const defaultSizes = ["1K", "2K", "3K", "4K"];
const outputRatio = ref("canvas");
const outputSize = ref("1K");
// ACT: ratioOptions / sizeOptions 依赖 selectedModel，而 selectedModel 声明在模型区（见下方）。
// watch 注册依赖时会同步求值 source，若在此处定义会命中 TDZ，故整体后移到 selectedModel 之后。

const downstreamThumbs = reactive<Record<string, string>>({});
const downstreamPaths = new Map<string, string>();
const selectedDownstreamId = ref("");
// ACT: 立即执行的 watch 会同步调用 loadDownstreamThumbs，disposed 必须在这些 watch 之前声明，
// 否则会命中 TDZ（Cannot access 'q' before initialization）。
let disposed = false;

async function loadDownstreamThumbs(list: DownstreamResult[] | undefined) {
  const activeIds = new Set((list ?? []).map(item => item.nodeId));
  for (const nodeId of Object.keys(downstreamThumbs)) {
    if (!activeIds.has(nodeId)) {
      URL.revokeObjectURL(downstreamThumbs[nodeId]!);
      delete downstreamThumbs[nodeId];
      downstreamPaths.delete(nodeId);
    }
  }
  if (!props.readWorkspaceFile || !list?.length) return;
  for (const item of list) {
    if (downstreamPaths.get(item.nodeId) === item.path && downstreamThumbs[item.nodeId]) continue;
    try {
      const blob = await props.readWorkspaceFile(item.path, item.mimeType);
      if (disposed) return;
      if (downstreamThumbs[item.nodeId]) URL.revokeObjectURL(downstreamThumbs[item.nodeId]!);
      downstreamThumbs[item.nodeId] = URL.createObjectURL(blob);
      downstreamPaths.set(item.nodeId, item.path);
    } catch { /* ignore transient read failures */ }
  }
}

watch(() => [visible.value, props.downstreamResults] as const, ([isOpen, list]) => {
  if (isOpen) void loadDownstreamThumbs(list);
}, { immediate: true, deep: true });

async function selectDownstreamResult(item: DownstreamResult, propagate = false) {
  selectedDownstreamId.value = item.nodeId;
  if (!props.readWorkspaceFile) return;
  try {
    const blob = await props.readWorkspaceFile(item.path, item.mimeType);
    if (disposed) return;
    const bitmap = await createImageBitmap(blob);
    try {
      const wasShowing = showResult.value;
      if (generatedResult.value) URL.revokeObjectURL(generatedResult.value.url);
      generatedResult.value = { url: URL.createObjectURL(blob), width: bitmap.width, height: bitmap.height };
      if (wasShowing) void nextTick(fitView);
      statusText.value = `已选中「${item.label}」，点击“${showResult.value ? "返回底图" : "查看生成结果"}”可切换显示`;
    } finally {
      bitmap.close();
    }
  } catch (error) {
    if (propagate) throw error;
    ElMessage.error(error instanceof Error ? error.message : "无法读取结果图片");
  }
}

type ResizeEdge = "nw" | "ne" | "sw" | "se" | "n" | "s" | "w" | "e";
const moveHoverCursor = ref("move");
const edgeCursorMap: Record<ResizeEdge, string> = {
  nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
  n: "ns-resize", s: "ns-resize", w: "ew-resize", e: "ew-resize",
};

function hitTestRegionEdge(local: { x: number; y: number }, rect: Rectangle, threshold: number): ResizeEdge | "inside" | null {
  const { x, y, width, height } = rect;
  if (local.x < x - threshold || local.x > x + width + threshold || local.y < y - threshold || local.y > y + height + threshold) {
    return null;
  }
  const nearLeft = Math.abs(local.x - x) <= threshold;
  const nearRight = Math.abs(local.x - (x + width)) <= threshold;
  const nearTop = Math.abs(local.y - y) <= threshold;
  const nearBottom = Math.abs(local.y - (y + height)) <= threshold;
  if (nearTop && nearLeft) return "nw";
  if (nearTop && nearRight) return "ne";
  if (nearBottom && nearLeft) return "sw";
  if (nearBottom && nearRight) return "se";
  if (nearTop) return "n";
  if (nearBottom) return "s";
  if (nearLeft) return "w";
  if (nearRight) return "e";
  if (local.x >= x && local.x <= x + width && local.y >= y && local.y <= y + height) return "inside";
  return null;
}

const canvasStyle = computed(() => ({
  width: `${canvasWidth.value * zoom.value}px`,
  height: `${canvasHeight.value * zoom.value}px`,
  // 画笔 / 橡皮擦隐藏原生光标，由 .brushCursor 圆环按笔刷大小实时显示。
  cursor: handTool.value || panning.value ? "inherit" : tool.value === "brush" || tool.value === "eraser" ? "none"
    : tool.value === "select" ? "crosshair" : tool.value === "text" ? "text" : tool.value === "move" ? moveHoverCursor.value : "default",
}));
const canvasShellStyle = computed(() => ({ width: `${canvasWidth.value * zoom.value}px`, height: `${canvasHeight.value * zoom.value}px` }));
function rectangleStyle(rect: Rectangle) {
  const scale = zoom.value;
  return { left: `${rect.x * scale}px`, top: `${rect.y * scale}px`, width: `${rect.width * scale}px`, height: `${rect.height * scale}px` };
}

/** 画笔 / 橡皮擦光标：圆环跟随指针，直径等于笔刷大小 × 缩放；进入画布才显示。 */
const brushCursorVisible = ref(false);
const brushCursorPosition = ref({ x: 0, y: 0 });
const brushCursorSize = computed(() => Math.max(4, Math.round(brushSize.value * zoom.value)));
const brushCursorStyle = computed(() => {
  const size = brushCursorSize.value;
  return {
    left: `${brushCursorPosition.value.x - size / 2}px`,
    top: `${brushCursorPosition.value.y - size / 2}px`,
    width: `${size}px`,
    height: `${size}px`,
  };
});
watch([tool, brushSize, zoom], () => { /* 光标尺寸由 computed 自动同步 */ });

/** 初次进入画布、切换画笔/橡皮擦时立即把圆环放在可见画布范围内，无需先移动一次鼠标。 */
function revealBrushCursor() {
  if (tool.value !== "brush" && tool.value !== "eraser") return;
  void nextTick(() => {
    const rect = canvasElement.value?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return;
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    const visibleWidth = Math.max(0, right - left);
    const visibleHeight = Math.max(0, bottom - top);
    if (!visibleWidth || !visibleHeight) return;
    brushCursorPosition.value = {
      x: (left - rect.left + visibleWidth / 2) * canvasWidth.value / rect.width,
      y: (top - rect.top + visibleHeight / 2) * canvasHeight.value / rect.height,
    };
    brushCursorVisible.value = true;
  });
}

let stroke: { x: number; y: number; points: { x: number; y: number }[] } | undefined;
const loadedSourceKey = ref<string>();
let pendingSourceKey: string | undefined;
let sourceRevision = 0;
type StageDrag = {
  pointerId: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
} & (
  | { type: "pan" }
  | { type: "layout"; item: Rectangle; width: number; height: number }
  | { type: "resize"; edge: ResizeEdge; item: Rectangle; origX: number; origY: number; origW: number; origH: number }
);
let stageDrag: StageDrag | undefined;
type CreateDrag = { x: number; y: number; currentX: number; currentY: number };
let createTextDrag: CreateDrag | undefined;
type LayerDrag = { pointerId: number; startX: number; startY: number; origX: number; origY: number; layer: Layer; moved: boolean };
let layerDrag: LayerDrag | undefined;
let adjustSnapshotActive = false;
let adjustSnapshotTimer: ReturnType<typeof setTimeout> | undefined;

const activeLayerOutline = computed(() => {
  if (tool.value !== "move" || activeLayer.value <= 0) return undefined;
  const layer = layers.value[activeLayer.value];
  if (!layer || layer.hidden) return undefined;
  return { x: layer.x ?? 0, y: layer.y ?? 0, width: layer.width ?? layer.canvas.width, height: layer.height ?? layer.canvas.height };
});

function scheduleFitAfterLayout() {
  void nextTick(() => {
    requestAnimationFrame(() => {
      fitView();
      requestAnimationFrame(() => fitView());
    });
  });
}

function toggleFullscreen(force?: boolean) {
  const next = typeof force === "boolean" ? force : !isFullscreen.value;
  if (next === isFullscreen.value) return;
  isFullscreen.value = next;
  scheduleFitAfterLayout();
}

function handleHeaderDoubleClick(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest("button, input, textarea, .baseImageIcons")) return;
  toggleFullscreen();
}

async function loadLayerShortcuts() {
  try {
    const response = await fetch("/api/settings/get", { headers: { "x-super-agent-tv-workspace": "1" } });
    if (!response.ok || disposed) return;
    const json = await response.json();
    if (disposed) return;
    layerShortcuts.value = normalizeLayerShortcuts(json?.data?.general?.freeCanvasShortcuts);
  } catch { /* 读取失败时沿用当前快捷键 */ }
}

function handleLayerShortcutsSettingsEvent(event: Event) {
  const general = (event as CustomEvent<{ general?: { freeCanvasShortcuts?: unknown } }>).detail?.general;
  if (general && typeof general === "object") layerShortcuts.value = normalizeLayerShortcuts(general.freeCanvasShortcuts);
  else void loadLayerShortcuts();
}

function handleWindowFocusShortcuts() {
  if (visible.value) void loadLayerShortcuts();
}

function handleOpenShortcutSettings() {
  if (openSettingsPanel) {
    openSettingsPanel("shortcuts");
    setTimeout(() => {
      document.getElementById("freeCanvasShortcutsSection")?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 450);
  } else {
    ElMessage.info(`请在「设置 → 通用设置 → 快捷键 → 自由画布图层快捷键」中修改快捷键（当前编组 ${layerShortcutLabel(layerShortcuts.value.group)}）`);
  }
}

function isLayerShortcutContextActive(event: KeyboardEvent) {
  if (!visible.value || event.isComposing) return false;
  const myDialog = document.querySelector<HTMLElement>(".freeCanvasDialog");
  if (event.target instanceof Element) {
    if (event.target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"], .keyInput')) return false;
    const dialog = event.target.closest('[role="dialog"]');
    if (dialog && myDialog && dialog !== myDialog && !dialog.contains(myDialog) && !dialog.closest(".freeCanvasDialog")) return false;
  }
  if (document.querySelector(".layerContextMenu, .layerThumbEditPopover")) return false;
  const myOverlay = myDialog?.closest<HTMLElement>(".el-overlay");
  const myZ = myOverlay ? Number(getComputedStyle(myOverlay).zIndex) || 0 : 0;
  for (const el of document.querySelectorAll<HTMLElement>(".el-overlay")) {
    if (el === myOverlay) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity || "1") < 0.1) continue;
    if (!el.querySelector('[role="dialog"]')) continue;
    if ((Number(cs.zIndex) || 0) >= myZ) return false;
  }
  return true;
}

function handleFullscreenEscapeKey(event: KeyboardEvent) {
  if (!isLayerShortcutContextActive(event) || event.key !== "Escape" || !isFullscreen.value) return;
  event.preventDefault();
  event.stopPropagation();
  toggleFullscreen(false);
}

// 优先在捕获阶段处理自由画布内部图层快捷键，避免外层画布先拦截 Ctrl+G 等组合键
function priorityLayerShortcutsKeyDown(event: KeyboardEvent) {
  if (!isLayerShortcutContextActive(event) || event.key === "Escape") return;
  if (busy.value || event.repeat) return;
  if (event.target instanceof Element && event.target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable]:not([contenteditable="false"]), .layerThumbEditPopover')) return;
  if (event.code === "Delete" || event.code === "Backspace" || event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    event.stopImmediatePropagation();
    handleRemoveLayer();
    return;
  }
  const bindings = layerShortcuts.value;
  if (matchesLayerShortcut(event, bindings.group)) {
    event.preventDefault(); event.stopImmediatePropagation(); groupSelectedLayers();
  } else if (matchesLayerShortcut(event, bindings.ungroup)) {
    event.preventDefault(); event.stopImmediatePropagation(); ungroupSelectedLayers();
  } else if (matchesLayerShortcut(event, bindings.mergeSelected)) {
    event.preventDefault(); event.stopImmediatePropagation(); mergeSelectedLayers();
  } else if (matchesLayerShortcut(event, bindings.mergeVisible)) {
    event.preventDefault(); event.stopImmediatePropagation(); handleMergeVisible();
  } else if (matchesLayerShortcut(event, bindings.mergeDown)) {
    event.preventDefault(); event.stopImmediatePropagation(); handleMergeDown();
  }
}

onScopeDispose(() => {
  disposed = true;
  catalogRequest?.abort();
  generationRequest?.abort();
  stroke = undefined;
  stageDrag = undefined;
  layerDrag = undefined;
  clearTimeout(adjustSnapshotTimer);
  window.removeEventListener("keydown", handleFullscreenEscapeKey, true);
  window.removeEventListener("keydown", priorityLayerShortcutsKeyDown, true);
  window.removeEventListener("superAgentTv:settings-changed", handleLayerShortcutsSettingsEvent);
  window.removeEventListener("focus", handleWindowFocusShortcuts);
  for (const url of Object.values(downstreamThumbs)) URL.revokeObjectURL(url);
  for (const url of Object.values(referenceThumbs)) URL.revokeObjectURL(url);
  clearResult();
});
window.addEventListener("keydown", handleFullscreenEscapeKey, true);
window.addEventListener("keydown", priorityLayerShortcutsKeyDown, { capture: true, passive: false });
window.addEventListener("superAgentTv:settings-changed", handleLayerShortcutsSettingsEvent);
window.addEventListener("focus", handleWindowFocusShortcuts);
void loadLayerShortcuts();

let pendingView: { zoom?: number; offset?: { x: number; y: number } } | undefined;
function editorOpened() {
  fitView();
  if (pendingView?.zoom !== undefined) zoom.value = pendingView.zoom;
  if (pendingView?.offset) viewOffset.value = pendingView.offset;
  pendingView = undefined;
}

watch(visible, value => {
  if (!value) {
    isFullscreen.value = false;
    layerDrag = undefined;
    pendingView = undefined;
    spacePressed.value = false;
    stageDrag = undefined;
    panning.value = false;
    stroke = undefined;
    createTextDrag = undefined;
    marquee.value = undefined;
    return;
  }
  void nextTick(() => {
    void draft.ensure().then(() => {
      syncNodeSource();
      renderComposite();
      if (!selectedLayerIds.value.length && layers.value[activeLayer.value]) selectedLayerIds.value = [layers.value[activeLayer.value]!.id];
      if (!pendingView) fitView();
    }).catch(error => ElMessage.error(String(error)));
    stage.value?.focus({ preventScroll: true });
    void loadModels();
    void loadLayerShortcuts();
    revealBrushCursor();
  });
});


function connectedSource(key: string) {
  return key === props.sourceKey || props.references?.some(item => item.key === key);
}

function syncNodeSource() {
  if (!draft.ready.value || draft.writing.value) return;
  const { sourceUrl, sourceKey } = props;
  if (pendingSourceKey && !connectedSource(pendingSourceKey)) {
    sourceRevision++;
    pendingSourceKey = undefined;
    sourceLoading.value = false;
  }
  if (baseImageKey.value && !connectedSource(baseImageKey.value)) {
    linkedBackground.value = undefined;
    baseImageKey.value = undefined;
    hasBaseImage.value = false;
    loadedSourceKey.value = undefined;
    statusText.value = "";
    renderComposite();
  }
  if (!sourceKey) loadedSourceKey.value = undefined;
  if (!visible.value || busy.value || !sourceKey || !sourceUrl || baseImageKey.value || loadedSourceKey.value === sourceKey) return;
  // 连线变化不重置已编辑的区域、文字和像素层。
  if (!props.hasDraft && !hasLayout.value && !hasDrawing.value && !hasBaseImage.value && layers.value.length === 1) void loadSource(sourceUrl, sourceKey);
}

function newBlankCanvas(width = 1280, height = 720) {
  resetCanvas(width, height);
  renderComposite();
  statusText.value = `空白画布 ${width} × ${height}`;
  revealBrushCursor();
}

function resetCanvas(width: number, height: number) {
  hasBaseImage.value = false;
  linkedBackground.value = undefined;
  canvasWidth.value = width;
  canvasHeight.value = height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  layers.value = [{ id: crypto.randomUUID(), name: "背景图层", locked: true, canvas }];
  activeLayer.value = 0;
  selectedLayerIds.value = [layers.value[0]!.id];
  history.value = [];
  redoStack.value = [];
  regions.value = [];
  activeRegionId.value = "";
  textBoxes.value = [];
  activeTextBox.value = "";
  editingTextBox.value = "";
  clearResult();
  baseImageKey.value = undefined;
  void nextTick(() => renderComposite());
}

async function loadSource(url: string, key: string | undefined, baseKey = key ?? null) {
  const revision = ++sourceRevision;
  pendingSourceKey = baseKey ?? undefined;
  sourceLoading.value = true;
  statusText.value = "正在读取图片…";
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      if (disposed || revision !== sourceRevision || (baseKey && !connectedSource(baseKey))) return;
      checkDimensions(bitmap.width, bitmap.height, baseKey ? 2 : 1);
      resetCanvas(bitmap.width, bitmap.height);
      if (!baseKey) layers.value[0].edited = true;
      if (baseKey) linkedBackground.value = canvasWithContext(bitmap.width, bitmap.height).canvas;
      const background = linkedBackground.value ?? layers.value[0]!.canvas;
      background.getContext("2d")!.drawImage(bitmap, 0, 0);
      loadedSourceKey.value = key;
      baseImageKey.value = baseKey ?? undefined;
      hasBaseImage.value = true;
      renderComposite();
      await nextTick();
      if (revision === sourceRevision) fitView();
      statusText.value = `${canvasWidth.value} × ${canvasHeight.value}`;
      revealBrushCursor();
    } finally {
      bitmap.close();
    }
  } catch (error) {
    if (!disposed && revision === sourceRevision) {
      statusText.value = "";
      ElMessage.error(error instanceof Error ? error.message : "图片读取失败");
    }
  } finally {
    if (revision === sourceRevision) {
      pendingSourceKey = undefined;
      sourceLoading.value = false;
    }
  }
}

function uploadImage(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  const url = URL.createObjectURL(file);
  void loadSource(url, props.sourceKey, null).finally(() => URL.revokeObjectURL(url));
}

function baseThumb(key: string) {
  return referenceThumbs[key] || (key === props.sourceKey ? props.sourceUrl : "") || "";
}

async function loadBaseThumbs() {
  const references = props.references ?? [];
  const keys = new Set(references.map(item => item.key));
  for (const key of Object.keys(referenceThumbs)) {
    if (!keys.has(key)) {
      URL.revokeObjectURL(referenceThumbs[key]);
      delete referenceThumbs[key];
    }
  }
  for (const item of references) {
    if (referenceThumbs[item.key]) continue;
    try {
      const url = URL.createObjectURL(await props.readReference(item.key));
      if (disposed || referenceThumbs[item.key] || !(props.references ?? []).some(reference => reference.key === item.key)) {
        URL.revokeObjectURL(url);
        continue;
      }
      referenceThumbs[item.key] = url;
    } catch { /* 预览读取失败时保留占位图标 */ }
  }
}

watch(() => [visible.value, props.references] as const, ([isOpen]) => {
  if (isOpen) void loadBaseThumbs();
}, { immediate: true, deep: true });

async function useBaseImage(item: { key: string; label: string }) {
  if (busy.value || (hasBaseImage.value && baseImageKey.value === item.key)) return;
  let url = item.key === props.sourceKey ? props.sourceUrl : undefined;
  let objectUrl: string | undefined;
  try {
    if (!url) {
      objectUrl = URL.createObjectURL(await props.readReference(item.key));
      url = objectUrl;
    }
    if (!disposed && connectedSource(item.key)) await loadSource(url, item.key);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "更换底图失败");
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

function activeCanvas() {
  return layers.value[activeLayer.value]?.canvas;
}

function renderComposite() {
  const target = canvasElement.value;
  if (!target) return;
  target.width = canvasWidth.value;
  target.height = canvasHeight.value;
  const context = target.getContext("2d");
  if (!context) return;
  drawComposite(context);
  layerPreviewVersion.value++;
}

function drawComposite(context: CanvasRenderingContext2D) {
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, context.canvas.width, context.canvas.height);
  if (linkedBackground.value) {
    const bgLayer = layers.value[0];
    if (!bgLayer || !bgLayer.hidden) {
      context.save();
      context.globalAlpha = bgLayer?.opacity ?? 1;
      context.drawImage(linkedBackground.value, 0, 0);
      context.restore();
    }
  }
  for (const layer of layers.value) drawLayer(context, layer);
}

function snapshotLayer(layer: Layer): LayerSnapshot {
  const { canvas, edited } = layer;
  return { kind: "pixels", layer, edited, pixels: canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height) };
}

function cloneLayerCanvas(source: HTMLCanvasElement) {
  const { canvas, context } = canvasWithContext(source.width, source.height);
  context.drawImage(source, 0, 0);
  return canvas;
}

function pushHistory() {
  const layer = layers.value[activeLayer.value]!;
  history.value.push(snapshotLayer(layer));
  draft.pixelsChanged(layer.canvas);
  layer.edited = true;
  if (history.value.length > maxHistoryEntries) history.value.shift();
  redoStack.value = [];
}

function snapshotStructure(): StructureSnapshot {
  return {
    kind: "structure",
    layers: layers.value.map(layer => {
      const { canvas, ...fields } = layer;
      return { fields: { ...fields }, canvas: cloneLayerCanvas(canvas) };
    }),
    activeLayer: activeLayer.value,
    regions: regions.value.map(item => ({ ...item })),
  };
}

function pushStructureHistory() {
  history.value.push(snapshotStructure());
  if (history.value.length > maxHistoryEntries) history.value.shift();
  redoStack.value = [];
}

function prunePixelHistory(removed: Set<Layer>) {
  history.value = history.value.filter(item => item.kind !== "pixels" || !removed.has(item.layer));
  redoStack.value = redoStack.value.filter(item => item.kind !== "pixels" || !removed.has(item.layer));
}

function restoreHistory(from: HistoryEntry[], to: HistoryEntry[]) {
  const snapshot = from.pop();
  if (!snapshot) return;
  if (snapshot.kind === "pixels") {
    if (!layers.value.includes(snapshot.layer)) {
      renderComposite();
      return;
    }
    to.push(snapshotLayer(snapshot.layer));
    snapshot.layer.canvas.getContext("2d")!.putImageData(snapshot.pixels, 0, 0);
    snapshot.layer.edited = snapshot.edited;
    draft.pixelsChanged(snapshot.layer.canvas);
  } else {
    to.push(snapshotStructure());
    layers.value = snapshot.layers.map(item => ({ ...item.fields, canvas: cloneLayerCanvas(item.canvas) }));
    regions.value = (snapshot.regions ?? []).map(item => ({ ...item }));
    activeLayer.value = Math.max(0, Math.min(snapshot.activeLayer, layers.value.length - 1));
    if (!regions.value.some(item => item.id === activeRegionId.value)) activeRegionId.value = "";
    for (const layer of layers.value) {
      if (layer.edited) draft.pixelsChanged(layer.canvas);
    }
    draft.changed();
  }
  renderComposite();
}

function undo() {
  restoreHistory(history.value, redoStack.value);
}

function redo() {
  restoreHistory(redoStack.value, history.value);
}

function point(event: PointerEvent) {
  const element = canvasElement.value!;
  const rect = element.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left) * canvasWidth.value / rect.width,
    y: (event.clientY - rect.top) * canvasHeight.value / rect.height,
  };
}

function normalizeRegion(rect: Rectangle, width = canvasWidth.value, height = canvasHeight.value): Rectangle {
  const x = Math.min(width - 1, Math.max(0, Math.round(rect.x)));
  const y = Math.min(height - 1, Math.max(0, Math.round(rect.y)));
  return {
    x, y,
    width: Math.max(1, Math.min(width - x, Math.round(rect.width))),
    height: Math.max(1, Math.min(height - y, Math.round(rect.height))),
  };
}

function rectangleBetween(start: { x: number; y: number }, end: { x: number; y: number }): Rectangle {
  const x = Math.max(0, Math.min(canvasWidth.value, end.x));
  const y = Math.max(0, Math.min(canvasHeight.value, end.y));
  return { x: Math.min(start.x, x), y: Math.min(start.y, y), width: Math.abs(x - start.x), height: Math.abs(y - start.y) };
}

function linkedLayerForRegion(regionId: string) {
  return layers.value.find(layer => layer.regionId === regionId);
}

function isRegionHidden(item: Region) {
  return !!(item.hidden || linkedLayerForRegion(item.id)?.hidden);
}

function isRegionLocked(item: Region) {
  return !!(item.locked || linkedLayerForRegion(item.id)?.locked);
}

function scrollRegionCardIntoView(regionId: string) {
  if (!regionId) return;
  void nextTick(() => {
    document.querySelector(`.freeCanvasDialog .regionCard[data-region-id="${regionId}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
}

function syncActiveRegionToActiveLayer(scroll = false) {
  const layer = layers.value[activeLayer.value];
  activeRegionId.value = layer?.regionId ?? "";
  if (scroll && activeRegionId.value) scrollRegionCardIntoView(activeRegionId.value);
}

function focusActiveRegionPrompt() {
  const regionId = activeRegionId.value;
  if (!regionId) return;
  void nextTick(() => {
    const card = document.querySelector(`.freeCanvasDialog .regionCard[data-region-id="${regionId}"]`);
    card?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    (card?.querySelector("textarea") as HTMLTextAreaElement | null)?.focus({ preventScroll: true });
  });
}

function createRegionLayer(rect: Rectangle, options?: { focusPrompt?: boolean }): Region | undefined {
  try { checkDimensions(canvasWidth.value, canvasHeight.value, layers.value.length + 1 + Number(!!linkedBackground.value)); }
  catch (error) { ElMessage.warning(error instanceof Error ? error.message : String(error)); return undefined; }
  pushStructureHistory();
  const region: Region = { ...normalizeRegion(rect), id: crypto.randomUUID(), prompt: "", hidden: false, locked: false };
  regions.value.push(region);
  const state = { width: canvasWidth.value, height: canvasHeight.value, layers: layers.value, regions: regions.value, activeLayer: activeLayer.value };
  syncRegionLayers(state);
  activeLayer.value = Math.max(0, layers.value.findIndex(layer => layer.regionId === region.id));
  selectedLayerIds.value = [layers.value[activeLayer.value]!.id];
  activeRegionId.value = region.id;
  renderComposite();
  if (options?.focusPrompt) focusActiveRegionPrompt();
  return region;
}

function activateRegion(id: string) {
  activeRegionId.value = id;
  const layerIndex = layers.value.findIndex(layer => layer.regionId === id);
  if (layerIndex >= 0) {
    activeLayer.value = layerIndex;
    selectedLayerIds.value = [layers.value[layerIndex]!.id];
  }
  if (tool.value !== "move" && tool.value !== "select") {
    tool.value = "select";
    revealBrushCursor();
  }
}

function removeRegion(id: string) {
  pushStructureHistory();
  regions.value = regions.value.filter(item => item.id !== id);
  const layerIndex = layers.value.findIndex(layer => layer.regionId === id);
  if (layerIndex > 0) layers.value.splice(layerIndex, 1);
  activeLayer.value = Math.max(0, Math.min(activeLayer.value, layers.value.length - 1));
  if (activeRegionId.value === id) activeRegionId.value = "";
  syncActiveRegionToActiveLayer();
}

function updateRegion(item: Region, key: keyof Rectangle, value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return;
  Object.assign(item, normalizeRegion({ ...item, [key]: value }));
}

/** 把指针事件换算成相对 canvasShell 的 CSS 像素坐标，供画笔圆环光标定位。 */
function shellPoint(event: PointerEvent) {
  const shell = canvasElement.value?.parentElement;
  const rect = (shell ?? canvasElement.value)!.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function stageKeyDown(event: KeyboardEvent) {
  if (event.code !== "Space" || event.altKey || event.ctrlKey || event.metaKey
    || (event.target instanceof Element && event.target.closest("button,input,textarea,select,[contenteditable=true]"))) return;
  event.preventDefault();
  event.stopPropagation();
  spacePressed.value = true;
}

function stageKeyUp(event: KeyboardEvent) {
  if (event.code !== "Space" || !spacePressed.value) return;
  event.preventDefault();
  event.stopPropagation();
  spacePressed.value = false;
}

function stageFocusOut(event: FocusEvent) {
  if (!(event.relatedTarget instanceof Node) || !stage.value?.contains(event.relatedTarget)) spacePressed.value = false;
}

function startStagePan(event: PointerEvent) {
  const viewport = stage.value;
  if (!viewport || !event.isPrimary || stageDrag || stroke || createTextDrag) return;
  if (event.button === 1 || (event.button === 0 && handTool.value)) {
    event.preventDefault();
    event.stopPropagation();
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    stageDrag = { type: "pan", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, ...viewOffset.value };
    panning.value = true;
    return;
  }
  if (!(event.target instanceof Element && event.target.closest("button,input,textarea,select,[contenteditable=true]"))) {
    viewport.focus({ preventScroll: true });
  }
}

function startLayoutMove(event: PointerEvent, item: Rectangle, bounds = item) {
  const viewport = stage.value;
  if (!viewport || busy.value || stageDrag || !event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : viewport;
  target.setPointerCapture(event.pointerId);
  stageDrag = {
    type: "layout", pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
    x: item.x, y: item.y, item, width: bounds.width, height: bounds.height,
  };
}

function startRegionMove(event: PointerEvent, item: Region) {
  if (tool.value !== "move") return;
  if (isRegionLocked(item)) { ElMessage.warning("选框图层已锁定，请先解锁后再移动"); return; }
  activeRegionId.value = item.id;
  startLayoutMove(event, item);
}

function startRegionResize(event: PointerEvent, item: Region, edge: ResizeEdge) {
  const viewport = stage.value;
  if (!viewport || busy.value || stageDrag || !event.isPrimary || event.button !== 0) return;
  if (isRegionLocked(item)) { ElMessage.warning("选框图层已锁定，请先解锁后再调整大小"); return; }
  activeRegionId.value = item.id;
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : viewport;
  target.setPointerCapture(event.pointerId);
  stageDrag = {
    type: "resize", edge, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
    x: item.x, y: item.y, item, origX: item.x, origY: item.y, origW: item.width, origH: item.height,
  };
}

function moveStageDrag(event: PointerEvent) {
  const drag = stageDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
  if (drag.type === "pan") {
    viewOffset.value = { x: drag.x + dx, y: drag.y + dy };
    return;
  }
  if (drag.type === "resize") {
    const minSize = 16;
    const dcx = Math.round(dx / zoom.value);
    const dcy = Math.round(dy / zoom.value);
    let left = drag.origX;
    let top = drag.origY;
    let right = drag.origX + drag.origW;
    let bottom = drag.origY + drag.origH;
    if (drag.edge.includes("w")) left = Math.max(0, Math.min(right - minSize, drag.origX + dcx));
    if (drag.edge.includes("e")) right = Math.min(canvasWidth.value, Math.max(left + minSize, drag.origX + drag.origW + dcx));
    if (drag.edge.includes("n")) top = Math.max(0, Math.min(bottom - minSize, drag.origY + dcy));
    if (drag.edge.includes("s")) bottom = Math.min(canvasHeight.value, Math.max(top + minSize, drag.origY + drag.origH + dcy));
    drag.item.x = left;
    drag.item.y = top;
    drag.item.width = right - left;
    drag.item.height = bottom - top;
    return;
  }
  if (dx !== 0 || dy !== 0) {
    drag.item.x = Math.max(0, Math.min(canvasWidth.value - drag.width, Math.round(drag.x + dx / zoom.value)));
    drag.item.y = Math.max(0, Math.min(canvasHeight.value - drag.height, Math.round(drag.y + dy / zoom.value)));
  } else {
    drag.item.x = drag.x;
    drag.item.y = drag.y;
  }
}

function finishStageDrag(event: PointerEvent) {
  if (stageDrag?.pointerId !== event.pointerId) return;
  moveStageDrag(event);
  stageDrag = undefined;
  panning.value = false;
}

function cancelStageDrag(event: PointerEvent) {
  const drag = stageDrag;
  if (!drag || event.pointerId !== drag.pointerId) return;
  stageDrag = undefined;
  panning.value = false;
  if (drag.type === "pan") viewOffset.value = { x: drag.x, y: drag.y };
  else if (drag.type === "resize") Object.assign(drag.item, { x: drag.origX, y: drag.origY, width: drag.origW, height: drag.origH });
  else Object.assign(drag.item, { x: drag.x, y: drag.y });
}

function selectTool(value: Tool) {
  if (showResult.value && value !== "pan") toggleResult();
  tool.value = value;
  if (value !== "text") editingTextBox.value = "";
  const focused = document.activeElement;
  const inTextInput = focused instanceof Element && !!focused.closest('input, textarea, select, [contenteditable="true"]');
  if (!inTextInput) stage.value?.focus({ preventScroll: true });
  revealBrushCursor();
}

function startStroke(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || busy.value || !activeCanvas()) return;
  const local = point(event);
  if (tool.value === "move") {
    const threshold = Math.max(8, 12 / Math.max(0.25, zoom.value));
    for (let i = regions.value.length - 1; i >= 0; i--) {
      const region = regions.value[i]!;
      if (isRegionHidden(region)) continue;
      const hit = hitTestRegionEdge(local, region, threshold);
      if (hit && hit !== "inside") {
        startRegionResize(event, region, hit);
        return;
      }
      if (hit === "inside") {
        startRegionMove(event, region);
        return;
      }
    }
    const layer = layers.value[activeLayer.value];
    if (!layer) return;
    if (layer.locked || layer.hidden) {
      ElMessage.warning(layer.locked ? "当前图层已固定，请先取消固定再移动" : "当前图层已隐藏，无法移动");
      return;
    }
    pushStructureHistory();
    layerDrag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origX: layer.x ?? 0, origY: layer.y ?? 0, layer, moved: false };
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    return;
  }
  if (tool.value === "pan") return;
  if (tool.value === "brush" || tool.value === "eraser") {
    brushCursorPosition.value = shellPoint(event);
    brushCursorVisible.value = true;
  }
  if (tool.value === "select") {
    stroke = { x: local.x, y: local.y, points: [] };
    marquee.value = { x: local.x, y: local.y, width: 0, height: 0 };
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    return;
  }
  if (tool.value === "text") {
    // 文字工具：拖动创建文字框，点击创建点文字（自动宽度）。
    createTextDrag = { x: local.x, y: local.y, currentX: local.x, currentY: local.y };
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    marquee.value = { x: local.x, y: local.y, width: 0, height: 0 };
    return;
  }
  if (!checkPaintLayer()) return;
  pushHistory();
  stroke = { x: local.x, y: local.y, points: [local] };
  (event.target as HTMLElement).setPointerCapture(event.pointerId);
  drawSegment(local, local);
}

function moveStroke(event: PointerEvent) {
  if (!event.isPrimary) return;
  if (tool.value === "brush" || tool.value === "eraser") {
    brushCursorPosition.value = shellPoint(event);
    brushCursorVisible.value = true;
  }
  if (layerDrag && event.pointerId === layerDrag.pointerId) {
    const nextX = Math.max(-8192, Math.min(8192, Math.round(layerDrag.origX + (event.clientX - layerDrag.startX) / zoom.value)));
    const nextY = Math.max(-8192, Math.min(8192, Math.round(layerDrag.origY + (event.clientY - layerDrag.startY) / zoom.value)));
    layerDrag.layer.x = nextX;
    layerDrag.layer.y = nextY;
    layerDrag.layer.edited = true;
    layerDrag.moved = true;
    renderComposite();
    return;
  }
  if (tool.value === "move" && !stageDrag && activeCanvas()) {
    const local = point(event);
    const threshold = Math.max(8, 12 / Math.max(0.25, zoom.value));
    let nextCursor = "default";
    for (let i = regions.value.length - 1; i >= 0; i--) {
      const region = regions.value[i]!;
      if (isRegionHidden(region)) continue;
      const hit = hitTestRegionEdge(local, region, threshold);
      if (hit && hit !== "inside" && !isRegionLocked(region)) { nextCursor = edgeCursorMap[hit]; break; }
      if (hit === "inside") { nextCursor = "move"; break; }
    }
    moveHoverCursor.value = nextCursor;
  }
  if (createTextDrag) {
    const local = point(event);
    createTextDrag.currentX = local.x;
    createTextDrag.currentY = local.y;
    marquee.value = {
      x: Math.min(createTextDrag.x, local.x),
      y: Math.min(createTextDrag.y, local.y),
      width: Math.abs(local.x - createTextDrag.x),
      height: Math.abs(local.y - createTextDrag.y),
    };
    return;
  }
  if (!stroke) return;
  const local = point(event);
  if (tool.value === "select") {
    marquee.value = rectangleBetween(stroke, local);
    return;
  }
  const previous = stroke.points.at(-1) ?? local;
  stroke.points.push(local);
  drawSegment(previous, local);
}

function endStroke(event: PointerEvent) {
  if (!event.isPrimary) return;
  if (layerDrag) {
    if (layerDrag.moved) draft.pixelsChanged(layerDrag.layer.canvas);
    layerDrag = undefined;
    return;
  }
  if (createTextDrag) {
    const drag = createTextDrag;
    createTextDrag = undefined;
    marquee.value = undefined;
    const width = Math.abs(drag.currentX - drag.x);
    const height = Math.abs(drag.currentY - drag.y);
    if (width > 12 && height > 12) {
      createTextBox({ x: Math.min(drag.x, drag.currentX), y: Math.min(drag.y, drag.currentY), width, height, autoWidth: false });
    } else {
      createTextBox({ x: drag.x, y: drag.y, autoWidth: true });
    }
    return;
  }
  if (!stroke) return;
  if (tool.value === "select") {
    const rectangle = rectangleBetween(stroke, point(event));
    marquee.value = undefined;
    if (rectangle.width >= 3 && rectangle.height >= 3) {
      const createdRegion = createRegionLayer(rectangle);
      if (createdRegion) statusText.value = `已新建选框图层（共 ${regions.value.length} 个选框图层）`;
    }
  }
  if (stroke.points.length && activeCanvas()) draft.pixelsChanged(activeCanvas()!);
  stroke = undefined;
}

function cancelStroke() {
  if (layerDrag) {
    layerDrag.layer.x = layerDrag.origX;
    layerDrag.layer.y = layerDrag.origY;
    layerDrag = undefined;
  }
  stroke = undefined;
  createTextDrag = undefined;
  marquee.value = undefined;
  renderComposite();
}

function handleCanvasDoubleClick(event: MouseEvent) {
  if (tool.value !== "text") return;
  const rect = canvasElement.value!.getBoundingClientRect();
  createTextBox({ x: (event.clientX - rect.left) * canvasWidth.value / rect.width, y: (event.clientY - rect.top) * canvasHeight.value / rect.height, autoWidth: true });
}

function drawSegment(from: { x: number; y: number }, to: { x: number; y: number }) {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  if (!canvas || !context) return;
  paint(context, [from, to], tool.value === "eraser", activeLayer.value === 0 && !!linkedBackground.value,
    { color: color.value, brushSize: brushSize.value, softBrush: softBrush.value });
  renderComposite();
}

/* ---------------- 文字框 ---------------- */
function getPreviewTextStyle(style: TextStyle) {
  return {
    ...style,
    fontSize: style.fontSize || previewTextStyle.fontSize,
    fontFamily: style.fontFamily || previewTextStyle.fontFamily,
    lineHeight: style.lineHeight || previewTextStyle.lineHeight,
    align: style.align || previewTextStyle.align,
    color: style.color || previewTextStyle.color,
  };
}

function updateTextNumber(field: "fontSize" | "lineHeight" | "letterSpacing", value: number | undefined) {
  if (value === undefined || !Number.isFinite(value) || value === 0) textStyle[field] = 0;
  else textStyle[field] = field === "fontSize" ? Math.max(6, value) : field === "lineHeight" ? Math.max(0.6, value) : value;
}

function resetTextStyle() {
  Object.assign(textStyle, defaultTextStyle());
}

function createTextBox(options?: { x?: number; y?: number; width?: number; height?: number; autoWidth?: boolean }) {
  if (busy.value) return;
  if (showResult.value) toggleResult();
  const box: TextBox = {
    id: crypto.randomUUID(),
    text: "",
    x: options?.x ?? canvasWidth.value / 2,
    y: options?.y ?? canvasHeight.value / 2,
    width: options?.width ?? 0,
    height: options?.height ?? previewTextStyle.fontSize * previewTextStyle.lineHeight,
    autoWidth: options?.autoWidth ?? true,
    style: defaultTextStyle(),
  };
  textBoxes.value.push(box);
  activeTextBox.value = box.id;
  void nextTick(() => startEditTextBox(box));
}

function textBoxStyle(item: TextBox) {
  return {
    left: `${item.x * zoom.value}px`,
    top: `${item.y * zoom.value}px`,
    ...(item.autoWidth ? { minWidth: `${Math.max(24, getPreviewTextStyle(item.style).fontSize) * zoom.value}px` } : {
      width: `${item.width * zoom.value}px`,
      height: `${item.height * zoom.value}px`,
    }),
    ...textBoxTextStyle(item),
  };
}

function textBoxTextStyle(item: TextBox) {
  const style = getPreviewTextStyle(item.style);
  return {
    fontSize: `${style.fontSize * zoom.value}px`,
    lineHeight: String(style.lineHeight),
    letterSpacing: `${style.letterSpacing * zoom.value}px`,
    textAlign: style.align,
    color: style.color,
    fontFamily: style.fontFamily,
    fontWeight: style.bold ? 700 : 400,
  };
}

function startEditTextBox(item: TextBox) {
  if (busy.value) return;
  tool.value = "text";
  activeTextBox.value = item.id;
  editingTextBox.value = item.id;
  Object.assign(textStyle, item.style);
  void nextTick(() => {
    const editor = stage.value?.querySelector<HTMLElement>(".textBoxEditor");
    if (!editor) return;
    editor.textContent = item.text;
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selectionApi = window.getSelection();
    selectionApi?.removeAllRanges();
    selectionApi?.addRange(range);
  });
}

function onTextBoxInput(event: Event, item: TextBox) {
  const editor = event.currentTarget as HTMLElement;
  const style = getPreviewTextStyle(item.style);
  item.text = editor.innerText.replace(/\n$/, "");
  if (item.autoWidth) item.width = Math.max(24, editor.offsetWidth / zoom.value);
  item.height = Math.max(style.fontSize * style.lineHeight, editor.offsetHeight / zoom.value);
}

function finishEditTextBox(item: TextBox) {
  if (editingTextBox.value !== item.id) return;
  editingTextBox.value = "";
  if (!item.text.trim()) {
    textBoxes.value = textBoxes.value.filter(box => box.id !== item.id);
    activeTextBox.value = "";
  }
}

function removeTextBox(item: TextBox | undefined) {
  if (!item) return;
  textBoxes.value = textBoxes.value.filter(box => box.id !== item.id);
  if (activeTextBox.value === item.id) activeTextBox.value = "";
  if (editingTextBox.value === item.id) editingTextBox.value = "";
}

function beginTextBoxDrag(event: PointerEvent, item: TextBox) {
  if (!event.isPrimary || event.button !== 0 || editingTextBox.value === item.id || busy.value) return;
  activeTextBox.value = item.id;
  Object.assign(textStyle, item.style);
  startLayoutMove(event, item, measureTextBox(item));
}

// 选中文字的样式改动实时同步回文字框。
watch(textStyle, value => {
  const item = currentText.value;
  if (!item) return;
  Object.assign(item.style, value);
}, { deep: true });

function checkPaintLayer() {
  const layer = layers.value[activeLayer.value];
  if (editable(layer)) return true;
  if (activeLayer.value === 0 && layer?.locked) ElMessage.warning("背景图层已锁定，不可直接编辑，请先点击图层面板中的锁定图标解锁");
  else if (layer?.locked) ElMessage.warning("图层已锁定，请先解锁后再编辑");
  else ElMessage.warning("请先选择可见且未锁定的图层，或新建图层");
  return false;
}

function checkTargetPaintLayer(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= layers.value.length) return false;
  activeLayer.value = index;
  return checkPaintLayer();
}

function targetLayerBounds(index: number, canvas: HTMLCanvasElement): Rectangle {
  const layer = layers.value[index];
  const linkedRegion = layer?.regionId ? regions.value.find(region => region.id === layer.regionId) : undefined;
  if (linkedRegion) return { x: linkedRegion.x, y: linkedRegion.y, width: linkedRegion.width, height: linkedRegion.height };
  if (!layer?.regionId && index === activeLayer.value && selection.value) return { x: selection.value.x, y: selection.value.y, width: selection.value.width, height: selection.value.height };
  return { x: 0, y: 0, width: canvas.width, height: canvas.height };
}

function handleFillLayerPixels(index: number, hexColor: string) {
  if (!checkTargetPaintLayer(index)) return;
  const layer = layers.value[index];
  const canvas = layer?.canvas;
  const context = canvas?.getContext("2d");
  if (!layer || !canvas || !context) return;
  const fillHex = /^#[\da-f]{6}$/i.test(hexColor) ? hexColor : "#ff0000";
  pushHistory();
  const box = targetLayerBounds(index, canvas);
  context.save();
  context.globalAlpha = 1;
  context.globalCompositeOperation = "source-over";
  context.fillStyle = fillHex;
  context.fillRect(box.x, box.y, box.width, box.height);
  context.restore();
  draft.pixelsChanged(layer.canvas);
  renderComposite();
  statusText.value = `已用 ${fillHex} 填充选区`;
  ElMessage({ type: "success", message: "已填充当前选区", duration: 1200 });
}

function handleEraseLayerPixels(index: number) {
  if (!checkTargetPaintLayer(index)) return;
  const layer = layers.value[index];
  const canvas = layer?.canvas;
  const context = canvas?.getContext("2d");
  if (!layer || !canvas || !context) return;
  pushHistory();
  const { x, y, width, height } = targetLayerBounds(index, canvas);
  context.save();
  if (index === 0 && linkedBackground.value) {
    context.fillStyle = "#ffffff";
    context.fillRect(x, y, width, height);
  } else {
    context.clearRect(x, y, width, height);
  }
  context.restore();
  draft.pixelsChanged(layer.canvas);
  renderComposite();
  statusText.value = "已擦除当前选区像素";
  ElMessage({ type: "success", message: "已擦除当前选区", duration: 1200 });
}

const comfyModels = ref<ComfyCanvasModel[]>([]);
const mediaModels = shallowRef<NodeMediaModel[]>([]);
const modelsLoading = ref(false);
const modelError = ref("");
const preferredModelKey = ref("");
const modelMemory = useNodeModelMemory("image");
const globalPrompt = ref("");
const mjStyle = ref(false);
const usingMedia = ref(false);
const localProgress = ref<NodeGenerationProgress>();
const activeProgress = computed(() => usingMedia.value ? props.mediaProgress ?? localProgress.value : localProgress.value);
let catalogRequest: AbortController | undefined;
let generationRequest: AbortController | undefined;
const hasTextBoxes = computed(() => textBoxes.value.some(item => item.text.trim()));
const visibleRegions = computed(() => regions.value.filter(item => !isRegionHidden(item)));
const hasLayout = computed(() => !!(visibleRegions.value.length || hasTextBoxes.value));
const hasDrawing = computed(() => layers.value.some(layer => layer.edited && !layer.hidden && layer.opacity !== 0));
const hasImageInput = computed(() => hasBaseImage.value || hasDrawing.value);
const baseReference = computed(() => props.references?.find(item => item.key === baseImageKey.value)?.label);
const mentionedLabels = computed(() => new Set([globalPrompt.value, ...visibleRegions.value.map(item => item.prompt)].join("\n").match(/图片[1-9]\d*/g)));
const requestedReferences = computed(() => (props.references ?? []).filter(item => item.label !== baseReference.value
  && mentionedLabels.value.has(item.label)));
const availableModels = computed(() => modelsForCanvas(comfyModels.value, mediaModels.value, {
  hasImage: hasImageInput.value,
  hasLayout: hasLayout.value,
  referenceCount: requestedReferences.value.length,
}));
const modelGroups = computed(() => groupNodeModels(availableModels.value));
const selectedModel = computed(() => {
  const items = availableModels.value;
  const preferred = items.find(item => item.key === preferredModelKey.value);
  if (preferred) return preferred;
  // 兜底默认模型要和图文/视频/音频节点一致：用户在「设置 → 模型选择」里置顶过时，
  // 置顶优先于「上次手动选择」，不能直接取服务端列表的第一项。
  const remembered = items.find(item => item.key === modelMemory.get());
  return pickDefaultModel(items, remembered) ?? items[0];
});
function selectModel(value: string) {
  preferredModelKey.value = value;
  if (value) modelMemory.set(value);
}
const comfyVariant = computed(() => selectedModel.value?.kind === "comfy" ? selectedModel.value.variant : undefined);
const nativeMossLayout = computed(() => comfyVariant.value?.layoutProfile === "mossLayout");
const comfyTextToImage = computed(() => selectedModel.value?.providerId === "comfyui" && !hasImageInput.value && !hasLayout.value && !requestedReferences.value.length);
const mjStyleAvailable = computed(() => comfyTextToImage.value && selectedModel.value?.supportsMjStyle === true);
const mjStyleEnabled = computed({
  get: () => mjStyleAvailable.value && mjStyle.value,
  set: (value: boolean) => { if (mjStyleAvailable.value) mjStyle.value = value; },
});
// ACT: 比例/分辨率选项必须定义在 selectedModel 之后，否则 watch 同步求值 source 时命中 TDZ
// （Cannot access 'X' before initialization）。
const ratioOptions = computed(() => {
  if (selectedModel.value?.imageRatios?.length) {
    return selectedModel.value.imageRatios;
  }
  return defaultRatios;
});
const sizeOptions = computed(() => {
  if (selectedModel.value?.imageSizes?.length) {
    return selectedModel.value.imageSizes;
  }
  return defaultSizes;
});
const noModelText = computed(() => modelError.value || "当前素材和布局没有匹配的生图模型。");
watch(sizeOptions, options => {
  if (selectedModel.value && !options.includes(outputSize.value)) outputSize.value = options[0] ?? "1K";
});
watch(ratioOptions, options => {
  if (selectedModel.value && outputRatio.value !== "canvas" && !options.includes(outputRatio.value)) outputRatio.value = "canvas";
});
const modelHint = computed(() => {
  if (modelsLoading.value && !selectedModel.value) return "";
  if (!selectedModel.value) return "当前素材和布局没有匹配的生图模型。";
  if (comfyVariant.value?.regionStrategy === "boxes") return "按选区和文字框坐标生成一张完整图片。";
  if (hasLayout.value) return "合并全局提示词、选区坐标与参考素材，生成一张完整图片。";
  if (hasImageInput.value || requestedReferences.value.length) return "使用当前底图或参考素材生成一张完整图片。";
  return "按全局提示词生成一张完整图片。";
});
const generationProblem = computed(() => {
  if (props.sourceKey && !baseImageKey.value && loadedSourceKey.value !== props.sourceKey) return "底图尚未就绪，请检查图片或重新选择底图。";
  if (baseImageKey.value && !connectedSource(baseImageKey.value)) return "底图已断开，请重新核对构图。";
  const blank = visibleRegions.value.findIndex(item => !item.prompt.trim());
  if (blank !== -1) {
    const originalIndex = regions.value.indexOf(visibleRegions.value[blank]!);
    return `请填写选区 ${originalIndex + 1} 的提示词。`;
  }
  const missing = [...mentionedLabels.value].find(label => !props.references?.some(item => item.label === label));
  return missing ? `请连接${missing}对应的参考图。` : "";
});
const canGenerate = computed(() => !busy.value && !!selectedModel.value && !!canvasWidth.value && !generationProblem.value
  && (!!globalPrompt.value.trim() || hasLayout.value));

async function listComfyModels(signal: AbortSignal): Promise<ComfyCanvasModel[]> {
  const response = await fetch("/api/comfy/status?catalog=region", { headers: { "x-super-agent-tv-workspace": "1" }, signal });
  const result = await response.json();
  if (!response.ok || result?.code !== 200 || !Array.isArray(result.data?.regionModels)) throw new Error(result?.message || "无法读取 ComfyUI 模型");
  return result.data.regionModels;
}

async function loadModels() {
  if (modelsLoading.value) return;
  const controller = new AbortController();
  catalogRequest = controller;
  modelsLoading.value = true;
  modelError.value = "";
  try {
    const [comfy, media] = await Promise.allSettled([listComfyModels(controller.signal), props.listMediaModels(controller.signal)]);
    if (disposed) return;
    comfyModels.value = comfy.status === "fulfilled" ? comfy.value : [];
    mediaModels.value = media.status === "fulfilled" ? media.value : [];
    if (comfy.status === "rejected" || media.status === "rejected") {
      modelError.value = comfy.status === "rejected" && media.status === "rejected" ? "生图模型加载失败，请刷新重试。"
        : comfy.status === "rejected" ? "本地 ComfyUI 模型加载失败。" : "其他生图模型加载失败。";
    }
  } finally {
    catalogRequest = undefined;
    modelsLoading.value = false;
  }
}

function composeSource(width: number, height: number) {
  const { canvas, context } = canvasWithContext(width, height);
  drawComposite(context);
  return canvas;
}

function annotateSource(source: HTMLCanvasElement, boxes: readonly Rectangle[]) {
  const { canvas, context } = canvasWithContext(source.width, source.height);
  context.drawImage(source, 0, 0);
  const size = Math.max(14, Math.round(Math.min(canvas.width, canvas.height) / 42));
  context.lineWidth = Math.max(2, Math.round(size / 8));
  context.font = `bold ${size}px sans-serif`;
  context.textBaseline = "top";
  for (const [index, box] of boxes.entries()) {
    const label = String(index + 1);
    const tagWidth = Math.ceil(context.measureText(label).width) + 12;
    context.strokeStyle = "#e95818";
    context.strokeRect(box.x, box.y, box.width, box.height);
    context.fillStyle = "#e95818";
    context.fillRect(box.x, box.y, tagWidth, size + 6);
    context.fillStyle = "#fff";
    context.fillText(label, box.x + 6, box.y + 3);
  }
  return canvas;
}

function clearResult() {
  if (generatedResult.value) URL.revokeObjectURL(generatedResult.value.url);
  generatedResult.value = undefined;
  showResult.value = false;
}

function toggleResult() {
  showResult.value = !showResult.value && !!generatedResult.value;
  void nextTick(fitView);
}

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取参考图"));
    reader.readAsDataURL(file);
  });
}

function measureTextBox(item: TextBox): Rectangle {
  const style = getPreviewTextStyle(item.style);
  const context = (canvasElement.value ?? layers.value[0]?.canvas)?.getContext("2d");
  const lines = item.text.trim().split("\n");
  if (context) context.font = `${style.bold ? 700 : 400} ${style.fontSize}px ${style.fontFamily}`;
  const width = item.autoWidth
    ? Math.max(...lines.map(line => (context?.measureText(line).width ?? line.length * style.fontSize) + style.letterSpacing * Math.max(0, line.length - 1)), 1)
    : item.width;
  return { x: item.x, y: item.y, width, height: Math.max(item.height, lines.length * style.fontSize * style.lineHeight) };
}

function layoutTextBoxes() {
  return textBoxes.value.flatMap(item => {
    const text = item.text.trim();
    if (!text) return [];
    const { style } = item;
    // 只有用户显式设置过的样式才提交给模型（默认值0、空字符串等不提交）
    const styling = [
      style.fontFamily && (fontOptions.find(option => option.value === style.fontFamily)?.label || style.fontFamily),
      style.fontSize > 0 && `字号 ${style.fontSize}px`,
      style.lineHeight > 0 && `行距 ${style.lineHeight}`,
      style.letterSpacing !== 0 && `字距 ${style.letterSpacing}px`,
      style.bold && "粗体",
      style.align && ({ left: "左对齐", center: "居中", right: "右对齐" }[style.align]),
      style.color && `文字颜色 ${style.color}`,
    ].filter(Boolean).join("，");
    // 如果没有任何样式被用户设置，就不提交样式信息
    const prompt = styling ? styling : "";
    return [{ ...normalizeRegion(measureTextBox(item)), kind: "text", text, prompt, ...(style.color ? { palette: [style.color] } : {}) }];
  });
}

const lastRun = ref<{ id: string; status: string; path?: string; nodeId?: string; error?: string }>();
const stopping = ref(false);
async function stopWaiting(propagate = false) {
  const controller = generationRequest;
  if (!controller || stopping.value) return;
  stopping.value = true;
  try {
    if (usingMedia.value) await props.stopMedia();
    if (generationRequest === controller) controller.abort();
  } catch (error) {
    if (propagate) throw error;
    ElMessage.error(error instanceof Error ? error.message : "停止等待失败");
  } finally {
    stopping.value = false;
  }
}

async function generate() {
  const selected = selectedModel.value;
  if (!selected || !canGenerate.value) return;
  lastRun.value = { id: crypto.randomUUID(), status: "running" };
  const boxes = visibleRegions.value.map(({ x, y, width, height, prompt, character }) => ({ x, y, width, height, prompt: prompt.trim(), character }));
  const width = canvasWidth.value;
  const height = canvasHeight.value;
  const prompt = globalPrompt.value.trim();
  const layout = [...boxes, ...layoutTextBoxes()];
  const baseLabel = baseReference.value;
  const requested = requestedReferences.value;
  const identity = getNodeModelIdentity(selected);
  const controller = new AbortController();
  generationRequest = controller;
  const startedAt = Date.now();
  const setProgress = (progress: { stage: NodeMediaProgressStage; percent?: number; exact?: boolean; message?: string }) => {
    const labels: Record<NodeMediaProgressStage, string> = {
      preparing: "正在准备画布素材…", submitting: "正在提交任务…", queued: "正在排队…", generating: "正在生成图片…",
      downloading: "正在读取图片结果…", saving: "正在保存节点输出…",
    };
    const current = {
      stage: progress.stage,
      text: progress.message || labels[progress.stage],
      percent: Math.max(localProgress.value?.percent ?? 0, Math.min(100, progress.percent ?? 0)),
      indeterminate: progress.percent === undefined || progress.exact === false,
      elapsedSec: Math.floor((Date.now() - startedAt) / 1000),
    };
    localProgress.value = current;
    emit("progress", current);
  };
  generating.value = true;
  usingMedia.value = selected.kind === "media";
  setProgress({ stage: "preparing" });
  try {
    let image: Blob;
    let path: string | undefined;
    let createdNodeId: string | undefined;
    const chosenRatio = outputRatio.value !== "canvas" ? outputRatio.value : undefined;
    const chosenSize = outputSize.value || undefined;
    if (selected.kind === "comfy") {
      const { variant } = selected;
      const base = variant.requiresImage ? composeSource(width, height) : undefined;
      const input = base && boxes.length && variant.regionStrategy === "instructions" ? annotateSource(base, boxes) : base;
      const references = await Promise.all(requested.map(async item => ({ label: item.label, image: await readDataUrl(await props.readReference(item.key)) })));
      image = await runComfyCanvas({
        ...identity, prompt, image: input?.toDataURL("image/png"), hasBaseImage: hasImageInput.value,
        baseReference: baseLabel, references,
        regions: layout, imageWidth: width, imageHeight: height, mjStyle: mjStyleEnabled.value,
        ratio: chosenRatio, size: chosenSize,
      }, controller.signal, setProgress);
    } else {
      // 未改动的连线底图与普通图片节点一样直接引用原文件，避免重新编码和重复上传。
      const original = baseLabel && !hasDrawing.value && !layout.length && !props.hasDraft ? baseImageKey.value : undefined;
      const referenceKeys = requested.map(item => item.key);
      if (original) referenceKeys.unshift(original);
      const base = selected.composeImage && !original ? composeSource(width, height) : undefined;
      const input = base && layout.length ? annotateSource(base, layout) : base;
      const browserProvider = selected.providerId === "doubao" || selected.providerId === "muse";
      const baseKey = baseImageKey.value;
      const imageInput = input ? await canvasImageBlob(input, browserProvider && hasImageInput.value ? "image/jpeg" : "image/png") : undefined;
      if (baseKey && !connectedSource(baseKey)) throw new Error("底图已断开，请确认画布后重新生成");
      const result = await props.generateMediaImage({
        ...identity,
        prompt: mediaCanvasPrompt({ prompt, boxes: layout, baseReference: baseLabel, hasSourceImage: !!input || !!original, referenceLabels: requested.map(item => item.label), width, height }),
        image: imageInput,
        referenceKeys,
        ratio: chosenRatio ?? nearestCanvasRatio(selected, width, height),
        size: chosenSize,
      }, controller.signal);
      image = result.blob;
      path = result.path;
      createdNodeId = result.nodeId;
    }
    setProgress({ stage: "saving", percent: 98 });
    controller.signal.throwIfAborted();
    const bitmap = await createImageBitmap(image);
    try {
      if (!path) {
        const { canvas, context } = canvasWithContext(bitmap.width, bitmap.height);
        context.drawImage(bitmap, 0, 0);
        image = await canvasImageBlob(canvas);
        controller.signal.throwIfAborted();
        const applied = await props.applyResult(image);
        if (typeof applied === "string") path = applied;
        else { path = applied.path; createdNodeId = applied.nodeId; }
      }
      controller.signal.throwIfAborted();
      Object.assign(lastRun.value, { status: "succeeded", path, nodeId: createdNodeId });
      if (createdNodeId) selectedDownstreamId.value = createdNodeId;
      clearResult();
      generatedResult.value = { url: URL.createObjectURL(image), width: bitmap.width, height: bitmap.height };
      toggleResult();
      statusText.value = "完整图片已生成，已创建连线结果节点";
      ElMessage.success(statusText.value);
    } finally {
      bitmap.close();
    }
  } catch (error) {
    if (disposed) return;
    const cancelled = controller.signal.aborted || error instanceof DOMException && error.name === "AbortError";
    Object.assign(lastRun.value!, { status: cancelled ? "cancelled" : "failed", error: error instanceof Error ? error.message : String(error) });
    statusText.value = cancelled ? (usingMedia.value ? "已停止等待" : "已取消生成") : "生成未完成";
    if (!cancelled) ElMessage.error(error instanceof Error ? error.message : "图片生成失败");
  } finally {
    generating.value = false;
    usingMedia.value = false;
    generationRequest = undefined;
    localProgress.value = undefined;
    emit("progress", null);
  }
}

function currentSelectedIds() {
  return selectedLayerIds.value.length ? selectedLayerIds.value : layers.value[activeLayer.value] ? [layers.value[activeLayer.value]!.id] : [];
}

watch(() => [layers.value.map(layer => layer.id).join("|"), activeLayer.value] as const, () => {
  const validIds = new Set(layers.value.map(layer => layer.id));
  const kept = selectedLayerIds.value.filter(id => validIds.has(id));
  const activeId = layers.value[activeLayer.value]?.id;
  selectedLayerIds.value = kept.length ? (activeId && !kept.includes(activeId) ? [...kept, activeId] : kept) : activeId ? [activeId] : [];
}, { flush: "sync" });

function handleLayerRowSelect(index: number, mode: "single" | "toggle" | "range") {
  const layer = layers.value[index];
  if (!layer) return;
  stage.value?.focus({ preventScroll: true });
  if (mode === "single") {
    activeLayer.value = index;
    selectedLayerIds.value = [layer.id];
    syncActiveRegionToActiveLayer(true);
    return;
  }
  if (mode === "toggle") {
    const current = selectedLayerIds.value;
    if (current.includes(layer.id)) {
      if (current.length > 1) selectedLayerIds.value = current.filter(id => id !== layer.id);
    } else selectedLayerIds.value = [...current, layer.id];
    activeLayer.value = index;
    syncActiveRegionToActiveLayer();
    return;
  }
  const from = activeLayer.value;
  const start = Math.min(from, index);
  const end = Math.max(from, index);
  selectedLayerIds.value = layers.value.slice(start, end + 1).map(item => item.id);
  activeLayer.value = index;
  syncActiveRegionToActiveLayer();
}

function handleSelectIndices(indices: number[]) {
  const valid = [...new Set(indices)].filter(index => index >= 0 && index < layers.value.length);
  if (!valid.length) return;
  activeLayer.value = Math.max(...valid);
  selectedLayerIds.value = valid.map(index => layers.value[index]!.id);
}

function handleAddLayer() {
  if (busy.value) return;
  if (showResult.value) toggleResult();
  const w = Math.max(80, Math.round(canvasWidth.value * 0.4));
  const h = Math.max(80, Math.round(canvasHeight.value * 0.4));
  const offset = (regions.value.length % 5) * 28;
  const x = Math.max(0, Math.min(canvasWidth.value - w, Math.round((canvasWidth.value - w) / 2) + offset));
  const y = Math.max(0, Math.min(canvasHeight.value - h, Math.round((canvasHeight.value - h) / 2) + offset));
  const createdRegion = createRegionLayer({ x, y, width: w, height: h }, { focusPrompt: true });
  if (createdRegion) statusText.value = `已新建图层（选框 ${regions.value.indexOf(createdRegion) + 1}）`;
}

function handleDuplicateLayer() {
  if (busy.value) return;
  const source = layers.value[activeLayer.value];
  if (!source) return;
  try { checkDimensions(canvasWidth.value, canvasHeight.value, layers.value.length + 1 + Number(!!linkedBackground.value)); }
  catch (error) { ElMessage.warning(error instanceof Error ? error.message : String(error)); return; }
  pushStructureHistory();
  const canvas = cloneLayerCanvas(source.canvas);
  const duplicate: Layer = {
    id: crypto.randomUUID(),
    name: `${source.name} 副本`.slice(0, 120),
    canvas,
    x: source.x, y: source.y, width: source.width, height: source.height, rotation: source.rotation,
    opacity: source.opacity, hidden: false, locked: false, edited: true,
  };
  if (source.groupId) {
    duplicate.groupId = source.groupId;
    duplicate.groupName = source.groupName;
  }
  layers.value.splice(activeLayer.value + 1, 0, duplicate);
  activeLayer.value = activeLayer.value + 1;
  selectedLayerIds.value = [duplicate.id];
  draft.pixelsChanged(canvas);
  renderComposite();
  statusText.value = `已复制图层「${duplicate.name}」`;
}

function handleRemoveLayer() {
  if (busy.value) return;
  const selectedIds = new Set(selectedLayerIds.value.length ? selectedLayerIds.value : (layers.value[activeLayer.value] ? [layers.value[activeLayer.value]!.id] : []));
  const selectedIndices = layers.value.map((layer, index) => selectedIds.has(layer.id) ? index : -1).filter(index => index >= 0);
  const removable = selectedIndices.filter(index => index > 0 && !layers.value[index]!.locked);
  if (!removable.length) {
    const active = layers.value[activeLayer.value];
    if (active?.locked) ElMessage.warning("图层已锁定，请先解锁后再删除");
    else if (selectedIndices.length && selectedIndices.every(index => index === 0)) ElMessage.warning("背景图层不可删除");
    else ElMessage.warning("图层已锁定或不可删除，请先解锁后再删除");
    return;
  }
  const removeSet = new Set(removable);
  const removedObjects = new Set(removable.map(index => layers.value[index]!));
  const removedRegionIds = new Set(removable.map(index => layers.value[index]!.regionId).filter(Boolean) as string[]);
  const removedMax = Math.max(...removable);
  prunePixelHistory(removedObjects);
  pushStructureHistory();
  for (let i = layers.value.length - 1; i >= 0; i--) {
    if (removeSet.has(i)) layers.value.splice(i, 1);
  }
  if (removedRegionIds.size) regions.value = regions.value.filter(item => !removedRegionIds.has(item.id));
  const nextActive = Math.max(0, Math.min(removedMax - 1, layers.value.length - 1));
  activeLayer.value = nextActive;
  selectedLayerIds.value = layers.value[activeLayer.value] ? [layers.value[activeLayer.value]!.id] : [];
  if (removedRegionIds.has(activeRegionId.value)) activeRegionId.value = "";
  syncActiveRegionToActiveLayer();
  renderComposite();
}

function handleReorderLayer(mode: "top" | "up" | "down" | "bottom") {
  if (busy.value) return;
  const from = activeLayer.value;
  const layer = layers.value[from];
  if (!layer || from <= 0) {
    ElMessage.warning("背景层固定在底部，不可调整顺序");
    return;
  }
  if (layer.locked) {
    ElMessage.warning("图层已固定，请先取消固定再调整顺序");
    return;
  }
  const to = mode === "top" ? layers.value.length - 1 : mode === "up" ? from + 1 : mode === "down" ? from - 1 : 1;
  if (to < 1 || to >= layers.value.length || to === from) return;
  pushStructureHistory();
  activeLayer.value = moveLayerTo(layers.value, from, to);
  selectedLayerIds.value = [layer.id];
  renderComposite();
}

function handleToggleLayerHidden(index: number) {
  if (busy.value) return;
  const layer = layers.value[index];
  if (!layer) return;
  pushStructureHistory();
  layer.hidden = !layer.hidden;
  if (layer.regionId) {
    const region = regions.value.find(item => item.id === layer.regionId);
    if (region) region.hidden = layer.hidden;
  }
  renderComposite();
}

function handleToggleLayerLock(index: number) {
  const layer = layers.value[index];
  if (!layer) return;
  pushStructureHistory();
  layer.locked = !layer.locked;
  if (layer.regionId) {
    const region = regions.value.find(item => item.id === layer.regionId);
    if (region) region.locked = layer.locked;
  }
  statusText.value = index === 0
    ? (layer.locked ? "背景图层已锁定，不可直接编辑" : "背景图层已解锁，可以编辑")
    : (layer.locked ? `已锁定图层「${layer.name}」` : `已解锁图层「${layer.name}」`);
}

function handleRenameLayer(index: number, name: string) {
  const layer = layers.value[index];
  const trimmed = name.trim().slice(0, 120);
  if (!layer || !trimmed || layer.name === trimmed) return;
  pushStructureHistory();
  layer.name = trimmed;
}

function handleBeginLayerAdjust() {
  if (busy.value) return;
  if (!adjustSnapshotActive) pushStructureHistory();
  adjustSnapshotActive = true;
  clearTimeout(adjustSnapshotTimer);
  adjustSnapshotTimer = setTimeout(() => { adjustSnapshotActive = false; }, 500);
}

function handleUpdateLayerOpacity(value: number) {
  const layer = layers.value[activeLayer.value];
  if (!layer || !Number.isFinite(value)) return;
  layer.opacity = Math.max(0, Math.min(1, value));
  renderComposite();
}

function nextGroupName() {
  const existing = new Set(layers.value.map(layer => layer.groupName).filter(Boolean));
  let index = 1;
  while (existing.has(`编组 ${index}`)) index++;
  return `编组 ${index}`;
}

function groupSelectedLayers() {
  handleGroupLayers(currentSelectedIds());
}

function handleGroupLayers(ids: string[]) {
  if (busy.value) return;
  const idSet = new Set(ids);
  const count = layers.value.filter((layer, index) => index > 0 && idSet.has(layer.id)).length;
  if (count < 2) {
    ElMessage.warning("请先按住 Ctrl 选择至少 2 个非背景图层再进行编组");
    return;
  }
  pushStructureHistory();
  const groupName = nextGroupName();
  const state = { layers: layers.value, activeLayer: activeLayer.value };
  const result = groupLayersInBoard(state, [...idSet], crypto.randomUUID(), groupName);
  activeLayer.value = result.activeLayer;
  selectedLayerIds.value = layers.value.filter(layer => layer.groupId === result.groupId).map(layer => layer.id);
  ElMessage.success(`已创建编组「${result.groupName}」`);
}

function ungroupSelectedLayers() {
  const ids = new Set(currentSelectedIds());
  const groupIds = [...new Set(layers.value.filter(layer => ids.has(layer.id) && layer.groupId).map(layer => layer.groupId!))];
  if (!groupIds.length) {
    ElMessage.info("所选图层不在编组中");
    return;
  }
  handleUngroupLayers(groupIds);
}

function ungroupSpecificGroup(groupId: string) {
  handleUngroupLayers([groupId]);
}

function handleUngroupLayers(groupIds: string[]) {
  if (busy.value || !groupIds.length) return;
  const existing = new Set(layers.value.map(layer => layer.groupId).filter(Boolean));
  const targets = groupIds.filter(groupId => existing.has(groupId));
  if (!targets.length) return;
  pushStructureHistory();
  ungroupLayersInBoard({ layers: layers.value, activeLayer: activeLayer.value }, targets);
  ElMessage.success("已取消图层编组");
}

function handleRenameGroup(groupId: string, name: string) {
  const trimmed = name.trim().slice(0, 120);
  if (!trimmed) return;
  const members = layers.value.filter(layer => layer.groupId === groupId);
  if (!members.length) return;
  pushStructureHistory();
  for (const member of members) member.groupName = trimmed;
}

function handleToggleGroupHidden(groupId: string) {
  if (busy.value) return;
  const members = layers.value.filter(layer => layer.groupId === groupId);
  if (!members.length) return;
  pushStructureHistory();
  const hideAll = members.some(layer => !layer.hidden);
  for (const member of members) member.hidden = hideAll;
  renderComposite();
}

function mergeLayersAtIndices(indices: number[]) {
  const unique = [...new Set(indices)].sort((a, b) => a - b);
  if (unique.length < 2) return false;
  if (unique.some(index => layers.value[index]?.locked)) {
    ElMessage.warning("包含已固定的图层，请先取消图层固定再合并");
    return false;
  }
  const removedSet = new Set(unique.slice(1).map(index => layers.value[index]!).filter(Boolean));
  prunePixelHistory(removedSet);
  pushStructureHistory();
  activeLayer.value = mergeLayerIndices({
    width: canvasWidth.value, height: canvasHeight.value, layers: layers.value,
    activeLayer: activeLayer.value, background: linkedBackground.value, regions: regions.value,
  }, unique);
  const mergedLayer = layers.value[activeLayer.value];
  if (mergedLayer) {
    draft.pixelsChanged(mergedLayer.canvas);
    selectedLayerIds.value = [mergedLayer.id];
  }
  syncActiveRegionToActiveLayer();
  renderComposite();
  return true;
}

function handleMergeDown() {
  if (busy.value) return;
  if (activeLayer.value <= 0) {
    ElMessage.warning("背景层下方没有可合并的图层");
    return;
  }
  if (mergeLayersAtIndices([activeLayer.value - 1, activeLayer.value])) ElMessage.success("已向下合并图层");
}

function mergeSelectedLayers() {
  if (busy.value) return;
  const ids = new Set(currentSelectedIds());
  const indices = layers.value.map((layer, index) => ids.has(layer.id) ? index : -1).filter(index => index >= 0);
  if (indices.length < 2) {
    ElMessage.warning("请先按住 Ctrl 选择至少 2 个图层进行合并");
    return;
  }
  if (mergeLayersAtIndices(indices)) ElMessage.success("已合并所选图层");
}

function handleMergeVisible() {
  if (busy.value) return;
  const indices = layers.value.map((layer, index) => !layer.hidden && !layer.locked ? index : -1).filter(index => index >= 0);
  if (indices.length < 2) {
    ElMessage.info("可见且未固定的图层不足 2 个，无需合并");
    return;
  }
  if (mergeLayersAtIndices(indices)) ElMessage.success("已合并可见图层");
}

function selectLayer(index: number) {
  activeLayer.value = index;
  const layer = layers.value[index];
  selectedLayerIds.value = layer ? [layer.id] : [];
  syncActiveRegionToActiveLayer();
}

function zoomWheel(event: WheelEvent) {
  const viewport = stage.value?.getBoundingClientRect();
  if (!viewport || stageDrag || stroke || createTextDrag || !event.deltaY) return;
  const next = Math.min(4, Math.max(0.1, zoom.value * (event.deltaY > 0 ? 0.9 : 1.1)));
  const ratio = next / zoom.value;
  const x = event.clientX - viewport.left - viewport.width / 2;
  const y = event.clientY - viewport.top - viewport.height / 2;
  viewOffset.value = { x: x + (viewOffset.value.x - x) * ratio, y: y + (viewOffset.value.y - y) * ratio };
  zoom.value = next;
}

function fitView() {
  const element = stage.value;
  const width = showResult.value ? generatedResult.value?.width : canvasWidth.value;
  const height = showResult.value ? generatedResult.value?.height : canvasHeight.value;
  if (!element || !width || !height) return;
  const padding = 48;
  if (element.clientWidth <= padding || element.clientHeight <= padding) return;
  const scale = Math.min(
    (element.clientWidth - padding) / width,
    (element.clientHeight - padding) / height,
  );
  zoom.value = Math.min(4, Math.max(0.1, scale));
  viewOffset.value = { x: 0, y: 0 };
  renderComposite();
}

// 节点函数直接复用本编辑器实例，后台画布无需打开弹窗或模拟鼠标操作。
const draft = useCanvasDraft({
  snapshot: () => ({
    version: 1, revision: "", width: canvasWidth.value, height: canvasHeight.value,
    sourceKey: loadedSourceKey.value, baseKey: baseImageKey.value, hasBase: hasBaseImage.value, background: linkedBackground.value,
    layers: layers.value.map(layer => ({ ...layer })), activeLayer: activeLayer.value,
    regions: regions.value.map(item => ({ ...item })), texts: textBoxes.value.map(item => ({ ...item, style: { ...item.style } })),
    model: preferredModelKey.value, prompt: globalPrompt.value, ratio: outputRatio.value, size: outputSize.value, mjStyle: mjStyle.value,
  }),
  display(board: Board) {
    canvasWidth.value = board.width;
    canvasHeight.value = board.height;
    linkedBackground.value = board.background;
    baseImageKey.value = board.baseKey;
    loadedSourceKey.value = board.sourceKey;
    hasBaseImage.value = board.hasBase;
    layers.value = board.layers;
    activeLayer.value = board.activeLayer;
    regions.value = board.regions;
    syncRegionLayers({ width: board.width, height: board.height, layers: layers.value, regions: regions.value, activeLayer: activeLayer.value });
    if (layers.value[0]) layers.value[0].locked = true; // 载入草稿时背景图层默认锁定，需手动解锁后才能编辑
    syncActiveRegionToActiveLayer();
    selectedLayerIds.value = layers.value[activeLayer.value] ? [layers.value[activeLayer.value]!.id] : [];
    textBoxes.value = board.texts;
    if (!selection.value) activeRegionId.value = "";
    if (!currentText.value) activeTextBox.value = "";
    if (currentText.value) Object.assign(textStyle, currentText.value.style);
    preferredModelKey.value = board.model;
    globalPrompt.value = board.prompt;
    outputRatio.value = board.ratio;
    outputSize.value = board.size;
    mjStyle.value = board.mjStyle;
    history.value = [];
    redoStack.value = [];
    showResult.value = false;
    statusText.value = `${board.width} × ${board.height}`;
    renderComposite();
  },
  source: () => props.sourceKey, connected: connectedSource,
  interacting: () => !!(generating.value || sourceLoading.value || props.parentBusy || stroke || stageDrag || layerDrag || createTextDrag || editingTextBox.value),
  error: message => ElMessage.error(`自由画布草稿保存失败：${message}`),
});
watch([() => props.sourceKey, () => props.sourceUrl, () => props.references, generating, draft.writing], syncNodeSource);
// 外部连线或上游输出变化会影响图片编号与生成输入，旧版次不能继续提交。
watch(() => JSON.stringify([props.sourceKey, props.references]), () => draft.changed());

function viewState() {
  return {
    visible: visible.value, tool: tool.value, zoom: zoom.value, offset: { ...viewOffset.value },
    regionId: activeRegionId.value, textId: activeTextBox.value, brushSize: brushSize.value, color: color.value,
    softBrush: softBrush.value, showingResult: showResult.value, resultNodeId: selectedDownstreamId.value,
  };
}

function canvasState() {
  return {
    revision: draft.revision.value, width: canvasWidth.value, height: canvasHeight.value,
    sourceKey: props.sourceKey, baseKey: baseImageKey.value, hasBase: hasBaseImage.value,
    references: props.references, requestedReferences: requestedReferences.value, downstreamResults: props.downstreamResults,
    layers: layers.value.map(({ canvas, ...item }, index) => ({ ...item, index, editable: editable({ ...item, canvas }), active: activeLayer.value === index })),
    regions: regions.value, texts: textBoxes.value, prompt: globalPrompt.value, view: viewState(), history: draft.history(),
    generation: { ...lastRun.value, progress: activeProgress.value, pendingRecovery: props.pendingRecovery },
    busy: busy.value, problem: generationProblem.value,
  };
}

nodeTools.register({
  name: "getCanvasState",
  description: "读取自由画布的像素尺寸、revision、连线底图、图层、选区提示词、文字样式、视口、编辑历史及本次生成状态。坐标原点为左上角。无需打开编辑器。",
  parameters: z.strictObject({}),
  async execute() { await draft.ensure(); return canvasState(); },
});

nodeTools.register({
  name: "editCanvas",
  description: "按 getCanvasState 最新 revision 一次提交 1–64 项自由画布编辑，不生成。坐标为原始像素，尺寸与图层位置用 x/y/width/height。addLayer 可导入工作区图片，rotation 为中心旋转角度，opacity 为 0–1。stroke、fill、erase 默认作用于活动图层。reset 清空构图，须明确授权。返回 created 的实际 ID。",
  parameters: editSchema,
  async execute({ expectedRevision, operations }, { signal }) {
    const result = await draft.commit(expectedRevision, board => editBoard(board, operations, {
      load: draft.load, signal, sourceKey: props.sourceKey, references: props.references?.map(item => item.key) ?? [],
      brush: { color: color.value, brushSize: brushSize.value, softBrush: softBrush.value }, style: defaultTextStyle(),
    }), signal);
    await nextTick();
    if (operations.some(item => item.op === "reset" || item.op === "resize")) fitView();
    return { ...result, revision: draft.revision.value, width: canvasWidth.value, height: canvasHeight.value };
  },
});

nodeTools.register({
  name: "canvasHistory",
  description: "撤销或重做本次挂载期间的一个自由画布编辑/配置批次。人工编辑、重载会清空批次历史；不撤销已生成或导出的文件。",
  parameters: z.strictObject({ expectedRevision: revision, action: z.enum(["undo", "redo"]) }),
  async execute({ expectedRevision, action }, { signal }) {
    await draft.commit(expectedRevision, action, signal);
    await nextTick();
    return { revision: draft.revision.value, history: draft.history() };
  },
});

nodeTools.register({
  name: "setCanvasView",
  description: "开关编辑器、选择工具/选区/文字、设画笔和视口。zoom 0.1–4，offset 为屏幕像素。resultNodeId 预览下游结果，null 返回布局。不更换底图或触发生成。",
  parameters: viewSchema,
  async execute(args, { signal }) {
    await draft.ensure();
    draft.check(draft.revision.value);
    const region = regions.value.find(item => item.id === args.regionId);
    const box = textBoxes.value.find(item => item.id === args.textId);
    const result = props.downstreamResults?.find(item => item.nodeId === args.resultNodeId);
    if (args.regionId && !region || args.textId && !box || args.resultNodeId && !result) throw new Error("指定的选区、文字或下游图片不存在");
    if (args.visible && !visible.value) pendingView = { zoom: args.zoom, offset: args.offset };
    if (args.visible !== undefined) visible.value = args.visible;
    await nextTick();
    signal?.throwIfAborted();
    if (args.tool) selectTool(args.tool);
    if (region) activeRegionId.value = region.id;
    if (box) { activeTextBox.value = box.id; Object.assign(textStyle, box.style); }
    if (args.color !== undefined) color.value = args.color;
    if (args.softBrush !== undefined) softBrush.value = args.softBrush;
    if (args.brushSize !== undefined) brushSize.value = args.brushSize;
    if (result) { await selectDownstreamResult(result, true); showResult.value = true; }
    if (args.resultNodeId === null) showResult.value = false;
    if (args.fit) { pendingView = pendingView ? {} : undefined; fitView(); }
    if (pendingView) {
      if (args.zoom !== undefined) pendingView.zoom = args.zoom;
      if (args.offset) pendingView.offset = args.offset;
    }
    if (args.zoom !== undefined) zoom.value = args.zoom;
    if (args.offset) viewOffset.value = { ...args.offset };
    return viewState();
  },
});

function configState() {
  const selected = selectedModel.value;
  return {
    revision: draft.revision.value, current: selected ? { ...getNodeModelIdentity(selected), kind: selected.kind,
      ratio: outputRatio.value, size: outputSize.value, mjStyle: mjStyleEnabled.value } : null,
    models: availableModels.value.map(item => ({ ...getNodeModelIdentity(item), label: item.label, kind: item.kind,
      ratios: item.imageRatios ?? defaultRatios, sizes: item.imageSizes ?? defaultSizes, supportsMjStyle: item.supportsMjStyle,
      ...(item.kind === "comfy" ? { variant: item.variant } : { composeImage: item.composeImage }) })),
    mjStyleAvailable: mjStyleAvailable.value, problem: generationProblem.value || (!selected ? noModelText.value : ""),
    modelError: modelError.value, canGenerate: canGenerate.value && !props.pendingRecovery,
    referenceLabels: requestedReferences.value.map(item => item.label), baseReference: baseReference.value,
  };
}

async function refreshModels() {
  await draft.ensure();
  if (modelsLoading.value) throw new Error("正在刷新自由画布模型，请稍后重试");
  await loadModels();
  await nextTick();
}

nodeTools.register({
  name: "getConfig", description: "按自由画布真实底图、选框、文字和图片N引用筛选兼容模型、区域策略、比例、分辨率、MJ 和生成条件。",
  parameters: z.strictObject({}),
  async execute() { await refreshModels(); return configState(); },
});

const modelFields = { providerId: z.string().min(1), modelId: z.string().min(1) };
nodeTools.register({
  name: "setConfig", description: "从 getConfig.models 成对指定模型，只改自由画布配置，不生成。ratio:canvas 跟随构图；mjStyle 仅适用于支持的无参考、无布局 ComfyUI 文生图。",
  parameters: z.strictObject({ expectedRevision: revision, ...modelFields, ratio: z.string().optional(), size: z.string().optional(), mjStyle: z.boolean().optional() }),
  async execute(args, { signal }) {
    await refreshModels();
    await draft.commit(args.expectedRevision, async board => {
      const choice = availableModels.value.find(item => {
        const identity = getNodeModelIdentity(item);
        return identity.modelId === args.modelId && identity.providerId === args.providerId;
      });
      if (!choice) throw new Error("所选模型与当前构图不兼容，请重新获取 getConfig");
      const sizes = choice.imageSizes?.length ? choice.imageSizes : defaultSizes;
      const ratios = choice.imageRatios?.length ? choice.imageRatios : defaultRatios;
      const ratio = args.ratio ?? (ratios.includes(board.ratio) ? board.ratio : "canvas");
      const size = args.size ?? (sizes.includes(board.size) ? board.size : sizes[0]);
      if (!sizes.includes(size) || ratio !== "canvas" && !ratios.includes(ratio)) throw new Error("不支持该比例或分辨率");
      const mjStyle = args.mjStyle ?? (board.model === choice.key && board.mjStyle);
      if (mjStyle && (choice.providerId !== "comfyui" || !choice.supportsMjStyle || hasLayout.value || hasImageInput.value || requestedReferences.value.length)) throw new Error("当前构图不支持 MJ 双采");
      Object.assign(board, { model: choice.key, ratio, size, mjStyle });
    }, signal);
    await nextTick();
    return configState();
  },
});

nodeTools.register({
  name: "generateImage", description: "仅获准后按 getConfig 的最新 revision 和明确模型启动一次自由画布生成。先确认选区与参考图。返回本次 runId；用 getCanvasState.generation 查询原任务、结果路径与下游节点。",
  parameters: z.strictObject({ expectedRevision: revision, ...modelFields }),
  async execute(args, { signal }) {
    await refreshModels();
    draft.check(args.expectedRevision);
    const config = configState();
    if (config.current?.providerId !== args.providerId || config.current.modelId !== args.modelId) throw new Error("模型已变化，请重新确认配置");
    if (!config.canGenerate) throw new Error(config.problem || "请先检查未完成任务、提示词和画布布局");
    signal?.throwIfAborted();
    void generate();
    return { status: "generating", runId: lastRun.value?.id };
  },
});

nodeTools.register({
  name: "stopCanvasGeneration", description: "按 getCanvasState.generation.id 停止当前自由画布运行，含 ComfyUI 区域任务。不清空全局队列，不保证平台退费。",
  parameters: z.strictObject({ runId: z.uuid() }),
  async execute({ runId }) {
    if (!generationRequest || lastRun.value?.id !== runId || activeProgress.value?.stage === "saving") throw new Error("原运行不存在或已进入保存阶段");
    await stopWaiting(true);
    return { runId, cancellationRequested: true };
  },
});

nodeTools.register({
  name: "exportCanvas", description: "本地合成自由画布 PNG 并保存为连线结果，不调用模型。默认含文字、不含辅助框；annotate:true 另绘编号与边框。",
  parameters: z.strictObject({ expectedRevision: revision, includeText: z.boolean().default(true), annotate: z.boolean().default(false) }),
  async execute({ expectedRevision, includeText, annotate }, { signal }) {
    await draft.ensure();
    draft.check(expectedRevision);
    const source = composeSource(canvasWidth.value, canvasHeight.value);
    if (includeText) drawTexts(source.getContext("2d")!);
    const png = await canvasImageBlob(annotate ? annotateSource(source, [...regions.value, ...layoutTextBoxes()]) : source);
    signal?.throwIfAborted();
    draft.check(expectedRevision);
    const result = await props.applyResult(png, "导出");
    return { ...(typeof result === "string" ? { path: result } : result), width: source.width, height: source.height, mimeType: "image/png" };
  },
});

function drawTexts(context: CanvasRenderingContext2D) {
  for (const box of textBoxes.value) {
    const style = getPreviewTextStyle(box.style);
    context.save();
    context.font = `${style.bold ? 700 : 400} ${style.fontSize}px ${style.fontFamily}`;
    context.fillStyle = style.color;
    context.textBaseline = "middle";
    context.textAlign = style.align;
    context.letterSpacing = `${style.letterSpacing}px`;
    const bounds = measureTextBox(box);
    const x = box.x + (style.align === "center" ? bounds.width / 2 : style.align === "right" ? bounds.width : 0);
    const lineHeight = style.fontSize * style.lineHeight;
    let y = box.y + lineHeight / 2;
    const drawLine = (line: string) => { context.fillText(line, x, y); y += lineHeight; };
    for (const paragraph of box.text.split("\n")) {
      let line = "";
      for (const char of paragraph) {
        if (!box.autoWidth && line && context.measureText(line + char).width > bounds.width) { drawLine(line); line = ""; }
        line += char;
      }
      drawLine(line);
    }
    context.restore();
  }
}
</script>

<style lang="scss">
.freeCanvasDialog {
  padding: 0;
  .el-dialog__header { padding: 14px 16px; margin-right: 0; }
  .el-dialog__body { padding: 0; }
  .el-dialog__footer { padding: 10px 16px; }

  &.is-fullscreen {
    width: 100% !important;
    max-width: none;
    height: 100dvh;
    max-height: 100dvh;
    margin: 0 !important;
    border-radius: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;

    .el-dialog__header { flex-shrink: 0; padding: 10px 16px; }
    .el-dialog__body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .el-dialog__footer { flex-shrink: 0; padding: 10px 16px; border-top: 1px solid var(--el-border-color-lighter); }
    .freeCanvasEditor { flex: 1; height: auto; min-height: 0; }
  }
}

.dialogHeader {
  position: relative;
  display: flex;
  align-items: center;
  min-height: 28px;
  padding-right: 44px;

  .dialogTitle {
    flex-shrink: 0;
    color: var(--el-text-color-primary);
    font-size: 16px;
    font-weight: 600;
  }

  .baseImageIcons {
    position: absolute;
    top: 50%;
    /* 画布编辑区左右栏宽分别为 52px 和 292px，中心线相对标题中心左偏 (292 - 52) / 2 = 120px。 */
    left: calc(50% - 120px);
    display: flex;
    align-items: center;
    gap: 9px;
    max-width: calc(100% - 380px);
    overflow-x: auto;
    transform: translate(-50%, -50%);
    scrollbar-width: thin;
  }

  .baseImageIcon {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    box-sizing: border-box;
    width: 42px;
    height: 42px;
    padding: 0;
    overflow: hidden;
    border: 1px solid var(--el-border-color);
    border-radius: 9px;
    background: var(--el-fill-color-light);
    color: var(--el-text-color-secondary);
    cursor: pointer;

    img { display: block; width: 100%; height: 100%; object-fit: cover; }
    &:hover:not(:disabled) { border-color: var(--el-color-primary); }
    &.active { border-color: var(--el-color-primary); box-shadow: 0 0 0 1px var(--el-color-primary); }
    &:disabled { opacity: 0.5; cursor: not-allowed; }
  }

  .headerActions {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 8px;
    margin-left: auto;

    .fullscreenButton {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 28px;
      padding: 0 10px;
      border: 1px solid var(--el-border-color);
      border-radius: 6px;
      background: var(--el-bg-color);
      color: var(--el-text-color-primary);
      font-size: 12px;
      cursor: pointer;

      &:hover { border-color: var(--el-color-primary); color: var(--el-color-primary); }
      &.active { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
    }
  }
}

.freeCanvasEditor {
  position: relative;
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr) 292px;
  height: min(80vh, calc(100dvh - 180px));
  min-height: 460px;
  background: var(--el-fill-color-light);
}

.toolRail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  padding: 8px 4px;
  border-right: 1px solid var(--el-border-color-light);
  background: var(--el-bg-color-overlay);
  overflow-y: auto;

  .railButton {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    border: 0;
    border-radius: var(--el-border-radius-base);
    background: transparent;
    color: var(--el-text-color-regular);
    cursor: pointer;

    &.active { background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
    &:hover:not(:disabled) { background: var(--el-fill-color); }
    &:disabled { opacity: 0.4; cursor: not-allowed; }
  }

  .el-divider--horizontal { margin: 6px 0; width: 28px; }
}

.stage {
  position: relative;
  display: grid;
  place-items: center;
  overflow: hidden;
  padding: 24px;
  touch-action: none;
  background:
    linear-gradient(45deg, var(--el-fill-color) 25%, transparent 25%) 0 0 / 20px 20px,
    linear-gradient(-45deg, var(--el-fill-color) 25%, transparent 25%) 0 10px / 20px 20px,
    linear-gradient(45deg, transparent 75%, var(--el-fill-color) 75%) 10px -10px / 20px 20px,
    linear-gradient(-45deg, transparent 75%, var(--el-fill-color) 75%) -10px 0 / 20px 20px,
    var(--el-bg-color);

  &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
  &.handTool, &.panning {
    cursor: grab;

    .textBox, .regionNumber { cursor: inherit; }
    .brushCursor { visibility: hidden; }
  }
  &.panning { cursor: grabbing; }

  .stageViewport {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }

  .canvasShell, .generatedPreview {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    pointer-events: auto;
  }

  .generatedPreview {
    display: block;
    max-width: none;
    box-shadow: var(--el-box-shadow-light);
  }

  .paintSurface {
    display: block;
    background: #fff;
    box-shadow: var(--el-box-shadow-light);
    touch-action: none;
  }

  .brushCursor {
    position: absolute;
    box-sizing: border-box;
    border: 1.5px solid #fff;
    border-radius: 50%;
    box-shadow: 0 0 0 1px #0009, 0 0 6px #0006;
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    pointer-events: none;
    transform: translateZ(0);

    &.eraser { border-color: #000; box-shadow: 0 0 0 1px #fff9, 0 0 6px #0006; background: transparent; }
  }

  .marquee {
    position: absolute;
    border: 1px dashed var(--el-color-primary);
    background: color-mix(in srgb, var(--el-color-primary) 10%, transparent);
    pointer-events: none;
  }

  .layerMoveOutline {
    position: absolute;
    box-sizing: border-box;
    border: 1px dashed var(--el-color-primary);
    box-shadow: 0 0 0 1px rgb(255 255 255 / 35%);
    pointer-events: none;
  }

  .regionOutline {
    position: absolute;
    box-sizing: border-box;
    border: 1px dashed var(--el-color-primary);
    pointer-events: none;

    &.active { border: 2px solid var(--el-color-primary); }
    .regionNumber {
      position: absolute;
      top: 0;
      left: 0;
      min-width: 24px;
      height: 22px;
      padding: 0 4px;
      border: 0;
      border-radius: 0 0 4px 0;
      background: var(--el-color-primary);
      color: var(--el-color-white);
      font-size: 12px;
      pointer-events: auto;
      cursor: pointer;
    }
  }

  .textBox {
    position: absolute;
    box-sizing: border-box;
    padding: 2px 4px;
    border: 1px dashed transparent;
    border-radius: 2px;
    cursor: move;
    white-space: pre-wrap;
    word-break: break-word;
    user-select: none;

    &:hover { border-color: color-mix(in srgb, var(--el-color-primary) 45%, transparent); }
    &.active { border-color: var(--el-color-primary); }
    &.editing { cursor: text; border-color: var(--el-color-primary); background: color-mix(in srgb, var(--el-color-primary) 4%, transparent); }

    .textBoxText { white-space: pre-wrap; }
    .textPlaceholder { color: var(--el-text-color-placeholder); font-size: 0.6em; }
    .textBoxEditor { outline: none; white-space: pre-wrap; min-width: 12px; min-height: 1em; }
  }

  .stageEmpty {
    position: relative;
    display: grid;
    justify-items: center;
    gap: 12px;
    color: var(--el-text-color-placeholder);
    font-size: 13px;

    .emptyActions { display: flex; gap: 8px; }
  }

  .fileInput { display: none; }
}

.panelColumn {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;

  .panelProgress {
    position: absolute;
    z-index: 2;
    top: 0;
    inset-inline: 0;
    pointer-events: none;
  }
}

.panelRail {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  box-sizing: border-box;
  min-width: 0;
  padding: 12px 14px;
  border-left: 1px solid var(--el-border-color-light);
  background: var(--el-bg-color-overlay);
  overflow-x: hidden;
  overflow-y: auto;

  .panelBlock {
    display: grid;
    min-width: 0;
    gap: 8px;
    padding-bottom: 12px;
    border-bottom: 1px solid var(--el-border-color-lighter);

    h4 { margin: 0; color: var(--el-text-color-primary); font-size: 13px; }
    .panelHint { margin: 0; color: var(--el-text-color-secondary); font-size: 12px; line-height: 1.6; }
    .modelSelect { width: 100%; }
    .mjOption {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }
    .el-slider { padding: 0 6px; box-sizing: border-box; }
  }

  .panelHeading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .modelError { color: var(--el-color-danger); }
  .regionCount { margin-left: 4px; color: var(--el-text-color-secondary); font-weight: 400; }
  .regionCard {
    display: grid;
    gap: 6px;
    min-width: 0;
    padding: 8px;
    border: 1px solid var(--el-border-color-light);
    border-radius: 6px;
    &.active { border-color: var(--el-color-primary); }
  }

  .regionTitle {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--el-text-color-primary);
    cursor: pointer;
    span {
      display: grid;
      place-items: center;
      min-width: 20px;
      height: 20px;
      padding-inline: 2px;
      border-radius: 4px;
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);
      font-size: 11px;
    }
  }

  .regionFields {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 4px;
    label { color: var(--el-text-color-secondary); font-size: 11px; }
    .el-input-number { width: 100%; }
  }

  .brushMeta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .colorRow {
    display: flex;
    align-items: center;
    gap: 8px;

    .colorInput { width: 36px; height: 28px; padding: 0; border: 1px solid var(--el-border-color); border-radius: 4px; background: transparent; }
    .colorText { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--el-border-color); border-radius: 4px; background: var(--el-bg-color); color: var(--el-text-color-primary); font-size: 12px; }
  }

  .fieldRow {
    display: grid;
    grid-template-columns: 52px minmax(0, 1fr);
    align-items: center;
    gap: 8px;

    .fieldLabel { color: var(--el-text-color-secondary); font-size: 12px; }
    .el-input-number, .el-select { width: 100%; }
  }

  .outputSizeBlock {
    .outputLabelsRow, .outputSelectsRow {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      align-items: center;
      gap: 8px;
    }

    .outputLabelsRow .fieldLabel { color: var(--el-text-color-secondary); font-size: 12px; }
    .outputSelectsRow .el-select { width: 100%; min-width: 0; }
  }

  .selectionActions, .textActions { display: flex; flex-wrap: wrap; gap: 6px; }
}

.dialogFooter {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;

  .downstreamStrip {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 52%;
    overflow-x: auto;
    padding: 2px 0;
  }

  .downstreamCard {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    padding: 3px 8px 3px 4px;
    border: 1px solid var(--el-border-color);
    border-radius: 6px;
    background: var(--el-bg-color);
    color: var(--el-text-color-regular);
    font-size: 12px;
    cursor: pointer;

    img {
      width: 28px;
      height: 28px;
      border-radius: 4px;
      object-fit: cover;
      background: var(--el-fill-color-light);
    }

    .downstreamLabel {
      max-width: 96px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    &.active {
      border-color: var(--el-color-primary);
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);
    }
  }

  .footerHint { margin-right: auto; color: var(--el-text-color-secondary); font-size: 12px; }
}
</style>
