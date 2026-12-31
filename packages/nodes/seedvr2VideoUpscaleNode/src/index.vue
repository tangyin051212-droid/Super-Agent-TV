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
    :bottomWidth="560"
    :mediaAspect="previewUrl ? videoAspect : 0"
    @fullscreen="player?.enterFullscreen()">
    <template #topActions>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="busy" text title="替换视频" aria-label="替换视频" @click.stop="fileInput?.click()">替换视频</el-button>
      <mediaHistory mediaType="video" :current="outputFile" :disabled="busy" @select="applyOutput" />
    </template>
    <mediaNodePreview v-model:resolution="resolution" :src="previewUrl" class="videoContent nopan">
      <videoPlayer v-if="previewUrl" ref="player" :key="previewUrl" :src="previewUrl" @loadedmetadata="resizeVideo" />
      <div v-if="!previewUrl" class="videoEmpty" role="img" aria-label="暂无视频">
        <icon-sparkles :size="46" stroke="1.25" aria-hidden="true" />
        <div class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传视频" aria-label="上传视频" @dblclick.stop @click.stop="fileInput?.click()">上传视频</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择视频" aria-label="从素材库选择视频" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
      </div>
      <input ref="fileInput" class="fileInput" type="file" accept="video/*" aria-label="选择视频" :disabled="busy" @change="uploadVideo" />
    </mediaNodePreview>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <header class="composerHeader">
          <div><icon-sparkles :size="15" /><strong>SeedVR2 3B 视频放大</strong></div>
          <span>{{ incomingVideo && !outputFile ? '已接入连线视频，可直接放大' : '提升清晰度与细节' }}</span>
        </header>
        <div class="promptFooter">
          <el-select v-model="scale" size="small" class="scaleSelect" aria-label="放大倍率" :disabled="busy">
            <el-option v-for="item in scaleOptions" :key="item" :label="item === '原画' ? '原分辨率 (1×)' : `放大 ${item}`" :value="item" />
          </el-select>
          <div class="sizeInfo" aria-live="polite">
            <span v-if="dimensions">原分辨率 {{ dimensions.width }} × {{ dimensions.height }}</span>
            <template v-if="targetSize">
              <icon-arrow-right :size="14" aria-hidden="true" />
              <strong>目标 {{ targetSize }}</strong>
            </template>
          </div>
          <el-button
            class="sendButton"
            type="primary"
            :icon="running ? IconPlayerStop : IconArrowUp"
            :disabled="uploading || (!running && !displayFile)"
            @click="running ? stopUpscale() : startUpscale().catch(error => showNodeError(error, '视频放大失败'))">
            {{ running ? '停止放大' : '开始放大' }}
          </el-button>
        </div>
        <p v-if="modelMissing" class="modelHint" role="alert">未检测到 SeedVR2 3B 模型，请在设置中启用本地 ComfyUI 模型。</p>
      </el-card>
    </template>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElMessage, ElOption, ElSelect } from "element-plus";
import { IconArrowRight, IconArrowUp, IconFolder, IconPlayerStop, IconSparkles, IconTransfer, IconUpload } from "@tabler/icons-vue";
import {
  findNodeModel, getNodeModelIdentity, nodeSkeleton, nodeTools, useNode as useNodeScaffold, z,
  type NodeHandle, type NodeMediaModel,
} from "@super-agent-tv/nodes-scaffold/runtime";
import { useNodePersistence } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import { useNodeGeneration } from "@super-agent-tv/node-shared/useNodeGeneration";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import { showNodeError } from "@super-agent-tv/node-shared/showNodeError";
import mediaHistory from "@super-agent-tv/node-shared/mediaHistory";
import mediaNodePreview from "@super-agent-tv/node-shared/mediaNodePreview";
import videoPlayer from "@super-agent-tv/node-video/videoPlayer";

defineOptions({
  inheritAttrs: false,
  icon: IconSparkles,
  handles: [
    { id: "in", type: "target", dataType: "VIDEO", label: "视频输入" },
    { id: "video", type: "source", dataType: "VIDEO", label: "视频输出" },
  ] satisfies NodeHandle[],
});

const MODEL_ID = "local-seedvr2-3b";
const scaleOptions = ["原画", "1.5x", "2x", "3x", "4x"] as const;
type ScaleOption = typeof scaleOptions[number];
const scaleFactorMap: Record<ScaleOption, number> = { "原画": 1, "1.5x": 1.5, "2x": 2, "3x": 3, "4x": 4 };

const { id, node, nodeProps, outputs, files, ai } = useNodeScaffold({ label: "SeedVR2 3B 视频放大" });
const getPersistence = useNodePersistence();
const { refList } = useNodeReferences();
const mediaModels = shallowRef<NodeMediaModel[]>([]);
let controller: AbortController | undefined;
const generation = useNodeGeneration(outputs, () => controller?.abort(), { ai, models: mediaModels });
const { generating, running, progress } = generation;
const uploading = ref(false);
const resolution = ref("");
const dimensions = shallowRef<{ width: number; height: number }>();
const videoAspect = ref(0);
const player = ref<InstanceType<typeof videoPlayer>>();
const fileInput = ref<HTMLInputElement>();
const data = computed(() => node.data as { scale?: ScaleOption });

type MediaValue = { url: string; mimeType: string };
const readMedia = (output: unknown): MediaValue | undefined => {
  const item = output as { dataType?: string; value?: MediaValue } | undefined;
  return item?.dataType === "VIDEO" && item.value?.url ? item.value : undefined;
};
const writeVideo = (value: MediaValue) => { outputs.value.video = { dataType: "VIDEO", value }; };
const applyOutput = (value: MediaValue) => writeVideo(value);

const scale = computed<ScaleOption>({
  get: () => (data.value.scale && scaleOptions.includes(data.value.scale) ? data.value.scale : "2x"),
  set: value => { data.value.scale = value; },
});

const incomingVideo = computed<MediaValue | undefined>(() => {
  for (const reference of refList.value) {
    if (reference.dataType === "VIDEO" && reference.value && typeof reference.value === "object" && "url" in reference.value) {
      return reference.value as MediaValue;
    }
  }
  return undefined;
});
const outputFile = computed(() => readMedia(outputs.value.video));
const displayFile = computed<MediaValue | undefined>(() => outputFile.value ?? incomingVideo.value);
const previewUrl = files.useFileUrl(displayFile, error => ElMessage.error(error instanceof Error ? error.message : "视频读取失败"));
const downloadName = computed(() => displayFile.value?.url.split(/[\\/]/).at(-1));
const targetSize = computed(() => {
  if (!dimensions.value) return "";
  const factor = scaleFactorMap[scale.value];
  const w = Math.round(dimensions.value.width * factor);
  const h = Math.round(dimensions.value.height * factor);
  return `${w} × ${h}`;
});
const busy = computed(() => generating.value || uploading.value);
const modelMissing = computed(() => mediaModels.value.every(model => model.modelId !== MODEL_ID));

watch(previewUrl, () => { dimensions.value = undefined; videoAspect.value = 0; });

async function loadModels(signal?: AbortSignal) {
  const models = await ai.getMediaModels(signal);
  signal?.throwIfAborted();
  const list = models.filter(model => model.type === "video" && model.providerId === "comfyui" && model.modelId === MODEL_ID);
  mediaModels.value = list;
  return list;
}

void loadModels().catch(() => undefined);

async function writeUploadedVideo(file: File) {
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    writeVideo({ url, mimeType: file.type });
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "视频上传失败");
  } finally { uploading.value = false; }
}

async function uploadVideo(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  if (!file.type.startsWith("video/")) return void ElMessage.error("请选择视频文件");
  await writeUploadedVideo(file);
}

async function selectAsset() {
  const file = await files.pickAsset?.("video");
  if (file) await writeUploadedVideo(file);
}

async function startUpscale() {
  const source = displayFile.value;
  if (!source) return void ElMessage.error("请先上传或连接视频");
  const context = getPersistence?.();
  if (!context) return void ElMessage.error("画布尚未就绪，无法放大视频");
  await loadModels();
  const model = mediaModels.value[0];
  if (!model) return void ElMessage.error("未找到 SeedVR2 3B 视频放大模型，请先在设置中启用本地模型");
  const factor = scaleFactorMap[scale.value];
  controller = new AbortController();
  try {
    await generation.run(async directory => {
      const results = await generation.generate("video", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "video"),
        // ACT: SeedVR2 工作流不含文本节点，提示词不参与推理；但后端 schema 要求 prompt 非空，
        // 这里填入占位值以通过校验，避免触发 400 参数错误。
        prompt: "视频放大",
        videos: [{ path: source.url, mimeType: source.mimeType }],
        other: { rescale: factor },
      }, controller!.signal);
      const first = results[0];
      if (!first) throw new Error("SeedVR2 未返回放大视频");
      writeVideo({ url: first.path, mimeType: first.mimeType });
    });
  } finally {
    controller = undefined;
  }
}

function stopUpscale() {
  controller?.abort();
  void generation.cancel().catch(() => undefined);
}

async function resizeVideo(event: Event) {
  const video = event.currentTarget as HTMLVideoElement;
  if (!video.videoWidth || !video.videoHeight) return;
  dimensions.value = { width: video.videoWidth, height: video.videoHeight };
  videoAspect.value = video.videoWidth / video.videoHeight;
  await nextTick();
}

onScopeDispose(() => controller?.abort());

function getConfig() {
  const model = mediaModels.value[0];
  return {
    config: { scale: scale.value },
    scaleOptions,
    modelAvailable: !!model,
    model: model ? { providerId: model.providerId, modelId: model.modelId, label: model.label } : null,
    sourceVideo: displayFile.value ?? null,
    outputVideo: outputFile.value ?? null,
  };
}

nodeTools.register({
  name: "setVideo",
  description: "选择工作区内已有的视频文件作为此 SeedVR2 3B 视频放大节点的输入/输出视频，path 使用工作区相对路径；不启动放大",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^video\/[a-zA-Z0-9.+-]+$/),
  }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("视频正在处理，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("视频不能为空且不能超过 100 MB");
      writeVideo({ url: path, mimeType });
      return outputs.value.video;
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "getConfig",
  description: "读取此 SeedVR2 3B 视频放大节点的放大倍率（原画/1.5x/2x/3x/4x）、ComfyUI 模型就绪状态以及原视频/输出信息",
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
  description: "修改 SeedVR2 3B 视频放大倍率（原画/1.5x/2x/3x/4x）；不启动放大",
  parameters: z.strictObject({ scale: z.enum(scaleOptions) }),
  execute({ scale: nextScale }) {
    if (busy.value) throw new Error("视频正在处理，请稍后修改配置");
    scale.value = nextScale;
    return getConfig();
  },
});

nodeTools.register({
  name: "generateVideo",
  description: "启动 ComfyUI SeedVR2 3B 视频放大后台任务；立即返回已开始，用 getGenerationStatus 查询结果、cancelGeneration 停止",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("视频正在处理，请等待完成");
    const source = displayFile.value;
    if (!source) throw new Error("请先连接上游视频或通过 setVideo 设置视频");
    if (!getPersistence?.()) throw new Error("画布尚未就绪，无法放大视频");
    await loadModels(signal);
    signal?.throwIfAborted();
    const model = mediaModels.value[0];
    if (!model) throw new Error("未找到 SeedVR2 3B 视频放大模型，请确认 ComfyUI 服务已启动且包含对应工作流");
    const factor = scaleFactorMap[scale.value];
    const runController = new AbortController();
    controller = runController;
    void generation.run(async directory => {
      const results = await generation.generate("video", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "video"),
        prompt: "视频放大",
        videos: [{ path: source.url, mimeType: source.mimeType }],
        other: { rescale: factor },
      }, runController.signal);
      const first = results[0];
      if (!first) throw new Error("SeedVR2 未返回放大视频");
      writeVideo({ url: first.path, mimeType: first.mimeType });
    }).catch(error => showNodeError(error, "视频放大失败")).finally(() => {
      if (controller === runController) controller = undefined;
    });
    return { status: "generating", scale: scale.value };
  },
});
</script>

<style scoped lang="scss">
.videoContent {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 180px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .videoEmpty {
    display: grid;
    place-items: center;
    gap: 10px;
    min-height: 180px;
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
  .composerHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 10px;

    div { display: flex; align-items: center; gap: 6px; }
    span { color: var(--el-text-color-secondary); font-size: 12px; }
  }

  .promptFooter {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .scaleSelect { width: 132px; }

  .sizeInfo {
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--el-text-color-regular);
    font-size: 12px;

    strong { color: var(--el-color-primary); }
  }

  .sendButton { min-width: 104px; margin-left: auto; }

  .modelHint { margin: 8px 0 0; color: var(--el-color-warning); font-size: 12px; }
}
</style>
