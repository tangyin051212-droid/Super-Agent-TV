<template>
  <el-dialog
    v-model="visible"
    class="freeCanvasDialog"
    :title="title"
    width="min(1360px, 97vw)"
    top="2vh"
    alignCenter
    appendToBody
    draggable
    destroyOnClose
    @opened="fitView"
    :closeOnClickModal="false"
    :closeOnPressEscape="!sourceLoading && !referenceLoading"
    :showClose="!sourceLoading && !referenceLoading">
    <div class="freeCanvasEditor" :aria-busy="busy">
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
            <img v-for="item in placedReferences" :key="item.key" class="placedReference" :class="{ movable: tool === 'move' }" :src="item.url" :style="rectangleStyle(item)" :alt="referenceLabel(item.key)" draggable="false" @pointerdown.stop="startLayoutMove($event, item)" />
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
            <div v-for="(item, index) in regions" :key="item.id" class="regionOutline" :class="{ active: selection?.id === item.id }" :style="rectangleStyle(item)">
              <button type="button" class="regionNumber" :disabled="busy" :aria-label="`选择选区 ${index + 1}`" @pointerdown="startRegionMove($event, item)" @click="activateRegion(item.id)">{{ index + 1 }}</button>
            </div>
            <div v-if="marquee" class="marquee" :style="rectangleStyle(marquee)" />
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
        <div class="stageStatus" role="status">{{ activeProgress?.text ?? statusText }}</div>
      </section>

      <div class="panelColumn">
        <el-progress v-if="generating" class="panelProgress" :percentage="activeProgress?.percent ?? 0" :indeterminate="!!activeProgress?.indeterminate" :showText="false" :strokeWidth="4" aria-label="自由画布生成进度" />
      <aside class="panelRail">
        <div class="panelBlock">
          <div class="panelHeading"><h4>生图模型</h4><el-button link size="small" :disabled="busy || modelsLoading" @click="loadModels">刷新</el-button></div>
          <el-select v-model="modelKey" size="small" filterable placeholder="选择生图模型" aria-label="生图模型" :loading="modelsLoading" :disabled="busy">
            <el-option v-for="item in availableModels" :key="item.key" :value="item.key" :label="item.model.label">
              <template #default>
                <span>{{ item.model.label }}</span>
                <span v-if="item.kind === 'comfy' && item.model.supportsMjStyle" class="mj-tag">MJ</span>
                <span v-if="item.kind === 'comfy' && item.model.modes?.text?.layoutProfile === 'mossLayout'" class="moss-tag">布局</span>
                <span v-if="item.kind === 'comfy' && item.model.modes?.edit?.layoutProfile === 'qwenEdit'" class="qwen-tag">改图</span>
              </template>
            </el-option>
          </el-select>
          <p v-if="modelError" class="panelHint modelError" role="alert">{{ modelError }}</p>
          <p v-if="modelHint" class="panelHint">{{ modelHint }}</p>
          <el-button :icon="IconUpload" size="small" class="blockButton" :disabled="busy" @click="fileInput?.click()">{{ hasBaseImage ? '更换底图' : '上传底图' }}</el-button>
        </div>

        <div class="panelBlock">
          <h4>输出尺寸</h4>
          <div class="fieldRow">
            <span class="fieldLabel">比例</span>
            <el-select v-model="outputRatio" size="small" aria-label="生成比例" :disabled="busy">
              <el-option value="auto" label="自动（跟随画布）" />
              <el-option v-for="item in ratioOptions" :key="item" :label="item" :value="item" />
            </el-select>
          </div>
          <div class="fieldRow">
            <span class="fieldLabel">分辨率</span>
            <el-select v-model="outputSize" size="small" aria-label="生成分辨率" :disabled="busy">
              <el-option v-for="item in sizeOptions" :key="item" :label="item" :value="item" />
            </el-select>
          </div>
        </div>

        <div v-if="nativeMossLayout || qwenLayout || references?.length" class="panelBlock">
          <h4>参考图</h4>
          <template v-if="nativeMossLayout">
            <el-switch v-model="enhancePrompt" size="small" activeText="增强场景提示词" :disabled="busy" aria-label="增强场景提示词" />
            <el-select v-if="enhancePrompt && references?.length" v-model="enhancerReference" clearable size="small" placeholder="提示增强参考图（可选）" aria-label="MOSS 提示增强参考图" :disabled="busy">
              <el-option v-for="item in references" :key="item.key" :label="item.label" :value="item.key" />
            </el-select>
          </template>
          <el-switch v-if="qwenLayout" v-model="enhancePrompt" size="small" activeText="增强布局提示词" :disabled="busy" aria-label="增强布局提示词" />
          <p v-if="qwenLayout && !references?.length" class="panelHint">可将图片节点连入自由画布，供布局改图引用。</p>
            <div v-for="item in references" :key="item.key" class="regionCard">
              <div class="panelHeading">
                <strong>{{ item.label }}{{ item.key === baseImageKey ? ' · 底图' : '' }}</strong>
                <div class="referenceActions">
                  <el-button link size="small" :disabled="busy" @click="globalPrompt += `${globalPrompt ? ' ' : ''}@${item.label} `">引用</el-button>
                  <el-button v-if="placedReferences.some(layer => layer.key === item.key)" link size="small" :disabled="busy" @click="removePlacedReference(item.key)">移出布局</el-button>
                  <el-button v-else-if="item.key !== baseImageKey" link size="small" :disabled="busy" @click="placeReference(item.key)">摆入布局</el-button>
                </div>
              </div>
              <div v-for="layer in placedReferences.filter(layer => layer.key === item.key)" :key="layer.key" class="regionFields">
                <label v-for="field in regionFields" :key="field.key"><span>{{ field.label }}</span><el-input-number :modelValue="layer[field.key]" :aria-label="`${item.label} ${field.label}`" :controls="false" size="small" :disabled="busy" @change="value => updatePlacement(layer, field.key, value)" /></label>
              </div>
            </div>
        </div>

        <div class="panelBlock">
          <h4>全局提示词</h4>
          <el-input v-model="globalPrompt" type="textarea" :autosize="{ minRows: 3, maxRows: 6 }" :maxlength="20000" size="small" placeholder="填写整张画面的内容和风格要求" aria-label="全局提示词" :disabled="busy" />
          <template v-if="selectedModel?.kind === 'comfy'">
            <el-switch v-model="mjStyle" size="small" activeText="MJ 风格" aria-label="MJ 风格" :disabled="busy || !canUseMj" />
            <p v-if="!canUseMj" class="panelHint">MJ 风格适用于支持 Krea2 双采的本地文生图模型。</p>
          </template>
        </div>

        <div class="panelBlock">
          <div class="panelHeading">
            <h4>选区提示词 <span v-if="regions.length" class="regionCount">{{ regions.length }}</span></h4>
            <el-button link size="small" :disabled="busy || tool === 'select'" @click="selectTool('select')">选框工具</el-button>
          </div>
          <p v-if="!regions.length" class="panelHint">用选框工具连续拖出多个区域，再为每个区域填写提示词。</p>
          <div v-for="(item, index) in regions" :key="item.id" class="regionCard" :class="{ active: selection?.id === item.id }">
            <div class="panelHeading">
              <button type="button" class="regionTitle" :disabled="busy" @click="activateRegion(item.id)"><span>{{ index + 1 }}</span>选区 {{ index + 1 }}</button>
              <el-button text circle size="small" :icon="IconTrash" :disabled="busy" :aria-label="`删除选区 ${index + 1}`" @click="removeRegion(item.id)" />
            </div>
            <el-input v-model="item.prompt" type="textarea" :autosize="{ minRows: 2, maxRows: 5 }" :maxlength="20000" size="small" placeholder="在这个区域生成或修改什么？" :aria-label="`选区 ${index + 1} 提示词`" :disabled="busy" @focus="activeRegionId = item.id" />
            <el-switch v-if="nativeMossLayout" v-model="item.character" size="small" activeText="角色框" :disabled="busy" aria-label="角色框" />
            <div v-if="selection?.id === item.id" class="regionFields">
              <label v-for="field in regionFields" :key="field.key"><span>{{ field.label }}</span><el-input-number :modelValue="item[field.key]" :aria-label="`选区 ${index + 1} ${field.label}`" :controls="false" size="small" :disabled="busy" @change="value => updateRegion(item, field.key, value)" /></label>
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

        <div v-if="tool === 'select' && selection" class="panelBlock">
          <h4>当前选区像素</h4>
          <div class="selectionActions">
            <el-button size="small" :disabled="busy" @click="fillSelection">填充</el-button>
            <el-button size="small" :disabled="busy" @click="clearSelectionPixels">擦除</el-button>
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

        <div class="panelBlock">
          <h4>图层</h4>
          <div class="layerList">
            <button v-for="(layer, index) in layers" :key="layer.id" type="button" class="layerItem" :class="{ active: activeLayer === index }" :disabled="busy" @click="selectLayer(index)">
              <span>{{ layer.name }}</span>
            </button>
          </div>
          <div class="layerActions">
            <el-button size="small" :icon="IconStackPush" :disabled="busy" @click="addLayer">新建图层</el-button>
            <el-button size="small" :icon="IconTrash" :disabled="busy || layers.length <= 1" @click="removeLayer">删除图层</el-button>
          </div>
        </div>
      </aside>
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
        <el-button type="primary" :icon="IconWand" :loading="generating" :disabled="!canGenerate" @click="generate">开始生图</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, reactive, ref, shallowRef, watch } from "vue";
import { ElButton, ElDialog, ElDivider, ElInput, ElInputNumber, ElMessage, ElOption, ElProgress, ElSegmented, ElSelect, ElSlider, ElSwitch } from "element-plus";
import { getNodeModelIdentity, type NodeGenerationProgress, type NodeMediaModel, type NodeMediaProgressStage } from "@toonflow/nodes-scaffold/runtime";
import { mediaCanvasPrompt, modelsForCanvas, nearestCanvasRatio, runComfyCanvas, type ComfyCanvasModel, type MediaCanvasGeneration, type MediaCanvasProgress } from "./canvasGeneration";
import {
  IconBrush, IconEraser, IconMarquee, IconTypography, IconPhoto, IconUpload, IconArrowBackUp, IconArrowForwardUp,
  IconFocusCentered, IconStackPush, IconTrash, IconFilePlus, IconWand, IconTextPlus, IconArrowsMove, IconHandMove,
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
  applyResult: (blob: Blob) => Promise<string | { path: string; nodeId?: string }>;
  listMediaModels: (signal?: AbortSignal) => Promise<NodeMediaModel[]>;
  generateMediaImage: MediaCanvasGeneration;
  mediaProgress?: MediaCanvasProgress;
}>();
const emit = defineEmits<{ progress: [value: NodeGenerationProgress | null] }>();
const visible = defineModel<boolean>("visible", { default: false });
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
const fileInput = ref<HTMLInputElement>();
const generating = ref(false);
const sourceLoading = ref(false);
const referenceLoading = ref(false);
const busy = computed(() => generating.value || sourceLoading.value || referenceLoading.value);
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
type Region = Rectangle & { id: string; prompt: string; character?: boolean };
type PlacedReference = Rectangle & { key: string; url: string; image: HTMLImageElement };
const placedReferences = ref<PlacedReference[]>([]);
const baseImageKey = ref<string>();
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
const layers = ref<{ id: string; name: string; canvas: HTMLCanvasElement }[]>([]);
const activeLayer = ref(0);
const history = ref<ImageData[]>([]);
const redoStack = ref<ImageData[]>([]);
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
const outputRatio = ref("auto");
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

async function selectDownstreamResult(item: DownstreamResult) {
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
let loadedSourceKey: string | undefined;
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
onScopeDispose(() => {
  disposed = true;
  catalogRequest?.abort();
  generationRequest?.abort();
  stroke = undefined;
  stageDrag = undefined;
  for (const url of Object.values(downstreamThumbs)) URL.revokeObjectURL(url);
  clearResult();
  for (const item of placedReferences.value) URL.revokeObjectURL(item.url);
});

watch(visible, value => {
  if (!value) {
    spacePressed.value = false;
    stageDrag = undefined;
    panning.value = false;
    stroke = undefined;
    createTextDrag = undefined;
    marquee.value = undefined;
    return;
  }
  void nextTick(() => {
    if (!canvasWidth.value) newBlankCanvas(1280, 720);
    syncNodeSource();
    renderComposite();
    fitView();
    stage.value?.focus({ preventScroll: true });
    void loadModels();
    revealBrushCursor();
  });
});
watch(() => props.sourceUrl, syncNodeSource);

function syncNodeSource() {
  const { sourceUrl, sourceKey } = props;
  if (visible.value && !generating.value && sourceUrl && (sourceKey ?? sourceUrl) !== loadedSourceKey) {
    void loadSource(sourceUrl, sourceKey ?? sourceUrl);
  }
}

function newBlankCanvas(width = 1280, height = 720) {
  resetCanvas(width, height);
  const context = layers.value[0]!.canvas.getContext("2d")!;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  renderComposite();
  statusText.value = `空白画布 ${width} × ${height}`;
  revealBrushCursor();
}

function resetCanvas(width: number, height: number) {
  hasBaseImage.value = false;
  canvasWidth.value = width;
  canvasHeight.value = height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  layers.value = [{ id: crypto.randomUUID(), name: "背景", canvas }];
  activeLayer.value = 0;
  history.value = [];
  redoStack.value = [];
  regions.value = [];
  activeRegionId.value = "";
  textBoxes.value = [];
  activeTextBox.value = "";
  editingTextBox.value = "";
  clearResult();
  for (const item of placedReferences.value) URL.revokeObjectURL(item.url);
  placedReferences.value = [];
  baseImageKey.value = undefined;
  void nextTick(() => renderComposite());
}

async function loadSource(url: string, key: string | undefined, baseKey = key ?? null) {
  const revision = ++sourceRevision;
  sourceLoading.value = true;
  statusText.value = "正在读取图片…";
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`图片读取失败（HTTP ${response.status}）`);
    const blob = await response.blob();
    const bitmap = await createImageBitmap(blob);
    try {
      if (disposed || revision !== sourceRevision) return;
      resetCanvas(bitmap.width, bitmap.height);
      layers.value[0]!.canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
      loadedSourceKey = key;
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
    if (revision === sourceRevision) sourceLoading.value = false;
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
  context.clearRect(0, 0, target.width, target.height);
  for (const layer of layers.value) context.drawImage(layer.canvas, 0, 0);
}

function pushHistory() {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  if (!canvas || !context) return;
  history.value.push(context.getImageData(0, 0, canvas.width, canvas.height));
  if (history.value.length > 30) history.value.shift();
  redoStack.value = [];
}

function undo() {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  const snapshot = history.value.pop();
  if (!canvas || !context || !snapshot) return;
  redoStack.value.push(context.getImageData(0, 0, canvas.width, canvas.height));
  context.putImageData(snapshot, 0, 0);
  renderComposite();
}

function redo() {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  const snapshot = redoStack.value.pop();
  if (!canvas || !context || !snapshot) return;
  history.value.push(context.getImageData(0, 0, canvas.width, canvas.height));
  context.putImageData(snapshot, 0, 0);
  renderComposite();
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

function activateRegion(id: string) {
  activeRegionId.value = id;
  if (tool.value !== "move") selectTool("select");
}

function removeRegion(id: string) {
  regions.value = regions.value.filter(item => item.id !== id);
  if (activeRegionId.value === id) activeRegionId.value = regions.value.at(-1)?.id ?? "";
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
  activeRegionId.value = item.id;
  startLayoutMove(event, item);
}

function startRegionResize(event: PointerEvent, item: Region, edge: ResizeEdge) {
  const viewport = stage.value;
  if (!viewport || busy.value || stageDrag || !event.isPrimary || event.button !== 0) return;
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
  stage.value?.focus({ preventScroll: true });
  revealBrushCursor();
}

function startStroke(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || busy.value || !activeCanvas()) return;
  const local = point(event);
  if (tool.value === "move") {
    const threshold = Math.max(8, 12 / Math.max(0.25, zoom.value));
    for (let i = regions.value.length - 1; i >= 0; i--) {
      const region = regions.value[i]!;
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
  if (tool.value === "move" && !stageDrag && activeCanvas()) {
    const local = point(event);
    const threshold = Math.max(8, 12 / Math.max(0.25, zoom.value));
    let nextCursor = "default";
    for (let i = regions.value.length - 1; i >= 0; i--) {
      const hit = hitTestRegionEdge(local, regions.value[i]!, threshold);
      if (hit && hit !== "inside") { nextCursor = edgeCursorMap[hit]; break; }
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
      const item = { ...normalizeRegion(rectangle), id: crypto.randomUUID(), prompt: "" };
      regions.value.push(item);
      activeRegionId.value = item.id;
      statusText.value = `${regions.value.length} 个选区`;
    }
  }
  stroke = undefined;
}

function cancelStroke() {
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
  context.save();
  if (tool.value === "eraser") context.globalCompositeOperation = "destination-out";
  else {
    context.globalCompositeOperation = "source-over";
    context.strokeStyle = color.value;
  }
  context.lineWidth = brushSize.value;
  context.lineCap = "round";
  context.lineJoin = "round";
  if (softBrush.value) {
    context.shadowBlur = brushSize.value / 2;
    context.shadowColor = tool.value === "eraser" ? "#000" : color.value;
  }
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  context.stroke();
  context.restore();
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

function fillSelection() {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  if (!canvas || !context || !selection.value) return;
  pushHistory();
  context.save();
  context.fillStyle = color.value;
  context.fillRect(selection.value.x, selection.value.y, selection.value.width, selection.value.height);
  context.restore();
  renderComposite();
}

function clearSelectionPixels() {
  const canvas = activeCanvas();
  const context = canvas?.getContext("2d");
  if (!canvas || !context || !selection.value) return;
  pushHistory();
  context.clearRect(selection.value.x, selection.value.y, selection.value.width, selection.value.height);
  renderComposite();
}

const comfyModels = ref<ComfyCanvasModel[]>([]);
const mediaModels = shallowRef<NodeMediaModel[]>([]);
const modelsLoading = ref(false);
const modelError = ref("");
const preferredModelKey = ref("");
const globalPrompt = ref("");
const enhancePrompt = ref(false);
const enhancerReference = ref("");
const mjStyle = ref(false);
const usingMedia = ref(false);
const localProgress = ref<NodeGenerationProgress>();
const activeProgress = computed(() => usingMedia.value ? props.mediaProgress ?? localProgress.value : localProgress.value);
let catalogRequest: AbortController | undefined;
let generationRequest: AbortController | undefined;
const hasTextBoxes = computed(() => textBoxes.value.some(item => item.text.trim()));
const hasLayout = computed(() => !!(regions.value.length || hasTextBoxes.value || placedReferences.value.length));
const hasImageInput = computed(() => hasBaseImage.value || history.value.length > 0);
const baseReference = computed(() => props.references?.find(item => item.key === baseImageKey.value)?.label);
const mentionedLabels = computed(() => new Set([globalPrompt.value, ...regions.value.map(item => item.prompt)].join("\n").match(/图片[1-9]\d*/g)));
const requestedReferences = computed(() => (props.references ?? []).filter(item => item.label !== baseReference.value
  && (mentionedLabels.value.has(item.label) || placedReferences.value.some(layer => layer.key === item.key))));
const availableModels = computed(() => modelsForCanvas(comfyModels.value, mediaModels.value, {
  hasImage: hasImageInput.value,
  hasLayout: hasLayout.value,
  hasPlacements: placedReferences.value.length > 0,
  referenceCount: requestedReferences.value.length,
}));
const selectedModel = computed(() => {
  const items = availableModels.value;
  const defaultModelId = hasImageInput.value || requestedReferences.value.length ? "local-qwen-image-2-1" : "local-moss-image";
  return items.find(item => item.key === preferredModelKey.value) ?? items.find(item => item.model.modelId === defaultModelId) ?? items[0];
});
const modelKey = computed({ get: () => selectedModel.value?.key ?? "", set: value => { preferredModelKey.value = value; } });
const comfyVariant = computed(() => selectedModel.value?.kind === "comfy" ? selectedModel.value.variant : undefined);
const nativeMossLayout = computed(() => comfyVariant.value?.layoutProfile === "mossLayout");
const qwenLayout = computed(() => comfyVariant.value?.layoutProfile === "qwenEdit");
const canUseMj = computed(() => selectedModel.value?.kind === "comfy" && selectedModel.value.model.supportsMjStyle
  && !hasImageInput.value && !hasLayout.value && !requestedReferences.value.length);
watch(canUseMj, value => { if (!value) mjStyle.value = false; });
// ACT: 比例/分辨率选项必须定义在 selectedModel 之后，否则 watch 同步求值 source 时命中 TDZ
// （Cannot access 'X' before initialization）。
const ratioOptions = computed(() => {
  if (selectedModel.value?.kind === "media" && selectedModel.value.model.imageRatios?.length) {
    return selectedModel.value.model.imageRatios;
  }
  return defaultRatios;
});
const sizeOptions = computed(() => {
  if (selectedModel.value?.kind === "media" && selectedModel.value.model.imageSizes?.length) {
    return selectedModel.value.model.imageSizes;
  }
  return defaultSizes;
});
watch(sizeOptions, options => {
  if (!options.includes(outputSize.value)) outputSize.value = options[0] ?? "1K";
});
watch(ratioOptions, options => {
  if (outputRatio.value !== "auto" && !options.includes(outputRatio.value)) outputRatio.value = "auto";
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
  const blank = regions.value.findIndex(item => !item.prompt.trim());
  if (blank !== -1) return `请填写选区 ${blank + 1} 的提示词。`;
  const missing = [...mentionedLabels.value].find(label => !props.references?.some(item => item.label === label));
  return missing ? `请连接${missing}对应的参考图。` : "";
});
const canGenerate = computed(() => !busy.value && !!selectedModel.value && !!canvasWidth.value && !generationProblem.value
  && (!!globalPrompt.value.trim() || hasLayout.value));

async function listComfyModels(signal: AbortSignal): Promise<ComfyCanvasModel[]> {
  const response = await fetch("/api/comfy/status?catalog=region", { headers: { "x-toonflow-workspace": "1" }, signal });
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
    if (comfy.status === "fulfilled") comfyModels.value = comfy.value;
    if (media.status === "fulfilled") mediaModels.value = media.value;
    if (comfy.status === "rejected" || media.status === "rejected") {
      modelError.value = comfy.status === "rejected" && media.status === "rejected" ? "生图模型加载失败，请刷新重试。"
        : comfy.status === "rejected" ? "本地 ComfyUI 模型加载失败。" : "其他生图模型加载失败。";
    }
  } finally {
    catalogRequest = undefined;
    modelsLoading.value = false;
  }
}

function canvasWithContext(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("画布尚未就绪");
  return { canvas, context };
}

function composeSource(width: number, height: number) {
  const { canvas, context } = canvasWithContext(width, height);
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  for (const layer of layers.value) context.drawImage(layer.canvas, 0, 0);
  for (const layer of placedReferences.value) context.drawImage(layer.image, layer.x, layer.y, layer.width, layer.height);
  return canvas;
}

function referenceLabel(key: string) {
  return props.references?.find(reference => reference.key === key)?.label ?? "参考图";
}

async function placeReference(key: string) {
  if (busy.value || placedReferences.value.some(item => item.key === key)) return;
  referenceLoading.value = true;
  let url: string | undefined;
  try {
    const image = new Image();
    url = URL.createObjectURL(await props.readReference(key));
    image.src = url;
    await image.decode();
    if (disposed) return;
    const scale = Math.min(canvasWidth.value / image.naturalWidth, canvasHeight.value / image.naturalHeight) / 2;
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    placedReferences.value.push({ key, url, image, x: Math.round((canvasWidth.value - width) / 2), y: Math.round((canvasHeight.value - height) / 2), width, height });
    url = undefined;
    if (showResult.value) toggleResult();
  } catch (error) {
    if (!disposed) ElMessage.error(error instanceof Error ? error.message : "无法读取参考图");
  } finally {
    if (url) URL.revokeObjectURL(url);
    referenceLoading.value = false;
  }
}

function removePlacedReference(key: string) {
  const index = placedReferences.value.findIndex(item => item.key === key);
  if (index >= 0) URL.revokeObjectURL(placedReferences.value.splice(index, 1)[0]!.url);
}

function updatePlacement(layer: PlacedReference, key: keyof Rectangle, value: number | undefined) {
  if (value === undefined) return;
  Object.assign(layer, normalizeRegion({ ...layer, [key]: value }));
}

watch(() => props.references, current => {
  for (const item of [...placedReferences.value]) {
    if (!current?.some(reference => reference.key === item.key)) removePlacedReference(item.key);
  }
  if (!current?.some(reference => reference.key === enhancerReference.value)) enhancerReference.value = "";
});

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
  const context = canvasElement.value?.getContext("2d");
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

function canvasImageBlob(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => value ? resolve(value) : reject(new Error("无法导出画布图片")), "image/png");
  });
}

async function generate() {
  const selected = selectedModel.value;
  if (!selected || !canGenerate.value) return;
  const boxes = regions.value.map(({ x, y, width, height, prompt, character }) => ({ x, y, width, height, prompt: prompt.trim(), character }));
  const width = canvasWidth.value;
  const height = canvasHeight.value;
  const prompt = globalPrompt.value.trim();
  const layout = [...boxes, ...layoutTextBoxes()];
  const baseLabel = baseReference.value;
  const requested = requestedReferences.value;
  const placements = placedReferences.value.map(({ key, x, y, width, height }) => ({ label: referenceLabel(key), x, y, width, height }));
  const identity = getNodeModelIdentity(selected.model);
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
    const chosenRatio = outputRatio.value !== "auto" ? outputRatio.value : undefined;
    const chosenSize = outputSize.value || undefined;
    if (selected.kind === "comfy") {
      const { variant } = selected;
      const base = variant.requiresImage ? composeSource(width, height) : undefined;
      const input = base && boxes.length && variant.regionStrategy === "instructions" ? annotateSource(base, boxes) : base;
      const references = await Promise.all(requested.map(async item => ({ label: item.label, image: await readDataUrl(await props.readReference(item.key)) })));
      const enhancerImage = variant.layoutProfile === "mossLayout" && enhancePrompt.value && enhancerReference.value
        ? await readDataUrl(await props.readReference(enhancerReference.value)) : undefined;
      image = await runComfyCanvas({
        ...identity, prompt, image: input?.toDataURL("image/png"), hasBaseImage: hasImageInput.value,
        baseReference: baseLabel, references, placements, enhancerImage,
        enhancePrompt: variant.layoutProfile !== "generic" && enhancePrompt.value,
        regions: layout, imageWidth: width, imageHeight: height, mjStyle: canUseMj.value && mjStyle.value,
        ratio: chosenRatio, size: chosenSize,
      }, controller.signal, setProgress);
    } else {
      const base = selected.composeImage ? composeSource(width, height) : undefined;
      const input = base && layout.length ? annotateSource(base, layout) : base;
      const result = await props.generateMediaImage({
        ...identity,
        prompt: mediaCanvasPrompt({ prompt, boxes: layout, placements, baseReference: baseLabel, hasSourceImage: !!input, referenceLabels: requested.map(item => item.label), width, height }),
        image: input ? await canvasImageBlob(input) : undefined,
        referenceKeys: requested.map(item => item.key),
        ratio: chosenRatio ?? nearestCanvasRatio(selected.model, width, height),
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
    const cancelled = error instanceof DOMException && error.name === "AbortError";
    statusText.value = cancelled ? "已取消生成" : "生成未完成";
    if (!cancelled) ElMessage.error(error instanceof Error ? error.message : "图片生成失败");
  } finally {
    generating.value = false;
    usingMedia.value = false;
    generationRequest = undefined;
    localProgress.value = undefined;
    emit("progress", null);
  }
}

function addLayer() {
  const canvas = document.createElement("canvas");
  canvas.width = canvasWidth.value;
  canvas.height = canvasHeight.value;
  layers.value.push({ id: crypto.randomUUID(), name: `图层 ${layers.value.length + 1}`, canvas });
  activeLayer.value = layers.value.length - 1;
}

function removeLayer() {
  if (layers.value.length <= 1) return;
  layers.value.splice(activeLayer.value, 1);
  activeLayer.value = Math.max(0, activeLayer.value - 1);
  renderComposite();
}

function selectLayer(index: number) {
  activeLayer.value = index;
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

</script>

<style lang="scss">
.freeCanvasDialog {
  .el-dialog__body { padding: 0; }
}

.freeCanvasEditor {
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

    .textBox, .placedReference, .regionNumber { cursor: inherit; }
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

  .placedReference {
    position: absolute;
    pointer-events: none;

    &.movable { cursor: move; pointer-events: auto; }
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

  .stageStatus {
    position: absolute;
    bottom: 8px;
    left: 8px;
    padding: 2px 8px;
    border-radius: 4px;
    background: #0009;
    color: #fff;
    font-size: 11px;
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
    .blockButton { width: 100%; margin: 0; }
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

  .selectionActions, .layerActions, .textActions, .referenceActions { display: flex; flex-wrap: wrap; gap: 6px; }

  .referenceActions .el-button { margin-inline-start: 0; }

  .layerList {
    display: grid;
    gap: 4px;
    max-height: 180px;
    overflow-y: auto;

    .layerItem {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 6px;
      border: 1px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--el-text-color-regular);
      font-size: 12px;
      text-align: left;
      cursor: pointer;

      &.active { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
    }
  }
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

/* 模型标签样式 */
.mj-tag, .moss-tag, .qwen-tag {
  margin-left: 4px;
  padding: 1px 4px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 500;
}
.mj-tag {
  background-color: var(--el-color-warning-light-9);
  color: var(--el-color-warning);
  border: 1px solid var(--el-color-warning-light-8);
}
.moss-tag {
  background-color: var(--el-color-success-light-9);
  color: var(--el-color-success);
  border: 1px solid var(--el-color-success-light-8);
}
.qwen-tag {
  background-color: var(--el-color-info-light-9);
  color: var(--el-color-info);
  border: 1px solid var(--el-color-info-light-8);
}
</style>
