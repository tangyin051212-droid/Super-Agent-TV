<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :titleDetail="resolution"
    :processing="running || uploading"
    :taskActive="!!(creatingVariation || editor?.busy || lighting?.generating || multiAngle?.generating || gridSplit?.splitting || panorama?.busy || toolDialog?.busy)"
    :progress="running ? progress : null"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="previewVisible = true"
    :bottomWidth="660"
    :mediaAspect="previewUrl || inpaintGuideUrl ? imageAspect : 0">
    <template v-if="editor?.mode" #top><div ref="paintToolbar" /></template>
    <template #topActions>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="toolDialog?.busy || generating || deleting || lighting?.generating || multiAngle?.generating || panorama?.busy" text title="替换图片" aria-label="替换图片" @click.stop="toolMenu?.replaceSource('替换图片')">替换</el-button>
      <el-button :icon="IconBrush" :disabled="toolDialog?.busy || generating || deleting || uploading || lighting?.generating || multiAngle?.generating || panorama?.busy || !previewUrl || gridSplit?.splitting" text title="涂抹需要修改的区域" aria-label="局部重绘" @click.stop="startEditor('inpaint')">局部重绘</el-button>
      <el-button :icon="IconPencil" :disabled="toolDialog?.busy || generating || deleting || uploading || lighting?.generating || multiAngle?.generating || panorama?.busy || !previewUrl || gridSplit?.splitting" text title="标记" aria-label="标记" @click.stop="startEditor('mark')">标记</el-button>
      <mediaHistory mediaType="image" :current="outputFile" :disabled="toolDialog?.busy || generating || deleting || uploading || lighting?.generating || multiAngle?.generating || panorama?.busy" @select="outputs.image = { dataType: 'IMAGE', value: $event }" />
      <mediaToolMenu ref="toolMenu" :tools="imageTools" :source="outputFile" sourceKind="image" :importSource="setImageFile" :disabled="toolsDisabled || toolDialog?.busy" @select="openTool($event)" />
      <el-dropdown v-if="!editor?.mode" trigger="click" :disabled="toolsDisabled || !previewUrl" @command="openAction">
        <el-button text :disabled="toolsDisabled || !previewUrl" title="创意生成工具" aria-label="创意生成工具"><icon-dots :size="18" /></el-button>
        <template #dropdown><el-dropdown-menu>
          <el-dropdown-item command="lighting" :icon="IconSun">调整光线</el-dropdown-item>
          <el-dropdown-item command="multiAngle" :icon="IconCameraRotate">更换视角</el-dropdown-item>
          <el-dropdown-item command="split" :icon="IconLayoutGrid" :disabled="gridSplit?.splitting">分格切图</el-dropdown-item>
          <el-dropdown-item command="panorama" :icon="IconPanoramaHorizontal">全景图</el-dropdown-item>
        </el-dropdown-menu></template>
      </el-dropdown>
    </template>
    <mediaNodePreview v-model:resolution="resolution" :src="previewUrl || inpaintGuideUrl" class="imageContent nopan">
      <imageEditor
        v-if="previewUrl"
        ref="editor"
        :src="previewUrl"
        :toolbarTarget="paintToolbar"
        :disabled="generating || deleting || uploading || lighting?.generating || multiAngle?.generating || panorama?.busy"
        alt="生成图片"
        @load="resizeImage"
        @error="showNodeError('无法预览该图片', '图片预览失败')" />
      <div v-else-if="inpaintGuideUrl" class="inpaintGuide">
        <img :src="inpaintGuideUrl" alt="局部重绘标注图" draggable="false" @load="resizeImage" @error="showNodeError('无法读取重绘标注图', '重绘标注读取失败')" />
        <span>红色标注为重绘区域</span>
      </div>
      <div v-else class="imageEmpty" role="img" aria-label="暂无生成图片">
        <icon-photo-ai :size="48" stroke="1.25" aria-hidden="true" />
        <div v-if="!generating && !deleting" class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传图片" aria-label="上传图片" @dblclick.stop @click.stop="fileInput?.click()">上传</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择图片" aria-label="从素材库选择图片" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
        <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择图片" :disabled="uploading || generating || deleting" @change="uploadImage" />
      </div>
    </mediaNodePreview>
    <template v-if="editor?.mode !== 'mark'" #bottom>
      <div v-if="lightingVisible" ref="lightingTarget" />
      <div v-else-if="multiAngleVisible" ref="multiAngleTarget" />
      <el-card v-else class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <header class="composerHeader">
          <div><icon-sparkles :size="15" /><strong>{{ editor?.mode === 'inpaint' ? '局部重绘' : outputFile ? '编辑此图' : '生成图片' }}</strong></div>
          <span>{{ editor?.mode === 'inpaint' ? '只替换涂抹区域，保留区域外像素' : outputFile ? '生成新版本 · 原图保留' : '生成后可继续编辑' }}</span>
        </header>
        <el-button v-if="inpaintGuideUrl && editor?.mode !== 'inpaint'" class="inpaintInfo" text :icon="IconBrush" @click="inpaintPreviewVisible = true">查看重绘标注</el-button>
        <imageEditComposer :disabled="generating || deleting || uploading || editor?.busy" />
        <promptInput v-if="editor?.mode === 'inpaint'" v-model="data.inpaintPromptModel" v-model:text="data.inpaintPrompt" :references="referenceMentions" :materials="materialMentions" :selectMaterial="selectMaterialReference" :selectAsset="selectAssetReference" :placeholder="'描述涂抹区域要变成什么，例如：换成黑色皮夹克，其他区域保持不变'" expandable />
        <promptInput v-else v-model="data.promptModel" v-model:text="data.prompt" :references="referenceMentions" :materials="materialMentions" :selectMaterial="selectMaterialReference" :selectAsset="selectAssetReference" :placeholder="outputFile ? '描述要修改的内容，例如：保留人物，只把背景换成雨夜街道' : '描述画面内容，输入 @ 添加参考图'" expandable />
        <label v-if="comfyTextToImage" class="mjOption" :title="mjStyleAvailable ? '开启 Krea2 双采优化和放大' : '当前模型没有可用的 MJ 双采工作流'">
          <el-switch v-model="mjStyleEnabled" aria-label="MJ" size="small" :disabled="!mjStyleAvailable || generating || deleting" />
          <span>MJ</span>
        </label>
        <div class="promptFooter">
          <modelSelect
            v-if="editor?.mode !== 'inpaint'"
            :empty="!visibleModels.length"
            :modelValue="selectedModel ? data.model : ''"
            class="modelSelect"
            filterable
            :loading="modelsLoading"
            :disabled="generating || deleting"
            placeholder="选择模型"
            aria-label="生成模型"
            :noDataText="noModelText"
            placement="top-start"
            @update:modelValue="selectModel"
            @visibleChange="(visible: boolean) => visible && loadModels().catch((error) => showNodeError(error, '模型读取失败'))">
            <template v-if="!selectedModel" #prefix><icon-sparkles :size="17" /></template>
            <template #label="{ label }"><modelLabel :label="label" :providerId="selectedModel?.providerId" :modelId="selectedModel?.modelId" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option
                v-for="item in provider.models"
                :key="item.modelId"
                :label="item.label"
                :value="getNodeModelKey(item)">
                <modelLabel :label="item.label" :providerId="item.providerId" :modelId="item.modelId" />
              </el-option>
            </el-option-group>
          </modelSelect>
          <imageGenerationSettings
            v-if="editor?.mode !== 'inpaint'"
            v-model:size="data.size"
            v-model:ratio="data.ratio"
            v-model:other="data.other"
            :model="selectedModel"
            :sizes="sizeOptions"
            :ratios="ratioOptions"
            :disabled="generating || deleting || !selectedModel"
            @update:size="sizeCustomized = true" />
          <el-button v-if="editor?.mode === 'inpaint'" class="confirmButton" type="primary" :icon="IconArrowUp" :loading="editor.busy" :disabled="deleting || uploading || !generationPrompt" @click="confirmInpaint().catch(error => showNodeError(error, '重绘节点创建失败'))">生成局部重绘</el-button>
          <div v-else class="generationActions">
            <mediaPrice v-if="priceInput" :quote="mediaQuote" />
            <el-button
              class="sendButton"
              :icon="running ? IconPlayerStop : IconArrowUp"
              :disabled="costBlocked || toolDialog?.busy || cancelling || deleting || uploading || (!generating && (editor?.busy || (!pendingRecovery && (!generationPrompt || !selectedModel))))"
              :loading="creatingVariation"
              :title="running ? '停止生成' : pendingRecovery ? '复查任务' : outputFile ? '生成编辑版本' : '生成图片'"
              :aria-label="running ? '停止生成' : pendingRecovery ? '复查任务' : outputFile ? '生成编辑版本' : '生成图片'"
              @click="running ? generationState.cancel().catch(error => showNodeError(error, '停止生成失败')) : submitGeneration().catch((error) => showNodeError(error, '图片生成失败'))" />
          </div>
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
  <mediaToolDialog ref="toolDialog" :file="outputFile" :src="imagePreviewUrl" :disabled="toolsDisabled" :run="runImageTool" />
  <imageLighting v-if="lightingVisible" ref="lighting" :src="imagePreviewUrl" :source="outputFile" :target="lightingTarget" :disabled="generating || deleting || uploading || gridSplit?.splitting" @close="lightingVisible = false" />
  <imageMultiAngle v-if="multiAngleVisible" ref="multiAngle" :src="imagePreviewUrl" :source="outputFile" :target="multiAngleTarget" :disabled="generating || deleting || uploading || gridSplit?.splitting" @close="multiAngleVisible = false" />
  <imagePanorama ref="panorama" :src="imagePreviewUrl" :source="outputFile" :disabled="generating || deleting || uploading || editor?.busy || lighting?.generating || multiAngle?.generating || gridSplit?.splitting" @open="openPanorama" />
  <imageGridSplit ref="gridSplit" :src="imagePreviewUrl" :disabled="generating || deleting || uploading || lighting?.generating || multiAngle?.generating || panorama?.busy" :active="node.selected && !toolDialog?.visible" />
  <el-image-viewer v-if="inpaintPreviewVisible && inpaintGuideUrl" :urlList="[inpaintGuideUrl]" teleported @close="inpaintPreviewVisible = false" />
  <el-image-viewer
    v-if="previewVisible && previewUrl"
    :urlList="[imagePreviewUrl]"
    teleported
    @close="previewVisible = false" />
</template>

<script setup lang="ts">
import mediaNodePreview from "@super-agent-tv/node-shared/mediaNodePreview";
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElOption, ElOptionGroup, ElImageViewer, ElDropdown, ElDropdownItem, ElDropdownMenu, ElSwitch } from "element-plus";
import { IconPhotoAi, IconSparkles, IconArrowUp, IconPlayerStop, IconTransfer, IconLayoutGrid, IconBrush, IconPencil, IconSun, IconCameraRotate, IconPanoramaHorizontal, IconUpload, IconFolder, IconDots } from "@tabler/icons-vue";
import { findNodeModel, getNodeModelIdentity, getNodeModelKey, nodeSkeleton, nodeTools, useNode, useNodeModelMemory, useNodeModelSelection, useNodeToolsContext, z, type NodeMediaModel, type NodeImageRequest, type NodeHandle } from "@super-agent-tv/nodes-scaffold/runtime";
import { groupNodeModels } from "@super-agent-tv/node-shared/groupNodeModels";
import { compatibleModels, noCompatibleModelText, type ReferenceCounts } from "@super-agent-tv/node-shared/modelCompatibility";
import { defaultImageSize, defaultMediaRatio, pickImageSize, pickRatio, readMediaAspect } from "@super-agent-tv/node-shared/smartMediaDefaults";
import { getMediaMimeType } from "@super-agent-tv/node-shared/mediaTypes";
import mediaToolMenu from "@super-agent-tv/node-shared/mediaToolMenu";
import mediaToolDialog from "@super-agent-tv/node-shared/mediaToolDialog";
import type { MediaToolSelection } from "@super-agent-tv/node-shared/mediaTools";
import { imageTools, runImageTool } from "@super-agent-tv/node-image/imageTools";
import modelLabel from "@super-agent-tv/node-shared/modelLabel";
import modelSelect from "@super-agent-tv/node-shared/modelSelect";
import { showNodeError } from "@super-agent-tv/node-shared/showNodeError";
import { useNodeGeneration } from "@super-agent-tv/node-shared/useNodeGeneration";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import { getModelFormValues, useImageModelForm } from "@super-agent-tv/node-shared/useModelForm";
import promptInput from "@super-agent-tv/node-shared/promptInput";
import mediaHistory from "@super-agent-tv/node-shared/mediaHistory";
import mediaPrice from "@super-agent-tv/node-shared/mediaPrice";
import { useMediaPrice } from "@super-agent-tv/node-shared/useMediaPrice";
import imageGridSplit from "@super-agent-tv/node-image/imageGridSplit";
import imageEditor from "@super-agent-tv/node-image/imageEditor";
import { buildInpaintRequest, useImageInpaint, type ImageInpaint } from "@super-agent-tv/node-image/imageInpaint";
import imageLighting from "@super-agent-tv/node-image/imageLighting";
import imagePanorama from "@super-agent-tv/node-image/imagePanorama";
import imageMultiAngle from "@super-agent-tv/node-image/imageMultiAngle";
import imageGenerationSettings from "@super-agent-tv/node-shared/imageGenerationSettings";
import imageEditComposer from "@super-agent-tv/node-image/imageEditComposer";
import { useImageVariationNode } from "@super-agent-tv/node-image/useImageVariationNode";

defineOptions({
  inheritAttrs: false,
  icon: IconPhotoAi,
  handles: [
    { id: "in", type: "target", dataType: ["IMAGE", "STRING"], label: "图片、文本输入" },
    { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
  ] satisfies NodeHandle[],
});
const { id, node, nodeProps, nodeEvent, outputs, files, ai, updateNodeInternals } = useNode({
  label: "图片",
  onModelsChanged: () => void refreshProviderModels(),
});
type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;
const data = computed(() => node.data as { prompt: string; promptModel: PromptModel; inpaintPrompt: string; inpaintPromptModel: PromptModel; model: string; size: string; ratio: string; other: Record<string, unknown>; mjStyle?: boolean; inpaint?: ImageInpaint });
data.value.prompt ??= "";
data.value.promptModel ??= [];
data.value.inpaintPrompt ??= "";
data.value.inpaintPromptModel ??= [];
let sizeCustomized = Boolean(data.value.size && data.value.size !== defaultImageSize);
data.value.model ??= "";
if (data.value.mjStyle === undefined && data.value.model === JSON.stringify(["comfyui", "Qwen image 2.1+Krea2 双采MJ风格.json"])) data.value.mjStyle = true;
data.value.size ??= defaultImageSize;
data.value.ratio ??= defaultMediaRatio;
data.value.other ??= {};
const { refList, referenceMentions, materialMentions, selectMaterialReference, selectAssetReference } = useNodeReferences();
const models = shallowRef<NodeMediaModel[]>([]);
const modelsLoading = ref(false);
const uploading = ref(false);
const fileInput = ref<HTMLInputElement>();
const toolMenu = ref<InstanceType<typeof mediaToolMenu>>();
const toolDialog = ref<InstanceType<typeof mediaToolDialog>>();
const toolsDisabled = computed(() => !!(generating.value || deleting.value || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || gridSplit.value?.splitting || panorama.value?.busy));
const gridSplit = ref<InstanceType<typeof imageGridSplit>>();
const editor = ref<InstanceType<typeof imageEditor>>();
const getNodeTools = useNodeToolsContext();
const createVariation = useImageVariationNode();
const creatingVariation = ref(false);
const generateInpaint = useImageInpaint((input, signal, recoveryData) => generationState.generate("image", input, signal, recoveryData));
const paintToolbar = ref<HTMLElement>();
const lighting = ref<InstanceType<typeof imageLighting>>();
const lightingTarget = ref<HTMLElement>();
const lightingVisible = ref(false);
const multiAngle = ref<InstanceType<typeof imageMultiAngle>>();
const multiAngleTarget = ref<HTMLElement>();
const multiAngleVisible = ref(false);
const panorama = ref<InstanceType<typeof imagePanorama>>();
let disposed = false;
const deleting = ref(false);
const previewVisible = ref(false);
const inpaintPreviewVisible = ref(false);
const imageAspect = ref(0);
const resolution = ref("");
let generationController: AbortController | undefined;
let generation: Promise<void> | undefined;
let modelsRequest: Promise<void> | undefined;
const selectedModel = useNodeModelSelection(models, computed({ get: () => data.value.model, set: value => { data.value.model = value; } }));
const modelMemory = useNodeModelMemory("image");
const { sizeOptions, ratioOptions } = useImageModelForm(data, selectedModel);
// 参考图存在时按参考图比例出图；没有参考图时固定 16:9，分辨率默认 1K。
const referenceImage = computed(() => {
  const first = refList.value.find(item => item.dataType === "IMAGE" && item.value?.url);
  return first?.dataType === "IMAGE" ? first.value : undefined;
});
const referenceImageUrl = files.useFileUrl(referenceImage, () => {});
const referenceAspect = ref(0);
let aspectRequest = 0;
watch(referenceImageUrl, async url => {
  const request = ++aspectRequest;
  const reference = referenceImage.value;
  if (!url || !reference) {
    referenceAspect.value = 0;
    return;
  }
  const aspect = await readMediaAspect({ url, mimeType: reference.mimeType });
  if (request === aspectRequest) referenceAspect.value = aspect ?? 0;
}, { immediate: true, flush: "post" });

watch([referenceAspect, sizeOptions, ratioOptions, selectedModel], ([aspect]) => {
  if (!selectedModel.value) return;
  const ratio = pickRatio(aspect || undefined, ratioOptions.value, aspect ? undefined : data.value.ratio);
  if (ratio !== data.value.ratio) data.value.ratio = ratio;
  if (!sizeCustomized || !data.value.size || (sizeOptions.value.length && !sizeOptions.value.includes(data.value.size))) {
    const size = pickImageSize(sizeOptions.value);
    if (size !== data.value.size) data.value.size = size;
  }
}, { immediate: true, flush: "sync" });
// 只展示与当前引用组合兼容的模型：纯文生图模型在接入图片或「编辑此图」时隐藏，图像编辑模型在无图时隐藏。
const referenceCounts = computed<ReferenceCounts>(() => {
  const connectedImages = refList.value.filter(item => item.dataType === "IMAGE").length;
  // 局部重绘固定发送「原图 + 引导图 + 额外参考图」，至少 2 张图；已有输出图进入「编辑此图」时，当前图本身作为第 1 张参考图。
  if (data.value.inpaint) {
    return { image: Math.max(2, connectedImages + 1), video: 0, audio: 0 };
  }
  const hasCurrentImage = outputs.value.image?.dataType === "IMAGE" && Boolean(outputs.value.image.value);
  return {
    image: connectedImages + (hasCurrentImage ? 1 : 0),
    video: 0,
    audio: 0,
  };
});
const comfyTextToImage = computed(() => selectedModel.value?.providerId === "comfyui" && referenceCounts.value.image === 0 && !data.value.inpaint && editor.value?.mode !== "inpaint");
const mjStyleAvailable = computed(() => comfyTextToImage.value && selectedModel.value?.supportsMjStyle === true);
const mjStyleEnabled = computed({
  get: () => mjStyleAvailable.value && data.value.mjStyle === true,
  set: (value: boolean) => { if (mjStyleAvailable.value) data.value.mjStyle = value; },
});
const visibleModels = computed(() => compatibleModels(models.value, referenceCounts.value, "image"));
// 没有任何模型与没有兼容模型的提示分开：接入参考后下拉为空时告诉用户是参考组合不匹配。
const noModelText = computed(() => models.value.length ? noCompatibleModelText(referenceCounts.value) || "请先在设置中添加图片模型" : "请先在设置中添加图片模型");
const modelGroups = computed(() => groupNodeModels(visibleModels.value));
// 引用变化导致当前模型不再兼容时，自动切到第一个兼容模型，避免保留不可用的选择。
watch(visibleModels, list => {
  if (!data.value.model || !models.value.length) return;
  if (findNodeModel(list, data.value.model)) return;
  const fallback = findNodeModel(list, modelMemory.get()) ?? list[0];
  data.value.model = fallback ? getNodeModelKey(fallback) : "";
}, { flush: "sync" });
const generationPrompt = computed(() =>
  [
    (editor.value?.mode === "inpaint" ? data.value.inpaintPrompt : data.value.prompt).trim(),
    ...refList.value.flatMap((item, index) => (item.dataType === "STRING" && item.value?.trim() ? [`参考 ${index + 1}：\n${item.value.trim()}`] : [])),
  ]
    .filter(Boolean)
    .join("\n\n")
);
const generationInput = computed<Omit<NodeImageRequest, "directory"> | undefined>(() => {
  const choice = selectedModel.value;
  if (!choice) return;
  const inpaint = data.value.inpaint;
  const references = refList.value.filter(item => !inpaint || item.dataType !== "IMAGE" || item.value?.url !== inpaint.source);
  const other = { ...data.value.other, ...(mjStyleEnabled.value ? { mjStyle: true } : {}) };
  const input = {
    ...getNodeModelIdentity(choice),
    prompt: generationPrompt.value,
    size: data.value.size,
    ratio: data.value.ratio,
    other: Object.keys(other).length ? other : undefined,
    outputDirectory: files.nodeMediaOutputDirectory(id, "image"),
    images: references.flatMap(item => item.dataType === "IMAGE" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []),
  };
  if (inpaint) {
    let imageIndex = 3 + (inpaint.images?.length ?? 0);
    const mapping = refList.value.flatMap((item, index) => item.dataType === "IMAGE" && item.value
      ? [`参考 ${index + 1} / {{ref ${index + 1}}} 对应第 ${item.value.url === inpaint.source ? 1 : imageIndex++} 张图`] : []);
    if (mapping.length) input.prompt += `\n当前节点参考编号对应关系：${mapping.join("；")}。`;
  }
  return input;
});
const priceInput = computed(() => {
  const input = generationInput.value;
  const inpaint = data.value.inpaint;
  if (!input || inpaint && !Array.isArray(inpaint.images)) return;
  return inpaint ? buildInpaintRequest(input, inpaint) : input;
});
const mediaQuote = useMediaPrice(ai, "image", () => priceInput.value, () => selectedModel.value?.supportsPrice === true);
const generationState = useNodeGeneration(outputs, () => generationController?.abort(), {
  ai,
  models,
  quote: mediaQuote,
  async recover([results = []], [task], signal) {
    if (!task?.recoveryData) return results;
    const recovery = task.recoveryData as { input: NodeImageRequest; inpaint: ImageInpaint };
    if (!recovery.input || !recovery.inpaint) throw new Error("局部重绘任务缺少恢复素材");
    return generateInpaint(recovery.input, recovery.inpaint, signal, results.filter(result => result.mediaType === "image"));
  },
});
const { generating, running, progress, costBlocked, pendingRecovery, cancelling } = generationState;
watch(generating, value => { if (!value && !disposed && !deleting.value && !models.value.length) void loadModels().catch(error => showNodeError(error, "模型读取失败")); });
const outputFile = computed(() => outputs.value.image?.dataType === "IMAGE" ? outputs.value.image.value : undefined);
const inpaintGuideUrl = files.useFileUrl(
  () => data.value.inpaint?.guide ? { url: data.value.inpaint.guide, mimeType: "image/png" } : undefined,
  error => showNodeError(error, "重绘标注读取失败")
);
const previewUrl = files.useFileUrl(
  outputFile,
  (error) => showNodeError(error, "图片读取失败")
);
const imagePreviewUrl = computed(() => editor.value?.previewSrc || previewUrl.value);

onMounted(() => {
  window.addEventListener("superAgentTv:plugin-installed", refreshProviderModels);
  window.addEventListener("superAgentTv:provider-config-changed", refreshProviderModels);
  void loadModels().catch(error => { if (!disposed) showNodeError(error, "模型读取失败"); });
});
onScopeDispose(() => {
  disposed = true;
  window.removeEventListener("superAgentTv:plugin-installed", refreshProviderModels);
  window.removeEventListener("superAgentTv:provider-config-changed", refreshProviderModels);
  generationController?.abort();
});

async function refreshProviderModels(event?: Event) {
  if (event?.type === "superAgentTv:plugin-installed" && (event as CustomEvent<{ type?: string }>).detail?.type !== "provider") return;
  try {
    await generation;
    if (!disposed && !deleting.value) await loadModels();
  } catch (error) {
    if (!disposed) showNodeError(error, "模型读取失败");
  }
}

async function setImageFile(file: File, canCommit?: () => boolean): Promise<string | void> {
  if (canCommit && !canCommit()) return;
  if (toolDialog.value?.busy || generating.value || deleting.value || uploading.value || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy || disposed) return;
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("image/")) return void showNodeError("请选择图片文件", "图片替换失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("图片不能为空且不能超过 100 MB", "图片替换失败");
  uploading.value = true;
  try {
    const workspace = files.getWorkspaceFiles();
    const url = await files.uploadFile(file);
    if (canCommit && (disposed || !canCommit())) return;
    if (disposed) {
      await workspace.remove(url);
      return;
    }
    // ACT: 保留历史输出文件，避免破坏撤销记录和复制节点的引用。
    outputs.value.image = { dataType: "IMAGE", value: { url, mimeType } };
    return url;
  } catch (error) {
    showNodeError(error, "图片替换失败");
  } finally {
    uploading.value = false;
  }
}

function loadModels() {
  if (modelsRequest) return modelsRequest;
  modelsLoading.value = true;
  modelsRequest = ai.getMediaModels().then((items) => {
    if (disposed || generating.value || deleting.value) return;
    // ACT: 老照片修复、图片放大是专用节点（各自带独立 UI 与固定工作流）的模型，
    // 不在通用图片节点的模型列表里出现，避免用户误选导致参数不匹配。
    const dedicated = /restore$|image-upscale$/i;
    models.value = items.filter((item) => item.type === "image" && !dedicated.test(item.modelId));
    // ACT: 只给空配置选默认模型（优先上次手动选择的），保留暂时不可用的旧选择及其参数。
    if (!data.value.model) {
      const choice = findNodeModel(visibleModels.value, modelMemory.get()) ?? modelGroups.value[0]?.models[0];
      data.value.model = choice ? getNodeModelKey(choice) : "";
    }
  }).finally(() => {
    modelsLoading.value = false;
    modelsRequest = undefined;
  });
  return modelsRequest;
}

function selectModel(value: string) {
  data.value.model = value;
  if (value) modelMemory.set(value);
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

async function confirmInpaint() {
  const inpaintEditor = editor.value;
  if (!inpaintEditor || inpaintEditor.mode !== "inpaint") throw new Error("请先进入局部重绘");
  if (inpaintEditor.busy || generating.value || deleting.value || uploading.value) return;
  if (!generationPrompt.value) throw new Error("请输入重绘提示词");
  if (refList.value.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
  let prompt = generationPrompt.value.replace(/\{\{ref (\d+)\}\}/g, "重绘参考 $1").replace(/^参考 (\d+)：/gm, "重绘参考 $1：");
  const images = refList.value.flatMap(item => item.dataType === "IMAGE" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []);
  const imageReferences = refList.value.flatMap((item, index) => item.dataType === "IMAGE" && item.value ? [index + 1] : []);
  if (imageReferences.length) prompt += `\n重绘参考编号对应关系（前两张为原图和区域引导图）：${imageReferences.map((reference, index) => `重绘参考 ${reference} 对应第 ${index + 3} 张图`).join("；")}。`;
  await inpaintEditor.createInpaint({ prompt, images, generate: true }, new AbortController().signal);
}

async function submitGeneration() {
  if (pendingRecovery.value || !outputFile.value || data.value.inpaint || creatingVariation.value) return startGeneration();
  const controller = new AbortController();
  generationController = controller;
  creatingVariation.value = true;
  try {
    const result = await createVariation({
      label: "编辑图片", prompt: data.value.prompt,
      model: data.value.model, size: data.value.size, ratio: data.value.ratio,
      references: refList.value.map(item => ({ source: item.source, sourceHandle: item.sourceHandle, dataType: item.dataType })),
    }, controller.signal);
    await getNodeTools().call({ nodeId: result.nodeId, name: "node:getConfig", args: {} }, controller.signal);
    await getNodeTools().call({ nodeId: result.nodeId, name: "node:generateImage", args: {} }, controller.signal);
    data.value.prompt = "";
    data.value.promptModel = [];
    return { status: "generating", nodeId: result.nodeId };
  } finally {
    if (generationController === controller) generationController = undefined;
    creatingVariation.value = false;
  }
}

async function startGeneration() {
  if (toolDialog.value?.busy) throw new Error("图片处理中，请稍后重试");
  if (cancelling.value) throw new Error("任务正在取消，请稍后重试");
  if (generating.value) throw new Error("图片正在生成，请等待完成");
  if (panorama.value?.visible) throw new Error("请先关闭全景图，再启动图片生成");
  if (uploading.value) throw new Error("图片正在替换，请等待完成");
  if (deleting.value) throw new Error("节点正在删除");
  if (lightingVisible.value) throw new Error("请先退出打光，再启动图片生成");
  if (multiAngleVisible.value) throw new Error("请先退出多角度，再启动图片生成");
  if (editor.value?.busy || editor.value?.mode === "mark") throw new Error("请先完成图片标记");
  if (editor.value?.mode === "inpaint") throw new Error("请先确认局部重绘，再到子节点生成");
  if (pendingRecovery.value) {
    generation = generationState.resume().catch(error => showNodeError(error, "图片任务复查失败"));
    return { status: "generating" };
  }
  const input = generationInput.value;
  if (!generationPrompt.value) throw new Error("请输入生成提示词");
  const references = refList.value.filter(item => !data.value.inpaint || item.dataType !== "IMAGE" || item.value?.url !== data.value.inpaint.source);
  if (references.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
  if (!input) throw new Error("请先选择图片模型");
  const controller = new AbortController();
  const inpaintData: ImageInpaint | undefined = data.value.inpaint && JSON.parse(JSON.stringify(data.value.inpaint));
  generationController = controller;
  // ACT: 工具立即返回；任务身份先保存，卸载只停止等待，重新打开后复查。
  generation = generationState.run(async directory => {
    const [result] = inpaintData
      ? await generateInpaint({ ...JSON.parse(JSON.stringify(input)), directory }, inpaintData, controller.signal)
      : await generationState.generate("image", { ...input, directory }, controller.signal);
    controller.signal.throwIfAborted();
    if (!result) throw new Error("供应商未返回图片");
    outputs.value.image = { dataType: "IMAGE", value: { url: result.path, mimeType: result.mimeType } };
  })
    .catch((error) => showNodeError(error, "图片生成失败"))
    .finally(() => {
      generationController = undefined;
    });
  return { status: "generating" };
}

nodeEvent.on("save", (reason) => {
  if (reason === "reload" && (generating.value || uploading.value || deleting.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy)) throw new Error("图片处理中，请完成后再刷新节点");
});
nodeEvent.on("delete", async () => {
  if (uploading.value || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy || (editor.value?.busy && !generating.value)) throw new Error("图片处理中，请稍后删除节点");
  deleting.value = true;
  try {
    await generationState.cancel(false);
    await generation;
    await files.removeNodeFiles();
  } finally {
    deleting.value = false;
  }
});

async function resizeImage(event: Event) {
  const image = event.currentTarget as HTMLImageElement;
  if (!image.naturalWidth || !image.naturalHeight) return;
  imageAspect.value = image.naturalWidth / image.naturalHeight;
  await nextTick();
  updateNodeInternals();
}

function openTool(choice: MediaToolSelection) {
  if (toolsDisabled.value || toolDialog.value?.busy || !outputFile.value) return;
  editor.value?.cancel();
  lightingVisible.value = false;
  multiAngleVisible.value = false;
  toolDialog.value?.open(choice);
}

function openPanorama() {
  editor.value?.cancel();
  lightingVisible.value = false;
  multiAngleVisible.value = false;
}

function openLighting() {
  if (generating.value || deleting.value || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy || gridSplit.value?.splitting || !previewUrl.value) return;
  editor.value?.cancel();
  multiAngleVisible.value = false;
  lightingVisible.value = true;
}

function openMultiAngle() {
  if (generating.value || deleting.value || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy || gridSplit.value?.splitting || !previewUrl.value) return;
  editor.value?.cancel();
  lightingVisible.value = false;
  multiAngleVisible.value = true;
}

function openAction(command: string) {
  if (command === "lighting") openLighting();
  else if (command === "multiAngle") openMultiAngle();
  else if (command === "split") gridSplit.value?.open(new MouseEvent("click"));
  else if (command === "panorama") {
    const event = new MouseEvent("click");
    Object.defineProperty(event, "currentTarget", { value: document.body });
    void panorama.value?.open(event);
  }
}

function startEditor(mode: "inpaint" | "mark") {
  if (generating.value || deleting.value || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy || gridSplit.value?.splitting) return;
  lightingVisible.value = false;
  multiAngleVisible.value = false;
  editor.value?.start(mode);
}

function getConfig() {
  return {
    config: {
      providerId: selectedModel.value?.providerId ?? "",
      modelId: selectedModel.value?.modelId ?? "",
      size: data.value.size,
      ratio: data.value.ratio,
      mjStyle: mjStyleEnabled.value,
      other: { ...data.value.other },
    },
    models: models.value,
    visibleModels: visibleModels.value,
  };
}

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为此节点的输出，path 使用工作区相对路径；与 setPrompt、generateImage 共用同一节点",
  parameters: z.strictObject({
    path: z.string().min(1).max(4096),
    mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/),
  }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (generating.value || deleting.value || uploading.value || editor.value?.busy) throw new Error("图片处理中，请稍后重试");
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
  name: "getConfig",
  description: "读取此图片生成节点的当前模型、分辨率、比例、自定义配置 other 及可选图片模型能力，models 中的 rules 声明自定义字段，不含密钥；未声明分辨率或比例时分别使用 2K、16:9",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await loadModels();
    signal?.throwIfAborted();
    return getConfig();
  },
});

nodeTools.register({
  name: "setConfig",
  description: "修改此图片生成节点的模型、分辨率、比例、MJ 双采开关或自定义配置 other；先用 getConfig 查询可选能力，providerId 与 modelId 必须同时提供；other 按目标模型 rules 的 field 和值要求填写，仅更新传入字段，其余保留，切换模型时使用新模型默认值",
  parameters: z.strictObject({
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    size: z.string().min(1).optional(),
    ratio: z.string().min(1).optional(),
    mjStyle: z.boolean().optional(),
    other: z.record(z.string(), z.json()).optional(),
  }).refine((args) => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供"),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    await loadModels();
    signal?.throwIfAborted();
    if (generating.value || deleting.value) throw new Error("节点正在生成或删除，请稍后修改配置");
    const choice = args.modelId === undefined ? selectedModel.value
      : findNodeModel(models.value, { providerId: args.providerId ?? "", modelId: args.modelId });
    if (!choice) throw new Error("请选择 getConfig 返回的有效图片模型");
    if (!visibleModels.value.some(item => getNodeModelKey(item) === getNodeModelKey(choice))) {
      throw new Error(`模型「${choice.label}」不支持当前节点的输入/参考组合，请从 visibleModels 中选择兼容模型`);
    }
    const sizes = choice.imageSizes?.length ? choice.imageSizes : ["2K"];
    const ratios = choice.imageRatios?.length ? choice.imageRatios : ["16:9"];
    if (args.size !== undefined && !sizes.includes(args.size)) throw new Error(`当前模型不支持分辨率 ${args.size}，可选：${sizes.join("、")}`);
    if (args.ratio !== undefined && !ratios.includes(args.ratio)) throw new Error(`当前模型不支持比例 ${args.ratio}，可选：${ratios.join("、")}`);
    const other = getModelFormValues(choice, choice === selectedModel.value ? data.value.other : {}, args.other);
    if (args.mjStyle === true && (choice.providerId !== "comfyui" || !choice.supportsMjStyle || referenceCounts.value.image || data.value.inpaint || editor.value?.mode === "inpaint")) {
      throw new Error("MJ 双采仅适用于当前无图片参考且支持此功能的 ComfyUI 文生图模型");
    }
    data.value.model = getNodeModelKey(choice);
    if (args.size !== undefined) data.value.size = args.size;
    if (args.ratio !== undefined) data.value.ratio = args.ratio;
    if (args.mjStyle !== undefined) data.value.mjStyle = args.mjStyle;
    data.value.other = other;
    return getConfig();
  },
});

nodeTools.register({
  name: "setPrompt",
  description: "修改此节点的普通图片生成提示词，仅接收 prompt，支持 {{ref 1}} 等参考标记；分辨率 size、比例 ratio 等配置须先用 node:getConfig 查询能力，再单独调用 node:setConfig；不修改局部重绘提示词，不启动生成",
  parameters: z.strictObject({ prompt: z.string() }),
  execute({ prompt: value }) {
    if (deleting.value) throw new Error("节点正在删除，请稍后修改");
    data.value.prompt = value;
    data.value.promptModel = value.split("\n").map((text) => [{ type: "Write", text }]);
    return { prompt: value };
  },
});

nodeTools.register({
  name: "generateImage",
  description: "启动此节点的后台普通图片生成，使用普通生成提示词、模型、分辨率、比例和参考图片；局部重绘模式下须先退出；立即返回已开始，用 getGenerationStatus 查询完成结果，cancelGeneration 停止生成",
  parameters: z.strictObject({}),
  execute(_args, { signal }) {
    signal?.throwIfAborted();
    return startGeneration();
  },
});
</script>

<style scoped lang="scss">
.panoramaButton {
  &[aria-expanded="true"] .menuChevron { transform: rotate(180deg); }
}

.imageContent {
  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
    grid-template: minmax(0, 1fr) / minmax(0, 1fr);

    .inpaintGuide,
    .imageEmpty {
      height: 100%;
      min-height: 0;
    }

    .inpaintGuide img { height: 100%; object-fit: contain; }
  }

  position: relative;
  display: grid;
  place-items: center;
  min-height: 144px;
  overflow: hidden;
  border-radius: var(--el-border-radius-base);

  .inpaintGuide {
    position: relative;
    width: 100%;
    img { display: block; width: 100%; }
    span { position: absolute; bottom: 8px; left: 8px; padding: 4px 8px; border-radius: 4px; background: #0009; color: #fff; font-size: 12px; }
  }

  .imageEmpty {
    display: grid;
    place-items: center;
    gap: 8px;
    min-height: 144px;
    color: var(--el-text-color-placeholder);
  }

  .fileInput {
    display: none;
  }

  .emptyActions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;

    .el-button { margin: 0; }
  }

}

.promptCard {
  border-radius: 16px;
  background: var(--el-bg-color-overlay);

  .composerHeader { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
  .composerHeader > div { display: flex; align-items: center; gap: 6px; font-size: 13px; }
  .composerHeader > span { color: var(--el-text-color-secondary); font-size: 11px; }
  .inpaintInfo { margin-bottom: 8px; }
  .mjOption {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin: 2px 0 6px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }
  .promptFooter {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    gap: 12px;

    .modelSelect {
      width: 280px;
      min-width: 0;

      &:deep(.el-select__wrapper) {
        gap: 6px;
        padding: 0;
        box-shadow: none;
        background: transparent;
      }
    }

    .confirmButton { margin-left: auto; }

    .generationActions {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-left: auto;

      .sendButton {
        width: 32px;
        height: 32px;
        margin-left: 0;
        padding: 0;
        --el-button-bg-color: var(--el-text-color-primary);
        --el-button-border-color: transparent;
        --el-button-text-color: var(--el-bg-color);
        --el-button-hover-bg-color: var(--el-text-color-regular);
        --el-button-hover-border-color: transparent;
        --el-button-hover-text-color: var(--el-bg-color);
      }
    }
  }
}
</style>
