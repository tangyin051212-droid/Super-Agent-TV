import { computed, inject, onScopeDispose, provide, reactive, ref, watch, type Ref } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { nodeTools, z } from "@super-agent-tv/nodes-scaffold/nodeTools";
import { useNodePersistence, type NodePersistenceContext } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import { findNodeModel, getNodeModelKey, type NodeAudioRequest, type NodeGenerationProgress, type NodeImageRequest, type NodeMediaModel, type NodeMediaPrice, type NodeMediaPriceRequest, type NodeMediaResult, type NodeMediaTaskProgress, type NodeMediaTaskStatus, type NodeVideoRequest, type useNodeAi } from "@super-agent-tv/nodes-scaffold/nodeAi";
import type { NodeOutputs } from "@super-agent-tv/nodes-scaffold/values";
import { sumMediaPrices, type useMediaPrice } from "./useMediaPrice";

const inlineErrorsKey = Symbol.for("superAgentTv.nodeInlineErrors.v1");
const inlineErrorMapHost = globalThis as typeof globalThis & { [k: symbol]: Map<string, { message: string; title: string; at: number }> };
if (!inlineErrorMapHost[inlineErrorsKey]) inlineErrorMapHost[inlineErrorsKey] = new Map();
const inlineErrorMap = inlineErrorMapHost[inlineErrorsKey]!;

function writeInlineError(nodeId: string, message: string, title = "生成未完成", preserveFull = false) {
  const clean = preserveFull ? (message || title).trim().slice(0, 2000) : cleanInlineMessage(message || title);
  if (clean) inlineErrorMap.set(nodeId, { message: clean, title, at: Date.now() });
}

function clearInlineError(nodeId: string) {
  inlineErrorMap.delete(nodeId);
}

/** 去除「切换账号 / 复查 / 失败焦虑 / 明日免费恢复」等字眼，保留清晰真实的链路原因。 */
function cleanStatusMessage(text: string | undefined): string {
  if (!text) return "";
  return text
    .replace(/正在使用(?:下一个|其它|其他)?可用[^，。\n]{0,20}账号[^，。\n]*[，。]?/g, "正在排队等待可用账号…")
    .replace(/正在切换[^，。\n]*账号[^，。\n]*[，。]?/g, "正在排队等待可用账号…")
    .replace(/切换账号/g, "排队等待")
    .replace(/正在协调可用账号继续处理/g, "正在排队等待可用账号")
    .replace(/第\s*\d+\s*次尝试/g, "处理中")
    .replace(/(?:自动)?重试第\s*\d+\s*次[^。\n]*[。]?/g, "处理中…")
    .replace(/正在重试/g, "正在处理")
    .replace(/复查任务/g, "继续任务")
    .replace(/复查/g, "继续")
    .replace(/豆包账号今日创作额度不足/g, "豆包账号点数不足")
    .replace(/今日免费额度[^。\n]*/g, "账号额度不足")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "")
    .replace(/（\s*）|\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function cleanInlineMessage(raw: string): string {
  const first = raw.split("\n")[0]!.trim();
  if (/明日.*(?:免费|恢复)|次日.*恢复/.test(first) && /豆包|点数/.test(first)) {
    return "豆包账号点数不足，请在豆包官网充值点数或购买额度包后重试";
  }
  return cleanStatusMessage(first)
    .replace(/生成已中断，可按原任务继续任务。?/g, "")
    .replace(/生成已中断，无法自动恢复。重新生成前请先核对平台本次任务和费用。?/g, "")
    .slice(0, 360);
}

export type NodeGenerationTask = {
  taskId: string;
  directory: string;
  canvasPath: string;
  nodeId: string;
  mediaType: "image" | "video" | "audio";
  providerId: string;
  modelId: string;
  state: "submitting" | NonNullable<NodeMediaTaskStatus["state"]>;
  resumable?: boolean;
  reviewable?: boolean;
  providerData?: unknown;
  recoveryData?: unknown;
  replyText?: string;
  timedOut?: boolean;
  applied?: boolean;
};

type GenerationOptions = {
  ai: ReturnType<typeof useNodeAi>;
  models?: Readonly<Ref<readonly NodeMediaModel[]>>;
  selectedModelKey?: () => string;
  quote?: ReturnType<typeof useMediaPrice>;
  /** 恢复时按任务顺序传入各任务结果，返回最终应用到输出的结果。 */
  applyRecoveredImage?: (value: { url: string; mimeType: string }) => void;
  recover?: (results: NodeMediaResult[][], tasks: NodeGenerationTask[], signal: AbortSignal) => Promise<NodeMediaResult[]>;
  /** 节点内并行存在的其他长任务（如本地语音、音频后期工具），并入 getGenerationStatus / cancelGeneration。 */
  extraTasks?: {
    getStatus(): { running: boolean; status?: "idle" | "succeeded" | "failed"; progress?: unknown; error?: string; kind?: string } | undefined;
    cancel(): Promise<boolean> | boolean;
  };
};
type MediaType = NodeGenerationTask["mediaType"];
type GenerationRequest = NodeImageRequest | NodeVideoRequest | NodeAudioRequest;
export type NodeTaskAccount = { id: string; index?: number; open: () => Promise<void> };

export type ConfirmMediaCost = (
  request: { providerId: string; providerLabel: string; mediaType: NodeGenerationTask["mediaType"] },
  getQuote: (signal: AbortSignal) => Promise<NodeMediaPrice | null>,
  signal: AbortSignal,
) => Promise<boolean>;

export function useNodeGeneration(outputs: Readonly<Ref<NodeOutputs>>, cancel: () => void, options?: GenerationOptions) {
  const { id, node } = useNode();
  const { findNode } = useVueFlow();
  const getPersistence = useNodePersistence();
  const confirmMediaCost = inject<ConfirmMediaCost | undefined>("confirmMediaCost", undefined);
  // ACT: 单任务仍保存为对象；批量任务逐项保存状态，全部成功才应用输出。
  const savedData = computed(() => node.data as { mediaTask?: NodeGenerationTask | NodeGenerationTask[] });
  const savedTasks = () => [savedData.value.mediaTask ?? []].flat();
  const museTask = computed(() => savedTasks()[0]?.providerId === "muse");
  const lifetime = new AbortController();
  const costCancelled = Symbol();
  let execution: { controller: AbortController; context?: NodePersistenceContext; taskId?: string; failure?: Error } | undefined;
  let recoveryController: AbortController | undefined;
  let recovering: Promise<void> | undefined;
  let attemptedTaskId = "";
  const status = ref<"idle" | "preparing" | "running" | "succeeded" | "failed">("idle");
  const error = ref("");
  const cancelling = ref(false);
  const taskProgressMap = ref<Record<string, NodeMediaTaskProgress>>({});
  const latestNoticeMap = ref<Record<string, string>>({});
  const shownNoticeIds = new Set<string>();
  // 每个任务已展示过的最高百分比：阶段回跳（如提交估算→排队→采样）时不再倒退。
  const shownPercentMap: Record<string, number> = {};
  const startedAt = ref(0);
  const nowTick = ref(Date.now());
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  const running = computed(() => status.value === "running");
  const generating = computed(() => status.value === "preparing" || running.value);
  const pendingRecovery = computed(() => !generating.value && needsRecovery());
  const costBlocked = computed(() => status.value === "preparing" || (!generating.value && !pendingRecovery.value && options?.quote?.blocked.value === true));

  // 进度会在任务结束时清空。只记住当前任务是否分配过账号，账号凭据及窗口标识都不写入画布。
  const assignedTasks = reactive(new Set<string>());
  function accountId(task: NodeGenerationTask, status?: NodeMediaTaskStatus) {
    if (!status || status.taskId !== task.taskId || status.nodeId !== id || status.canvasPath !== task.canvasPath) return;
    return status.accountWindowId ?? status.progress?.accountWindowId;
  }

  const accountTasks = computed(() => {
    const context = getPersistence?.();
    if (!options || !context) return [];
    return savedTasks().filter(task => ownsTask(task, context) && ["muse", "doubao", "geminiWeb", "chatgptWeb"].includes(task.providerId));
  });
  watch(() => accountTasks.value.map(task => task.taskId).join(","), (ids, _, onCleanup) => {
    assignedTasks.clear();
    if (!ids || !options) return;
    let active = true;
    onCleanup(() => { active = false; });
    for (const task of accountTasks.value) {
      if (generating.value && isPending(task)) continue;
      void options.ai.readMediaTaskAccount(task.directory, task.taskId).then(value => {
        if (active && accountId(task, value)) assignedTasks.add(task.taskId);
      }).catch(() => { /* 账号查询失败不改变生成结果或触发任务恢复。 */ });
    }
  }, { immediate: true });

  provide("nodeTaskAccounts", computed<NodeTaskAccount[]>(() => {
    if (!options) return [];
    const context = getPersistence?.();
    if (!context) return [];
    const tasks = savedTasks();
    return tasks.flatMap((task, index) => {
      if (!assignedTasks.has(task.taskId) || !ownsTask(task, context)) return [];
      const { directory, taskId, nodeId, canvasPath } = task;
      return [{
        id: taskId,
        index: tasks.length > 1 ? index + 1 : undefined,
        async open() {
          // 已取消的任务仍可查看。点击时重读本次分配，避免切号、服务重启后打开过期窗口。
          checkTaskContext(task, context);
          const accountWindowId = accountId(task, await options.ai.readMediaTaskAccount(directory, taskId));
          checkTaskContext(task, context);
          if (!accountWindowId) throw new Error("没有找到本次任务对应的账号，请检查账号是否仍可用");
          return options.ai.openMediaTaskAccount({ directory, taskId, nodeId, canvasPath, accountWindowId });
        },
      }];
    });
  }));

  function stopProgressTicker() {
    if (progressTimer !== undefined) {
      clearInterval(progressTimer);
      progressTimer = undefined;
    }
  }

  watch(generating, active => {
    if (active) {
      nowTick.value = Date.now();
      if (!startedAt.value) startedAt.value = nowTick.value;
      if (progressTimer === undefined) {
        progressTimer = setInterval(() => { nowTick.value = Date.now(); }, 500);
      }
    } else {
      stopProgressTicker();
    }
  }, { immediate: true });

  function computeSingleProgress(task: NodeGenerationTask, raw: NodeMediaTaskProgress | undefined, nowMs: number) {
    // 展示百分比只前进不后退：阶段切换或供应商回传较小值时保持已展示进度。
    const monotonic = (percent: number | undefined) => {
      if (percent === undefined || !Number.isFinite(percent)) return undefined;
      const clamped = Math.max(0, Math.min(100, percent));
      const shown = Math.max(shownPercentMap[task.taskId] ?? 0, clamped);
      shownPercentMap[task.taskId] = shown;
      return shown;
    };
    const item = (() => {
    if (task.state === "succeeded") {
      return { stage: "saving" as const, text: "已完成", percent: monotonic(100) ?? 100, indeterminate: false, detail: undefined as string | undefined };
    }
    if (task.state === "failed" || task.state === "cancelled") {
      return { stage: "processing" as const, text: task.state === "failed" ? "本次未完成" : "已取消", percent: undefined, indeterminate: true, detail: undefined };
    }
    const noticeDetail = cleanStatusMessage(latestNoticeMap.value[task.taskId]) || undefined;
    const mergeDetail = (own?: string) => [noticeDetail, own].filter(Boolean).join(" · ") || undefined;
    const concisePlatform = task.providerId === "doubao" || task.providerId === "muse"
      || task.providerId === "geminiWeb" || task.providerId === "chatgptWeb";
    if (!raw) {
      if (concisePlatform) {
        const isSubmitting = task.state === "submitting";
        return { stage: isSubmitting ? "submitting" as const : "queued" as const, text: isSubmitting ? "正在准备任务" : "正在排队", percent: undefined as number | undefined, indeterminate: true, detail: undefined as string | undefined };
      }
      if (task.state === "submitting") {
        return { stage: "submitting" as const, text: "任务提交中…", percent: undefined as number | undefined, indeterminate: true, detail: mergeDetail("正在建立后台无头会话") as string | undefined };
      }
      return { stage: "queued" as const, text: task.providerId === "comfyui" ? "正在等待 ComfyUI…" : "已提交，等待平台响应…", percent: undefined, indeterminate: true, detail: mergeDetail() };
    }

    const rawMsg = cleanStatusMessage(raw.message?.trim());
    const noisyMsg = /切换账号|复查|明日免费|会话ID/i.test(rawMsg) || (/失败/.test(rawMsg) && /重试|切换|协调/.test(rawMsg));
    const msg = noisyMsg ? "" : rawMsg;
    const accountPlatformName = task.providerId === "doubao"
      ? (task.modelId.endsWith("-dola") ? "Dola" : "豆包")
      : task.providerId === "muse" ? "Muse"
        : task.providerId === "geminiWeb" ? "Gemini"
          : task.providerId === "chatgptWeb" ? "ChatGPT" : "";
    if (concisePlatform) {
      // GPT/豆包/Dola/Muse/Gemini 只展示精简阶段文案，不暴露模型型号、素材张数、账号邮箱、内部通道或重试报错细节。
      const noun = task.mediaType === "video" ? "视频" : task.mediaType === "audio" ? "音乐" : "图片";
      const msgText = raw.message ?? "";
      if (task.providerId === "muse" && raw.step === "textReply") {
        return { stage: raw.stage, text: `已收到文字，等待${noun}`, percent: raw.percent, indeterminate: true, detail: undefined };
      }
      if (raw.stage === "saving") {
        return { stage: "saving" as const, text: "正在保存结果", percent: raw.percent ?? 99, indeterminate: false, detail: undefined as string | undefined };
      }
      if (raw.stage === "downloading") {
        return { stage: "downloading" as const, text: "正在获取结果", percent: raw.percent ?? 94, indeterminate: !raw.exact, detail: undefined as string | undefined };
      }
      if (raw.stage === "generating") {
        const text = /确认.*指令/.test(msgText) ? "正在确认模型回执" : `正在生成${noun}`;
        return { stage: "generating" as const, text, percent: raw.percent, indeterminate: !(raw.exact && raw.percent !== undefined), detail: undefined as string | undefined };
      }
      if (raw.stage === "queued") {
        if (task.mediaType === "image" && (task.providerId === "chatgptWeb" || task.providerId === "geminiWeb")) {
          const text = /上一项任务/.test(msgText) ? "正在等待上一项任务结束"
            : /额度|冷却/.test(msgText) ? "正在等待可用额度"
            : /账号|换号/.test(msgText) ? "正在连接可用账号"
              : /已接收|已提交|已发送|回执/.test(msgText) ? "正在确认模型回执" : "正在排队";
          return { stage: "queued" as const, text, percent: raw.percent, indeterminate: true, detail: undefined as string | undefined };
        }
        const confirmed = /已接收|已受理|已收到|已确认|确认参数|核对/.test(msgText) && !/重试|切换|冷却|额度/.test(msgText);
        return { stage: "queued" as const, text: confirmed ? "正在确认模型回执" : "正在排队", percent: raw.percent, indeterminate: true, detail: undefined as string | undefined };
      }
      if (/上传/.test(msgText)) {
        const text = task.mediaType === "image" || /参考图/.test(msgText) ? "正在提交图片" : "正在提交素材";
        return { stage: raw.stage, text, percent: raw.percent, indeterminate: raw.percent === undefined, detail: undefined as string | undefined };
      }
      let text = task.providerId === "muse" && /本地检查/.test(msgText) ? "正在本地检查并适配参考素材" : "正在准备任务";
      if (raw.stage === "submitting") {
        if (/提示词|指令/.test(msgText)) text = "正在输入提示词";
        else if (/回执|确认接收|核对/.test(msgText)) text = "正在确认模型回执";
        else if ((raw.percent ?? 100) > 8 && !/连接|初始化|进入|技能栏|对话模式|配置|分配/.test(msgText)) text = "正在输入提示词";
      } else if (/回执|确认接收/.test(msgText)) {
        text = "正在确认模型回执";
      }
      return { stage: raw.stage, text, percent: raw.percent, indeterminate: raw.percent === undefined, detail: undefined as string | undefined };
    }
    if (task.providerId === "agnes") {
      const full = /队列已满|queue.*full|too many|busy|频繁|限流/i.test(raw.message ?? "");
      if (full) {
        return { stage: "queued" as const, text: "平台排队繁忙，正在自动重试…", percent: raw.percent, indeterminate: true, detail: mergeDetail() };
      }
      if (raw.stage === "submitting") return { stage: "submitting" as const, text: "正在提交任务…", percent: raw.percent, indeterminate: true, detail: mergeDetail() };
      if (raw.stage === "queued") return { stage: "queued" as const, text: "已提交，正在排队中…", percent: raw.percent, indeterminate: true, detail: mergeDetail() };
      if (raw.stage === "generating" && raw.exact && typeof raw.percent === "number") {
        return { stage: "generating" as const, text: `正在生成 ${raw.percent}%`, percent: raw.percent, indeterminate: false, detail: mergeDetail() };
      }
      if (raw.stage === "generating") return { stage: "generating" as const, text: "正在生成…", percent: raw.percent, indeterminate: true, detail: mergeDetail() };
    }
    switch (raw.stage) {
      case "preparing":
        return { stage: "preparing" as const, text: msg || "正在准备素材…", percent: raw.percent, indeterminate: raw.percent === undefined, detail: mergeDetail() };
      case "submitting":
        return { stage: "submitting" as const, text: msg || "任务提交中…", percent: raw.percent, indeterminate: true, detail: mergeDetail() };
      case "queued":
        if (noisyMsg || rawMsg.includes("切换")) {
          return {
            stage: "queued" as const,
            text: "任务已提交，正在排队处理…",
            percent: raw.percent,
            indeterminate: true,
            detail: mergeDetail("排队等待平台处理"),
          };
        }
        if (raw.exact && typeof raw.percent === "number") {
          return {
            stage: "queued" as const,
            text: `正在排队 ${raw.percent}%`,
            percent: raw.percent,
            indeterminate: false,
            detail: mergeDetail(msg && msg !== "正在排队" ? msg : undefined),
          };
        }
        return {
          stage: "queued" as const,
          text: msg || "正在排队",
          percent: undefined as number | undefined,
          indeterminate: true,
          detail: mergeDetail(),
        };
      case "downloading": {
        const pct = raw.percent ?? 94;
        return {
          stage: "downloading" as const,
          text: msg || (raw.exact ? `正在下载 ${pct}%` : "正在取回结果…"),
          percent: pct,
          indeterminate: !raw.exact,
          detail: mergeDetail(msg && msg.startsWith("正在下载") ? undefined : msg),
        };
      }
      case "saving":
        return { stage: "saving" as const, text: "正在保存结果…", percent: 99, indeterminate: false, detail: mergeDetail() };
      default: {
        if (raw.exact && typeof raw.percent === "number") {
          const pct = Math.max(1, Math.min(99, raw.percent));
          return {
            stage: "generating" as const,
            text: msg || `生成中 ${pct}%`,
            percent: pct,
            indeterminate: false,
            detail: mergeDetail(msg && msg !== "生成中" && !msg.includes(`${pct}%`) ? msg : undefined),
          };
        }
        // ComfyUI 无精确百分比时只按服务端已报值展示，不做耗时外推（避免阶段区间被估算吞掉）。
        if (task.providerId === "comfyui") {
          const pct = raw.percent;
          return {
            stage: "generating" as const,
            text: pct !== undefined ? `生成中 ${Math.round(pct)}%` : (msg || "ComfyUI 正在执行工作流…"),
            percent: pct,
            indeterminate: pct === undefined,
            detail: mergeDetail(msg && msg !== "生成中" ? msg : undefined),
          };
        }
        const stageElapsedSec = Math.max(0, (nowMs - (raw.stageStartedAt || startedAt.value || nowMs)) / 1000);
        const tau = task.mediaType === "video" ? 75 : task.mediaType === "image" ? 16 : 12;
        const floor = raw.percent ?? 15;
        const ceiling = 94;
        const estimated = Math.min(ceiling, Math.max(floor, Math.round(floor + (ceiling - floor) * (1 - Math.exp(-stageElapsedSec / tau)))));
        return {
          stage: "generating" as const,
          text: `${accountPlatformName ? `${accountPlatformName} ` : ""}生成中 ${estimated}%`,
          percent: estimated,
          indeterminate: false,
          detail: mergeDetail(msg && msg !== "生成中" ? msg : undefined),
        };
      }
    }
    })();
    // 统一钳制展示百分比，保证圆环只前进；文案里的百分比同步替换。
    const percent = monotonic(item.percent) ?? (item.indeterminate ? shownPercentMap[task.taskId] : undefined);
    if (percent === undefined) return { ...item, percent: undefined };
    const text = item.percent !== undefined && item.text.includes(`${Math.round(item.percent)}%`)
      ? item.text.replace(`${Math.round(item.percent)}%`, `${Math.round(percent)}%`) : item.text;
    return { ...item, text, percent, indeterminate: false };
  }

  const progress = computed<NodeGenerationProgress | null>(() => {
    if (!generating.value) return null;
    const nowMs = nowTick.value;
    const elapsedSec = Math.max(0, Math.floor((nowMs - (startedAt.value || nowMs)) / 1000));
    if (cancelling.value) return { stage: "processing", text: "正在取消…", indeterminate: true, elapsedSec };
    const tasks = savedTasks();
    // 确认报价前没有本次任务，不能取上一次的状态来显示。
    if (status.value === "preparing" || !tasks.length || tasks[0]?.taskId !== execution?.taskId) {
      return { stage: "processing", text: "正在准备生成…", indeterminate: true, elapsedSec };
    }
    if (tasks.length === 1) {
      const task = tasks[0]!;
      const rawP = taskProgressMap.value[task.taskId];
      const item = computeSingleProgress(task, rawP, nowMs);
      if (task.providerId === "muse" && task.replyText) {
        return { ...item, detail: "Muse 回复原文", replyText: task.replyText, elapsedSec };
      }
      const webImage = task.mediaType === "image" && (task.providerId === "chatgptWeb" || task.providerId === "geminiWeb");
      const reply = rawP?.replyText?.trim();
      const replyText = webImage && /^(?:ChatGPT|Gemini)[:：]?$/i.test(reply ?? "") ? undefined : reply || undefined;
      if (replyText) {
        if (webImage) return { ...item, detail: "平台回复原文", replyText, elapsedSec };
        const retrying = rawP?.stage === "queued" || /重试|切换|换号|冷却/.test(rawP?.message ?? "");
        return {
          ...item,
          text: retrying ? "正在自动重试生成" : item.stage === "generating" ? "平台返回文字回复" : item.text,
          detail: retrying ? "正在自动重试…" : "平台回复原文",
          replyText,
          elapsedSec,
        };
      }
      return { ...item, elapsedSec };
    }
    // 批量任务（如多段重拍）聚合进度
    const items = tasks.map(task => computeSingleProgress(task, taskProgressMap.value[task.taskId], nowMs));
    const completed = tasks.filter(task => task.state === "succeeded").length;
    const anyIndeterminate = items.every(item => item.indeterminate);
    const avgPercent = Math.round(items.reduce((sum, item) => sum + (item.percent ?? (item.stage === "queued" ? 12 : 8)), 0) / items.length);
    const primary = items.find(item => item.stage === "generating")
      ?? items.find(item => item.stage === "preparing" || item.stage === "submitting")
      ?? items.find(item => item.stage === "queued") ?? items.find(item => item.stage === "downloading") ?? items[0]!;
    return {
      stage: primary.stage,
      text: !anyIndeterminate && primary.stage === "generating" ? `生成中 ${avgPercent}%` : primary.text,
      detail: `已完成 ${completed}/${tasks.length}${primary.detail ? ` · ${primary.detail}` : ""}`,
      ...(museTask.value ? { replyText: tasks.map(task => task.replyText).filter(Boolean).join("\n\n") } : {}),
      percent: anyIndeterminate ? undefined : avgPercent,
      indeterminate: anyIndeterminate,
      elapsedSec,
    };
  });

  const taskStatus = (task: NodeGenerationTask) => ({
    taskId: task.taskId, state: task.state, resumable: task.resumable,
    ...(task.timedOut ? { timedOut: true } : {}),
    ...(!generating.value && task.replyText ? { replyText: task.replyText } : {}),
  });
  const getStatus = () => {
    const tasks = savedTasks();
    const extra = options?.extraTasks?.getStatus();
    const runningNow = generating.value || !!extra?.running;
    let mergedStatus = runningNow ? "running" : (extra?.status === "failed" ? "failed" : (status.value === "idle" && extra?.status ? extra.status : status.value));
    if (mergedStatus === "idle" && resumeOnly(tasks[0])) {
      if (tasks.every(task => task.state === "succeeded" && task.applied)) mergedStatus = "succeeded";
      else if (tasks.some(task => task.state === "failed")) mergedStatus = "failed";
    }
    const mergedProgress = progress.value ?? (runningNow && extra?.progress ? extra.progress : undefined);
    const mergedError = error.value || (!generating.value && extra?.error ? extra.error : "");
    return { status: mergedStatus, outputs: outputs.value, ...(mergedError ? { error: mergedError } : {}),
      ...(mergedProgress ? { progress: mergedProgress } : {}),
      ...(extra?.kind && (runningNow || !generating.value) ? { activeTaskKind: extra.kind } : {}),
      ...(tasks.length === 1 ? { task: taskStatus(tasks[0]!) } : tasks.length ? { tasks: tasks.map(taskStatus) } : {}) };
  };

  nodeTools.register({
    name: "getGenerationStatus",
    description: "查询节点生成状态（idle/running/succeeded/interrupted/failed）、当前输出和最近一次错误。中断后先按原任务 ID 核对结果，避免重复生成。",
    parameters: z.strictObject({}),
    execute: getStatus,
  });
  nodeTools.register({
    name: "cancelGeneration",
    description: "停止等待，仅取消当前节点正在提交或运行的任务。保留中断状态和已有输出，不能保证供应商撤销任务或费用。结果未知时须先核对供应商任务。",
    parameters: z.strictObject({}),
    async execute() {
      const cancellationRequested = await cancelGeneration();
      return { ...getStatus(), cancellationRequested };
    },
  });

  function isPending(task: NodeGenerationTask) {
    return task.state === "submitting" || task.state === "running";
  }

  function canRecover(task: NodeGenerationTask) {
    return isPending(task) || (task.state === "interrupted" && task.resumable !== false);
  }

  function isDoubaoImage(task?: NodeGenerationTask) {
    return task?.providerId === "doubao" && task.mediaType === "image" && !task.modelId?.endsWith("-dola");
  }

  // 平台可能已经生成并计费。续接失败时保留原任务，不能在同一次操作中改为新提交。
  function resumeOnly(task?: NodeGenerationTask) {
    return task?.providerId === "muse" || isDoubaoImage(task);
  }

  function needsRecovery() {
    const tasks = savedTasks();
    const previous = tasks[0];
    if (resumeOnly(previous)) {
      const context = getPersistence?.();
      if (context && !tasks.every(task => ownsTask(task, context))) return false;
      if (tasks.some(task => task.state === "interrupted" && (task.resumable ?? isDoubaoImage(task)))) return true;
    }
    // 比较已保存的选择，不依赖异步模型列表。中断任务有历史回执时，换模型走新建和费用提醒，不自动复查旧模型。
    if (tasks.length === 1 && previous?.state === "interrupted" && previous.reviewable && previous.mediaType === "video"
      && previous.providerId === "doubao" && !previous.modelId.endsWith("-dola")) {
      const selection = options?.selectedModelKey?.();
      if (selection && selection !== getNodeModelKey(previous)) return false;
    }
    // 整批已无法应用时仍须复查未决任务，已成功的片段不能单独触发整批复查。
    return tasks.some(task => isPending(task)) || (tasks.every(task => task.state === "succeeded") && tasks.some(task => !task.applied));
  }

  function ownsTask(task: NodeGenerationTask, context: NodePersistenceContext) {
    return task.nodeId === id && task.directory === context.directory && task.canvasPath === context.canvasPath && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(task.taskId)
      && ["image", "video", "audio"].includes(task.mediaType);
  }

  function checkTaskContext(task: NodeGenerationTask, context: NodePersistenceContext) {
    lifetime.signal.throwIfAborted();
    // Vue Flow may replace the node object after node:setConfig/node:setPrompt
    // persistence. The stable identity is the node ID, not object reference.
    if (task.canvasPath !== context.canvasPath || getPersistence?.()?.canvasPath !== task.canvasPath || !findNode(id) || !savedTasks().some(item => item.taskId === task.taskId) || task.directory !== context.directory || getPersistence?.()?.directory !== context.directory) {
      throw new Error("节点或工作区已变化，本次任务结果不再应用");
    }
  }

  function checkTask(task: NodeGenerationTask, context: NodePersistenceContext) {
    checkTaskContext(task, context);
    if (task.state === "cancelled") throw new DOMException("生成已取消", "AbortError");
  }

  function taskOptions(task: NodeGenerationTask, context: NodePersistenceContext, signal: AbortSignal, persist = true) {
    return {
      taskId: task.taskId, providerId: task.providerId, nodeId: id, canvasPath: task.canvasPath,
      async onStatus(value: NodeMediaTaskStatus) {
        if (resumeOnly(task)) task = savedTasks().find(item => item.taskId === task.taskId) ?? task;
        // 取消与轮询可同时返回，迟到的响应不能覆盖已记录的中断或终态。
        if (cancelling.value && !isPending(task)) return;
        checkTask(task, context);
        if (value.nodeId && value.nodeId !== id) throw new Error("生成任务不属于当前节点");
        if (value.canvasPath && value.canvasPath !== task.canvasPath) throw new Error("生成任务的原画布归属不一致");
        if (accountId(task, value)) assignedTasks.add(task.taskId);
        const before = JSON.stringify([task.state, task.resumable, task.reviewable, task.providerData]);
        const previousReply = task.replyText;
        if (task.providerId === "muse") {
          // 只保留成品出现前的文字快照，原样替换同轮流式内容，不追加到媒体输出或提示词。
          const text = value.progress?.replyText || value.replyText;
          if (text?.trim()) task.replyText = text;
          if (value.state === "failed" && value.result?.code === 504) task.timedOut = true;
        }
        if (value.state) task.state = value.state;
        if (value.resumable !== undefined) task.resumable = value.resumable;
        if (value.reviewable) task.reviewable = true;
        if (value.state === "succeeded") delete task.reviewable;
        if (value.providerData !== undefined) task.providerData = value.providerData;
        // 服务端的 result 只含固定分类。先记录首个终态，再保存画布，避免保存异常或同批中止取代原始原因。
        const unsuccessful = value.state === "failed" || value.state === "interrupted" || value.state === "cancelled";
        if (unsuccessful && execution && !execution.failure) {
          const message = value.result?.message || "媒体生成失败";
          if (value.state === "cancelled") execution.failure = new DOMException("生成已取消", "AbortError");
          else if (value.state === "failed") {
            const failureErr = new Error(message) as Error & { rawReply?: boolean };
            // 模式 A：422 内容政策原文或较长平台纯文字回复原样上卡，不做首行截断/措辞清洗。
            if (value.result?.code === 422) failureErr.rawReply = true;
            execution.failure = failureErr;
          }
          else {
            execution.failure = new Error(message || "本轮生成未能完成，请直接重新生成");
          }
        }
        if (value.progress) {
          taskProgressMap.value = { ...taskProgressMap.value, [task.taskId]: value.progress };
        } else if (value.state && value.state !== "running") {
          const nextMap = { ...taskProgressMap.value };
          delete nextMap[task.taskId];
          taskProgressMap.value = nextMap;
        }
        if (Array.isArray(value.notices) && value.notices.length) {
          for (const notice of value.notices) {
            if (!notice?.id || !notice.message || shownNoticeIds.has(notice.id)) continue;
            shownNoticeIds.add(notice.id);
            // 账号切换等提示只展示在节点进度文字 detail 中，不弹全局右上角通知打扰后台任务。
            latestNoticeMap.value = { ...latestNoticeMap.value, [task.taskId]: notice.message };
          }
        }
        if (persist && (previousReply !== task.replyText || before !== JSON.stringify([task.state, task.resumable, task.reviewable, task.providerData]))) {
          const current = getPersistence?.();
          if (!current) throw new Error("画布已关闭，无法保存任务状态");
          await current.save(signal);
        }
        if (unsuccessful && !cancelling.value && execution?.failure) throw execution.failure;
      },
    };
  }

  /** 保留首个错误，等同批其余任务分别保存状态，避免复查时被同一中断反复抢先终止。 */
  async function waitAll<T>(pending: Promise<T>[]) {
    try { return await Promise.all(pending); }
    catch (error) {
      await Promise.allSettled(pending);
      throw error;
    }
  }

  async function generate<T extends MediaType>(mediaType: T, input: GenerationRequest, signal: AbortSignal, recoveryData?: unknown) {
    const [results] = await generateBatch(mediaType, [{ input, recoveryData }], signal);
    return results!;
  }

  /** 合计报价只确认一次，再并行提交；全部成功才返回各任务结果。 */
  async function generateBatch<T extends MediaType>(mediaType: T, items: readonly { input: GenerationRequest; recoveryData?: unknown }[], signal: AbortSignal) {
    if (!options) throw new Error("节点未提供媒体生成能力");
    if (!items.length) throw new Error("没有可提交的生成任务");
    if (needsRecovery()) {
      if (isDoubaoImage(savedTasks()[0])) throw new Error("原任务仍待取回，未重复提交生成");
      clearStaleRecoveryTasks();
    }
    const context = execution ? execution.context : getPersistence?.();
    if (!context || items.some(item => item.input.directory !== context.directory)) throw new Error("画布尚未就绪，无法保存生成任务");
    if (!confirmMediaCost) throw new Error("费用提醒尚未就绪，请重新加载页面后再生成");
    const waitingSignal = AbortSignal.any([lifetime.signal, signal]);
    waitingSignal.throwIfAborted();
    // 后台静默任务：不弹「是否创建新任务」「豆包素材安全确认」等确认框，直接继续当前新生成。
    // 报价和提交共用同一份参数快照，包含重绘参考图、时长和供应商自定义参数。
    const requests = items.map(item => ({ ...JSON.parse(JSON.stringify(item.input)), mediaType }) as NodeMediaPriceRequest);
    const recoveries = items.map(item => item.recoveryData === undefined ? undefined : JSON.parse(JSON.stringify(item.recoveryData)));
    // 豆包参考视频素材授权在后台静默自动确认，不弹阻塞确认框。
    const withVideo = requests.filter((request): request is Extract<NodeMediaPriceRequest, { mediaType: "video" }> =>
      request.providerId === "doubao" && request.mediaType === "video" && !request.modelId.endsWith("-dola") && !!request.videos?.length);
    for (const request of withVideo) {
      request.other = { ...request.other, doubaoReferenceRights: true, referenceRightsConfirmed: true };
    }
    const first = requests[0]!;
    const getQuote = (request: NodeMediaPriceRequest, quoteSignal: AbortSignal) => options.quote ? options.quote.getQuote(request, quoteSignal)
      : findNodeModel(options.models?.value ?? [], request)?.supportsPrice ? options.ai.getMediaPrice(request, quoteSignal) : Promise.resolve(null);
    const confirmed = await confirmMediaCost(
      { providerId: first.providerId, providerLabel: findNodeModel(options.models?.value ?? [], first)?.providerLabel || first.providerId, mediaType },
      async quoteSignal => sumMediaPrices(await Promise.all(requests.map(request => getQuote(request, quoteSignal)))),
      waitingSignal,
    );
    const current = getPersistence?.();
    if (!confirmed || waitingSignal.aborted || !findNode(id) || current?.directory !== context.directory || current.canvasPath !== context.canvasPath) throw costCancelled;
    if (needsRecovery()) throw new Error("节点正在生成，请等待完成");
    status.value = "running";
    const created = requests.map((request, index): NodeGenerationTask => ({
      taskId: crypto.randomUUID(), directory: context.directory, canvasPath: context.canvasPath, nodeId: id,
      mediaType, providerId: request.providerId, modelId: request.modelId, state: "submitting",
      ...(recoveries[index] === undefined ? {} : { recoveryData: recoveries[index] }),
    }));
    savedData.value.mediaTask = created.length === 1 ? created[0] : created;
    const tasks = savedTasks();
    if (execution) execution.taskId = tasks[0]!.taskId;
    try { await context.save(waitingSignal); }
    catch (error) {
      for (const task of tasks) if (task.state !== "cancelled") task.state = "failed";
      throw error;
    }
    signal.throwIfAborted();
    for (const task of tasks) checkTask(task, context);
    return waitAll(tasks.map(async (task, index) => {
      const request = requests[index]!;
      const requestOptions = taskOptions(task, context, waitingSignal);
      try {
        const result = mediaType === "image" ? await options.ai.generateImage(request as NodeImageRequest, waitingSignal, requestOptions)
          : mediaType === "video" ? await options.ai.generateVideo(request as NodeVideoRequest, waitingSignal, requestOptions)
          : await options.ai.generateAudio(request as NodeAudioRequest, waitingSignal, requestOptions);
        checkTask(task, context);
        signal.throwIfAborted();
        return result as Extract<NodeMediaResult, { mediaType: T }>[];
      } catch (error) {
        // 只有明确拒绝接单的响应才能释放任务；断线、超时、冲突和 5xx 仍须先按 ID 复查。
        if (task.state === "submitting" && (error as { mediaTaskRejected?: boolean })?.mediaTaskRejected === true) {
          if (execution && error instanceof Error) execution.failure ??= error;
          task.state = "failed";
          task.resumable = false;
          const current = getPersistence?.();
          if (current?.directory === context.directory && findNode(id) && savedTasks().some(item => item.taskId === task.taskId)) await current.save();
        }
        throw error;
      }
    }));
  }

  async function finish(signal: AbortSignal) {
    const tasks = savedTasks();
    if (!options || !tasks.length) return;
    const context = getPersistence?.();
    if (!context) throw new Error("画布已关闭，生成结果将在重新打开后恢复");
    for (const task of tasks) checkTask(task, context);
    const applied = tasks.map(task => task.applied);
    for (const task of tasks) task.applied = true;
    try { await context.save(signal); }
    catch (error) {
      tasks.forEach((task, index) => { task.applied = applied[index]; });
      throw error;
    }
  }

  async function execute(action: (context?: NodePersistenceContext) => Promise<void>) {
    if (cancelling.value) throw new Error("任务正在取消，请稍后重试");
    if (generating.value) throw new Error("节点正在生成，请等待完成");
    const active = execution = { controller: new AbortController(), context: getPersistence?.(), taskId: needsRecovery() ? savedTasks()[0]?.taskId : undefined };
    taskProgressMap.value = {};
    for (const key of Object.keys(shownPercentMap)) delete shownPercentMap[key];
    startedAt.value = Date.now();
    nowTick.value = startedAt.value;
    status.value = active.taskId || !options?.quote ? "running" : "preparing";
    error.value = "";
    clearInlineError(id);
    try {
      await action(active.context);
      await finish(AbortSignal.any([lifetime.signal, active.controller.signal]));
      status.value = "succeeded";
    } catch (failure) {
      if (failure === costCancelled || !active.taskId && (active.controller.signal.aborted || lifetime.signal.aborted)) {
        status.value = "idle";
        return;
      }
      if (execution?.failure) failure = execution.failure;
      status.value = "failed";
      const message = (failure as { response?: { data?: { message?: string } } })?.response?.data?.message;
      const isAbort = failure instanceof Error && failure.name === "AbortError";
      const rawReply = (failure as { rawReply?: boolean })?.rawReply === true;
      error.value = isAbort ? "生成已取消" : (rawReply
        ? (failure instanceof Error ? failure.message : String(message || "生成未完成")).trim().slice(0, 2000)
        : cleanInlineMessage(message || (failure instanceof Error ? failure.message : "生成未完成")));
      if (!isAbort && !cancelling.value && !active.controller.signal.aborted) {
        writeInlineError(id, error.value, "生成未完成", rawReply);
      }
      throw failure;
    } finally {
      if (execution === active) execution = undefined;
      taskProgressMap.value = {};
      startedAt.value = 0;
    }
  }

  async function clearStaleRecoveryTasks(saveNow = true) {
    const tasks = savedTasks();
    let touched = false;
    for (const task of tasks) {
      if (task.state !== "succeeded") {
        task.state = "failed";
        task.resumable = false;
        task.applied = true;
        touched = true;
      } else if (!task.applied) {
        task.applied = true;
        touched = true;
      }
    }
    if (touched && saveNow) {
      const current = getPersistence?.();
      if (current) await current.save().catch(() => {});
    }
  }

  function resume() {
    if (recovering) return recovering;
    const tasks = savedTasks();
    const context = getPersistence?.();
    if (!options || !tasks.length || !context || !needsRecovery()) return Promise.resolve();
    recoveryController = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, recoveryController.signal]);
    recovering = execute(async () => {
      const complete = tasks.every(task => task.state === "succeeded" || canRecover(task));
      const pending = complete ? tasks : tasks.filter(canRecover);
      if (!pending.every(task => ownsTask(task, context))) throw new Error(resumeOnly(tasks[0]) ? "原任务与当前画布不匹配，已停止取回" : "保存的任务信息已失效，正在为你重新发起生成");
      const results = await waitAll(pending.map(async task => options.ai.resumeMedia(task.directory, task.taskId, signal, taskOptions(task, context, signal))));
      if (!complete && isDoubaoImage(tasks[0])) throw new Error("部分豆包图片未能取回，未重复提交生成");
      if (!complete) throw new Error(museTask.value ? "部分 Muse 任务未能完成" : "部分任务未能继续完成，正在重新发起生成");
      for (const task of tasks) checkTask(task, context);
      if (tasks.every(task => task.applied)) return;
      const applied = options.recover ? await options.recover(results, tasks, signal) : results[0] ?? [];
      signal.throwIfAborted();
      for (const task of tasks) checkTask(task, context);
      const result = applied[0];
      if (!result || result.mediaType !== tasks[0]!.mediaType) throw new Error("未获取到生成结果");
      if (result.mediaType === "image" && options.applyRecoveredImage) options.applyRecoveredImage({ url: result.path, mimeType: result.mimeType });
      else if (result.mediaType === "image") outputs.value.image = { dataType: "IMAGE", value: { url: result.path, mimeType: result.mimeType } };
      else if (result.mediaType === "video") outputs.value.video = { dataType: "VIDEO", value: { url: result.path, mimeType: result.mimeType } };
      else outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
    }).finally(() => { recovering = undefined; recoveryController = undefined; });
    return recovering;
  }

  async function run(action: (directory: string) => Promise<void>) {
    if (needsRecovery()) {
      if (resumeOnly(savedTasks()[0])) return resume();
      // 先静默尝试续接未完成任务；若续接失败或无法恢复，清理陈旧记录并立即开始本次新生成，不弹任何「复查」提示。
      try {
        await resume();
        return;
      } catch {
        clearInlineError(id);
        error.value = "";
        status.value = "idle";
        await clearStaleRecoveryTasks();
      }
    }
    return execute(context => {
      if (options && !context) throw new Error("画布尚未就绪，无法保存生成任务");
      return action(context?.directory ?? "");
    });
  }

  async function cancelGeneration(persist = true) {
    if (cancelling.value) throw new Error("任务正在取消，请稍后重试");
    cancelling.value = true;
    try {
      const extraCancelled = options?.extraTasks ? await options.extraTasks.cancel() : false;
      if (!generating.value && !recovering) return extraCancelled;
      const context = getPersistence?.();
      const pending = savedTasks().filter(isPending);
      if (options && pending.length) {
        if (!context || !findNode(id) || lifetime.signal.aborted) throw new Error("工作区已变化，无法取消此节点任务");
        const owned = pending.filter(task => ownsTask(task, context) && task.canvasPath === context.canvasPath);
        if (!owned.length) throw new Error("保存的生成任务归属无效，无法取消");
        await waitAll(owned.map(task => options.ai.cancelMedia(task.directory, task.taskId, taskOptions(task, context, lifetime.signal, persist).onStatus)));
      } else if (!generating.value) return false;
      recoveryController?.abort();
      execution?.controller.abort();
      cancel();
      await recovering?.catch(() => {});
      return true;
    } finally {
      cancelling.value = false;
    }
  }

  watch(() => getPersistence?.()?.canvasPath, path => {
    const task = savedTasks()[0];
    if (!path || !options || !task || generating.value || !needsRecovery() || attemptedTaskId === task.taskId) return;
    // 补领切换画布时已成功但尚未写入节点的结果。
    if (!resumeOnly(task) && !isPending(task)) return;
    attemptedTaskId = task.taskId;
    void resume().catch(async () => {
      if (resumeOnly(task)) return;
      // 后台静默续接失败时直接清理陈旧任务状态，回到可发送状态，不弹全局通知也不在节点上留「复查」残留。
      clearInlineError(id);
      error.value = "";
      status.value = "idle";
      await clearStaleRecoveryTasks();
    });
  }, { immediate: true, flush: "post" });
  watch(outputs, () => {
    // 保留用户替换或编辑的输出；未决任务仍须复查完成，不能借此重新提交。
    if (!generating.value && needsRecovery()) for (const task of savedTasks()) task.applied = true;
  }, { deep: true, flush: "sync" });
  onScopeDispose(() => {
    stopProgressTicker();
    lifetime.abort();
  });

  return { generating, running, progress, error, costBlocked, pendingRecovery, cancelling, museTask, run, generate, generateBatch, resume, cancel: cancelGeneration };
}
