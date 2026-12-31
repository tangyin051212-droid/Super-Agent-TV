<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :titleDetail="titleDetail"
    :processing="generating ? { text: '正在合成语音' } : undefined"
    :taskActive="uploading || savingVoice"
    :progress="displayProgress"
    v-model:bottomVisible="node.selected"
    :topVisible="node.selected"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    :bottomWidth="660">
    <template #topActions>
      <el-button :icon="IconMicrophone" :disabled="busy || !canGenerate" text title="生成语音" aria-label="生成语音" @click.stop="generate">生成语音</el-button>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="busy" text title="替换音频" aria-label="替换音频" @click.stop="fileInput?.click()">替换音频</el-button>
    </template>
    <div class="voiceContent nopan">
      <audio v-if="previewUrl" class="voicePreview" :src="previewUrl" controls preload="metadata" />
      <div v-else class="voiceEmpty" role="img" aria-label="暂无语音">
        <icon-microphone-2 :size="44" stroke="1.25" aria-hidden="true" />
        <div class="emptyActions">
          <el-button class="nodrag nopan" :icon="IconUpload" text :loading="uploading" title="上传音频" aria-label="上传音频" @dblclick.stop @click.stop="fileInput?.click()">上传</el-button>
          <el-button v-if="files.pickAsset" class="nodrag nopan" :icon="IconFolder" text :disabled="uploading" title="从素材库选择音频" aria-label="从素材库选择音频" @dblclick.stop @click.stop="selectAsset">从素材库选择</el-button>
        </div>
        <input ref="fileInput" class="fileInput" type="file" accept="audio/*" aria-label="选择音频" :disabled="uploading" @change="uploadAudio" />
      </div>
    </div>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <div class="modeRow">
          <el-segmented v-model="mode" :options="modeOptions" size="small" aria-label="语音模式" :disabled="busy" />
          <el-button v-if="mode === 'design'" :icon="IconWand" text size="small" :disabled="busy" @click="randomInstruction">随机音色</el-button>
        </div>
        <el-input
          v-model="data.text"
          class="textInput"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 6 }"
          :disabled="busy"
          :placeholder="mode === 'convert' ? '可选：原音频台词文本（留空则自动按原音频替换音色）' : incomingText ? '已接入上游文本，可留空直接使用或补充内容' : '要朗读的文本'"
          aria-label="朗读文本" />
        <el-input
          v-if="mode === 'design'"
          v-model="data.instruction"
          class="instructionInput"
          :disabled="busy"
          placeholder="音色描述，例如：温暖的女声，语速偏慢，清晰自然"
          aria-label="音色描述" />
        <div v-if="mode === 'convert'" class="cloneRow">
          <el-button :icon="IconUpload" :loading="uploading" :disabled="busy" @click="sourceInput?.click()">{{ effectiveSource ? '更换原始音频' : '上传原始音频' }}</el-button>
          <input ref="sourceInput" class="fileInput" type="file" accept="audio/*" aria-label="选择原始音频" @change="uploadSource" />
          <span v-if="effectiveSource" class="referenceName">{{ effectiveSource.url.split(/[\\/]/).at(-1) }}</span>
        </div>
        <el-select v-if="mode === 'clone' || mode === 'convert'" v-model="data.voiceId" class="voiceSelect" :loading="voicesLoading" :disabled="busy" clearable filterable placeholder="选择已保存音色（不选则使用下方参考音频克隆）" aria-label="已保存音色" @visibleChange="(visible: boolean) => visible && loadVoices()">
          <el-option v-for="voice in voices" :key="voice.id" :label="voice.description ? `${voice.id} · ${voice.description}` : voice.id" :value="voice.id" />
        </el-select>
        <template v-if="mode === 'clone' || mode === 'convert'">
          <div v-if="!data.voiceId" class="cloneRow">
            <el-button :icon="IconMicrophone" :loading="uploading" :disabled="busy" @click="referenceInput?.click()">{{ effectiveReference ? '更换参考音频' : '上传参考音频' }}</el-button>
            <input ref="referenceInput" class="fileInput" type="file" accept="audio/*" aria-label="选择参考音频" @change="uploadReference" />
            <span v-if="effectiveReference" class="referenceName">{{ effectiveReference.url.split(/[\\/]/).at(-1) }}</span>
          </div>
          <el-input v-if="!data.voiceId && effectiveReference" v-model="data.refText" class="refTextInput" :disabled="busy" placeholder="参考音频的准确文本（必须完全一致）" aria-label="参考音频文本" />
          <div v-if="mode === 'clone' && !data.voiceId && effectiveReference && data.refText.trim()" class="cloneRow">
            <el-input v-model="saveVoiceName" size="small" :disabled="busy || savingVoice" placeholder="音色英文 ID（如 narrator）" aria-label="保存音色名称" />
            <el-button size="small" :loading="savingVoice" :disabled="busy || !saveVoiceName.trim()" @click="saveVoicePreset">保存到音色库</el-button>
          </div>
        </template>
        <div v-if="mode === 'convert'" class="convertHint">声音替换会保留原录音的台词与节奏，只更换音色。可直接连接上游音频节点或上传原始音频。</div>
        <div class="promptFooter">
          <span class="voiceStatus" role="status">{{ statusText }}</span>
          <el-button
            class="sendButton"
            :icon="generating ? IconPlayerStop : IconArrowUp"
            :disabled="busy || (!generating && !canGenerate)"
            :title="generating ? '停止生成' : '生成语音'"
            :aria-label="generating ? '停止生成' : '生成语音'"
            @click="generating ? cancel() : generate()" />
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from "vue";
import { ElButton, ElCard, ElInput, ElMessage, ElOption, ElSegmented, ElSelect } from "element-plus";
import { IconMicrophone, IconMicrophone2, IconArrowUp, IconPlayerStop, IconTransfer, IconUpload, IconFolder, IconWand } from "@tabler/icons-vue";
import { nodeSkeleton, nodeTools, useNode, z, type NodeHandle } from "@super-agent-tv/nodes-scaffold/runtime";
import { getMediaMimeType } from "@super-agent-tv/node-shared/mediaTypes";
import { showNodeError } from "@super-agent-tv/node-shared/showNodeError";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import { useEstimatedProgress } from "@super-agent-tv/node-shared/useToolProgress";

type Voice = { id: string; description?: string; ref_text?: string; saved?: boolean; seconds?: number };

defineOptions({
  inheritAttrs: false,
  icon: IconMicrophone2,
  handles: [
    { id: "in", type: "target", dataType: ["AUDIO", "STRING"], label: "音频、文本输入" },
    { id: "audio", type: "source", dataType: "AUDIO", label: "音频输出" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeProps, outputs, nodeEvent, files } = useNode({ label: "语音生成" });
type Mode = "design" | "clone" | "convert";
const data = computed(() => node.data as {
  mode: Mode;
  text: string;
  instruction: string;
  voiceId: string;
  refText: string;
  reference?: { url: string; mimeType: string };
  source?: { url: string; mimeType: string };
});
data.value.mode ??= "design";
data.value.text ??= "";
data.value.instruction ??= "";
data.value.voiceId ??= "";
data.value.refText ??= "";

const modeOptions = [
  { label: "音色设计", value: "design" },
  { label: "声音克隆", value: "clone" },
  { label: "声音替换", value: "convert" },
];
const mode = computed({ get: () => data.value.mode, set: value => { data.value.mode = value as Mode; } });
const voices = ref<Voice[]>([]);
const voicesLoading = ref(false);
const generating = ref(false);
const { progress: estimatedProgress } = useEstimatedProgress(generating, "正在合成语音", 10);
const displayProgress = computed(() => {
  if (!generating.value) return null;
  const base = estimatedProgress.value;
  if (!base || !progress.value) return null;
  const { stage, text } = progress.value;
  return { ...base, stage, text: `${text} ${base.percent}%` };
});
const { refList } = useNodeReferences();
const incomingAudio = computed(() => {
  const first = refList.value.find(item => item.dataType === "AUDIO" && item.value?.url);
  return first?.dataType === "AUDIO" ? first.value : undefined;
});
const incomingText = computed(() => refList.value
  .flatMap(item => item.dataType === "STRING" && typeof item.value === "string" && item.value.trim() ? [item.value.trim()] : [])
  .join("\n"));

const uploading = ref(false);
const savingVoice = ref(false);
const saveVoiceName = ref("");
const progress = ref<{ stage: "preparing" | "generating" | "saving"; text: string }>();
const fileInput = ref<HTMLInputElement>();
const sourceInput = ref<HTMLInputElement>();
const referenceInput = ref<HTMLInputElement>();
let controller: AbortController | undefined;
let disposed = false;

const outputFile = computed(() => outputs.value.audio?.dataType === "AUDIO" ? outputs.value.audio.value : undefined);
const previewUrl = files.useFileUrl(outputFile, error => showNodeError(error, "语音读取失败"));
const effectiveText = computed(() => data.value.text.trim() || incomingText.value);
const effectiveSource = computed(() => data.value.source ?? incomingAudio.value ?? outputFile.value);
const effectiveReference = computed(() => data.value.reference ?? (data.value.mode === "clone" ? incomingAudio.value : undefined));
const canGenerate = computed(() => {
  if (data.value.mode === "design") return !!effectiveText.value;
  if (data.value.mode === "clone") {
    return !!effectiveText.value && (!!data.value.voiceId || (!!effectiveReference.value && !!data.value.refText.trim()));
  }
  return !!effectiveSource.value && (!!data.value.voiceId || (!!effectiveReference.value && !!data.value.refText.trim()));
});
const busy = computed(() => generating.value || uploading.value || savingVoice.value);
const titleDetail = computed(() => data.value.mode === "design" ? "音色设计" : data.value.mode === "clone" ? "声音克隆" : "声音替换");
const statusText = computed(() => {
  if (generating.value) return progress.value?.text ?? "正在生成…";
  if (data.value.mode === "convert" && !effectiveSource.value) return "请先连接或上传原始音频";
  if ((data.value.mode === "clone" || data.value.mode === "convert") && !data.value.voiceId && !effectiveReference.value) return "请选择音色或上传参考音频";
  return "";
});

const instructions = [
  "温暖的女声，语速偏慢，清晰自然",
  "沉稳的男声，低音，语速中等，旁白感",
  "年轻活泼的女声，语调轻快，略带笑意",
  "严肃的中年男声，语速偏慢，克制有力",
  "温柔的少女声，气息轻，语速偏慢",
  "沧桑的老者声，沙哑，缓慢",
];

onMounted(() => { void loadVoices(); });
onScopeDispose(() => { disposed = true; controller?.abort(); });

async function loadVoices() {
  if (voicesLoading.value) return;
  voicesLoading.value = true;
  try {
    const result = await fetch("/api/tts/voices/list", { headers: { "x-super-agent-tv-workspace": "1" } }).then(response => response.json());
    if (!disposed && result?.code === 200) voices.value = Array.isArray(result.data) ? result.data : [];
  } catch (error) {
    if (!disposed) showNodeError(error, "读取音色失败");
  } finally {
    voicesLoading.value = false;
  }
}

function randomInstruction() {
  data.value.instruction = instructions[Math.floor(Math.random() * instructions.length)]!;
}

function uploadAudio(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setAudioFile(file);
}

async function selectAsset() {
  const file = await files.pickAsset?.("audio");
  if (file) await setAudioFile(file);
}

async function setAudioFile(file: File) {
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("audio/")) return void showNodeError("请选择音频文件", "音频替换失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("音频不能为空且不能超过 100 MB", "音频替换失败");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    outputs.value.audio = { dataType: "AUDIO", value: { url, mimeType } };
  } catch (error) {
    showNodeError(error, "音频替换失败");
  } finally {
    uploading.value = false;
  }
}

function uploadReference(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setReferenceFile(file);
}

async function setReferenceFile(file: File) {
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("audio/")) return void showNodeError("请选择音频文件", "参考音频上传失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("音频不能为空且不能超过 100 MB", "参考音频上传失败");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    data.value.reference = { url, mimeType };
  } catch (error) {
    showNodeError(error, "参考音频上传失败");
  } finally {
    uploading.value = false;
  }
}

function uploadSource(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setSourceFile(file);
}

async function setSourceFile(file: File) {
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("audio/")) return void showNodeError("请选择音频文件", "原始音频上传失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("音频不能为空且不能超过 100 MB", "原始音频上传失败");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    data.value.source = { url, mimeType };
  } catch (error) {
    showNodeError(error, "原始音频上传失败");
  } finally {
    uploading.value = false;
  }
}

async function saveVoicePreset() {
  const refAudio = effectiveReference.value;
  const name = saveVoiceName.value.trim();
  if (!refAudio || !name || !data.value.refText.trim() || savingVoice.value) return;
  savingVoice.value = true;
  try {
    const { directory } = await files.getWorkspaceFiles().list();
    const voice = await postJson<Voice>("/api/tts/voices/save", {
      directory,
      name,
      reference: refAudio.url,
      mimeType: refAudio.mimeType,
      refText: data.value.refText.trim(),
    }, AbortSignal.timeout(120000));
    data.value.voiceId = voice.id;
    saveVoiceName.value = "";
    await loadVoices();
    ElMessage.success(`音色「${voice.id}」已保存`);
  } catch (error) {
    showNodeError(error, "保存音色失败");
  } finally {
    savingVoice.value = false;
  }
}

async function generate() {
  if (generating.value || !canGenerate.value) return;
  generating.value = true;
  progress.value = { stage: "preparing", text: "正在准备文本与参考音频…" };
  const request = new AbortController();
  controller = request;
  try {
    const { directory } = await files.getWorkspaceFiles().list();
    request.signal.throwIfAborted();
    const output = `${files.nodeMediaOutputDirectory(id, "audio")}/voice-${Date.now()}.wav`;
    progress.value = { stage: "generating", text: data.value.mode === "convert" ? "正在转换音色" : data.value.mode === "clone" ? "正在克隆音色" : "正在合成语音" };
    if (data.value.mode === "convert") {
      const source = effectiveSource.value;
      if (!source) throw new Error("请先连接或上传原始音频");
      const refAudio = !data.value.voiceId ? effectiveReference.value : undefined;
      const result = await postJson<{ path: string; mimeType: string }>("/api/tts/convert", {
        directory, source: source.url, sourceMimeType: source.mimeType, output,
        voiceId: data.value.voiceId || undefined,
        reference: refAudio?.url, refMimeType: refAudio?.mimeType,
        refText: data.value.refText || undefined,
        text: effectiveText.value || undefined,
      }, request.signal);
      outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
    } else {
      const refAudio = data.value.mode === "clone" && !data.value.voiceId ? effectiveReference.value : undefined;
      const result = await postJson<{ path: string; mimeType: string }>("/api/tts/speak", {
        directory, output,
        text: effectiveText.value,
        instruction: data.value.mode === "design" ? data.value.instruction || undefined : undefined,
        voiceId: data.value.mode === "clone" ? data.value.voiceId || undefined : undefined,
        reference: refAudio?.url,
        mimeType: refAudio?.mimeType,
        refText: data.value.mode === "clone" ? data.value.refText || undefined : undefined,
      }, request.signal);
      outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
    }
    progress.value = { stage: "saving", text: "正在保存并加载音频…" };
  } catch (error) {
    if (!request.signal.aborted) showNodeError(error, "语音生成失败");
  } finally {
    if (controller === request) { controller = undefined; generating.value = false; progress.value = undefined; }
  }
}

function cancel() {
  controller?.abort();
  generating.value = false;
  progress.value = undefined;
}

async function postJson<T>(url: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-super-agent-tv-workspace": "1" },
    body: JSON.stringify(body),
    signal,
  });
  const result = await response.json() as { code: number; data: T; message?: string };
  if (!response.ok || result.code !== 200) throw new Error(result.message || "语音请求失败");
  return result.data;
}

nodeEvent.on("save", reason => {
  if (reason === "reload" && generating.value) throw new Error("语音生成中，请完成后再刷新节点");
});

nodeTools.register({
  name: "setVoiceText",
  description: "设置此语音节点的朗读文本、音色模式、音色描述或音色 ID；不启动生成",
  parameters: z.strictObject({
    text: z.string().optional(),
    mode: z.enum(["design", "clone", "convert"]).optional(),
    instruction: z.string().optional(),
    voiceId: z.string().optional(),
  }),
  execute(args) {
    if (args.text !== undefined) data.value.text = args.text;
    if (args.mode !== undefined) data.value.mode = args.mode;
    if (args.instruction !== undefined) data.value.instruction = args.instruction;
    if (args.voiceId !== undefined) data.value.voiceId = args.voiceId;
    return { text: data.value.text, mode: data.value.mode, voiceId: data.value.voiceId };
  },
});

nodeTools.register({
  name: "generateVoice",
  description: "启动此节点的语音生成，使用当前文本、模式与音色；立即返回已开始",
  parameters: z.strictObject({}),
  async execute() {
    await generate();
    return { status: generating.value ? "generating" : "done" };
  },
});
</script>

<style scoped lang="scss">
.voiceContent {
  display: grid;
  place-items: center;
  min-height: 120px;
  padding: 8px 0;

  .voicePreview { width: 100%; }
}

.voiceEmpty {
  display: grid;
  place-items: center;
  gap: 8px;
  min-height: 120px;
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

.promptCard {
  .modeRow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }

  .textInput,
  .instructionInput,
  .refTextInput { margin-bottom: 8px; }

  .voiceSelect { width: 100%; margin-bottom: 8px; }

  .cloneRow {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;

    .referenceName {
      overflow: hidden;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .convertHint {
    margin-bottom: 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.6;
  }

  .promptFooter {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;

    .voiceStatus {
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }

    .sendButton {
      width: 32px;
      height: 32px;
      margin-left: auto;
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
</style>
