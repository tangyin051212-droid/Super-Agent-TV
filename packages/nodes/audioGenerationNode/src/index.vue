<template>
  <nodeSkeleton
    v-bind="nodeProps"
    :processing="audioGenerating || uploading"
    :taskActive="savingVoice"
    :progress="displayProgress"
    :topVisible="node.selected"
    :bottomVisible="node.selected"
    :bottomWidth="660"
    topWidth="max-content"
    :downloadUrl="previewUrl"
    :downloadName="outputFile?.url.split(/[\\/]/).at(-1)"
    :fullscreenVisible="false"
    style="width: 720px">
    <template #topActions>
      <el-button :icon="IconTextRecognition" :loading="transcribing" :disabled="busy || !outputFile" text title="语音转文字" aria-label="语音转文字" @click.stop="transcribe">语音转文字</el-button>
      <el-button v-if="transcribing" :icon="IconPlayerStop" text title="取消转文字" aria-label="取消转文字" @click.stop="cancelTranscription">取消</el-button>
      <el-button :icon="IconScissors" :disabled="busy || !previewUrl" text title="剪辑音频" aria-label="剪辑音频" @click.stop="actions?.open('audioClip', $event)">剪辑音频</el-button>
      <el-button :icon="IconGauge" :disabled="busy || !previewUrl" text title="调整播放速度" aria-label="调整播放速度" @click.stop="actions?.open('audioSpeed', $event)">调整播放速度</el-button>
      <el-button :icon="IconTransfer" :loading="uploading" :disabled="busy" text title="替换音频" aria-label="替换音频" @click.stop="toolMenu?.replaceSource('替换音频')">替换音频</el-button>
      <mediaToolMenu ref="toolMenu" :tools="actions?.audioSourceTools ?? []" :source="outputFile" sourceKind="audio" :importSource="setAudioFile" :disabled="busy" @select="actions?.openTool($event)" />
    </template>
    <div class="audioContent nopan">
      <audioPlayer v-if="previewUrl" ref="player" v-model:pcmOptions="pcmOptions" class="audioPreview" :src="previewUrl" :mimeType="outputFile?.mimeType" @loadedmetadata="updateNodeInternals" />
      <div v-else class="audioEmpty" role="img" aria-label="暂无生成音频"><icon-music-bolt :size="48" stroke="1.25" aria-hidden="true" /></div>
      <input ref="audioFileInput" class="fileInput" type="file" accept="audio/*" aria-label="选择音频" :disabled="busy" @change="uploadNodeAudio" />
      <div v-if="!previewUrl" class="emptyAudioActions">
        <el-button :icon="IconUpload" text :loading="uploading" :disabled="busy" title="上传音频" aria-label="上传音频" @dblclick.stop @click.stop="audioFileInput?.click()">上传</el-button>
        <el-button v-if="files.pickAsset" :icon="IconFolder" text :disabled="busy" title="从素材库选择音频" aria-label="从素材库选择音频" @dblclick.stop @click.stop="selectNodeAudio">从素材库选择</el-button>
      </div>
    </div>
    <template #bottom>
      <el-card class="promptCard" shadow="never" :bodyStyle="{ padding: '14px 16px 12px' }">
        <referenceItem v-if="refList.length" v-model="refList" @preview="setReferencePreview" @remove="removeReference" />
        <!-- 语音模式（音色设计 / 声音克隆 / 声音替换）：直接调用项目内置的本地 Breeze-TTS-2，无需配置云端音频模型。 -->
        <div class="voiceModeRow">
          <el-segmented v-model="voiceMode" :options="voiceModeOptions" size="small" aria-label="语音模式" :disabled="busy" />
          <el-button v-if="voiceMode === 'design'" :icon="IconWand" text size="small" :disabled="busy" @click="randomInstruction">随机音色</el-button>
        </div>
        <el-input
          v-if="isVoiceMode"
          v-model="data.text"
          class="voiceTextInput"
          type="textarea"
          :autosize="{ minRows: 2, maxRows: 6 }"
          :disabled="busy"
          :placeholder="voiceMode === 'convert' ? '可选：原音频台词文本（留空则自动按原音频替换音色）' : '要朗读的文本'"
          aria-label="朗读文本" />
        <el-input
          v-if="voiceMode === 'design'"
          v-model="data.instruction"
          class="voiceInstructionInput"
          :disabled="busy"
          placeholder="音色描述，例如：温暖的女声，语速偏慢，清晰自然"
          aria-label="音色描述" />
        <div v-if="voiceMode === 'convert'" class="voiceRow">
          <el-button :icon="IconUpload" :loading="uploading" :disabled="busy" @click="sourceInput?.click()">{{ effectiveSource ? '更换原始音频' : '上传原始音频' }}</el-button>
          <input ref="sourceInput" class="fileInput" type="file" accept="audio/*" aria-label="选择原始音频" @change="uploadSource" />
          <span v-if="effectiveSource" class="referenceName">{{ effectiveSource.url.split(/[\\/]/).at(-1) }}</span>
        </div>
        <el-select v-if="voiceMode === 'clone' || voiceMode === 'convert'" v-model="data.voiceId" class="voiceSelect" :loading="voicesLoading" :disabled="busy" clearable filterable placeholder="选择已保存音色（不选则使用下方参考音频克隆）" aria-label="已保存音色" @visibleChange="(visible: boolean) => visible && loadVoices()">
          <el-option v-for="voice in voices" :key="voice.id" :label="voice.description ? `${voice.id} · ${voice.description}` : voice.id" :value="voice.id" />
        </el-select>
        <template v-if="voiceMode === 'clone' || voiceMode === 'convert'">
          <div v-if="!data.voiceId" class="voiceRow">
            <el-button :icon="IconMicrophone" :loading="uploading" :disabled="busy" @click="referenceInput?.click()">{{ effectiveReference ? '更换参考音频' : '上传参考音频' }}</el-button>
            <input ref="referenceInput" class="fileInput" type="file" accept="audio/*" aria-label="选择参考音频" @change="uploadReference" />
            <span v-if="effectiveReference" class="referenceName">{{ effectiveReference.url.split(/[\\/]/).at(-1) }}</span>
          </div>
          <el-input v-if="!data.voiceId && effectiveReference" v-model="data.refText" class="refTextInput" :disabled="busy" placeholder="参考音频的准确文本（必须完全一致）" aria-label="参考音频文本" />
          <div v-if="voiceMode === 'clone' && !data.voiceId && effectiveReference && data.refText?.trim()" class="voiceRow">
            <el-input v-model="saveVoiceName" size="small" :disabled="busy || savingVoice" placeholder="音色英文 ID（如 narrator）" aria-label="保存音色名称" />
            <el-button size="small" :loading="savingVoice" :disabled="busy || !saveVoiceName.trim()" @click="saveVoicePreset">保存到音色库</el-button>
          </div>
        </template>
        <div v-if="voiceMode === 'convert'" class="voiceHint">声音替换会保留原录音的台词与节奏，只更换音色。可直接连接上游音频节点或上传原始音频。</div>
        <promptInput v-if="!isVoiceMode" v-model="data.promptModel" v-model:text="data.prompt" :references="referenceMentions" :materials="materialMentions" :selectMaterial="selectMaterialReference" :selectAsset="selectAssetReference" :placeholder="isGeminiMusic ? '描述要生成的音乐' : '描述您想要的音频效果或输入待朗读文本'" expandable />
        <div class="promptFooter">
          <template v-if="!isVoiceMode">
          <modelSelect
            :empty="!visibleModels.length"
            :modelValue="selectedModel ? data.model : ''"
            class="modelSelect"
            filterable
            :loading="modelsLoading"
            :disabled="busy"
            placeholder="选择模型"
            aria-label="音频生成模型"
            :noDataText="noModelText"
            placement="top-start"
            @update:modelValue="selectModel"
            @visibleChange="(visible: boolean) => visible && loadModels().catch(error => showNodeError(error, '模型读取失败'))">
            <template v-if="!selectedModel" #prefix><icon-music-bolt :size="17" /></template>
            <template #label="{ label }"><modelLabel :label="label" :providerId="selectedModel?.providerId" :modelId="selectedModel?.modelId" /></template>
            <el-option-group v-for="provider in modelGroups" :key="provider.id" :label="provider.label">
              <el-option v-for="item in provider.models" :key="item.modelId" :label="item.label" :value="getNodeModelKey(item)">
                <modelLabel :label="item.label" :providerId="item.providerId" :modelId="item.modelId" />
              </el-option>
            </el-option-group>
          </modelSelect>
          <span v-if="isGeminiMusic" class="musicModeBadge" role="status">Gemini 音乐</span>
          <generationSettings v-model:language="data.language" v-model:sampleRate="data.sampleRate" v-model:format="data.format" v-model:other="data.other" :model="selectedModel" :disabled="busy || !selectedModel" />
          </template>
          <span class="voiceStatus" role="status">{{ statusText }}</span>
          <!-- ACT: 模型未安装时给出明确引导，而不是让用户以为功能坏了。 -->
          <div v-if="isVoiceMode && !ttsModelInstalled" class="ttsMissingHint" role="alert">
            <span>{{ ttsInstallProgress || '本地语音模型尚未安装' }}</span>
            <el-button size="small" type="primary" text :loading="ttsInstalling" @click="installTtsModel">下载模型</el-button>
          </div>
          <div class="generationActions">
            <mediaPrice v-if="!isVoiceMode && generationInput" :quote="mediaQuote" />
            <el-button
              class="sendButton"
              :icon="audioGenerating ? IconPlayerStop : IconArrowUp"
              :disabled="costBlocked || cancelling || deleting || uploading || transcribing || actions?.processing || (!audioGenerating && (isVoiceMode ? !canGenerateVoice : (!generationPrompt || !selectedModel)))"
              :title="audioGenerating ? '停止生成' : '生成'"
              :aria-label="audioGenerating ? '停止生成' : isVoiceMode ? '生成语音' : '生成音频'"
              @click="audioGenerating ? stopGeneration() : (isVoiceMode ? generateVoice() : startGeneration()).catch(error => showNodeError(error, '生成失败'))" />
          </div>
        </div>
      </el-card>
    </template>
  </nodeSkeleton>
  <audioActions ref="actions" v-model:pcmOptions="pcmOptions" :file="outputFile" :src="previewUrl" :disabled="generating || deleting || uploading || transcribing" @pause="player?.pause()" />
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, ref, shallowRef, watch } from "vue";
import { ElButton, ElCard, ElInput, ElMessage, ElOption, ElOptionGroup, ElSegmented, ElSelect } from "element-plus";
import { IconArrowUp, IconGauge, IconMusicBolt, IconPlayerStop, IconScissors, IconTransfer, IconTextRecognition, IconMicrophone, IconUpload, IconWand, IconFolder } from "@tabler/icons-vue";
import { findNodeModel, getNodeModelIdentity, getNodeModelKey, isTypeCompatible, nodeSkeleton, nodeTools, useNode, useNodeInputs, useNodeModelMemory, useNodeModelSelection, z, type NodeAudioRequest, type NodeHandle, type NodeInputValue, type NodeMediaModel } from "@super-agent-tv/nodes-scaffold/runtime";
import { groupNodeModels, pickDefaultModel } from "@super-agent-tv/node-shared/groupNodeModels";
import { compatibleModels, noCompatibleModelText, type ReferenceCounts } from "@super-agent-tv/node-shared/modelCompatibility";
import modelLabel from "@super-agent-tv/node-shared/modelLabel";
import modelSelect from "@super-agent-tv/node-shared/modelSelect";
import { showNodeError } from "@super-agent-tv/node-shared/showNodeError";
import { useNodeGeneration } from "@super-agent-tv/node-shared/useNodeGeneration";
import { useAudioTranscription } from "@super-agent-tv/node-shared/useAudioTranscription";
import { useEstimatedProgress } from "@super-agent-tv/node-shared/useToolProgress";
import { getMediaMimeType } from "@super-agent-tv/node-shared/mediaTypes";
import type { PcmOptions } from "@super-agent-tv/node-shared/pcmPreview";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import { getModelFormValues, useModelForm } from "@super-agent-tv/node-shared/useModelForm";
import audioPlayer from "@super-agent-tv/node-audio/audioPlayer";
import audioActions from "@super-agent-tv/node-audio/audioActions";
import mediaToolMenu from "@super-agent-tv/node-shared/mediaToolMenu";
import promptInput from "@super-agent-tv/node-shared/promptInput";
import referenceItem from "@super-agent-tv/node-shared/referenceItem";
import mediaPrice from "@super-agent-tv/node-shared/mediaPrice";
import { useMediaPrice } from "@super-agent-tv/node-shared/useMediaPrice";
import generationSettings from "./components/generationSettings.vue";
import { formatOptions, languageOptions, sampleRateOptions } from "./audioSettings";

defineOptions({
  inheritAttrs: false,
  icon: IconMusicBolt,
  handles: [
    { id: "in", type: "target", dataType: ["IMAGE", "VIDEO", "AUDIO", "STRING"], label: "图片/视频上下文，音频参考按模型能力，文本不限" },
    { id: "audio", type: "source", dataType: "AUDIO", label: "音频输出" },
  ] satisfies NodeHandle[],
});
const { id, node, nodeProps, nodeEvent, outputs, files, ai, updateNodeInternals } = useNode({ label: "语音生成", onModelsChanged: () => void refreshProviderModels() });
type PromptModel = NonNullable<InstanceType<typeof promptInput>["$props"]["modelValue"]>;
const data = computed(() => node.data as {
  prompt: string; promptModel: PromptModel; model: string; language: string; sampleRate: number; format: string; other: Record<string, unknown>;
  voiceMode?: "cloud" | "design" | "clone" | "convert";
  text?: string; instruction?: string; voiceId?: string; refText?: string;
  reference?: { url: string; mimeType: string }; source?: { url: string; mimeType: string };
});
data.value.prompt ??= "";
data.value.promptModel ??= [];
data.value.model ??= "";
data.value.language ??= "zh-CN";
data.value.sampleRate ??= 24000;
data.value.format ??= "wav";
data.value.other ??= {};
data.value.voiceMode ??= "cloud";
data.value.text ??= "";
data.value.instruction ??= "";
data.value.voiceId ??= "";
data.value.refText ??= "";
type VoiceMode = "cloud" | "design" | "clone" | "convert";
const voiceModeOptions = [
  { label: "云端音频", value: "cloud" },
  { label: "音色设计", value: "design" },
  { label: "声音克隆", value: "clone" },
  { label: "声音替换", value: "convert" },
];
const voiceMode = computed({ get: () => data.value.voiceMode ?? "cloud", set: value => { data.value.voiceMode = value as VoiceMode; } });
const isVoiceMode = computed(() => voiceMode.value !== "cloud");
const voiceGenerating = ref(false);
const audioGenerating = computed(() => generating.value || voiceGenerating.value);
// 语音模式（本地 Breeze-TTS-2）所需状态：音色库、参考/原始音频、生成进度。
type Voice = { id: string; description?: string; ref_text?: string; saved?: boolean; seconds?: number };
const voices = ref<Voice[]>([]);
const voicesLoading = ref(false);
const savingVoice = ref(false);
const saveVoiceName = ref("");
const sourceInput = ref<HTMLInputElement>();
const referenceInput = ref<HTMLInputElement>();
const audioFileInput = ref<HTMLInputElement>();
const voiceProgress = ref<{ stage: "preparing" | "generating" | "saving"; text: string }>();
const voiceStartedAt = ref(0);
const voiceNow = ref(0);
let voiceTimer: ReturnType<typeof setInterval> | undefined;
let voiceShownPercent = 0;
const voiceDisplayProgress = computed(() => {
  if (!voiceGenerating.value || !voiceProgress.value) return null;
  const { stage, text } = voiceProgress.value;
  const elapsedSec = Math.max(0, Math.floor((voiceNow.value - voiceStartedAt.value) / 1000));
  // 本地 TTS 通常几秒到几十秒：按耗时平滑估算并只前进；保存阶段直接给 99。
  const saving = stage === "saving";
  const tau = voiceMode.value === "convert" ? 20 : 10;
  const estimated = saving ? 99 : Math.min(92, Math.max(4, Math.round(4 + 88 * (1 - Math.exp(-elapsedSec / tau)))));
  voiceShownPercent = Math.max(voiceShownPercent, estimated);
  return {
    stage,
    text: `${text} ${voiceShownPercent}%`,
    percent: voiceShownPercent,
    indeterminate: false,
    elapsedSec,
  };
});
watch(voiceGenerating, active => {
  if (voiceTimer !== undefined) clearInterval(voiceTimer);
  voiceTimer = undefined;
  voiceShownPercent = 0;
  if (!active) return;
  voiceStartedAt.value = voiceNow.value = Date.now();
  voiceTimer = setInterval(() => { voiceNow.value = Date.now(); }, 500);
});
onScopeDispose(() => { if (voiceTimer !== undefined) clearInterval(voiceTimer); });
const incomingAudio = computed(() => {
  const first = refList.value.find(item => item.dataType === "AUDIO" && item.value?.url);
  return first?.dataType === "AUDIO" ? first.value : undefined;
});
const incomingText = computed(() => refList.value
  .flatMap(item => item.dataType === "STRING" && typeof item.value === "string" && item.value.trim() ? [item.value.trim()] : [])
  .join("\n"));
const effectiveText = computed(() => data.value.text?.trim() || incomingText.value);
const effectiveSource = computed(() => data.value.source ?? incomingAudio.value ?? outputFile.value);
const effectiveReference = computed(() => data.value.reference ?? (voiceMode.value === "clone" ? incomingAudio.value : undefined));
const canGenerateVoice = computed(() => {
  if (voiceMode.value === "design") return !!effectiveText.value;
  if (voiceMode.value === "clone") return !!effectiveText.value && (!!data.value.voiceId || (!!effectiveReference.value && !!data.value.refText?.trim()));
  return !!effectiveSource.value && (!!data.value.voiceId || (!!effectiveReference.value && !!data.value.refText?.trim()));
});
const statusText = computed(() => {
  if (voiceProgress.value) return voiceProgress.value.text;
  if (voiceMode.value === "convert" && !effectiveSource.value) return "请先连接或上传原始音频";
  if ((voiceMode.value === "clone" || voiceMode.value === "convert") && !data.value.voiceId && !effectiveReference.value) return "请选择音色或上传参考音频";
  return "";
});
const voiceInstructions = [
  "温暖的女声，语速偏慢，清晰自然",
  "沉稳的男声，低音，语速中等，旁白感",
  "年轻活泼的女声，语调轻快，略带笑意",
  "严肃的中年男声，语速偏慢，克制有力",
  "温柔的少女声，气息轻，语速偏慢",
  "沧桑的老者声，沙哑，缓慢",
];
// ACT: 节点挂载时只读取状态，绝不拉起本地语音服务；只有用户点击生成才真正启动模型。
onMounted(() => { void refreshTtsStatus(); });

const ttsModelInstalled = ref(true);
const ttsMissingFiles = ref<string[]>([]);

/** 只查询模型是否就绪，不触发服务启动（/api/tts/status 不调用 ensureTtsServer）。 */
async function refreshTtsStatus() {
  try {
    const result = await fetch("/api/tts/status", { headers: { "x-super-agent-tv-workspace": "1" } }).then(response => response.json());
    if (disposed) return;
    if (result?.code === 200 && result.data) {
      ttsModelInstalled.value = result.data.modelInstalled !== false;
      ttsMissingFiles.value = Array.isArray(result.data.missingFiles) ? result.data.missingFiles : [];
      // 若后台已有正在进行的模型下载，恢复轮询与进度展示
      const phase = result.data.runtime?.progress?.phase;
      if (!ttsModelInstalled.value && (phase === "downloading" || phase === "extracting" || phase === "verifying")) {
        ttsInstalling.value = true;
        startTtsProgressPoll();
      }
    }
  } catch {
    // 状态查询失败不阻断节点创建。
  }
}

async function loadVoices() {
  if (voicesLoading.value) return;
  voicesLoading.value = true;
  try {
    const result = await fetch("/api/tts/voices/list", { headers: { "x-super-agent-tv-workspace": "1" } }).then(response => response.json());
    if (!disposed && result?.code === 200) {
      voices.value = Array.isArray(result.data) ? result.data : [];
      // ACT: 后端在模型未安装时返回空列表 + modelInstalled:false，这里同步状态以提示下载。
      if (result.modelInstalled === false) {
        ttsModelInstalled.value = false;
        ttsMissingFiles.value = Array.isArray(result.missingFiles) ? result.missingFiles : [];
      }
    }
  } catch (error) {
    if (!disposed) showNodeError(error, "读取音色失败");
  } finally {
    voicesLoading.value = false;
  }
}

/** 生成前确保模型已安装；未安装时抛出可引导下载的错误，而不是直接失败。 */
async function ensureTtsReady() {
  await refreshTtsStatus();
  if (!ttsModelInstalled.value) {
    throw Object.assign(
      new Error("本地语音模型尚未安装，请先点击下方「下载模型」按钮完成安装后再生成。"),
      { code: "TTS_MODEL_MISSING", missing: ttsMissingFiles.value },
    );
  }
}

const ttsInstalling = ref(false);
const ttsInstallProgress = ref("");
let ttsPollTimer: ReturnType<typeof setInterval> | null = null;

/** 轮询下载进度：安装是后台异步的，必须轮询 status 才能拿到真实结果。 */
function startTtsProgressPoll() {
  stopTtsProgressPoll();
  ttsPollTimer = setInterval(async () => {
    try {
      const result = await fetch("/api/tts/status", { headers: { "x-super-agent-tv-workspace": "1" } }).then(r => r.json());
      if (disposed) return;
      const runtime = result?.data?.runtime;
      if (!runtime?.progress) return;
      const p = runtime.progress;
      if (p.phase === "done") {
        ttsInstallProgress.value = "";
        stopTtsProgressPoll();
        ttsInstalling.value = false;
        await refreshTtsStatus();
        await loadVoices();
        return;
      }
      if (p.phase === "error") {
        ttsInstallProgress.value = "";
        stopTtsProgressPoll();
        ttsInstalling.value = false;
        showNodeError(new Error(p.message || "模型下载失败"), "模型下载失败");
        return;
      }
      if (p.phase === "downloading" || p.phase === "verifying" || p.phase === "extracting") {
        const pct = p.total ? Math.round(p.received / p.total * 100) : 0;
        const label = p.phase === "extracting" ? "正在解压运行文件" : p.phase === "verifying" ? "正在校验文件" : "正在下载模型";
        ttsInstallProgress.value = `${label} ${pct}%`;
      }
    } catch { /* 轮询失败不打断用户 */ }
  }, 1000);
}

function stopTtsProgressPoll() {
  if (ttsPollTimer) { clearInterval(ttsPollTimer); ttsPollTimer = null; }
}

/** 一键下载 Breeze-TTS-2 运行文件到项目数据目录（<data>/model/breeze-tts-2）。
 *  ACT: 安装是后台异步的，这里只发起请求，进度与结果通过轮询 status 获取。 */
async function installTtsModel() {
  if (ttsInstalling.value) return;
  ttsInstalling.value = true;
  ttsInstallProgress.value = "正在准备下载…";
  try {
    const response = await fetch("/api/tts/install", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-super-agent-tv-workspace": "1" },
      body: JSON.stringify({}),
    });
    const result = await response.json();
    if (!response.ok || result?.code !== 200) throw new Error(result?.message || "模型下载失败");
    // ACT: 不立即认为成功。后台安装可能持续数小时（3.4 GB 模型），必须轮询真实进度。
    startTtsProgressPoll();
  } catch (error) {
    ttsInstalling.value = false;
    ttsInstallProgress.value = "";
    showNodeError(error, "模型下载失败");
  }
}

function randomInstruction() {
  data.value.instruction = voiceInstructions[Math.floor(Math.random() * voiceInstructions.length)]!;
}

async function uploadReferenceFile(file: File, target: "reference" | "source") {
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("audio/")) return void showNodeError("请选择音频文件", "音频上传失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("音频不能为空且不能超过 100 MB", "音频上传失败");
  uploading.value = true;
  try {
    const url = await files.uploadFile(file);
    data.value[target] = { url, mimeType };
  } catch (error) {
    showNodeError(error, "音频上传失败");
  } finally {
    uploading.value = false;
  }
}

function uploadReference(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void uploadReferenceFile(file, "reference");
}

function uploadSource(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void uploadReferenceFile(file, "source");
}

async function saveVoicePreset() {
  const refAudio = effectiveReference.value;
  const name = saveVoiceName.value.trim();
  if (!refAudio || !name || !data.value.refText?.trim() || savingVoice.value) return;
  savingVoice.value = true;
  try {
    const { directory } = await files.getWorkspaceFiles().list();
    const voice = await postJson<Voice>("/api/tts/voices/save", {
      directory, name, reference: refAudio.url, mimeType: refAudio.mimeType, refText: data.value.refText.trim(),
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

/** 语音模式生成：音色设计 / 声音克隆走 /api/tts/speak，声音替换走 /api/tts/convert；输出直接写入节点音频。 */
function stopGeneration() {
  if (voiceGenerating.value) generationController?.abort();
  else void generationState.cancel().catch(error => showNodeError(error, "停止生成失败"));
}

async function generateVoice(throwOnError = false) {
  if (busy.value || disposed) {
    if (throwOnError) throw new Error("音频正在处理或节点已关闭，请稍后重试");
    return;
  }
  if (!canGenerateVoice.value) {
    if (throwOnError) {
      if (voiceMode.value === "design") throw new Error("请先填写待朗读文本或连接文本节点");
      if (voiceMode.value === "clone") throw new Error("请填写待朗读文本，并选择已保存音色或提供参考音频与参考文本");
      throw new Error("请先连接或上传原始音频，并选择已保存音色或提供参考音频与参考文本");
    }
    return;
  }
  voiceProgress.value = { stage: "preparing", text: "正在准备文本与参考音频…" };
  voiceGenerating.value = true;
  const request = new AbortController();
  generationController = request;
  try {
    // ACT: 只在点击生成时才校验并拉起本地语音模型；未安装时提示下载，不静默失败。
    await ensureTtsReady();
    const { directory } = await files.getWorkspaceFiles().list();
    const output = `${files.nodeMediaOutputDirectory(id, "audio")}/voice-${Date.now()}.wav`;
    request.signal.throwIfAborted();
    voiceProgress.value = {
      stage: "generating",
      text: voiceMode.value === "convert" ? "正在转换音色并保留原始节奏…" : voiceMode.value === "clone" ? "正在使用参考音频克隆音色…" : "正在按音色描述合成语音…",
    };
    if (voiceMode.value === "convert") {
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
      const refAudio = voiceMode.value === "clone" && !data.value.voiceId ? effectiveReference.value : undefined;
      const result = await postJson<{ path: string; mimeType: string }>("/api/tts/speak", {
        directory, output,
        text: effectiveText.value,
        instruction: voiceMode.value === "design" ? data.value.instruction || undefined : undefined,
        voiceId: voiceMode.value === "clone" ? data.value.voiceId || undefined : undefined,
        reference: refAudio?.url,
        mimeType: refAudio?.mimeType,
        refText: voiceMode.value === "clone" ? data.value.refText || undefined : undefined,
      }, request.signal);
      outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
    }
    await nextTick();
    voiceProgress.value = { stage: "saving", text: "正在保存并加载音频…" };
    await updateNodeInternals();
  } catch (error) {
    if (throwOnError) throw error;
    if (!request.signal.aborted) showNodeError(error, "语音生成失败");
  } finally {
    if (generationController === request) generationController = undefined;
    voiceGenerating.value = false;
    voiceProgress.value = undefined;
  }
}
const { refList, referenceMentions, materialMentions, selectMaterialReference, selectAssetReference, setReferencePreview, removeReference } = useNodeReferences();
const models = shallowRef<NodeMediaModel[]>([]);
const modelsLoading = ref(false);
const uploading = ref(false);
const deleting = ref(false);
const toolMenu = ref<InstanceType<typeof mediaToolMenu>>();
const player = ref<InstanceType<typeof audioPlayer>>();
const actions = ref<InstanceType<typeof audioActions>>();
const outputFile = computed(() => outputs.value.audio?.dataType === "AUDIO" ? outputs.value.audio.value : undefined);
const pcmOptions = ref<Partial<PcmOptions>>({});
watch(() => outputFile.value?.url, () => { pcmOptions.value = {}; }, { flush: "sync" });
const { processing: transcribing, transcribe, cancel: cancelTranscription, cancelAndWait: cancelTranscriptionAndWait } = useAudioTranscription(outputFile);
// 各模式统一走进度圆环：云端/本地语音生成 > 音频工具处理 > 语音转文字。
const localProcessing = computed(() => !!actions.value?.processing && !audioGenerating.value);
const { progress: localProgress } = useEstimatedProgress(localProcessing, "正在处理音频");
const { progress: transcribeProgress } = useEstimatedProgress(transcribing, "正在语音转文字", 15);
const displayProgress = computed(() => audioGenerating.value
  ? (isVoiceMode.value ? voiceDisplayProgress.value : progress.value)
  : localProgress.value ?? transcribeProgress.value);
let disposed = false;
let generationController: AbortController | undefined;
let generation: Promise<void> | undefined;
let modelsRequest: Promise<void> | undefined;
let modelsRefreshPending = false;
const selectedModel = useNodeModelSelection(models, computed({ get: () => data.value.model, set: value => { data.value.model = value; } }));
const isGeminiMusic = computed(() => selectedModel.value?.providerId === "geminiWeb" && selectedModel.value?.modelId === "gemini-web-music");
watch(isGeminiMusic, value => {
  if (value) data.value.format = "mp3";
}, { immediate: true });
const modelMemory = useNodeModelMemory("audio");
useModelForm(data, selectedModel);
// 只展示与当前参考素材兼容的音频模型：纯文本配音模型在接入参考音频/图片后隐藏。
const referenceCounts = computed<ReferenceCounts>(() => ({
  image: refList.value.filter(item => item.dataType === "IMAGE").length,
  video: refList.value.filter(item => item.dataType === "VIDEO").length,
  audio: refList.value.filter(item => item.dataType === "AUDIO").length,
}));
const visibleModels = computed(() => compatibleModels(models.value, referenceCounts.value, "audio"));
const noModelText = computed(() => models.value.length ? noCompatibleModelText(referenceCounts.value) || "请先在设置中添加音频模型" : "请先在设置中添加音频模型");
const modelGroups = computed(() => groupNodeModels(visibleModels.value));
watch(visibleModels, list => {
  if (!data.value.model || !models.value.length) return;
  if (list.some(item => getNodeModelKey(item) === data.value.model)) return;
  const fallback = pickDefaultModel(list, findNodeModel(list, modelMemory.get()));
  data.value.model = fallback ? getNodeModelKey(fallback) : "";
}, { flush: "sync" });
const generationPrompt = computed(() => [data.value.prompt.trim(), ...refList.value.flatMap((item, index) =>
  item.dataType === "STRING" && item.value?.trim() ? [`参考 ${index + 1}：\n${item.value.trim()}`] : [])].filter(Boolean).join("\n\n"));
const generationInput = computed<Omit<NodeAudioRequest, "directory"> | undefined>(() => {
  const choice = selectedModel.value;
  if (!choice) return;
  return {
    ...getNodeModelIdentity(choice),
    prompt: generationPrompt.value,
    language: data.value.language,
    sampleRate: data.value.sampleRate,
    format: data.value.format,
    other: Object.keys(data.value.other).length ? { ...data.value.other } : undefined,
    outputDirectory: files.nodeMediaOutputDirectory(id, "audio"),
    images: refList.value.flatMap(item => item.dataType === "IMAGE" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []),
    videos: refList.value.flatMap(item => item.dataType === "VIDEO" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []),
    audios: refList.value.flatMap(item => item.dataType === "AUDIO" && item.value ? [{ path: item.value.url, mimeType: item.value.mimeType }] : []),
  };
});
const mediaQuote = useMediaPrice(ai, "audio", () => generationInput.value, () => selectedModel.value?.supportsPrice === true);
const generationState = useNodeGeneration(outputs, () => generationController?.abort(), { ai, models, quote: mediaQuote });
const { generating, running, progress, costBlocked, cancelling } = generationState;
const busy = computed(() => generating.value || voiceGenerating.value || uploading.value || deleting.value || transcribing.value || !!actions.value?.processing);
watch(busy, value => { if (!value && modelsRefreshPending) void refreshProviderModels(); });
const previewUrl = files.useFileUrl(outputFile, error => showNodeError(error, "音频读取失败"));

function referencesAllowed(values: NodeInputValue[]) {
  const media = values.filter(item => isTypeCompatible(item.dataType, ["IMAGE", "VIDEO", "AUDIO"]));
  const audio = media.filter(item => item.dataType === "AUDIO").length;
  const visual = media.filter(item => item.dataType === "IMAGE" || item.dataType === "VIDEO").length;
  return audio <= 1 && visual <= 10 && !(audio > 0 && visual > 0);
}

const inputs = useNodeInputs();
nodeEvent.on("canConnect", (connection, context) => referencesAllowed(inputs.getConnectionValues("in", connection, context)));

// ACT: 改名过渡期两套事件名并存（superAgentTv:* 和 toonflow:*），两边都监听；
// 只留一套会让另一端派发的事件收不到，节点装完插件或改完供应商配置就不再刷新模型列表。
const providerRefreshEvents = [
  "superAgentTv:plugin-installed",
  "toonflow:plugin-installed",
  "superAgentTv:provider-config-changed",
  "toonflow:provider-config-changed",
];

onMounted(() => {
  for (const eventName of providerRefreshEvents) window.addEventListener(eventName, refreshProviderModels);
  void refreshProviderModels();
});
onScopeDispose(() => {
  disposed = true;
  // ACT: 节点销毁时必须停止下载轮询，否则定时器会继续访问已销毁的响应式状态。
  stopTtsProgressPoll();
  for (const eventName of providerRefreshEvents) window.removeEventListener(eventName, refreshProviderModels);
  generationController?.abort();
});

async function refreshProviderModels(event?: Event) {
  if (event?.type.endsWith(":plugin-installed") && (event as CustomEvent<{ type?: string }>).detail?.type !== "provider") return;
  modelsRefreshPending = true;
  if (disposed || busy.value) return;
  try {
    await modelsRequest;
    if (disposed || busy.value) return;
    modelsRefreshPending = false;
    await loadModels();
  } catch (error) {
    if (!disposed) showNodeError(error, "模型读取失败");
  }
}

function loadModels() {
  if (modelsRequest) return modelsRequest;
  modelsLoading.value = true;
  modelsRequest = ai.getMediaModels().then(items => {
    if (disposed) return;
    if (busy.value) {
      modelsRefreshPending = true;
      return;
    }
    models.value = items.filter(item => item.type === "audio");
    // ACT: 仅空配置选择默认模型（设置里置顶过就取置顶项，没置顶才用上次手动选择的），临时不可用的模型保持原选择，避免静默换供应商。
    if (!data.value.model) {
      const choice = pickDefaultModel(visibleModels.value, findNodeModel(visibleModels.value, modelMemory.get()));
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

async function startGeneration() {
  if (cancelling.value) throw new Error("任务正在取消，请稍后重试");
  if (busy.value || disposed) throw new Error("音频正在处理或节点已关闭，请稍后重试");

  const input = generationInput.value;
  if (!input) throw new Error("请先选择音频模型");
  if (!generationPrompt.value) throw new Error("请输入生成提示词或待朗读文本");
  if (!referencesAllowed(refList.value)) throw new Error("图片/视频上下文最多 10 个，音频参考最多 1 个，图片/视频不能与音频参考同时使用；文本数量不限");
  if (refList.value.some(item => item.value === undefined)) throw new Error("引用节点暂无内容，请先补充引用内容");
  if (!languageOptions.some(item => item.value === data.value.language) || !sampleRateOptions.includes(data.value.sampleRate) || !formatOptions.includes(data.value.format)) throw new Error("请重新选择有效的语种、采样率和输出格式");
  const controller = new AbortController();
  generationController = controller;
  generation = generationState.run(async directory => {
    const [result] = await generationState.generate("audio", { ...input, directory }, controller.signal);
    controller.signal.throwIfAborted();
    if (!result) throw new Error("供应商未返回音频");
    outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
  }).catch(error => showNodeError(error, "音频生成失败")).finally(() => {
    generationController = undefined;
  });
  return { status: "generating" };
}

/** 原「音频」节点的上传 / 素材库能力合并进统一语音节点。 */
function uploadNodeAudio(event: Event) {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (file) void setAudioFile(file);
}

async function selectNodeAudio() {
  const file = await files.pickAsset?.("audio");
  if (file) await setAudioFile(file);
}

async function setAudioFile(file: File, canCommit?: () => boolean): Promise<string | void> {  if (canCommit && !canCommit()) return;
  if (busy.value || disposed) return;
  const mimeType = getMediaMimeType(file);
  if (!mimeType.startsWith("audio/")) return void showNodeError("请选择音频文件", "音频替换失败");
  if (!file.size || file.size > 100 * 1024 * 1024) return void showNodeError("音频不能为空且不能超过 100 MB", "音频替换失败");
  uploading.value = true;
  try {
    const workspace = files.getWorkspaceFiles();
    const url = await files.uploadFile(file);
    if (canCommit && (disposed || !canCommit())) return;
    if (disposed) {
      await workspace.remove(url);
      return;
    }
    // ACT: 替换不删除旧音频，保留复制节点与撤销记录的文件引用。
    outputs.value.audio = { dataType: "AUDIO", value: { url, mimeType } };
    return url;
  } catch (error) {
    showNodeError(error, "音频替换失败");
  } finally {
    uploading.value = false;
  }
}

nodeEvent.on("save", reason => {
  if (uploading.value || (reason === "reload" && busy.value)) throw new Error("音频处理中，请完成或取消后再刷新节点");
});
nodeEvent.on("delete", async () => {
  if (uploading.value) throw new Error("音频正在替换，请稍后删除节点");
  deleting.value = true;
  try {
    await generationState.cancel(false);
    await Promise.all([generation, actions.value?.cancelAndWait(), cancelTranscriptionAndWait()]);
    await files.removeNodeFiles();
  } finally {
    deleting.value = false;
  }
});

function getConfig() {
  return {
    config: {
      voiceMode: voiceMode.value,
      providerId: selectedModel.value?.providerId ?? "",
      modelId: selectedModel.value?.modelId ?? "",
      language: data.value.language,
      sampleRate: data.value.sampleRate,
      format: data.value.format,
      other: { ...data.value.other },
      text: data.value.text ?? "",
      instruction: data.value.instruction ?? "",
      voiceId: data.value.voiceId ?? "",
      refText: data.value.refText ?? "",
      reference: data.value.reference ?? null,
      source: data.value.source ?? null,
    },
    voiceModes: voiceModeOptions,
    voices: voices.value,
    models: visibleModels.value,
    languages: languageOptions,
    sampleRates: sampleRateOptions,
    formats: formatOptions,
    inputLimits: { text: "unlimited", imageOrAudio: 1 },
  };
}

const audioRefSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  mimeType: z.string().regex(/^audio\/[a-zA-Z0-9.+-]+$/),
});

async function validateWorkspaceAudio(path: string, signal?: AbortSignal) {
  const content = await files.getWorkspaceFiles().read(path);
  signal?.throwIfAborted();
  if (!content.byteLength || content.byteLength > 100 * 1024 * 1024) throw new Error("音频不能为空且不能超过 100 MB");
}

nodeTools.register({
  name: "setAudio",
  description: "选择工作区内已有的音频文件作为此节点的输出，path 使用工作区相对路径；与云端音频生成及本地语音合成共用同一节点",
  parameters: audioRefSchema,
  async execute({ path, mimeType }, { signal }) {
    signal?.throwIfAborted();
    if (busy.value || disposed) throw new Error("音频处理中或节点已关闭，请稍后重试");
    uploading.value = true;
    try {
      await validateWorkspaceAudio(path, signal);
      outputs.value.audio = { dataType: "AUDIO", value: { url: path, mimeType } };
      return outputs.value.audio;
    } finally {
      uploading.value = false;
    }
  },
});

nodeTools.register({
  name: "getConfig",
  description: "读取此统一语音节点的模式（cloud 云端音频 / design 音色设计 / clone 声音克隆 / convert 声音替换）、云端音频模型与配置、本地 TTS 文本/音色描述/已保存音色列表 voices、语种、采样率、格式与输入数量限制，不含密钥",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    await Promise.all([loadModels(), loadVoices()]);
    signal?.throwIfAborted();
    return getConfig();
  },
});
nodeTools.register({
  name: "setConfig",
  description: "修改此统一语音节点的模式 voiceMode（cloud/design/clone/convert）、云端模型与音频参数（providerId/modelId/language/sampleRate/format/other）或本地 Breeze-TTS-2 参数（text/instruction/voiceId/refText/reference/source）；先用 getConfig 查询模型与音色，不启动生成",
  parameters: z.strictObject({
    voiceMode: z.enum(["cloud", "design", "clone", "convert"]).optional(),
    providerId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    language: z.string().optional(),
    sampleRate: z.number().int().positive().optional(),
    format: z.string().optional(),
    other: z.record(z.string(), z.json()).optional(),
    text: z.string().optional(),
    instruction: z.string().optional(),
    voiceId: z.string().optional(),
    refText: z.string().optional(),
    reference: audioRefSchema.nullable().optional(),
    source: audioRefSchema.nullable().optional(),
  }).refine(args => (args.providerId === undefined) === (args.modelId === undefined), "providerId 与 modelId 必须同时提供"),
  async execute(args, { signal }) {
    signal?.throwIfAborted();
    if (busy.value || disposed) throw new Error("音频正在处理或节点已关闭，请稍后修改配置");
    await Promise.all([loadModels(), loadVoices()]);
    signal?.throwIfAborted();
    if (busy.value || disposed) throw new Error("音频正在处理或节点已关闭，请稍后修改配置");
    const nextMode = args.voiceMode ?? voiceMode.value;
    const updatingCloud = args.modelId !== undefined || args.language !== undefined || args.sampleRate !== undefined || args.format !== undefined || args.other !== undefined;
    if (updatingCloud) {
      const choice = args.modelId === undefined ? selectedModel.value : findNodeModel(models.value, { providerId: args.providerId ?? "", modelId: args.modelId });
      if (!choice) throw new Error("请选择 getConfig 返回的有效音频模型");
      if (args.language !== undefined && !languageOptions.some(item => item.value === args.language)) throw new Error("请选择 getConfig 返回的有效语种");
      if (args.sampleRate !== undefined && !sampleRateOptions.includes(args.sampleRate)) throw new Error("请选择 getConfig 返回的有效采样率");
      if (args.format !== undefined && !formatOptions.includes(args.format)) throw new Error("请选择 getConfig 返回的有效输出格式");
      const other = getModelFormValues(choice, choice === selectedModel.value ? data.value.other : {}, args.other);
      data.value.model = getNodeModelKey(choice);
      if (args.language !== undefined) data.value.language = args.language;
      if (args.sampleRate !== undefined) data.value.sampleRate = args.sampleRate;
      if (args.format !== undefined) data.value.format = args.format;
      data.value.other = other;
    }
    if (args.reference) await validateWorkspaceAudio(args.reference.path, signal);
    if (args.source) await validateWorkspaceAudio(args.source.path, signal);
    if (args.voiceMode !== undefined) data.value.voiceMode = nextMode;
    if (args.text !== undefined) data.value.text = args.text;
    if (args.instruction !== undefined) data.value.instruction = args.instruction;
    if (args.voiceId !== undefined) data.value.voiceId = args.voiceId;
    if (args.refText !== undefined) data.value.refText = args.refText;
    if (args.reference !== undefined) data.value.reference = args.reference ? { url: args.reference.path, mimeType: args.reference.mimeType } : undefined;
    if (args.source !== undefined) data.value.source = args.source ? { url: args.source.path, mimeType: args.source.mimeType } : undefined;
    return getConfig();
  },
});
nodeTools.register({
  name: "setPrompt",
  description: "修改此节点的音频生成提示词或待朗读文本，仅接收 prompt，支持 {{ref 1}} 等参考标记；本地语音模式（design/clone/convert）下同步写入待朗读文本 text；模式、音色与音频参数请通过 node:setConfig 配置；不启动生成",
  parameters: z.strictObject({ prompt: z.string() }),
  execute({ prompt }) {
    if (deleting.value || disposed) throw new Error("节点正在删除或已关闭，请稍后修改");
    data.value.prompt = prompt;
    data.value.promptModel = prompt.split("\n").map(text => [{ type: "Write", text }]);
    if (isVoiceMode.value) data.value.text = prompt;
    return { prompt, voiceMode: voiceMode.value };
  },
});
nodeTools.register({
  name: "generateAudio",
  description: "按当前 voiceMode 启动音频生成：cloud 模式启动云端后台生成并立即返回已开始（用 getGenerationStatus 查询、cancelGeneration 停止）；design/clone/convert 模式调用本地 Breeze-TTS-2 合成并返回输出音频",
  parameters: z.strictObject({}),
  async execute(_args, { signal }) {
    signal?.throwIfAborted();
    if (isVoiceMode.value) {
      await generateVoice(true);
      return { status: "succeeded", voiceMode: voiceMode.value, output: outputs.value.audio ?? null };
    }
    return startGeneration();
  },
});
</script>

<style scoped lang="scss">
.audioContent {
  position: relative;
  min-height: 144px;
  display: flex;
  align-items: center;

  .nodeSkeleton.resized & {
    height: 100%;
    min-height: 0;
    align-items: flex-start;

    .audioEmpty { height: 100%; min-height: 0; }
  }

  .audioPreview { display: block; width: 100%; border-radius: var(--el-border-radius-base); }
  .audioEmpty { display: grid; place-items: center; width: 100%; min-height: 100px; color: var(--el-text-color-placeholder); }

  .emptyAudioActions {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
    margin-bottom: 12px;

    .el-button { margin: 0; }
  }

  .fileInput { display: none; }
}
.promptCard {
  .voiceModeRow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
  }

  .voiceTextInput,
  .voiceInstructionInput,
  .refTextInput { margin-bottom: 8px; }

  .voiceSelect { width: 100%; margin-bottom: 8px; }

  .voiceRow {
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

  .voiceHint {
    margin-bottom: 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.6;
  }

  .voiceStatus {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .ttsMissingHint {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--el-color-warning-light-9);
    color: var(--el-color-warning-dark-2);
    font-size: 12px;
  }

  .fileInput { display: none; }

  .promptFooter {
    display: flex;
    align-items: center;
    gap: 12px;

    .modelSelect {
      width: 280px;
      min-width: 0;
      &:deep(.el-select__wrapper) { gap: 6px; padding: 0; box-shadow: none; background: transparent; }
    }
    .musicModeBadge {
      flex-shrink: 0;
      padding: 3px 8px;
      border-radius: 999px;
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);
      font-size: 11px;
      line-height: 18px;
      white-space: nowrap;
    }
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
