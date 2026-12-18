<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :titleDetail="resolution"
    :processing="busy"
    :progress="progress"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="downloadName"
    :bottomWidth="620"
    :mediaAspect="previewUrl ? imageAspect : 0">
    <template #topActions>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="busy" text title="替换原图" aria-label="替换原图" @click.stop="fileInput?.click()">替换原图</el-button>
      <mediaHistory mediaType="image" :current="outputFile" :disabled="busy" @select="applyOutput" />
    </template>
    <mediaNodePreview v-model:resolution="resolution" :src="previewUrl" class="imageContent nopan">
      <img v-if="previewUrl" :src="previewUrl" alt="图片放大预览" class="previewImg" draggable="false" @load="resizeImage" />
      <div v-else class="imageEmpty" role="img" aria-label="暂无图片">
        <icon-zoom-scan :size="46" stroke="1.25" aria-hidden="true" />
        <div class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传图片" aria-label="上传图片" @dblclick.stop @click.stop="fileInput?.click()">上传图片</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择图片" aria-label="从素材库选择图片" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
      </div>
      <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择图片" :disabled="busy" @change="uploadImage" />
    </mediaNodePreview>
    <template #bottom>
      <el-card class="promptCard nodrag nopan nowheel" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }" @pointerdown.stop @mousedown.stop @keydown.stop>
        <header class="composerHeader">
          <div><icon-zoom-scan :size="15" /><strong>SeedVR2 3B 图片放大</strong></div>
          <div class="headerMeta">
            <span>{{ incomingImage ? '已接入上游图片' : uploadedFile ? '已上传原图' : '请连接或上传图片' }}</span>
          </div>
        </header>
        <div class="scaleRow">
          <span class="scaleLabel">放大倍数</span>
          <el-select v-model="scale" size="small" aria-label="放大倍数" :disabled="busy">
            <el-option v-for="item in scaleOptions" :key="item" :label="item" :value="item" />
          </el-select>
        </div>
        <div class="promptFooter">
          <span class="modelBadge">
            <icon-sparkles :size="14" aria-hidden="true" />
            <span>{{ upscaleModel?.label ?? 'SeedVR2 3B · 图片放大' }}</span>
            <span v-if="targetSize" class="targetSize">→ {{ targetSize }}</span>
          </span>
          <el-button
            class="sendButton"
            type="primary"
            :icon="running ? IconPlayerStop : IconArrowUp"
            :disabled="uploading || (!running && !sourceImage)"
            @click="running ? stopUpscale() : startUpscale().catch(error => showNodeError(error, '图片放大失败'))">
            {{ running ? '停止放大' : '开始放大' }}
          </el-button>
        </div>
        <p v-if="modelMissing" class="modelHint" role="alert">未检测到 ComfyUI 图片放大模型（SeedVR2 3B · 图片放大），请确认 ComfyUI 服务已启动且包含「SeedVR2 3B 图片放大」工作流。</p>
      </el-card>
    </template>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElMessage, ElOption, ElSelect } from "element-plus";
import { IconArrowUp, IconFolder, IconPlayerStop, IconSparkles, IconTransfer, IconUpload, IconZoomScan } from "@tabler/icons-vue";
import {
  getNodeModelIdentity, nodeSkeleton, nodeTools, useNode as useNodeScaffold, z,
  type NodeHandle, type NodeMediaModel,
} from "@super-agent-tv/nodes-scaffold/runtime";
import { useNodePersistence } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import { useNodeGeneration } from "@super-agent-tv/node-shared/useNodeGeneration";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import { showNodeError } from "@super-agent-tv/node-shared/showNodeError";
import mediaHistory from "@super-agent-tv/node-shared/mediaHistory";
import mediaNodePreview from "@super-agent-tv/node-shared/mediaNodePreview";

defineOptions({
  inheritAttrs: false,
  icon: IconZoomScan,
  handles: [
    { id: "in", type: "target", dataType: "IMAGE", label: "图片输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "放大输出" },
  ] satisfies NodeHandle[],
});

const MODEL_ID = "local-seedvr2-3b-image-upscale";
// TE-Speed-VOSR2 图片节点仅支持原尺寸（1x）及整数倍放大（2x / 3x / 4x）
const scaleOptions = ["原画", "2x", "3x", "4x"] as const;
type ScaleOption = typeof scaleOptions[number];
const scaleFactorMap: Record<ScaleOption, number> = { "原画": 1, "2x": 2, "3x": 3, "4x": 4 };

const { id, node, nodeProps, outputs, files, ai } = useNodeScaffold({ label: "SeedVR2 3B 图片放大" });
const getPersistence = useNodePersistence();
const { refList } = useNodeReferences();
const mediaModels = shallowRef<NodeMediaModel[]>([]);
let controller: AbortController | undefined;
const generation = useNodeGeneration(outputs, () => controller?.abort(), { ai, models: mediaModels });
const { generating, running, progress } = generation;
const uploading = ref(false);
const resolution = ref("");
const imageAspect = ref(0);
const fileInput = ref<HTMLInputElement>();
const data = computed(() => node.data as { scale?: ScaleOption });

type MediaValue = { url: string; mimeType: string };
const writeOutput = (value: MediaValue) => { outputs.value.image = { dataType: "IMAGE", value }; };
const applyOutput = (value: MediaValue) => writeOutput(value);

const scale = computed<ScaleOption>({
  get: () => (data.value.scale && scaleOptions.includes(data.value.scale) ? data.value.scale : "2x"),
  set: value => { data.value.scale = value; },
});

const incomingImage = computed<MediaValue | undefined>(() => {
  for (const reference of refList.value) {
    if (reference.dataType === "IMAGE" && reference.value && typeof reference.value === "object" && "url" in reference.value) {
      return reference.value as MediaValue;
    }
  }
  return undefined;
});
const outputFile = computed(() => {
  const item = outputs.value.image as { dataType?: string; value?: MediaValue } | undefined;
  return item?.dataType === "IMAGE" && item.value?.url ? item.value : undefined;
});
const uploadedFile = computed(() => {
  const source = data.value as { source?: MediaValue };
  return source.source?.url ? source.source : undefined;
});
const sourceImage = computed(() => outputFile.value ?? incomingImage.value ?? uploadedFile.value);
const displayFile = computed<MediaValue | undefined>(() => outputFile.value ?? incomingImage.value ?? uploadedFile.value);
const previewUrl = files.useFileUrl(displayFile, error => ElMessage.error(error instanceof Error ? error.message : "图片读取失败"));
const downloadName = computed(() => displayFile.value?.url.split(/[\\/]/).at(-1));
const dimensions = shallowRef<{ width: number; height: number }>();
const targetSize = computed(() => {
  if (!dimensions.value) return "";
  const factor = scaleFactorMap[scale.value];
  return `${Math.round(dimensions.value.width * factor)} × ${Math.round(dimensions.value.height * factor)}`;
});
const busy = computed(() => generating.value || uploading.value);
const upscaleModel = computed(() => mediaModels.value[0]);
const modelMissing = computed(() => modelsLoaded.value && mediaModels.value.every(model => model.modelId !== MODEL_ID));
const modelsLoaded = ref(false);

watch(previewUrl, () => { dimensions.value = undefined; imageAspect.value = 0; });

async function loadModels(signal?: AbortSignal) {
  const models = await ai.getMediaModels(signal);
  signal?.throwIfAborted();
  const list = models.filter(model => model.type === "image" && model.providerId === "comfyui" && model.modelId === MODEL_ID);
  mediaModels.value = list;
  modelsLoaded.value = true;
  return list;
}

void loadModels().catch(() => undefined);

async function writeUploadedImage(file: File) {
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    (data.value as { source?: MediaValue }).source = { url, mimeType: file.type };
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "图片上传失败");
  } finally { uploading.value = false; }
}

async function uploadImage(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) return void ElMessage.error("请选择图片文件");
  await writeUploadedImage(file);
}

async function selectAsset() {
  const file = await files.pickAsset?.("image");
  if (file) await writeUploadedImage(file);
}

async function startUpscale() {
  const source = sourceImage.value;
  if (!source) return void ElMessage.error("请先连接或上传图片");
  const context = getPersistence?.();
  if (!context) return void ElMessage.error("画布尚未就绪，无法放大图片");
  await loadModels();
  const model = upscaleModel.value;
  if (!model) return void ElMessage.error("未找到 SeedVR2 3B 图片放大模型，请先在设置中启用本地模型");
  const factor = scaleFactorMap[scale.value];
  controller = new AbortController();
  try {
    await generation.run(async directory => {
      const results = await generation.generate("image", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "image"),
        // ACT: SeedVR2 工作流不含文本节点，提示词不参与推理；后端 schema 要求非空，填占位值。
        prompt: "图片放大",
        images: [{ path: source.url, mimeType: source.mimeType }],
        other: { rescale: factor },
      }, controller!.signal);
      const first = results[0];
      if (!first) throw new Error("SeedVR2 未返回放大图片");
      writeOutput({ url: first.path, mimeType: first.mimeType });
    });
  } finally {
    controller = undefined;
  }
}

function stopUpscale() {
  controller?.abort();
  void generation.cancel().catch(() => undefined);
}

function resizeImage(event: Event) {
  const img = event.currentTarget as HTMLImageElement;
  if (!img.naturalWidth || !img.naturalHeight) return;
  dimensions.value = { width: img.naturalWidth, height: img.naturalHeight };
  imageAspect.value = img.naturalWidth / img.naturalHeight;
}

onScopeDispose(() => controller?.abort());

function getConfig() {
  return {
    config: { scale: scale.value },
    scaleOptions,
    modelAvailable: !!upscaleModel.value,
    model: upscaleModel.value ? { providerId: upscaleModel.value.providerId, modelId: upscaleModel.value.modelId, label: upscaleModel.value.label } : null,
    sourceImage: sourceImage.value ?? null,
    outputImage: outputFile.value ?? null,
  };
}

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为放大原图，path 使用工作区相对路径；不启动放大",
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
      (data.value as { source?: MediaValue }).source = { url: path, mimeType };
      return { sourceImage: { url: path, mimeType } };
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "getConfig",
  description: "读取此 SeedVR2 3B 图片放大节点的放大倍数（原画/2x/3x/4x）、ComfyUI 模型就绪状态以及原图/输出信息",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await loadModels(signal);
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改 SeedVR2 3B 图片放大倍数（原画/2x/3x/4x）；不启动放大",
  parameters: z.strictObject({ scale: z.enum(scaleOptions) }),
  execute({ scale: nextScale }) {
    if (busy.value) throw new Error("图片正在处理，请稍后修改配置");
    scale.value = nextScale;
    return getConfig();
  },
});

nodeTools.register({
  name: "generateImage",
  description: "启动 ComfyUI SeedVR2 3B 图片放大后台任务；立即返回已开始，用 getGenerationStatus 查询结果、cancelGeneration 停止",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("图片正在处理，请等待完成");
    const source = sourceImage.value;
    if (!source) throw new Error("请先连接上游图片或通过 setImage 设置图片");
    if (!getPersistence?.()) throw new Error("画布尚未就绪，无法放大图片");
    await loadModels(signal);
    signal?.throwIfAborted();
    const model = upscaleModel.value;
    if (!model) throw new Error("未找到 SeedVR2 3B 图片放大模型，请确认 ComfyUI 服务已启动且包含对应工作流");
    const factor = scaleFactorMap[scale.value];
    const runController = new AbortController();
    controller = runController;
    void generation.run(async directory => {
      const results = await generation.generate("image", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "image"),
        prompt: "图片放大",
        images: [{ path: source.url, mimeType: source.mimeType }],
        other: { rescale: factor },
      }, runController.signal);
      const first = results[0];
      if (!first) throw new Error("SeedVR2 未返回放大图片");
      writeOutput({ url: first.path, mimeType: first.mimeType });
    }).catch(error => showNodeError(error, "图片放大失败")).finally(() => {
      if (controller === runController) controller = undefined;
    });
    return { status: "generating", scale: scale.value };
  },
});
</script>

<style scoped lang="scss">
.promptCard {
  border-radius: 12px;
}
.composerHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
  > div:first-child {
    display: flex;
    align-items: center;
    gap: 6px;
    strong { font-size: 14px; }
  }
}
.headerMeta {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.scaleRow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
}
.scaleRow .scaleLabel {
  flex: none;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.scaleRow .el-select {
  flex: 1;
}
.promptFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.modelBadge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  min-width: 0;
  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .targetSize {
    flex: none;
    color: var(--el-color-primary);
  }
}
.sendButton {
  flex: none;
}
.modelHint {
  margin: 8px 0 0;
  color: var(--el-color-danger);
  font-size: 12px;
}
.imageContent {
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
}
.previewImg {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.imageEmpty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  color: var(--el-text-color-placeholder);
}
.emptyActions {
  display: flex;
  gap: 4px;
}
.fileInput {
  display: none;
}
</style>
