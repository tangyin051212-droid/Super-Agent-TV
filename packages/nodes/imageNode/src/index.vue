<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :titleDetail="resolution"
    :processing="task"
    :taskActive="toolsDisabled || !!toolDialog?.busy"
    :progress="taskProgress"
    :topVisible="node.selected && !task"
    :bottomVisible="node.selected && !task"
    :bottomWidth="600"
    topWidth="max-content"
    :downloadUrl="outputFile ? previewUrl : ''"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    @fullscreen="previewVisible = true"
    :mediaAspect="previewUrl ? imageAspect : 0">
    <template v-if="editor?.mode" #top><div ref="paintToolbar" /></template>
    <template #topActions>
      <el-button v-if="comparison" :icon="IconColumns2" text @click.stop="compareVisible = true">对比</el-button>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="toolsDisabled || toolDialog?.busy" text title="替换图片" aria-label="替换图片" @click.stop="toolMenu?.replaceSource('替换图片')">替换</el-button>
      <el-button :icon="IconBrush" :disabled="toolsDisabled || toolDialog?.busy || !previewUrl" text title="涂抹需要修改的区域" aria-label="局部重绘" @click.stop="startEditor('inpaint')">局部重绘</el-button>
      <el-button :icon="IconPencil" :disabled="toolsDisabled || toolDialog?.busy || !previewUrl" text title="标记" aria-label="标记" @click.stop="startEditor('mark')">标记</el-button>
      <mediaToolMenu ref="toolMenu" :tools="imageFormat && editor?.previewError ? [] : imageTools" :source="outputFile" sourceKind="image" :importSource="setImageFile" :disabled="toolsDisabled || toolDialog?.busy || (!!imageFormat && editor?.preparingPreview)" @select="openTool($event)" />
      <el-dropdown v-if="!editor?.mode" trigger="click" :disabled="toolsDisabled || toolDialog?.busy || !previewUrl" @command="openAction">
        <el-button text :disabled="toolsDisabled || toolDialog?.busy || !previewUrl" title="创意生成工具" aria-label="创意生成工具"><icon-dots :size="18" /></el-button>
        <template #dropdown><el-dropdown-menu>
          <el-dropdown-item command="lighting" :icon="IconSun">调整光线</el-dropdown-item>
          <el-dropdown-item command="multiAngle" :icon="IconCameraRotate">更换视角</el-dropdown-item>
          <el-dropdown-item command="split" :icon="IconLayoutGrid" :disabled="gridSplit?.splitting">分格切图</el-dropdown-item>
          <el-dropdown-item command="panorama" :icon="IconPanoramaHorizontal">全景图</el-dropdown-item>
        </el-dropdown-menu></template>
      </el-dropdown>
    </template>
    <mediaNodePreview v-model:resolution="resolution" :src="previewUrl" class="imageContent nopan" :class="{ empty: !previewFile }" :inert="!!task">
      <imageEditor v-if="previewUrl" ref="editor" :src="previewUrl" :imageFormat="imageFormat" :toolbarTarget="paintToolbar" :disabled="uploading || lighting?.generating || multiAngle?.generating || panorama?.busy" alt="节点图片" @load="resizeImage" @error="ElMessage.error($event.message)" />
      <input ref="fileInput" class="fileInput" type="file" accept="image/*" aria-label="选择图片" :disabled="uploading || lighting?.generating || multiAngle?.generating || panorama?.busy" @change="uploadImage" />
      <div v-if="!task && !outputFile" class="emptyActions">
        <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传图片" aria-label="上传图片" @dblclick.stop @click.stop="fileInput?.click()">上传图片</el-button>
        <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择图片" aria-label="从素材库选择图片" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
      </div>
    </mediaNodePreview>
    <template #bottom>
      <el-card class="editPanel" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <div v-if="lightingVisible" ref="lightingTarget" />
        <div v-else-if="multiAngleVisible" ref="multiAngleTarget" />
        <imageEditComposer v-else ref="composer" :key="editor?.mode ?? 'edit'" v-model:prompt="editPrompt" v-model:promptModel="editPromptModel" :source="outputFile" :inpaint="editor?.mode === 'inpaint'" :disabled="uploading || toolsDisabled">
          <div v-if="editor?.mode === 'inpaint'" class="maskGenerationControls">
            <el-button type="primary" :icon="IconArrowUp" :disabled="uploading || !editPrompt.trim()" :loading="editor?.busy" aria-label="生成局部重绘" @click="createMaskedVariation().catch(error => showError(error, '局部重绘创建失败'))">生成局部重绘</el-button>
          </div>
          <imageVariationGenerator v-else :settings="editSettings" :source="outputFile" :aspectRatio="imageAspect" :prompt="editPrompt" :disabled="uploading || !!editor?.mode" label="编辑图片" buttonLabel="生成编辑版本" />
        </imageEditComposer>
      </el-card>
    </template>
  </nodeSkeleton>
  <imageResultComparison v-if="comparison && compareVisible" :original="comparison.original" :result="imagePreviewUrl" @close="compareVisible = false" />
  <mediaToolDialog ref="toolDialog" :file="outputFile" :src="imagePreviewUrl" :disabled="toolsDisabled" :run="runImageTool" />
  <imageLighting v-if="lightingVisible" ref="lighting" :src="imagePreviewUrl" :source="outputFile" :target="lightingTarget" :disabled="uploading || gridSplit?.splitting" @close="lightingVisible = false" />
  <imageMultiAngle v-if="multiAngleVisible" ref="multiAngle" :src="imagePreviewUrl" :source="outputFile" :target="multiAngleTarget" :disabled="uploading || gridSplit?.splitting" @close="multiAngleVisible = false" />
  <imagePanorama ref="panorama" :src="imagePreviewUrl" :source="outputFile" :disabled="uploading || editor?.busy || lighting?.generating || multiAngle?.generating || gridSplit?.splitting" @open="openPanorama" />
  <imageGridSplit ref="gridSplit" :src="imagePreviewUrl" :disabled="uploading || lighting?.generating || multiAngle?.generating || panorama?.busy" :active="node.selected && !toolDialog?.visible" />
  <el-image-viewer v-if="previewVisible && previewUrl" :urlList="[imagePreviewUrl]" teleported @close="previewVisible = false" />
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from "vue";
import mediaNodePreview from "@super-agent-tv/node-shared/mediaNodePreview";
import { IconColumns2, IconPhoto, IconUpload, IconFolder, IconTransfer, IconLayoutGrid, IconBrush, IconPencil, IconSun, IconCameraRotate, IconPanoramaHorizontal, IconDots, IconArrowUp } from "@tabler/icons-vue";
import { ElButton, ElDropdown, ElDropdownItem, ElDropdownMenu, ElImageViewer, ElMessage } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle, type NodeMediaValue } from "@super-agent-tv/nodes-scaffold/runtime";
import { getMediaMimeType } from "@super-agent-tv/node-shared/mediaTypes";
import mediaToolMenu from "@super-agent-tv/node-shared/mediaToolMenu";
import mediaToolDialog from "@super-agent-tv/node-shared/mediaToolDialog";
import { useMediaToolResult, type MediaToolSelection } from "@super-agent-tv/node-shared/mediaTools";
import { useToolProgress } from "@super-agent-tv/node-shared/useToolProgress";
import { imageTools, runImageTool } from "./imageTools";
import { fallbackImageFormat } from "./imageCanvas";
import imageGridSplit from "./components/imageGridSplit.vue";
import imageResultComparison from "./components/imageResultComparison.vue";
import imageEditor from "./components/imageEditor.vue";
import imageLighting from "./components/imageLighting.vue";
import imagePanorama from "./components/imagePanorama.vue";
import imageMultiAngle from "./components/imageMultiAngle.vue";
import imageEditComposer from "./components/imageEditComposer.vue";
import imageVariationGenerator from "./components/imageVariationGenerator.vue";
import promptInput from "@super-agent-tv/node-shared/promptInput";

defineOptions({
  inheritAttrs: false,
  icon: IconPhoto,
  handles: [
    { id: "in", type: "target", dataType: "IMAGE", label: "参考图片" },
    { id: "image", type: "source", dataType: "IMAGE", label: "图片输出" },
  ] satisfies NodeHandle[],
});
const { node, nodeProps, outputs, nodeEvent, files, updateNodeInternals } = useNode({ label: "图片" });
const { task, preview } = useMediaToolResult(node.id, "image");
const { progress: taskProgress } = useToolProgress(task, "正在处理图片…");
const fileInput = ref<HTMLInputElement>();
const toolMenu = ref<InstanceType<typeof mediaToolMenu>>();
const toolDialog = ref<InstanceType<typeof mediaToolDialog>>();
const toolsDisabled = computed(() => !!(uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || gridSplit.value?.splitting || panorama.value?.busy));
const gridSplit = ref<InstanceType<typeof imageGridSplit>>();
const editor = ref<InstanceType<typeof imageEditor>>();
const editPrompt = ref("");
const editPromptModel = ref<NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>>([]);
const editSettings = reactive({ model: "", size: "", ratio: "" });
const paintToolbar = ref<HTMLElement>();
const lighting = ref<InstanceType<typeof imageLighting>>();
const lightingTarget = ref<HTMLElement>();
const lightingVisible = ref(false);
const multiAngle = ref<InstanceType<typeof imageMultiAngle>>();
const multiAngleTarget = ref<HTMLElement>();
const multiAngleVisible = ref(false);
const panorama = ref<InstanceType<typeof imagePanorama>>();
const uploading = ref(false);
const previewVisible = ref(false);
const imageAspect = ref(0);
const resolution = ref("");

const outputFile = computed(() => outputs.value.image?.dataType === "IMAGE" ? outputs.value.image.value : undefined);
const compareVisible = ref(false);
const comparison = computed(() => {
  const data = node.data as { imageComparison?: { original?: NodeMediaValue; resultUrl?: string } };
  const pair = data.imageComparison;
  if (outputFile.value && pair?.resultUrl === outputFile.value.url && typeof pair.original?.url === "string" && typeof pair.original.mimeType === "string" && pair.original.mimeType.startsWith("image/")) return { original: pair.original };
});
watch(outputFile, () => { compareVisible.value = false; });
const previewFile = computed(() => outputFile.value ?? preview.value);
const imageFormat = computed(() => previewFile.value && fallbackImageFormat(previewFile.value.url, previewFile.value.mimeType));
const previewUrl = files.useFileUrl(previewFile, error => showError(error, "图片读取失败"));
const imagePreviewUrl = computed(() => editor.value?.previewSrc || previewUrl.value);

nodeEvent.on("save", reason => {
  if (uploading.value || editor.value?.busy || panorama.value?.busy || (reason === "reload" && (lighting.value?.generating || multiAngle.value?.generating))) throw new Error("图片处理中，请完成后再切换或刷新节点");
});
nodeEvent.on("delete", () => {
  if (uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy) throw new Error("图片处理中，请稍后删除节点");
  uploading.value = true;
  return files.removeNodeFiles().finally(() => { uploading.value = false; });
});

nodeTools.register({
  name: "setImage",
  description: "选择工作区内已有的图片文件作为此节点的输出，path 使用工作区相对路径",
  parameters: z.strictObject({ path: z.string().min(1).max(4096), mimeType: z.string().regex(/^image\/[a-zA-Z0-9.+-]+$/) }),
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (task.value || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy) throw new Error("图片处理中，请稍后重试");
    uploading.value = true;
    try {
      const content = await files.getWorkspaceFiles().read(path);
      signal?.throwIfAborted();
      if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("图片不能为空且不能超过 100 MB");
      outputs.value.image = { dataType: "IMAGE", value: { url: path, mimeType } };
      return outputs.value.image;
    } finally { uploading.value = false; }
  },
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
  if (toolsDisabled.value || !previewUrl.value) return;
  editor.value?.cancel();
  multiAngleVisible.value = false;
  lightingVisible.value = true;
}
function openMultiAngle() {
  if (toolsDisabled.value || !previewUrl.value) return;
  editor.value?.cancel();
  lightingVisible.value = false;
  multiAngleVisible.value = true;
}
function startEditor(mode: "inpaint" | "mark") {
  if (toolsDisabled.value || !previewUrl.value) return;
  lightingVisible.value = false;
  multiAngleVisible.value = false;
  editPrompt.value = "";
  editPromptModel.value = [];
  void editor.value?.start(mode);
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
async function createMaskedVariation() {
  if (!outputFile.value) return;
  await editor.value?.createInpaint({ prompt: editPrompt.value, generate: true }, new AbortController().signal);
  editPrompt.value = "";
  editPromptModel.value = [];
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
async function setImageFile(file: File, canCommit?: () => boolean): Promise<string | void> {
  if (canCommit && !canCommit()) return;
  if (toolDialog.value?.busy || uploading.value || editor.value?.busy || lighting.value?.generating || multiAngle.value?.generating || panorama.value?.busy) return;
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("image/")) return void ElMessage.error("请选择图片文件");
  if (!file.size || file.size > 100 * 1024 * 1024) return void ElMessage.error("图片不能为空且不能超过 100 MB");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    if (canCommit && !canCommit()) return;
    outputs.value.image = { dataType: "IMAGE", value: { url, mimeType } };
    return url;
  } catch (error) { showError(error, "图片替换失败"); }
  finally { uploading.value = false; }
}
function showError(error: unknown, fallback: string) {
  const message = (error as { response?: { data?: { message?: string } } })?.response?.data?.message;
  ElMessage.error(message || (error instanceof Error ? error.message : fallback));
}
</script>

<style scoped lang="scss">
.imageContent { min-height: 144px; .nodeSkeleton.resized & { height: 100%; min-height: 0; } &.empty { display: flex; align-items: center; justify-content: center; } .emptyActions { display: flex; flex-direction: column; align-items: center; gap: 4px; .el-button { margin: 0; } } .fileInput { display: none; } }
.editPanel { border-radius: 14px; background: var(--el-bg-color-overlay); .maskGenerationControls { display: flex; justify-content: flex-end; } }
</style>
