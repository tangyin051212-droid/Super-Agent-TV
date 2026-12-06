<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :titleDetail="metaText"
    :processing="busy"
    :progress="mediaProgress ?? editorProgress"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :bottomWidth="520"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="openEditor">
    <template #topActions>
      <el-button :icon="IconLayoutDashboard" :disabled="uploading" text title="进入自由画布" aria-label="进入自由画布" @click.stop="openEditor">进入画布</el-button>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="busy" text title="替换图片" aria-label="替换图片" @click.stop="fileInput?.click()">替换图片</el-button>
    </template>
    <div class="freeCanvasContent nopan" @dblclick.stop="openEditor">
      <img v-if="previewUrl" class="freeCanvasPreview" :src="previewUrl" alt="自由画布图片" @load="resizeImage" />
      <div v-else class="freeCanvasEmpty" role="img" aria-label="暂无图片">
        <icon-layout-dashboard :size="46" stroke="1.25" aria-hidden="true" />
        <div class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconLayoutDashboard" text :disabled="uploading" @dblclick.stop @click.stop="openEditor">{{ busy ? '进入画布' : '新建空白画布' }}</el-button>
          <el-button class="nodrag nopan" :icon="IconUpload" text :disabled="busy" :loading="uploading" @dblclick.stop @click.stop="fileInput?.click()">上传图片</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="busy" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
      </div>
      <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择图片" @change="uploadImage" />
    </div>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '12px 14px' }">
        <div class="canvasInfo">
          <span>{{ outputFile ? '图片输出已就绪' : incomingImage ? '已接入连线参考图，可直接编辑' : '画布空白，可新建后编辑' }}</span>
        </div>
        <div class="canvasActions">
          <el-button type="primary" :icon="IconLayoutDashboard" :disabled="uploading" @click="openEditor">进入自由画布</el-button>
          <el-button v-if="incomingImage && outputFile && incomingImage.url !== outputFile.url" :disabled="busy" @click="useIncomingImage">载入连线输入图</el-button>
          <el-button :icon="IconPhoto" :disabled="busy || !displayFile" @click="createInpaintChild">送到图片节点重绘</el-button>
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
  <freeCanvasEditor
    v-model:visible="editorVisible"
    :sourceUrl="sourceUrl"
    :sourceKey="displayFile?.url"
    :references="referenceImages"
    :downstreamResults="downstreamResults"
    :readReference="readReferenceImage"
    :readWorkspaceFile="readWorkspaceFile"
    :listMediaModels="listMediaModels"
    :generateMediaImage="generateMediaImage"
    :mediaProgress="mediaProgress"
    :title="`${node.data.label || '自由画布'} · 编辑器`"
    :applyResult="saveGeneratedImage"
    @progress="editorProgress = $event" />
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElMessage } from "element-plus";
import { IconLayoutDashboard, IconTransfer, IconUpload, IconFolder, IconPhoto } from "@tabler/icons-vue";
import { useVueFlow } from "@vue-flow/core";
import { findNodeModel, getNodeModelIdentity, nodeSkeleton, nodeTools, useNode as useNodeScaffold, z, type NodeGenerationProgress, type NodeHandle, type NodeMediaModel } from "@toonflow/nodes-scaffold/runtime";
import { useNodePersistence } from "@toonflow/nodes-scaffold/nodeDocument";
import type { WorkspaceFiles } from "@toonflow/nodes-scaffold/workspaceFiles";
import { useNodeGeneration, type NodeGenerationTask } from "@toonflow/node-shared/useNodeGeneration";
import { useNodeReferences } from "@toonflow/node-shared/useNodeReferences";
import freeCanvasEditor from "./components/freeCanvasEditor.vue";
import type { GenerateMediaCanvasInput } from "./components/canvasGeneration";

defineOptions({
  inheritAttrs: false,
  icon: IconLayoutDashboard,
  handles: [
    { id: "in", type: "target", dataType: "IMAGE", label: "图片输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeProps, outputs, nodeEvent, ai, files } = useNodeScaffold({ label: "自由画布" });
const flow = useVueFlow();
const getPersistence = useNodePersistence();
const editorVisible = ref(false);
const editorProgress = shallowRef<NodeGenerationProgress | null>(null);
const mediaModels = shallowRef<NodeMediaModel[]>([]);
const mediaReadProgress = shallowRef<NodeGenerationProgress | null>(null);
let mediaController: AbortController | undefined;
const mediaGeneration = useNodeGeneration(outputs, () => mediaController?.abort(), { ai, models: mediaModels });
const mediaProgress = computed(() => mediaReadProgress.value ?? mediaGeneration.progress.value);
const uploading = ref(false);
const pendingOutput = shallowRef<Promise<string>>();
const busy = computed(() => !!pendingOutput.value || uploading.value || !!editorProgress.value || mediaGeneration.generating.value);
const fileInput = ref<HTMLInputElement>();
const imageAspect = ref(0);
const assetDirectory = id && !/[\\/]/.test(id) && id !== "." && id !== ".." ? files.nodeMediaOutputDirectory(id, "image") : "";
const layoutDirectory = assetDirectory ? `${assetDirectory}/freeCanvasInput` : "";
const imageExtensions: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const { refList } = useNodeReferences();
const referenceLabels = new Map<string, string>();
const referenceImages = computed(() => {
  const images = new Map<string, { url: string; mimeType: string; key: string; label: string }>();
  for (const item of refList.value) {
    if (item.dataType !== "IMAGE" || !item.value?.url || images.has(item.value.url)) continue;
    const edgeKey = JSON.stringify([item.source, item.sourceHandle]);
    // 断开其它图片后保留已有引用编号，避免已写好的提示词指向另一张图。
    const label = referenceLabels.get(edgeKey) ?? `图片${referenceLabels.size + 1}`;
    referenceLabels.set(edgeKey, label);
    images.set(item.value.url, { ...item.value, key: item.value.url, label });
  }
  return [...images.values()];
});
const incomingImage = computed(() => referenceImages.value[0]);
const outputFile = computed(() => outputs.value.image?.dataType === "IMAGE" ? outputs.value.image.value : undefined);
const displayFile = computed(() => outputFile.value ?? incomingImage.value);
const sourceUrl = files.useFileUrl(displayFile, error => ElMessage.error(error instanceof Error ? error.message : "图片读取失败"));
const previewUrl = computed(() => sourceUrl.value);
const metaText = computed(() => imageAspect.value ? `${Math.round(imageAspect.value * 100) / 100} 比例` : "");

async function readReferenceImage(key: string): Promise<Blob> {
  const reference = referenceImages.value.find(item => item.key === key);
  if (!reference) throw new Error("参考图已断开，请重新连接图片节点");
  const content = await files.getWorkspaceFiles().read(reference.url);
  return new Blob([content], { type: reference.mimeType });
}

async function readWorkspaceFile(path: string, mimeType = "image/png"): Promise<Blob> {
  const content = await files.getWorkspaceFiles().read(path);
  return new Blob([content], { type: mimeType });
}

const downstreamResults = computed(() => {
  const seen = new Set<string>();
  const items: { nodeId: string; label: string; path: string; mimeType: string }[] = [];
  for (const edge of flow.edges.value) {
    if (edge.source !== id || seen.has(edge.target)) continue;
    seen.add(edge.target);
    const target = flow.findNode(edge.target);
    if (!target) continue;
    const output = (target.data as { outputs?: { image?: { dataType?: string; value?: { url?: string; mimeType?: string } } } } | undefined)?.outputs?.image;
    if (output?.dataType !== "IMAGE" || !output.value?.url) continue;
    items.push({
      nodeId: target.id,
      label: String((target.data as { label?: string } | undefined)?.label || `图片 ${items.length + 1}`),
      path: output.value.url,
      mimeType: output.value.mimeType || "image/png",
    });
  }
  return items;
});

function createResultChild(value: { url: string; mimeType: string }): string | undefined {
  const nodeTypes = flow.nodeTypes?.value ?? {};
  const type = Object.hasOwn(nodeTypes, "remote-imageGenerationNode")
    ? "remote-imageGenerationNode"
    : Object.hasOwn(nodeTypes, "remote-imageNode") ? "remote-imageNode" : undefined;
  if (!type) return undefined;
  const existingCount = flow.edges.value.filter(edge => edge.source === id).length;
  const childId = crypto.randomUUID();
  flow.addNodes({
    id: childId,
    type,
    position: {
      x: node.computedPosition.x + (node.dimensions.width || 320) + 80,
      y: node.computedPosition.y + existingCount * 280,
    },
    data: {
      label: `${node.data.label || "自由画布"} - 生成 ${existingCount + 1}`,
      outputs: { image: { dataType: "IMAGE", value } },
    },
  });
  flow.addEdges({ id: crypto.randomUUID(), source: node.id, sourceHandle: "image", target: childId, targetHandle: "in" });
  return childId;
}

async function listMediaModels(signal?: AbortSignal): Promise<NodeMediaModel[]> {
  const models = await ai.getMediaModels(signal);
  const available = models.filter(model => model.type === "image" && model.providerId !== "comfyui");
  signal?.throwIfAborted();
  mediaModels.value = available;
  return available;
}

function savedMediaTask() {
  const { mediaTask: task } = node.data as { mediaTask?: NodeGenerationTask | NodeGenerationTask[] };
  return Array.isArray(task) ? undefined : task;
}

async function removeLayoutFile(workspace: WorkspaceFiles, path: string) {
  try { await workspace.remove(path); }
  catch (error) {
    const code = (error as { response?: { data?: { data?: { code?: string } } } })?.response?.data?.data?.code;
    if (code !== "ENOENT") console.warn("无法清理自由画布临时布局图", error);
  }
}

watch(() => {
  const task = savedMediaTask();
  const context = getPersistence?.();
  if (!layoutDirectory || !task || task.nodeId !== id || task.directory !== context?.directory) return;
  if (task.state !== "succeeded" && task.state !== "failed" && task.state !== "cancelled") return;
  const path = (task.recoveryData as { layoutPath?: unknown } | undefined)?.layoutPath;
  const filePrefix = `${layoutDirectory}/`;
  if (typeof path === "string" && path.startsWith(filePrefix)
    && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\.(?:png|jpg|webp)$/.test(path.slice(filePrefix.length))) return path;
}, path => {
  if (path) void removeLayoutFile(files.getWorkspaceFiles(), path);
}, { immediate: true, flush: "post" });

async function generateMediaImage(input: GenerateMediaCanvasInput, signal?: AbortSignal): Promise<{ blob: Blob; path: string; nodeId?: string }> {
  if (mediaController || mediaGeneration.generating.value || uploading.value || pendingOutput.value) throw new Error("当前节点正在处理图片");
  if (mediaGeneration.pendingRecovery.value) {
    await mediaGeneration.resume();
    throw new Error("上一次生成已复查，请确认节点图片后再发送新任务");
  }
  const context = getPersistence?.();
  if (!context) throw new Error("画布尚未就绪，无法生成图片");
  if (!assetDirectory) throw new Error("节点 ID 无法用于图片输出目录");
  const workspace = files.getWorkspaceFiles();
  const connected = new Map(referenceImages.value.map(reference => [reference.key, reference]));
  const images = (input.referenceKeys ?? []).map(key => {
    const reference = connected.get(key);
    if (!reference) throw new Error("参考图已断开，请重新连接图片节点");
    return { path: reference.url, mimeType: reference.mimeType };
  });
  const layout = input.image;
  const extension = layout && imageExtensions[layout.type];
  if (layout && (!layout.size || !extension)) throw new Error("请提供有效的 PNG、JPEG 或 WebP 布局图");

  const controller = new AbortController();
  const waiting = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const startedAt = Date.now();
  const layoutPath = extension ? `${layoutDirectory}/${crypto.randomUUID()}.${extension}` : undefined;
  let layoutWritten = false;
  let delivered: { blob: Blob; path: string; nodeId?: string } | undefined;
  mediaController = controller;
  mediaReadProgress.value = { stage: "preparing", text: "正在准备参考素材…", indeterminate: true, elapsedSec: 0 };
  try {
    await mediaGeneration.run(async directory => {
      waiting.throwIfAborted();
      if (directory !== context.directory) throw new Error("工作区已变化，请重新启动生成");
      const selected = findNodeModel(await listMediaModels(waiting), input);
      if (!selected) throw new Error("所选图片模型不可用，请刷新后重新选择");
      if (layout && layoutPath) {
        for (const folder of ["assets", assetDirectory, layoutDirectory]) {
          await workspace.mkdir(folder).catch(error => { if (error?.response?.data?.data?.code !== "EEXIST") throw error; });
        }
        waiting.throwIfAborted();
        await workspace.write(layoutPath, layout, true);
        layoutWritten = true;
        images.unshift({ path: layoutPath, mimeType: layout.type });
      }
      mediaReadProgress.value = null;
      const results = await mediaGeneration.generate("image", {
        ...getNodeModelIdentity(selected), directory, outputDirectory: assetDirectory, prompt: input.prompt,
        images, size: input.size, ratio: input.ratio,
      }, waiting, layoutPath ? { layoutPath } : undefined);
      const result = results[0];
      if (!result) throw new Error("供应商未返回图片");
      mediaReadProgress.value = { stage: "downloading", text: "正在读取图片结果…", indeterminate: true, elapsedSec: Math.floor((Date.now() - startedAt) / 1000) };
      const bytes = await workspace.read(result.path);
      const current = getPersistence?.();
      waiting.throwIfAborted();
      if (current?.directory !== context.directory || current.canvasPath !== context.canvasPath || flow.findNode(id) !== node) {
        throw new Error("节点或画布已变化，本次结果不会应用");
      }
      if (!bytes.byteLength) throw new Error("生成的图片文件为空");
      mediaReadProgress.value = { ...mediaReadProgress.value, stage: "saving", text: "正在创建结果节点…" };
      const value = { url: result.path, mimeType: result.mimeType };
      const nodeId = createResultChild(value);
      if (!nodeId) outputs.value.image = { dataType: "IMAGE", value };
      delivered = { blob: new Blob([bytes], { type: result.mimeType }), path: result.path, nodeId };
    });
    waiting.throwIfAborted();
    if (!delivered) throw new DOMException("生成已取消", "AbortError");
    return delivered;
  } finally {
    const attachedPath = (savedMediaTask()?.recoveryData as { layoutPath?: unknown } | undefined)?.layoutPath;
    // 还未登记任务的布局可立即清理；已登记的布局等任务终态，画布关闭时仍可恢复。
    if (layoutWritten && layoutPath && attachedPath !== layoutPath) await removeLayoutFile(workspace, layoutPath);
    mediaReadProgress.value = null;
    mediaController = undefined;
  }
}

function useIncomingImage() {
  if (!incomingImage.value) return;
  outputs.value.image = { dataType: "IMAGE", value: { url: incomingImage.value.url, mimeType: incomingImage.value.mimeType } };
}

onMounted(() => {
  const openFreeCanvasEditor = Symbol.for("toonflow.openFreeCanvasEditor");
  if (Reflect.get(node.data, openFreeCanvasEditor) !== true) return;
  Reflect.deleteProperty(node.data, openFreeCanvasEditor);
  openEditor();
});
onScopeDispose(() => { mediaController?.abort(); });

function openEditor() {
  if (uploading.value) return;
  editorVisible.value = true;
}

async function writeImageOutput(file: File): Promise<string> {
  if (pendingOutput.value) throw new Error("图片正在保存");
  const request = files.uploadFile(file).then(url => {
    outputs.value.image = { dataType: "IMAGE", value: { url, mimeType: file.type } };
    return url;
  });
  pendingOutput.value = request;
  try {
    return await request;
  } finally {
    pendingOutput.value = undefined;
  }
}

async function saveGeneratedImage(blob: Blob): Promise<{ path: string; nodeId?: string }> {
  if (pendingOutput.value) throw new Error("图片正在保存");
  const file = new File([blob], `canvas-${Date.now()}.png`, { type: "image/png" });
  const request = files.uploadFile(file).then(url => {
    const value = { url, mimeType: file.type };
    const nodeId = createResultChild(value);
    if (!nodeId) outputs.value.image = { dataType: "IMAGE", value };
    return { path: url, nodeId };
  });
  pendingOutput.value = request.then(result => result.path);
  try {
    return await request;
  } finally {
    pendingOutput.value = undefined;
  }
}

function uploadImage(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setImageFile(file);
}

async function selectAsset() {
  const file = await files.pickAsset?.("image");
  if (file) await setImageFile(file);
}

async function setImageFile(file: File) {
  if (!file.type.startsWith("image/")) return void ElMessage.error("请选择图片文件");
  uploading.value = true;
  try {
    await writeImageOutput(file);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "图片上传失败");
  } finally {
    uploading.value = false;
  }
}

async function resizeImage(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  if (!image.naturalWidth || !image.naturalHeight) return;
  imageAspect.value = image.naturalWidth / image.naturalHeight;
  await nextTick();
}

async function createInpaintChild() {
  const source = displayFile.value;
  if (!source) return;
  const type = "remote-imageGenerationNode";
  const nodeTypes = flow.nodeTypes?.value ?? {};
  if (!Object.hasOwn(nodeTypes, type)) return void ElMessage.error("请先启用图片生成节点");
  const id = crypto.randomUUID();
  flow.addNodes({
    id,
    type,
    position: { x: node.computedPosition.x + (node.dimensions.width || 320) + 80, y: node.computedPosition.y },
    data: { label: `${node.data.label || "自由画布"} - 重绘`, outputs: { image: { dataType: "IMAGE", value: source } } },
  });
  flow.addEdges({ id: crypto.randomUUID(), source: node.id, sourceHandle: "image", target: id, targetHandle: "in" });
  ElMessage.success("已创建图片节点，可继续涂抹重画");
}

nodeEvent.on("save", async reason => {
  if (reason === "reload" && busy.value) throw new Error("图片正在处理，请完成后再刷新节点");
  await pendingOutput.value;
});

nodeEvent.on("delete", async () => {
  if (pendingOutput.value || uploading.value || editorProgress.value) throw new Error("图片正在处理，请完成后再删除节点");
  if (mediaGeneration.generating.value || mediaGeneration.pendingRecovery.value) await mediaGeneration.cancel(false);
});

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为此自由画布节点的底图输出，path 使用工作区相对路径",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
  }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("图片正在处理，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("图片不能为空且不能超过 100 MB");
      outputs.value.image = { dataType: "IMAGE", value: { url: path, mimeType } };
      return outputs.value.image;
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "getCanvasInfo",
  description: "读取自由画布节点的图片输出、连线参考图清单及已生成的下游结果节点信息",
  parameters: z.strictObject({}),
  execute() {
    return {
      image: outputFile.value ?? null,
      incomingImage: incomingImage.value ?? null,
      referenceCount: referenceImages.value.length,
      references: referenceImages.value.map(({ label, url, mimeType }) => ({ label, url, mimeType })),
      downstreamResults: downstreamResults.value,
    };
  },
});
</script>

<style scoped lang="scss">
.freeCanvasContent {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 160px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);
  cursor: pointer;

  .freeCanvasPreview { display: block; width: 100%; max-height: 420px; object-fit: contain; }

  .freeCanvasEmpty {
    display: grid;
    place-items: center;
    gap: 8px;
    min-height: 160px;
    color: var(--el-text-color-placeholder);
  }

  .fileInput { display: none; }

  .emptyActions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;

    .el-button { margin: 0; }
  }
}

.promptCard {
  .canvasInfo {
    margin-bottom: 10px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .canvasActions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
}
</style>
