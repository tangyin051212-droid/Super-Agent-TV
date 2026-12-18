<template>
  <teleport to="body">
    <div v-if="modelValue" class="freeBoard" role="dialog" aria-modal="true" :aria-label="title" :aria-busy="sending || importing" @keydown.stop="editorKeyDown" @paste="handlePaste">
      <header class="fbHeader">
        <div class="fbTitle">
          <button type="button" class="fbIcon" aria-label="返回工作区" title="返回工作区" :disabled="sending || importing" @click="closeEditor"><icon-arrow-left :size="19" /></button>
          <strong>{{ title }}</strong>
        </div>
        <div class="fbTools" role="toolbar" aria-label="绘制工具">
          <el-tooltip v-for="item in toolList" :key="item.value" :content="`${item.label}（${item.key}）`" :showArrow="false" :hideAfter="0">
            <button type="button" class="fbTool" :class="{ active: tool === item.value }" :aria-label="item.label" :aria-pressed="tool === item.value" @click="tool = item.value">
              <component :is="item.icon" :size="18" aria-hidden="true" />
            </button>
          </el-tooltip>
          <span class="fbSplit" />
          <el-tooltip content="撤销（Ctrl+Z）" :showArrow="false" :hideAfter="0"><button type="button" class="fbTool" aria-label="撤销" :disabled="!past.length" @click="undo"><icon-arrow-back-up :size="18" aria-hidden="true" /></button></el-tooltip>
          <el-tooltip content="重做（Ctrl+Y）" :showArrow="false" :hideAfter="0"><button type="button" class="fbTool" aria-label="重做" :disabled="!future.length" @click="redo"><icon-arrow-forward-up :size="18" aria-hidden="true" /></button></el-tooltip>
        </div>
        <div class="fbHeaderActions">
          <button type="button" class="fbIcon" :class="{ active: leftOpen }" :aria-expanded="leftOpen" aria-controls="freeBoardLayers" aria-label="图层面板" title="图层面板" @click="togglePanel('left')"><icon-layout-sidebar :size="19" /></button>
          <button type="button" class="fbIcon" :class="{ active: rightOpen }" :aria-expanded="rightOpen" aria-controls="freeBoardProperties" aria-label="属性面板" title="属性面板" @click="togglePanel('right')"><icon-layout-sidebar-right :size="19" /></button>
          <el-tooltip :disabled="!problem" :content="problem" placement="bottom" :showArrow="false"><span><el-button type="primary" :icon="IconArrowUpRight" :loading="sending" :disabled="!!problem || importing" @click="sendToCanvas">发送到画布</el-button></span></el-tooltip>
        </div>
      </header>
      <div class="fbBody">
        <aside v-if="leftOpen" id="freeBoardLayers" class="fbSide fbLeft" :style="{ '--panelWidth': `${leftWidth}px` }" aria-label="图层">
          <div class="fbPanelScroll">
          <div class="fbSideHead"><h2>图层</h2><button type="button" class="fbIcon" aria-label="添加图片" title="添加本地图片" :disabled="importing || sending" @click="fileInput?.click()"><icon-photo-plus :size="18" /></button></div>
          <input ref="fileInput" hidden type="file" accept="image/*" multiple @change="pickImages" />
          <button type="button" class="fbImport" :disabled="importing || sending" @click="importSelectedImages"><icon-stack :size="16" />导入工作区选中的图片</button>
          <div class="fbBaseSlot" :class="{ dropping: draggingLayer && baseDragOver }" @dragover="dragOverBase" @dragleave.self="baseDragOver = false" @drop="dropBase">
            <img v-if="baseLayer?.image" class="fbBaseImage" :src="baseLayer.image.src" alt="" draggable="false" />
            <icon-photo v-else :size="27" aria-hidden="true" />
            <div><strong>画板底图</strong><span>{{ baseLayer?.image?.name || '将图片图层拖到此处' }}</span></div>
            <button v-if="baseLayer" type="button" class="fbIcon" aria-label="选中底图" title="选中底图" @click="select(baseLayer.id)"><icon-focus-centered :size="17" /></button>
          </div>
          <p v-if="!board.layers.length" class="fbHint">可拖入或粘贴图片，也可以先绘制选框和文字框。</p>
          <ul class="fbLayers">
            <li v-for="item in layerList" :key="item.layer.id" :class="{ active: item.layer.id === selected, muted: item.layer.hidden }" :draggable="!!item.layer.image" @dragstart="startLayerDrag($event, item.layer)" @dragend="clearLayerDrag">
              <button type="button" class="fbLayerSelect" :aria-pressed="item.layer.id === selected" @click="select(item.layer.id)">
                <img v-if="item.layer.image" class="fbThumb" :src="item.layer.image.src" alt="" draggable="false" />
                <span v-else class="fbThumb" :style="{ '--layerColor': item.color }"><component :is="item.layer.kind === 'text' ? IconTextSize : IconSquareDashed" :size="16" /></span>
                <span class="fbName"><strong>{{ layerLabel(item.layer) }}</strong><small>{{ item.layer.image ? `${boardImageLabel(item.layer.image)}${item.layer.id === baseLayer?.id ? ' · 底图' : ''}` : item.num ? `选框 ${item.num}` : '已隐藏' }}</small></span>
              </button>
              <button type="button" class="fbMini" :aria-label="item.layer.hidden ? '显示图层' : '隐藏图层'" :title="item.layer.hidden ? '显示图层' : '隐藏图层'" @click="changeLayer({ hidden: !item.layer.hidden }, item.layer.id)"><component :is="item.layer.hidden ? IconEyeOff : IconEye" :size="15" /></button>
              <button type="button" class="fbMini" aria-label="删除图层" title="删除图层" @click="deleteLayer(item.layer.id)"><icon-trash :size="15" /></button>
            </li>
          </ul>
          </div>
          <button type="button" class="fbResize" aria-label="调整图层栏宽度" @pointerdown="startPanelResize($event, 'left')" @pointermove="resizePanel" @pointerup="finishPanelResize" @lostpointercapture="finishPanelResize" @keydown="resizePanelWithKeys($event, 'left')" />
        </aside>
        <section
          ref="viewportEl"
          class="fbViewport"
          :class="{ panning: isPanning || tool === 'pan' || spacePressed, drawingTool: tool === 'object' || tool === 'text', dropping }"
          tabindex="0"
          @pointerdown="viewportPointerDown"
          @pointermove="viewportPointerMove"
          @pointerup="viewportPointerUp"
          @pointercancel="cancelPointer"
          @dragover.prevent="dropping = true"
          @dragleave.self="dropping = false"
          @drop.prevent="handleDrop">
          <div ref="boardEl" class="fbBoard" :style="boardStyle">
            <canvas ref="canvasEl" class="fbCanvas" aria-label="自由画布预览" />
            <div
              v-for="item in hitLayers"
              :key="item.layer.id"
              class="fbLayer"
              :class="{ selected: item.layer.id === selected, imageLayer: item.layer.kind === 'image' }"
              :style="rectStyle(item.rect)"
              @pointerdown="startLayer($event, item.layer)">
              <template v-if="item.layer.id === selected && tool === 'select'">
                <i v-for="corner in corners" :key="corner" class="fbHandle" :class="corner" @pointerdown="startLayer($event, item.layer, corner)" />
              </template>
            </div>
            <div v-if="draft" class="fbDraft" :style="rectStyle(draft)"><span>{{ boxCount + 1 }}</span></div>
            <div v-if="!board.layers.length && !draft && tool === 'select'" class="fbEmpty">
              <icon-photo-ai :size="34" aria-hidden="true" />
              <strong>拖入一张图片</strong>
              <span>也可以先画选框，规划画面布局</span>
            </div>
          </div>
          <div class="fbViewActions fbTools" @pointerdown.stop>
            <button type="button" class="fbTool" aria-label="缩小" @click="zoomBy(1 / 1.25)"><icon-minus :size="16" /></button>
            <button type="button" class="fbZoom" aria-label="适应窗口" title="适应窗口" @click="resetView">{{ Math.round(view.zoom * 100) }}%</button>
            <button type="button" class="fbTool" aria-label="放大" @click="zoomBy(1.25)"><icon-plus :size="16" /></button>
            <span class="fbSplit" />
            <button type="button" class="fbTool" aria-label="重置视图" title="重置视图" @click="resetView"><icon-focus-centered :size="17" /></button>
          </div>
          <div class="fbStatus" aria-live="polite">{{ width }} × {{ height }} · {{ boxCount }} 个选框</div>
        </section>
        <aside v-if="rightOpen" id="freeBoardProperties" class="fbSide fbRight" :style="{ '--panelWidth': `${rightWidth}px` }" aria-label="属性">
          <div class="fbPanelScroll">
          <div class="fbSideHead"><h2>属性</h2></div>
          <section class="fbGroup">
            <strong>画板尺寸</strong>
            <div class="fbRow">
              <el-select :modelValue="ratio" aria-label="画板比例" placeholder="当前比例" size="small" @change="applyRatio">
                <el-option v-for="key in ratioKeys" :key="key" :label="key" :value="key" />
              </el-select>
              <el-select :modelValue="resolution" aria-label="画板分辨率" placeholder="自定义" size="small" @change="applyResolution">
                <el-option v-for="size in boardResolutionSizes" :key="size" :label="size" :value="size" />
              </el-select>
            </div>
            <details class="fbDetails">
              <summary>自定义宽高</summary>
              <div class="fbRow"><el-input-number :modelValue="width" aria-label="画板宽度" size="small" :min="256" :max="4096" :step="8" :controls="false" @change="value => resizeBoard(value, height)" /><span>×</span><el-input-number :modelValue="height" aria-label="画板高度" size="small" :min="256" :max="4096" :step="8" :controls="false" @change="value => resizeBoard(width, value)" /></div>
            </details>
          </section>
          <section class="fbGroup">
            <strong>全局编辑指令</strong>
            <textarea ref="globalPromptEl" class="fbTextarea" aria-label="全局编辑指令" :value="boardState.prompt" :placeholder="DEFAULT_EDIT_PROMPT" rows="3" @focus="promptTarget = 'global'" @input="updateGlobalPrompt" />
          </section>
          <section v-if="layer" class="fbGroup">
            <strong>{{ layer.kind === 'image' ? '图片属性' : layer.kind === 'text' ? '文字框属性' : '选框属性' }}</strong>
            <template v-if="layer.kind !== 'image'">
              <label v-if="layer.kind === 'text'" class="fbField"><span>文字内容</span><el-input :modelValue="layer.text" type="textarea" :rows="2" placeholder="框内要出现的文字" @input="value => changeLayer({ text: value }, undefined, 'text:' + layer?.id)" /></label>
              <div v-if="layer.kind === 'text'" class="fbTypography">
                <el-input :modelValue="layer.fontFamily" aria-label="字体名称" size="small" placeholder="字体名称" @input="value => changeLayer({ fontFamily: value }, undefined, 'font:' + layer?.id)" />
                <div class="fbRow">
                  <el-input-number :modelValue="layer.fontSize" aria-label="字号" placeholder="自动字号" size="small" :min="8" :max="320" :controls="false" @change="value => changeLayer({ fontSize: value })" />
                  <el-input-number :modelValue="layer.lineHeight ?? 1.4" aria-label="行距" size="small" :min="1" :max="3" :step="0.1" :controls="false" @change="value => changeLayer({ lineHeight: value })" />
                  <el-color-picker :modelValue="layer.textColor ?? '#24231e'" aria-label="文字颜色" size="small" @change="value => changeLayer({ textColor: value ?? undefined })" />
                </div>
                <div class="fbTextTools" role="toolbar" aria-label="文字样式">
                  <button type="button" class="fbIcon" :class="{ active: layer.bold }" :aria-pressed="!!layer.bold" aria-label="粗体" title="粗体" @click="changeLayer({ bold: !layer.bold })"><icon-bold :size="16" /></button>
                  <button type="button" class="fbIcon" :class="{ active: layer.italic }" :aria-pressed="!!layer.italic" aria-label="斜体" title="斜体" @click="changeLayer({ italic: !layer.italic })"><icon-italic :size="16" /></button>
                  <button v-for="item in textAlignments" :key="item.value" type="button" class="fbIcon" :class="{ active: (layer.textAlign ?? 'left') === item.value }" :aria-pressed="(layer.textAlign ?? 'left') === item.value" :aria-label="item.label" :title="item.label" @click="changeLayer({ textAlign: item.value })"><component :is="item.icon" :size="16" /></button>
                </div>
              </div>
              <div class="fbFieldInline"><span>标注颜色</span><el-color-picker :modelValue="boxColor(layer, numbers.get(layer.id))" aria-label="标注颜色" size="small" @change="value => changeLayer({ color: value ?? undefined })" /></div>
            </template>
            <template v-else>
              <div class="fbImageActions">
                <el-button size="small" @click="fitLayer(false)">居中</el-button>
                <el-button size="small" @click="fitLayer(true)">铺满</el-button>
                <el-button v-if="layer.id !== baseLayer?.id" size="small" @click="setBase(layer)">设为底图</el-button>
              </div>
            </template>
            <label class="fbField"><span>{{ layer.kind === 'image' ? '图片用途' : '区域指令' }}</span><textarea ref="layerPromptEl" class="fbTextarea" :value="layer.description" rows="2" :placeholder="layer.kind === 'image' ? '例如：参考这张图的服饰' : '例如：把衣服换成红色风衣'" @focus="promptTarget = layer.id" @input="updateLayerPrompt" /></label>
            <div class="fbRect">
              <label v-for="field in rectFields" :key="field[0]"><span>{{ field[1] }}</span>
                <el-input-number :modelValue="selectedPixels?.[field[0]]" size="small" :step="1" :controls="false" @change="value => setPixel(field[0], value)" />
              </label>
            </div>
          </section>
          <section v-if="referenceImages.length" class="fbGroup">
            <strong>插入参考图</strong>
            <div class="fbReferenceList"><button v-for="refImage in referenceImages" :key="refImage.id" type="button" class="fbReference" :title="refImage.name" @mousedown.prevent @click="insertReference(refImage)">{{ boardImageLabel(refImage) }}</button></div>
          </section>
          <section class="fbGroup">
            <details class="fbDetails"><summary>查看发送内容</summary><pre class="fbPrompt">{{ finalPrompt }}</pre></details>
            <p v-if="problem" class="fbProblem" role="status">{{ problem }}</p>
          </section>
          </div>
          <button type="button" class="fbResize" aria-label="调整属性栏宽度" @pointerdown="startPanelResize($event, 'right')" @pointermove="resizePanel" @pointerup="finishPanelResize" @lostpointercapture="finishPanelResize" @keydown="resizePanelWithKeys($event, 'right')" />
        </aside>
      </div>
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { ElMessage } from "element-plus";
import {
  IconAlignCenter, IconAlignLeft, IconAlignRight, IconArrowBackUp, IconArrowForwardUp, IconArrowUpRight,
  IconEye, IconEyeOff, IconHandStop, IconPointer, IconSquareDashed, IconTextSize,
} from "@tabler/icons-vue";
import {
  boardImageLabel, boardPresets, boardResolutionDimensions, boardResolutionSizes, boxColor, boxNumbers, buildEditPrompt, clamp,
  collectBoardReferences, composeBoardBlob, coverImageRect, createBoardState, createLayer, DEFAULT_EDIT_PROMPT,
  drawBoard, fitBoardDimensions, fittedImageRect, getBaseLayer, getBoardResolution, loadImages, moveLayer, orderedLayers, readBoardImage, resizeLayer,
  toPixels, validateBoard, zoomAt, type BoardCorner, type BoardImage, type BoardLayer, type BoardPoint, type BoardRect, type BoardSnapshot, type BoardView,
} from "../freeBoard";

const props = withDefaults(defineProps<{
  modelValue: boolean;
  title?: string;
  send: (payload: { image: File; prompt: string; references: File[] }) => Promise<void>;
  loadSelectedImages: () => Promise<File[]>;
}>(), { title: "布局参考" });
const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();

type Tool = "select" | "pan" | "object" | "text";
const toolList = [
  { value: "select", label: "选择 / 移动", key: "V", icon: IconPointer },
  { value: "pan", label: "平移画布", key: "H", icon: IconHandStop },
  { value: "object", label: "选框", key: "R", icon: IconSquareDashed },
  { value: "text", label: "文字框", key: "T", icon: IconTextSize },
] as const;
const corners: BoardCorner[] = ["nw", "ne", "sw", "se"];
const rectFields = [["x", "左"], ["y", "上"], ["width", "宽"], ["height", "高"]] as const;
const minZoom = 0.1;
const maxZoom = 8;
const textAlignments = [
  { value: "left", label: "左对齐", icon: IconAlignLeft },
  { value: "center", label: "居中对齐", icon: IconAlignCenter },
  { value: "right", label: "右对齐", icon: IconAlignRight },
] as const;

const boardState = shallowRef(createBoardState());
const board = computed(() => boardState.value.board);
const width = computed(() => boardState.value.width);
const height = computed(() => boardState.value.height);
const tool = ref<Tool>("select");
const selected = ref<string>();
const view = ref<BoardView>({ zoom: 1, x: 0, y: 0 });
const viewportEl = ref<HTMLElement>();
const boardEl = ref<HTMLElement>();
const canvasEl = ref<HTMLCanvasElement>();
const fileInput = ref<HTMLInputElement>();
const globalPromptEl = ref<HTMLTextAreaElement>();
const layerPromptEl = ref<HTMLTextAreaElement>();
const promptTarget = ref("global");
const viewportSize = ref({ width: 0, height: 0 });
const movement = ref<BoardRect>();
const draft = ref<BoardRect>();
const spacePressed = ref(false);
const isPanning = ref(false);
const dropping = ref(false);
const sending = ref(false);
const importing = ref(false);
const draggingLayer = ref<string>();
const baseDragOver = ref(false);
const resolution = computed(() => getBoardResolution(width.value, height.value));
const ratioKeys = Object.keys(boardPresets) as (keyof typeof boardPresets)[];
const ratio = computed(() => ratioKeys.find(key => {
  if (!resolution.value) {
    const [w, h] = key.split(":").map(Number) as [number, number];
    return w * height.value === h * width.value;
  }
  const [w, h] = boardResolutionDimensions(key, resolution.value);
  return w === width.value && h === height.value;
}));
const leftOpen = ref(true);
const rightOpen = ref(true);
const leftWidth = ref(246);
const rightWidth = ref(324);
const past = shallowRef<BoardSnapshot[]>([]);
const future = shallowRef<BoardSnapshot[]>([]);
let lastKey = "";
let lastTime = 0;
let referenceIndex = 0;
let disposed = false;
let panelResize: { side: "left" | "right"; pointerId: number; x: number; width: number } | undefined;

let drag: { id: string; pointerId: number; image: boolean; corner?: BoardCorner; startX: number; startY: number; rect: BoardRect; next?: BoardRect } | undefined;
let drawing: { pointerId: number; kind: "object" | "text"; startX: number; startY: number; rect: BoardRect } | undefined;
let pan: { pointerId: number; startX: number; startY: number; originX: number; originY: number } | undefined;
const touches = new Map<number, BoardPoint>();
let pinch: { view: BoardView; center: BoardPoint; distance: number } | undefined;
const imageCache = new Map<string, Promise<HTMLImageElement>>();
const sourceImages = new Map<string, { file: File; url: string }>();

// ---------- 派生状态 ----------
const layer = computed(() => board.value.layers.find(item => item.id === selected.value));
const baseLayer = computed(() => getBaseLayer(board.value));
const numbers = computed(() => boxNumbers(board.value));
const boxCount = computed(() => numbers.value.size);
const previewBoard = computed(() => movement.value && selected.value
  ? { ...board.value, layers: board.value.layers.map(item => item.id === selected.value ? { ...item, ...movement.value } : item) }
  : board.value);
const hitLayers = computed(() => orderedLayers(previewBoard.value).map(item => ({ layer: item, rect: item })));
const layerList = computed(() => [...board.value.layers].reverse().map(item => ({ layer: item, num: numbers.value.get(item.id), color: boxColor(item, numbers.value.get(item.id)) })));
const referenceImages = computed(() => board.value.layers.flatMap(item => item.image ? [item.image] : []));
const selectedPixels = computed(() => layer.value && toPixels(layer.value, width.value, height.value));
const problem = computed(() => validateBoard(board.value, width.value, height.value, boardState.value.prompt));
const finalPrompt = computed(() => problem.value ? "" : buildEditPrompt(boardState.value.prompt, board.value, width.value, height.value));
const baseSize = computed(() => {
  const availW = Math.max(120, (viewportSize.value.width || 720) - 72);
  const availH = Math.max(120, (viewportSize.value.height || 540) - 72);
  const scale = Math.min(availW / width.value, availH / height.value);
  return { width: width.value * scale, height: height.value * scale };
});
const boardStyle = computed(() => ({
  width: `${baseSize.value.width}px`, height: `${baseSize.value.height}px`,
  marginLeft: `${-baseSize.value.width / 2}px`, marginTop: `${-baseSize.value.height / 2}px`,
  transform: `translate3d(${view.value.x}px, ${view.value.y}px, 0) scale(${view.value.zoom})`,
  "--inv": String(1 / view.value.zoom),
}));
const rectStyle = (rect: BoardRect) => ({ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` });
const layerLabel = (item: BoardLayer) => item.kind === "text" ? item.text || "文字框" : item.kind === "object" ? item.description || "矩形选框" : item.image?.name || "图片";

// ---------- 历史 ----------
function commit(patch: Partial<BoardSnapshot>, key = "") {
  if (sending.value || Object.entries(patch).every(([field, value]) => boardState.value[field as keyof BoardSnapshot] === value)) return;
  const now = Date.now();
  if (!(key && key === lastKey && now - lastTime < 600)) past.value = [...past.value.slice(-49), boardState.value];
  future.value = [];
  lastKey = key; lastTime = now;
  boardState.value = { ...boardState.value, ...patch, prompt: patch.prompt ?? boardState.value.prompt };
  releaseUnusedImages();
}
function restore(target: BoardSnapshot) {
  boardState.value = { ...target, prompt: target.prompt ?? "" };
  lastKey = "";
  if (selected.value && !target.board.layers.some(item => item.id === selected.value)) selected.value = undefined;
}
function undo() {
  if (sending.value) return;
  const target = past.value.at(-1);
  if (!target) return;
  future.value = [...future.value, boardState.value];
  past.value = past.value.slice(0, -1);
  restore(target);
}
function redo() {
  if (sending.value) return;
  const target = future.value.at(-1);
  if (!target) return;
  past.value = [...past.value, boardState.value];
  future.value = future.value.slice(0, -1);
  restore(target);
}

function releaseUnusedImages() {
  const retained = new Set([boardState.value, ...past.value, ...future.value].flatMap(state => state.board.layers.flatMap(item => item.image ? [item.image.id] : [])));
  for (const [id, source] of sourceImages) {
    if (retained.has(id)) continue;
    URL.revokeObjectURL(source.url);
    sourceImages.delete(id);
    imageCache.delete(id);
  }
}

// ---------- 图层操作 ----------
function changeLayer(patch: Partial<BoardLayer>, id = selected.value, key = "") {
  if (!id || sending.value) return;
  commit({ board: { ...board.value, layers: board.value.layers.map(item => item.id === id ? { ...item, ...patch } : item) } }, key);
}
function deleteLayer(id = selected.value) {
  if (sending.value) return;
  const target = board.value.layers.find(item => item.id === id);
  if (!target) return;
  const layers = board.value.layers.filter(item => item.id !== id);
  commit({ board: { ...board.value, layers, baseImageId: board.value.baseImageId === id ? undefined : board.value.baseImageId } });
  if (selected.value === id) selected.value = undefined;
}
function select(id: string) {
  selected.value = id;
  promptTarget.value = "global";
  viewportEl.value?.focus({ preventScroll: true });
}
function setPixel(field: keyof BoardRect, value: number | null | undefined) {
  if (!layer.value || value == null || !Number.isFinite(value)) return;
  const total = field === "x" || field === "width" ? width.value : height.value;
  const isSize = field === "width" || field === "height";
  const rect = { ...layer.value, [field]: clamp(value / total, isSize ? 1 / total : -4, 4) };
  const image = layer.value.kind === "image";
  if (!image) {
    rect.width = Math.min(rect.width, 1);
    rect.height = Math.min(rect.height, 1);
  }
  changeLayer(moveLayer(rect, 0, 0, image, width.value, height.value), layer.value.id, `px:${field}:${layer.value.id}`);
}
function setBase(target: BoardLayer) {
  const image = target.image;
  if (!image || sending.value) return;
  const previous = baseLayer.value?.id;
  const layers = board.value.layers.map(item => item.id === target.id
    ? { ...item, hidden: false, ...coverImageRect(image.naturalWidth, image.naturalHeight, width.value, height.value) }
    : item.id === previous ? { ...item, hidden: true } : item);
  commit({ board: { ...board.value, baseImageId: target.id, layers } });
  select(target.id);
}
function fitLayer(fill: boolean) {
  const image = layer.value?.image;
  if (!image) return;
  const size = [image.naturalWidth, image.naturalHeight, width.value, height.value] as const;
  changeLayer({ ...(fill ? coverImageRect(...size) : fittedImageRect(...size, 1)), hidden: false });
}
function resizeBoard(w: number | undefined, h: number | undefined) {
  if (!w || !h || sending.value || (w === width.value && h === height.value)) return;
  const layers = board.value.layers.map(item => {
    if (!item.image) return item;
    const rect = item.id === baseLayer.value?.id
      ? coverImageRect(item.image.naturalWidth, item.image.naturalHeight, w, h)
      : fittedImageRect(item.width * width.value, item.height * height.value, w, h, Math.max(item.width, item.height), item.x + item.width / 2, item.y + item.height / 2);
    return { ...item, ...rect };
  });
  commit({ board: { ...board.value, layers }, width: w, height: h }, "size");
}
function applyRatio(key: keyof typeof boardPresets) {
  resizeBoard(...boardResolutionDimensions(key, resolution.value ?? "1K"));
}
function applyResolution(size: (typeof boardResolutionSizes)[number]) {
  const key = ratio.value;
  resizeBoard(...(key ? boardResolutionDimensions(key, size) : fitBoardDimensions(width.value, height.value, size)));
}

function updateGlobalPrompt(event: Event) {
  commit({ prompt: (event.target as HTMLTextAreaElement).value }, "prompt");
}
function updateLayerPrompt(event: Event) {
  changeLayer({ description: (event.target as HTMLTextAreaElement).value }, undefined, `desc:${selected.value}`);
}
async function insertReference(image: BoardImage) {
  if (sending.value) return;
  const target = layer.value?.id === promptTarget.value ? layer.value : undefined;
  const input = target ? layerPromptEl.value : globalPromptEl.value;
  const prompt = target?.description ?? boardState.value.prompt;
  const start = input?.selectionStart ?? prompt.length;
  const end = input?.selectionEnd ?? start;
  const label = boardImageLabel(image);
  const left = prompt.slice(0, start);
  const right = prompt.slice(end);
  const insert = `${left && !/\s$/.test(left) ? ' ' : ''}${label}${/^\s/.test(right) ? '' : ' '}`;
  const value = left + insert + right;
  if (target) changeLayer({ description: value }, target.id);
  else commit({ prompt: value });
  await nextTick();
  input?.focus();
  input?.setSelectionRange(start + insert.length, start + insert.length);
}

async function addFiles(files: File[], at?: BoardPoint) {
  const images = files.filter(file => file.type.startsWith("image/"));
  if (!images.length) { if (files.length) ElMessage.warning("自由画布仅支持图片"); return; }
  const loaded: { image: BoardImage; file: File }[] = [];
  for (const file of images) {
    try {
      const image = await readBoardImage(file);
      if (disposed) { URL.revokeObjectURL(image.src); break; }
      image.referenceIndex = ++referenceIndex;
      loaded.push({ image, file });
    } catch (error) { ElMessage.error(error instanceof Error ? error.message : "图片读取失败"); }
  }
  if (disposed) {
    for (const { image } of loaded) URL.revokeObjectURL(image.src);
    return;
  }
  if (!loaded.length) return;
  let { width: w, height: h } = boardState.value;
  let baseImageId = board.value.baseImageId;
  const hasBase = !!baseLayer.value;
  const layers = [...board.value.layers];
  for (const [index, { image, file }] of loaded.entries()) {
    sourceImages.set(image.id, { file, url: image.src });
    if (!hasBase && index === 0) {
      if (!layers.length && past.value.length === 0) [w, h] = fitBoardDimensions(image.naturalWidth, image.naturalHeight, resolution.value ?? "1K");
      const next = createLayer("image", coverImageRect(image.naturalWidth, image.naturalHeight, w, h), image);
      baseImageId = next.id;
      layers.push(next);
    } else {
      const point = at ?? { x: 0.5, y: 0.5 };
      const rect = fittedImageRect(image.naturalWidth, image.naturalHeight, w, h, 0.5, clamp(point.x + index * 0.03, 0.1, 0.9), clamp(point.y + index * 0.03, 0.1, 0.9));
      layers.push({ ...createLayer("image", rect, image), hidden: !at });
    }
  }
  commit({ board: { ...board.value, layers, baseImageId }, width: w, height: h });
  select((!at && !hasBase ? baseImageId : layers.at(-1)?.id) ?? layers[0]!.id);
  if (!hasBase) resetView();
}
async function importImages(load: () => Promise<File[]>, at?: BoardPoint) {
  if (importing.value || sending.value) return;
  importing.value = true;
  try {
    const files = await load();
    if (!disposed) await addFiles(files, at);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "图片导入失败");
  } finally {
    importing.value = false;
  }
}
function pickImages(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  void importImages(async () => files);
}
function importSelectedImages() {
  void importImages(props.loadSelectedImages);
}
function startLayerDrag(event: DragEvent, item: BoardLayer) {
  if (!item.image || !event.dataTransfer || sending.value) return;
  draggingLayer.value = item.id;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("application/x-super-agent-tv-free-board-layer", item.id);
}
function clearLayerDrag() {
  draggingLayer.value = undefined;
  baseDragOver.value = false;
  dropping.value = false;
}
function dragOverBase(event: DragEvent) {
  if (!draggingLayer.value || sending.value) return;
  event.preventDefault();
  baseDragOver.value = true;
}
function dropBase(event: DragEvent) {
  if (!draggingLayer.value) return;
  event.preventDefault();
  const item = board.value.layers.find(entry => entry.id === draggingLayer.value);
  if (item) setBase(item);
  clearLayerDrag();
}
function handleDrop(event: DragEvent) {
  dropping.value = false;
  if (sending.value) return;
  const point = stagePoint(event.clientX, event.clientY) ?? undefined;
  const item = board.value.layers.find(entry => entry.id === draggingLayer.value);
  if (item?.image && point) {
    changeLayer({ hidden: false, ...fittedImageRect(item.image.naturalWidth, item.image.naturalHeight, width.value, height.value, 0.5, point.x, point.y) }, item.id);
    select(item.id);
    clearLayerDrag();
    return;
  }
  const files = Array.from(event.dataTransfer?.files ?? []);
  if (files.length) void importImages(async () => files, point);
}
function handlePaste(event: ClipboardEvent) {
  if (event.target instanceof Element && event.target.closest("input,textarea,[contenteditable=true]")) return;
  const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith("image/"));
  if (!files.length) return;
  event.preventDefault();
  void importImages(async () => files);
}

// ---------- 视口 ----------
function resetView() {
  view.value = { zoom: 1, x: 0, y: 0 };
}
function togglePanel(side: "left" | "right") {
  const [current, other] = side === "left" ? [leftOpen, rightOpen] : [rightOpen, leftOpen];
  current.value = !current.value;
  if (current.value && window.innerWidth <= 780) other.value = false;
}
function setPanelWidth(side: "left" | "right", width: number) {
  const target = side === "left" ? leftWidth : rightWidth;
  const maxWidth = Math.min(side === "left" ? 420 : 520, window.innerWidth / 2);
  target.value = clamp(width, 208, Math.max(maxWidth, 208));
}
function startPanelResize(event: PointerEvent, side: "left" | "right") {
  if (event.button !== 0) return;
  event.preventDefault();
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  panelResize = { side, pointerId: event.pointerId, x: event.clientX, width: (side === "left" ? leftWidth : rightWidth).value };
}
function resizePanel(event: PointerEvent) {
  if (panelResize?.pointerId !== event.pointerId) return;
  const { side, x, width } = panelResize;
  setPanelWidth(side, width + (event.clientX - x) * (side === "left" ? 1 : -1));
}
function finishPanelResize(event: PointerEvent) {
  if (panelResize?.pointerId === event.pointerId) panelResize = undefined;
}
function resizePanelWithKeys(event: KeyboardEvent, side: "left" | "right") {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  event.stopPropagation();
  const width = (side === "left" ? leftWidth : rightWidth).value;
  const direction = (event.key === "ArrowRight" ? 1 : -1) * (side === "left" ? 1 : -1);
  setPanelWidth(side, width + 16 * direction);
}
function stagePoint(clientX: number, clientY: number, limit = true) {
  const bounds = boardEl.value?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return null;
  const x = (clientX - bounds.left) / bounds.width, y = (clientY - bounds.top) / bounds.height;
  if (!limit && (x < 0 || y < 0 || x > 1 || y > 1)) return null;
  return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
}
function viewPoint(clientX: number, clientY: number): BoardPoint {
  const rect = viewportEl.value?.getBoundingClientRect();
  return rect ? { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) } : { x: 0, y: 0 };
}
function zoomBy(factor: number, clientX?: number, clientY?: number) {
  const next = clamp(view.value.zoom * factor, minZoom, maxZoom);
  if (next === view.value.zoom) return;
  const focus = clientX !== undefined && clientY !== undefined ? viewPoint(clientX, clientY) : { x: 0, y: 0 };
  view.value = zoomAt(view.value, next, focus);
}
function onWheel(event: WheelEvent) {
  const delta = event.deltaY || event.deltaX;
  if (!delta) return;
  event.preventDefault();
  if (drag || drawing || pan || pinch) return;
  const pixels = event.deltaMode === 1 ? delta * 16 : event.deltaMode === 2 ? delta * (viewportEl.value?.clientHeight ?? 600) : delta;
  zoomBy(Math.pow(1.18, -pixels / 120), event.clientX, event.clientY);
}
function touchGeometry() {
  const [a, b] = touches.values();
  if (!a || !b) return;
  return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}
function trackTouch(event: PointerEvent) {
  if (event.pointerType !== "touch") return false;
  touches.set(event.pointerId, viewPoint(event.clientX, event.clientY));
  viewportEl.value?.setPointerCapture(event.pointerId);
  if (touches.size < 2) return false;
  resetGesture();
  const geometry = touchGeometry();
  pinch = geometry ? { ...geometry, view: view.value } : undefined;
  return true;
}
function viewportPointerDown(event: PointerEvent) {
  if (trackTouch(event) || sending.value) return;
  const panWithTouch = event.pointerType === "touch" && tool.value === "select";
  if (event.button === 1 || (event.button === 0 && (spacePressed.value || tool.value === "pan" || panWithTouch))) {
    if (drag || drawing || pan) return;
    event.preventDefault();
    viewportEl.value?.focus({ preventScroll: true });
    pan = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, originX: view.value.x, originY: view.value.y };
    viewportEl.value?.setPointerCapture(event.pointerId);
    isPanning.value = true;
    return;
  }
  if (event.button !== 0 || drag || drawing) return;
  viewportEl.value?.focus({ preventScroll: true });
  if (tool.value === "select") { selected.value = undefined; return; }
  const point = stagePoint(event.clientX, event.clientY, false);
  if (!point) return;
  event.preventDefault();
  const rect = { x: point.x, y: point.y, width: 0, height: 0 };
  drawing = { pointerId: event.pointerId, kind: tool.value as "object" | "text", startX: point.x, startY: point.y, rect };
  draft.value = rect;
  viewportEl.value?.setPointerCapture(event.pointerId);
}
function startLayer(event: PointerEvent, item: BoardLayer, corner?: BoardCorner) {
  if (event.button !== 0 || tool.value !== "select" || spacePressed.value || sending.value) return;
  if (trackTouch(event)) { event.stopPropagation(); return; }
  if (drag || drawing || pan) return;
  event.preventDefault(); event.stopPropagation();
  viewportEl.value?.focus({ preventScroll: true });
  selected.value = item.id;
  drag = { id: item.id, pointerId: event.pointerId, image: item.kind === "image", corner, startX: event.clientX, startY: event.clientY, rect: { x: item.x, y: item.y, width: item.width, height: item.height } };
  viewportEl.value?.setPointerCapture(event.pointerId);
}
function viewportPointerMove(event: PointerEvent) {
  if (touches.has(event.pointerId)) {
    touches.set(event.pointerId, viewPoint(event.clientX, event.clientY));
    if (pinch) {
      const geometry = touchGeometry();
      if (geometry && pinch.distance) view.value = zoomAt(pinch.view, clamp(pinch.view.zoom * geometry.distance / pinch.distance, minZoom, maxZoom), pinch.center, geometry.center);
      return;
    }
  }
  if (pan && pan.pointerId === event.pointerId) {
    view.value = { ...view.value, x: pan.originX + event.clientX - pan.startX, y: pan.originY + event.clientY - pan.startY };
    return;
  }
  if (drawing && drawing.pointerId === event.pointerId) {
    const point = stagePoint(event.clientX, event.clientY);
    if (!point) return;
    drawing.rect = { x: Math.min(drawing.startX, point.x), y: Math.min(drawing.startY, point.y), width: Math.abs(point.x - drawing.startX), height: Math.abs(point.y - drawing.startY) };
    draft.value = { ...drawing.rect };
    return;
  }
  if (!drag || drag.pointerId !== event.pointerId) return;
  const bounds = boardEl.value?.getBoundingClientRect();
  if (!bounds?.width || !bounds.height) return;
  const dx = (event.clientX - drag.startX) / bounds.width, dy = (event.clientY - drag.startY) / bounds.height;
  drag.next = dx === 0 && dy === 0 ? undefined : drag.corner
    ? resizeLayer(drag.rect, drag.corner, dx, dy, drag.image, event.shiftKey, width.value, height.value)
    : moveLayer(drag.rect, dx, dy, drag.image, width.value, height.value);
  movement.value = drag.next;
}
function viewportPointerUp(event: PointerEvent) {
  viewportPointerMove(event);
  touches.delete(event.pointerId);
  if (pinch) {
    if (touches.size < 2) pinch = undefined;
    return;
  }
  if (pan && pan.pointerId === event.pointerId) { pan = undefined; isPanning.value = false; return; }
  if (drawing && drawing.pointerId === event.pointerId) {
    const done = drawing;
    drawing = undefined; draft.value = undefined;
    if (done.rect.width * width.value >= 8 && done.rect.height * height.value >= 8) addBox(done.kind, done.rect);
    else if (done.kind === "text") addBox("text", { x: clamp(done.startX - 0.15, 0, 0.7), y: clamp(done.startY - 0.06, 0, 0.88), width: 0.3, height: 0.12 });
    else ElMessage.info("拖动鼠标绘制选框");
    return;
  }
  if (!drag || drag.pointerId !== event.pointerId) return;
  const done = drag;
  drag = undefined; movement.value = undefined;
  if (done.next) changeLayer(done.next, done.id);
}
function cancelPointer(event: PointerEvent) {
  const wasPinching = !!pinch && touches.has(event.pointerId);
  touches.delete(event.pointerId);
  if (wasPinching || drag?.pointerId === event.pointerId || drawing?.pointerId === event.pointerId || pan?.pointerId === event.pointerId) resetGesture();
}
function resetGesture() {
  drag = undefined; movement.value = undefined;
  drawing = undefined; draft.value = undefined;
  pan = undefined; isPanning.value = false;
  pinch = undefined;
}
function addBox(kind: "object" | "text", rect: BoardRect) {
  const next = createLayer(kind, rect);
  commit({ board: { ...board.value, layers: [...board.value.layers, next] } });
  selected.value = next.id;
}

function editorKeyDown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.altKey || sending.value) return;
  if (event.key === "Escape") { escape(); return; }
  if (event.target instanceof Element && event.target.closest("input,textarea,select,button,[contenteditable]")) return;
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase();
    if (key === "z" && !event.shiftKey) undo();
    else if (key === "y" || (key === "z" && event.shiftKey)) redo();
    else return;
    event.preventDefault();
    return;
  }
  if (event.code === "Space") { spacePressed.value = true; event.preventDefault(); return; }
  if (drag || drawing || pan) return;
  const tools: Record<string, Tool> = { KeyV: "select", KeyH: "pan", KeyR: "object", KeyT: "text" };
  if (tools[event.code]) { tool.value = tools[event.code]; event.preventDefault(); return; }
  if (layer.value && (event.key === "Delete" || event.key === "Backspace")) { deleteLayer(); event.preventDefault(); return; }
  if (layer.value && event.key.startsWith("Arrow")) {
    const step = event.shiftKey ? 10 : 1;
    const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
    const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
    changeLayer(moveLayer(layer.value, dx / width.value, dy / height.value, layer.value.kind === "image", width.value, height.value), layer.value.id, `nudge:${layer.value.id}`);
    event.preventDefault();
  }
}
function escape() {
  if (drag || drawing || pan || pinch) resetGesture();
  else if (selected.value) selected.value = undefined;
  else closeEditor();
}
function closeEditor() {
  if (!importing.value && !sending.value) emit("update:modelValue", false);
}

// ---------- 发送 ----------
async function sendToCanvas() {
  if (problem.value || sending.value || importing.value) return;
  const { board: current, width: w, height: h, prompt } = boardState.value;
  sending.value = true;
  try {
    const references = collectBoardReferences(prompt, current).map(image => {
      const file = sourceImages.get(image.id)?.file;
      if (!file) throw new Error(`找不到参考图 ${boardImageLabel(image)}`);
      return file;
    });
    const instructions = buildEditPrompt(prompt, current, w, h);
    const blob = await composeBoardBlob(current, w, h);
    if (disposed) return;
    await props.send({ image: new File([blob], "自由画布布局.png", { type: "image/png" }), prompt: instructions, references });
    emit("update:modelValue", false);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "发送失败");
  } finally {
    sending.value = false;
  }
}

// ---------- 绘制与生命周期 ----------
let frame = 0;
let renderRevision = 0;
function redraw() {
  const revision = ++renderRevision;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(async () => {
    const canvas = canvasEl.value;
    if (!canvas) return;
    const current = previewBoard.value;
    const w = width.value, h = height.value;
    try {
      const images = await loadImages(current, imageCache);
      if (canvasEl.value !== canvas || revision !== renderRevision) return;
      drawBoard(canvas, current, w, h, images, Math.min(1, 1600 / Math.max(w, h)));
    } catch (error) {
      if (revision === renderRevision) ElMessage.error(error instanceof Error ? error.message : "画板预览失败");
    }
  });
}
watch([previewBoard, width, height], redraw);
let observer: ResizeObserver | undefined;
watch(viewportEl, async (el, old) => {
  old?.removeEventListener("wheel", onWheel);
  observer?.disconnect();
  if (!el) return;
  el.addEventListener("wheel", onWheel, { passive: false });
  const update = () => { viewportSize.value = { width: el.clientWidth, height: el.clientHeight }; };
  update();
  observer = new ResizeObserver(update);
  observer.observe(el);
  await nextTick();
  redraw();
  el.focus({ preventScroll: true });
});
function releaseSpace(event?: KeyboardEvent) {
  if (!event || event.code === "Space") spacePressed.value = false;
}
watch(() => props.modelValue, (open, _previous, onCleanup) => {
  if (!open) return;
  if (window.innerWidth <= 780) { leftOpen.value = false; rightOpen.value = false; }
  window.addEventListener("keyup", releaseSpace);
  const blur = () => {
    releaseSpace();
    resetGesture();
    touches.clear();
  };
  window.addEventListener("blur", blur);
  onCleanup(() => {
    blur();
    window.removeEventListener("keyup", releaseSpace);
    window.removeEventListener("blur", blur);
  });
});
onBeforeUnmount(() => {
  disposed = true;
  ++renderRevision;
  cancelAnimationFrame(frame);
  observer?.disconnect();
  viewportEl.value?.removeEventListener("wheel", onWheel);
  for (const image of sourceImages.values()) URL.revokeObjectURL(image.url);
});
</script>

<style scoped lang="scss">
.freeBoard {
  position: fixed;
  inset: 0;
  z-index: 1500;
  display: flex;
  flex-direction: column;
  background: var(--el-bg-color-page);
  color: var(--el-text-color-primary);
  font-size: 13px;
}

.fbHeader {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 12px;
  min-height: 53px;
  padding: 0 14px;
  background: var(--el-bg-color);
  border-bottom: 1px solid var(--el-border-color-light);

  .fbTitle, .fbHeaderActions {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .fbTitle strong { font-size: 15px; white-space: nowrap; }
  .fbHeaderActions { justify-self: end; }
}

.fbTools {
  display: flex;
  align-items: center;
  gap: 2px;
  .fbSplit { width: 1px; height: 18px; margin: 0 4px; background: var(--el-border-color); }
  .fbZoom { padding: 0 8px; font-size: 12px; font-variant-numeric: tabular-nums; }
}

.fbTool, .fbZoom, .fbIcon, .fbMini {
  display: inline-grid;
  place-items: center;
  flex: none;
  height: 32px;
  min-width: 32px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--el-text-color-regular);
  cursor: pointer;
  &:hover:not(:disabled) { background: var(--el-fill-color); }
  &:disabled { opacity: 0.35; cursor: not-allowed; }
  &.active { background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
  &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 1px; }
}

.fbBody {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
}

.fbSide {
  position: relative;
  width: var(--panelWidth);
  flex: 0 0 auto;
  min-width: 0;
  background: var(--el-bg-color);
  &.fbLeft { border-right: 1px solid var(--el-border-color-light); }
  &.fbRight { border-left: 1px solid var(--el-border-color-light); }
  .fbSideHead { display: flex; align-items: center; justify-content: space-between; min-height: 32px; }
  .fbSideHead h2 { margin: 0; font-size: 14px; font-weight: 650; }
  .fbHint { margin: 0; color: var(--el-text-color-secondary); line-height: 1.6; }
}

.fbPanelScroll {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
  overflow: auto;
  box-sizing: border-box;
  padding: 12px 14px 16px;
  scrollbar-width: thin;
}

.fbResize {
  position: absolute;
  z-index: 2;
  inset: 0 -3px 0 auto;
  width: 7px;
  padding: 0;
  border: 0;
  background: transparent;
  touch-action: none;
  cursor: col-resize;
  &:hover, &:active, &:focus-visible { background: var(--el-color-primary-light-5); }
}
.fbRight .fbResize { inset: 0 auto 0 -3px; }

.fbImport, .fbReference {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 6px 8px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 6px;
  background: transparent;
  color: var(--el-text-color-regular);
  cursor: pointer;
  &:hover:not(:disabled) { border-color: var(--el-color-primary); color: var(--el-color-primary); }
  &:disabled { opacity: 0.5; cursor: not-allowed; }
}

.fbBaseSlot {
  display: grid;
  grid-template-columns: 42px minmax(0, 1fr) auto;
  align-items: center;
  justify-items: start;
  gap: 9px;
  padding: 8px;
  border: 1px dashed var(--el-border-color);
  border-radius: 8px;
  background: var(--el-fill-color-lighter);
  color: var(--el-text-color-secondary);
  &.dropping { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
  strong, span { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  strong { color: var(--el-text-color-primary); }
  span { margin-top: 3px; font-size: 11px; }
  .fbBaseImage { width: 42px; height: 38px; object-fit: cover; border-radius: 4px; }
  .fbIcon { min-width: 24px; }
}

.fbLayers {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;

  li {
    display: flex;
    align-items: center;
    min-width: 0;
    gap: 2px;
    padding: 3px 4px;
    border: 1px solid transparent;
    border-radius: 8px;
    cursor: pointer;
    &:hover { background: var(--el-fill-color-light); }
    &.active { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
    &.muted .fbLayerSelect { opacity: 0.62; }
  }
  .fbLayerSelect {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1;
    padding: 2px;
    border: 0;
    background: transparent;
    color: inherit;
    text-align: start;
    cursor: pointer;
  }
  .fbThumb {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    object-fit: cover;
    border-radius: 4px;
    background: color-mix(in srgb, var(--layerColor, var(--el-border-color)) 15%, transparent);
    color: var(--layerColor);
  }
  .fbName {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    flex: 1;
    min-width: 0;
    strong, small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    strong { font-weight: 500; }
    small { font-size: 11px; color: var(--el-text-color-secondary); }
  }
  .fbMini {
    min-width: 25px;
    height: 26px;
    color: var(--el-text-color-secondary);
  }
}

.fbViewport {
  position: relative;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  outline: none;
  touch-action: none;
  background-color: var(--el-fill-color);
  background-image: radial-gradient(var(--el-border-color-dark) 1px, transparent 1px);
  background-size: 19px 19px;

  &.panning { cursor: grab; }
  &.drawingTool { cursor: crosshair; }
  &.panning .fbLayer, &.panning .fbHandle, &.drawingTool .fbLayer { cursor: inherit; }
  &.dropping { box-shadow: inset 0 0 0 3px var(--el-color-primary); }
  &:focus-visible { box-shadow: inset 0 0 0 2px var(--el-color-primary-light-5); }
}

.fbBoard {
  position: absolute;
  left: 50%;
  top: 50%;
  transform-origin: center;
  background: #fff;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.18);
  user-select: none;

  .fbCanvas { display: block; width: 100%; height: 100%; pointer-events: none; }
  .fbLayer {
    position: absolute;
    box-sizing: border-box;
    cursor: move;
    &.selected { outline: calc(2px * var(--inv)) solid var(--el-color-primary); }
    &:not(.selected):hover { outline: calc(1px * var(--inv)) solid var(--el-color-primary-light-3); }
  }
  .fbHandle {
    position: absolute;
    width: calc(11px * var(--inv));
    height: calc(11px * var(--inv));
    border: calc(2px * var(--inv)) solid var(--el-color-primary);
    border-radius: 2px;
    background: #fff;
    &.nw { left: calc(-6px * var(--inv)); top: calc(-6px * var(--inv)); cursor: nwse-resize; }
    &.ne { right: calc(-6px * var(--inv)); top: calc(-6px * var(--inv)); cursor: nesw-resize; }
    &.sw { left: calc(-6px * var(--inv)); bottom: calc(-6px * var(--inv)); cursor: nesw-resize; }
    &.se { right: calc(-6px * var(--inv)); bottom: calc(-6px * var(--inv)); cursor: nwse-resize; }
  }
  .fbDraft {
    position: absolute;
    border: calc(2px * var(--inv)) dashed var(--el-color-primary);
    background: color-mix(in srgb, var(--el-color-primary) 15%, transparent);
    pointer-events: none;
    span {
      position: absolute;
      inset: 0 auto auto 0;
      padding: 2px 5px;
      background: var(--el-color-primary);
      color: var(--el-color-white);
      font-size: calc(12px * var(--inv));
      line-height: 1.2;
    }
  }
}

.fbEmpty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: #5e6171;
  pointer-events: none;
  strong { color: #303446; font-size: 16px; }
}

.fbViewActions {
  position: absolute;
  right: 12px;
  bottom: 10px;
  padding: 3px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 8px;
  background: var(--el-bg-color);
}

.fbStatus {
  position: absolute;
  left: 12px;
  bottom: 10px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--el-bg-color);
  color: var(--el-text-color-secondary);
  font-size: 12px;
  pointer-events: none;
}

.fbGroup {
  display: grid;
  gap: 9px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--el-border-color-light);

  > strong { font-size: 13px; }
  .fbRow { display: flex; align-items: center; gap: 6px; min-width: 0; }
  :deep(.el-input-number), :deep(.el-select) { flex: 1; min-width: 0; width: auto; }
  .fbRect {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    label { display: grid; gap: 2px; color: var(--el-text-color-secondary); font-size: 12px; }
    :deep(.el-input-number) { width: 100%; min-width: 0; }
  }
  .fbPrompt { margin: 0; white-space: pre-wrap; word-break: break-word; font: inherit; color: var(--el-text-color-regular); line-height: 1.6; }
}

.fbTypography, .fbField {
  display: grid;
  gap: 6px;
}
.fbField > span, .fbFieldInline, .fbDetails summary { font-size: 12px; color: var(--el-text-color-secondary); }
.fbDetails summary { cursor: pointer; }
.fbDetails[open] summary { margin-bottom: 8px; }
.fbFieldInline, .fbTextTools, .fbImageActions, .fbReferenceList { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.fbImageActions :deep(.el-button + .el-button) { margin-left: 0; }
.fbProblem { margin: 0; color: var(--el-color-danger); line-height: 1.5; }
.fbTextarea {
  box-sizing: border-box;
  width: 100%;
  padding: 7px 9px;
  border: 1px solid var(--el-border-color);
  border-radius: 5px;
  background: var(--el-fill-color-blank);
  color: var(--el-text-color-primary);
  font: inherit;
  line-height: 1.55;
  resize: vertical;
  &:focus { outline: 1px solid var(--el-color-primary); border-color: var(--el-color-primary); }
  &::placeholder { color: var(--el-text-color-placeholder); }
}

@media (max-width: 780px) {
  .fbHeader { grid-template-columns: 1fr auto; gap: 4px; padding: 4px 8px; }
  .fbHeader > .fbTools { grid-area: 2 / 1 / 3 / 3; justify-content: center; }
  .fbHeaderActions { grid-column: 2; }
  .fbSide { position: absolute; z-index: 3; inset-block: 0; max-width: calc(100% - 40px); box-shadow: var(--el-box-shadow-light); }
  .fbLeft { left: 0; }
  .fbRight { right: 0; }
  .fbSide .fbResize { display: none; }
  .fbStatus { border-radius: 5px; padding-inline: 5px; font-size: 10px; }
}
</style>
