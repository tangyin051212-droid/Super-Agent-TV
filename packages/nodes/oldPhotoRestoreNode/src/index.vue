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
      <img v-if="previewUrl" :src="previewUrl" alt="老照片修复预览" class="previewImg" draggable="false" @load="resizeImage" />
      <div v-else class="imageEmpty" role="img" aria-label="暂无图片">
        <icon-photo-spark :size="46" stroke="1.25" aria-hidden="true" />
        <div class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传老照片" aria-label="上传老照片" @dblclick.stop @click.stop="fileInput?.click()">上传图片</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择图片" aria-label="从素材库选择图片" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
      </div>
      <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择老照片" :disabled="busy" @change="uploadImage" />
    </mediaNodePreview>
    <template #bottom>
      <el-card class="promptCard nodrag nopan nowheel" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }" @pointerdown.stop @mousedown.stop @keydown.stop>
        <header class="composerHeader">
          <div><icon-photo-spark :size="15" /><strong>老照片修复</strong></div>
          <div class="headerMeta">
            <span>{{ incomingImage ? '已接入上游图片' : uploadedFile ? '已上传原图' : '请连接或上传老照片' }}</span>
            <el-button link size="small" :disabled="busy || prompt === DEFAULT_RESTORE_PROMPT" @click="resetPrompt">恢复默认提示词</el-button>
          </div>
        </header>
        <div class="sizeRow">
          <span class="sizeLabel">输出尺寸</span>
          <el-select v-model="outputSize" size="small" aria-label="输出尺寸" :disabled="busy">
            <el-option v-for="item in sizeOptions" :key="item.value" :label="item.label" :value="item.value" />
          </el-select>
        </div>
        <el-input
          v-model="prompt"
          type="textarea"
          :rows="4"
          resize="vertical"
          placeholder="输入老照片修复与上色提示词…"
          aria-label="老照片修复提示词"
          :disabled="busy" />
        <div class="promptFooter">
          <span class="modelBadge">
            <icon-sparkles :size="14" aria-hidden="true" />
            <span>{{ restoreModel?.label ?? 'Qwen Image 2.1 · 老照片修复' }}</span>
          </span>
          <el-button
            class="sendButton"
            type="primary"
            :icon="running ? IconPlayerStop : IconArrowUp"
            :disabled="uploading || (!running && (!sourceImage || !prompt.trim()))"
            @click="running ? stopRestore() : startRestore().catch(error => showNodeError(error, '老照片修复失败'))">
            {{ running ? '停止修复' : '开始修复' }}
          </el-button>
        </div>
        <p v-if="modelMissing" class="modelHint" role="alert">未检测到 ComfyUI 老照片修复模型（Qwen Image 2.1 · 老照片修复），请确认 ComfyUI 服务已启动且包含老照片修复工作流。</p>
      </el-card>
    </template>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElInput, ElMessage, ElOption, ElSelect } from "element-plus";
import { IconArrowUp, IconFolder, IconPhotoSpark, IconPlayerStop, IconSparkles, IconTransfer, IconUpload } from "@tabler/icons-vue";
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
  icon: IconPhotoSpark,
  handles: [
    { id: "in", type: "target", dataType: "IMAGE", label: "图片输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "修复输出" },
  ] satisfies NodeHandle[],
});

const MODEL_ID = "local-qwen-image-2-1-restore";
const DEFAULT_RESTORE_PROMPT = "将这张黑白照片上色，输出一张完整、自然、色彩明确的彩色照片：按真实世界的色彩规律为画面中全部内容重新赋予颜色，色彩必须明确、饱和、通透，具有完整的色彩层次与冷暖关系，而不是只叠加一层淡淡的暖黄、棕褐或单色调子——人物皮肤呈现带有血色、有明暗过渡的自然肉色，头发与眉毛呈现其真实的黑、棕或灰色，眼白与瞳孔清晰分明，衣物呈现具体可辨的固有色与布料质感，树木草地呈现不同层次的绿色，天空与水面呈现自然蓝色，砖石、木材、金属、器物各按真实材质呈现应有色彩，画面中不存在任何残留的灰阶、单色或未上色区域。除色彩之外，原图的一切内容必须完全保持不变：画幅与构图完全一致，不裁切、不扩图、不旋转、不改比例；画面中每个人物、物体、建筑与环境的数量、位置、大小、比例、朝向、姿态、动作、表情、轮廓与形状逐一无改动；人物面部五官、脸型、年龄感与身份特征一律保持原样，不做任何美化、磨皮、瘦脸、整容或风格化处理；不增加、不删除、不替换、不移动、不翻转、不重新设计任何元素，不改变任何物体的款式、结构、纹理与其既有的破损痕迹。原有光线方向与明暗关系整体保持不变，仅由灰阶转为彩色，阴影与高光的位置和强弱维持原状。保持这是一张真实摄影照片的媒介质感，保留原有的胶片颗粒、景深与成像特征，不做油画化、插画化、3D 渲染、上釉或过曝处理。不添加任何新的文字、水印、签名、边框或装饰，原图已有的文字保持内容、位置与字体完全一致。";

type MediaValue = { url: string; mimeType: string };

const { id, node, nodeProps, outputs, files, ai } = useNodeScaffold({ label: "老照片修复" });
const getPersistence = useNodePersistence();
const { refList } = useNodeReferences();
const mediaModels = shallowRef<NodeMediaModel[]>([]);
const modelsLoaded = ref(false);
let controller: AbortController | undefined;
const generation = useNodeGeneration(outputs, () => controller?.abort(), { ai, models: mediaModels });
const { generating, running, progress } = generation;
const uploading = ref(false);
const resolution = ref("");
const imageAspect = ref(0);
const fileInput = ref<HTMLInputElement>();
const data = computed(() => node.data as { prompt?: string; source?: MediaValue; outputSize?: string });
if (data.value.prompt === undefined) data.value.prompt = DEFAULT_RESTORE_PROMPT;
// ACT: 默认跟随原图（修复工作流的 EmptyLatentImage 宽高来自 GetImageSize），
// 选择固定档位时由服务端按目标百万像素改写工作流宽高。
const sizeOptions = [
  { value: "follow", label: "跟随原图" },
  { value: "1K", label: "1K（约 1024×1024）" },
  { value: "2K", label: "2K（约 2048×2048）" },
  { value: "3K", label: "3K（约 3072×3072）" },
  { value: "4K", label: "4K（4096×4096）" },
] as const;
const outputSize = computed({
  get: () => data.value.outputSize ?? "follow",
  set: (value: string) => { data.value.outputSize = value === "follow" ? undefined : value; },
});

const prompt = computed({
  get: () => data.value.prompt ?? DEFAULT_RESTORE_PROMPT,
  set: value => { data.value.prompt = value; },
});

const readMedia = (output: unknown): MediaValue | undefined => {
  const item = output as { dataType?: string; value?: MediaValue } | undefined;
  return item?.dataType === "IMAGE" && item.value?.url ? item.value : undefined;
};
const writeOutput = (value: MediaValue) => { outputs.value.image = { dataType: "IMAGE", value }; };
const applyOutput = (value: MediaValue) => writeOutput(value);

const incomingImage = computed<MediaValue | undefined>(() => {
  for (const reference of refList.value) {
    if (reference.dataType === "IMAGE" && reference.value && typeof reference.value === "object" && "url" in reference.value) {
      return reference.value as MediaValue;
    }
  }
  return undefined;
});
const uploadedFile = computed<MediaValue | undefined>(() => data.value.source?.url ? data.value.source : undefined);
const outputFile = computed(() => readMedia(outputs.value.image));
const sourceImage = computed<MediaValue | undefined>(() => incomingImage.value ?? uploadedFile.value ?? outputFile.value);
const displayFile = computed<MediaValue | undefined>(() => outputFile.value ?? incomingImage.value ?? uploadedFile.value);
const previewUrl = files.useFileUrl(displayFile, error => ElMessage.error(error instanceof Error ? error.message : "图片读取失败"));
const downloadName = computed(() => displayFile.value?.url.split(/[\\/]/).at(-1));
const busy = computed(() => generating.value || uploading.value);
const restoreModel = computed(() => mediaModels.value[0]);
const modelMissing = computed(() => modelsLoaded.value && !restoreModel.value);

watch(previewUrl, () => { imageAspect.value = 0; });

async function loadModels(signal?: AbortSignal) {
  const models = await ai.getMediaModels(signal);
  signal?.throwIfAborted();
  mediaModels.value = models.filter(model =>
    model.type === "image" && model.providerId === "comfyui" && (model.modelId === MODEL_ID || /修复|restor/i.test(model.label)));
  modelsLoaded.value = true;
  return mediaModels.value;
}

void loadModels().catch(() => undefined);

function resetPrompt() {
  data.value.prompt = DEFAULT_RESTORE_PROMPT;
}

async function writeUploadedImage(file: File) {
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    data.value.source = { url, mimeType: file.type };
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

async function startRestore() {
  const source = sourceImage.value;
  if (!source) return void ElMessage.error("请先连接或上传老照片");
  const context = getPersistence?.();
  if (!context) return void ElMessage.error("画布尚未就绪，无法修复图片");
  await loadModels();
  const model = restoreModel.value;
  if (!model) return void ElMessage.error("未找到 ComfyUI 老照片修复模型，请确认 ComfyUI 已启动");
  controller = new AbortController();
  try {
    await generation.run(async directory => {
      const results = await generation.generate("image", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "image"),
        prompt: prompt.value.trim(),
        images: [{ path: source.url, mimeType: source.mimeType }],
        ...(outputSize.value !== "follow" ? { size: outputSize.value } : {}),
      }, controller!.signal);
      const first = results[0];
      if (!first) throw new Error("老照片修复未返回结果图片");
      writeOutput({ url: first.path, mimeType: first.mimeType });
    });
  } finally {
    controller = undefined;
  }
}

function stopRestore() {
  controller?.abort();
  void generation.cancel().catch(() => undefined);
}

function resizeImage(event: Event) {
  const img = event.currentTarget as HTMLImageElement;
  if (!img.naturalWidth || !img.naturalHeight) return;
  imageAspect.value = img.naturalWidth / img.naturalHeight;
}

onScopeDispose(() => controller?.abort());

const validOutputSizes = ["follow", "1K", "2K", "3K", "4K"] as const;

function getConfig() {
  return {
    config: { outputSize: outputSize.value, prompt: prompt.value },
    sizeOptions,
    modelAvailable: !!restoreModel.value,
    model: restoreModel.value ? { providerId: restoreModel.value.providerId, modelId: restoreModel.value.modelId, label: restoreModel.value.label } : null,
    sourceImage: sourceImage.value ?? null,
    outputImage: outputFile.value ?? null,
  };
}

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为老照片修复原图，path 使用工作区相对路径；不启动修复",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
  }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("老照片正在处理，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("图片不能为空且不能超过 100 MB");
      data.value.source = { url: path, mimeType };
      return { sourceImage: data.value.source };
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "getConfig",
  description: "读取此老照片修复节点的输出尺寸（follow/1K/2K/3K/4K）、修复提示词、ComfyUI 老照片修复模型就绪状态以及原图/输出信息",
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
  description: "修改老照片修复的输出尺寸档位（follow 跟随原图，或 1K/2K/3K/4K）；不启动修复",
  parameters: z.strictObject({ outputSize: z.enum(validOutputSizes) }),
  execute({ outputSize: size }) {
    if (busy.value) throw new Error("老照片正在处理，请稍后修改配置");
    outputSize.value = size;
    return getConfig();
  },
});

nodeTools.register({
  name: "setPrompt",
  description: "修改老照片修复提示词；传 reset: true 可恢复默认上色与保真提示词；不启动修复",
  parameters: z.strictObject({
    prompt: z.string().optional(),
    reset: z.boolean().optional(),
  }).refine(args => args.reset === true || args.prompt !== undefined, "请提供 prompt 或设置 reset: true"),
  execute(args) {
    if (busy.value) throw new Error("老照片正在处理，请稍后修改提示词");
    data.value.prompt = args.reset ? DEFAULT_RESTORE_PROMPT : args.prompt!;
    return { prompt: prompt.value };
  },
});

nodeTools.register({
  name: "generateImage",
  description: "启动 ComfyUI 老照片修复后台任务（使用当前原图、输出尺寸与提示词）；立即返回已开始，用 getGenerationStatus 查询结果、cancelGeneration 停止",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    if (busy.value) throw new Error("老照片正在处理，请等待完成");
    const source = sourceImage.value;
    if (!source) throw new Error("请先连接上游图片或通过 setImage 设置老照片");
    if (!prompt.value.trim()) throw new Error("请填写老照片修复提示词");
    if (!getPersistence?.()) throw new Error("画布尚未就绪，无法修复图片");
    await loadModels(signal);
    signal?.throwIfAborted();
    const model = restoreModel.value;
    if (!model) throw new Error("未找到 ComfyUI 老照片修复模型，请确认 ComfyUI 已启动且包含老照片修复工作流");
    const runController = new AbortController();
    controller = runController;
    void generation.run(async directory => {
      const results = await generation.generate("image", {
        ...getNodeModelIdentity(model),
        directory,
        outputDirectory: files.nodeMediaOutputDirectory(id, "image"),
        prompt: prompt.value.trim(),
        images: [{ path: source.url, mimeType: source.mimeType }],
        ...(outputSize.value !== "follow" ? { size: outputSize.value } : {}),
      }, runController.signal);
      const first = results[0];
      if (!first) throw new Error("老照片修复未返回结果图片");
      writeOutput({ url: first.path, mimeType: first.mimeType });
    }).catch(error => showNodeError(error, "老照片修复失败")).finally(() => {
      if (controller === runController) controller = undefined;
    });
    return { status: "generating", outputSize: outputSize.value };
  },
});
</script>

<style scoped lang="scss">
.imageContent {
  position: relative;
  display: grid;
  place-items: center;
  min-height: 180px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .previewImg {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
  }

  .imageEmpty {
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

  .headerMeta {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .promptFooter {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 10px;
  }

  .modelBadge {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--el-fill-color-light);
    color: var(--el-text-color-regular);
    font-size: 12px;
  }

  .sendButton { min-width: 104px; }

  .sizeRow {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
.sizeRow .sizeLabel {
  flex: none;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.sizeRow .el-select {
  flex: 1;
}
.modelHint { margin: 8px 0 0; color: var(--el-color-warning); font-size: 12px; }
}
</style>
