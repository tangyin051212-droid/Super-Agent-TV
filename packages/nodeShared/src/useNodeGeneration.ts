import { computed, inject, onScopeDispose, ref, watch, type Ref } from "vue";
import { ElNotification } from "element-plus";
import { useNode, useVueFlow } from "@vue-flow/core";
import { nodeTools, z } from "@toonflow/nodes-scaffold/nodeTools";
import { useNodePersistence, type NodePersistenceContext } from "@toonflow/nodes-scaffold/nodeDocument";
import { findNodeModel, type NodeAudioRequest, type NodeGenerationProgress, type NodeImageRequest, type NodeMediaModel, type NodeMediaPrice, type NodeMediaPriceRequest, type NodeMediaResult, type NodeMediaTaskProgress, type NodeMediaTaskStatus, type NodeVideoRequest, type useNodeAi } from "@toonflow/nodes-scaffold/nodeAi";
import type { NodeOutputs } from "@toonflow/nodes-scaffold/values";
import { showNodeError } from "./showNodeError";
import { sumMediaPrices, type useMediaPrice } from "./useMediaPrice";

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
  providerData?: unknown;
  recoveryData?: unknown;
  applied?: boolean;
};

type GenerationOptions = {
  ai: ReturnType<typeof useNodeAi>;
  models?: Readonly<Ref<readonly NodeMediaModel[]>>;
  quote?: ReturnType<typeof useMediaPrice>;
  /** 恢复时按任务顺序传入各任务结果，返回最终应用到输出的结果。 */
  recover?: (results: NodeMediaResult[][], tasks: NodeGenerationTask[], signal: AbortSignal) => Promise<NodeMediaResult[]>;
};
type MediaType = NodeGenerationTask["mediaType"];
type GenerationRequest = NodeImageRequest | NodeVideoRequest | NodeAudioRequest;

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
  // ACT: 单任务仍保存为对象；批量任务（如多段重拍）保存为数组，整批一起成功、失败或取消。
  const savedData = computed(() => node.data as { mediaTask?: NodeGenerationTask | NodeGenerationTask[] });
  const savedTasks = () => [savedData.value.mediaTask ?? []].flat();
  const lifetime = new AbortController();
  const costCancelled = Symbol();
  let execution: { controller: AbortController; context?: NodePersistenceContext; taskId?: string } | undefined;
  let recoveryController: AbortController | undefined;
  let recovering: Promise<void> | undefined;
  let attemptedTaskId = "";
  const status = ref<"idle" | "preparing" | "running" | "succeeded" | "failed">("idle");
  const error = ref("");
  const cancelling = ref(false);
  const taskProgressMap = ref<Record<string, NodeMediaTaskProgress>>({});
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
    if (!raw) {
      if (task.state === "submitting") {
        return { stage: "submitting" as const, text: "正在提交…", percent: undefined as number | undefined, indeterminate: true, detail: undefined as string | undefined };
      }
      // ComfyUI 由服务端按工作流环节上报真实百分比：未收到首次上报前只转圈，不做耗时估算，
      // 避免上传/排队时间被算进生成进度、提交后立刻虚高。
      if (task.providerId === "comfyui") {
        return { stage: "queued" as const, text: "正在等待 ComfyUI…", percent: undefined as number | undefined, indeterminate: true, detail: undefined as string | undefined };
      }
      // 其他供应商刚提交或恢复但尚未收到首次阶段上报时，先展示平滑生成估算
      const elapsedSec = Math.max(0, (nowMs - (startedAt.value || nowMs)) / 1000);
      const tau = task.mediaType === "video" ? 75 : task.mediaType === "image" ? 16 : 12;
      const estimated = monotonic(Math.min(92, Math.max(10, Math.round(10 + 82 * (1 - Math.exp(-elapsedSec / tau))))));
      return { stage: "generating" as const, text: `生成中 ${estimated}%`, percent: estimated, indeterminate: false, detail: undefined as string | undefined };
    }

    const msg = raw.message?.trim();
    // 不同供应商的同名阶段有明确语义，避免一律显示“生成中”而丢失上传、排队、取回等状态。
    if (task.providerId === "muse") {
      if (raw.stage === "preparing" || /上传|参考素材|附件/.test(msg ?? "")) {
        return { stage: "preparing" as const, text: "上传参考图", percent: raw.percent, indeterminate: raw.percent === undefined };
      }
      if (raw.stage === "submitting" || /发送|输入提示词|生成指令/.test(msg ?? "")) {
        return { stage: "submitting" as const, text: "输入提示词", percent: raw.percent, indeterminate: true };
      }
      if (raw.stage === "downloading") {
        return { stage: "downloading" as const, text: task.mediaType === "video" ? "正在取回视频" : "正在取回图片", percent: raw.percent ?? 94, indeterminate: !raw.exact };
      }
      if (raw.stage === "generating" || raw.stage === "queued") {
        return { stage: raw.stage, text: task.mediaType === "video" ? "等待视频生成完成" : "等待图片生成完成", percent: raw.percent, indeterminate: !(raw.exact && raw.percent !== undefined) };
      }
    }
    if (task.providerId === "agnes") {
      const full = /队列已满|queue.*full|too many|busy|频繁|限流/i.test(msg ?? "");
      if (full) {
        const retryMatch = /(\d+)\s*(?:s|秒)/i.exec(msg ?? "");
        return { stage: "queued" as const, text: `队列已满（失败，${retryMatch?.[1] ?? "3"}S 后重新提交）`, percent: raw.percent, indeterminate: true };
      }
      if (raw.stage === "submitting") return { stage: "submitting" as const, text: "正在提交任务", percent: raw.percent, indeterminate: true };
      if (raw.stage === "queued") return { stage: "queued" as const, text: "提交结果：正在排队（成功）", percent: raw.percent, indeterminate: true };
      if (raw.stage === "generating" && raw.exact && typeof raw.percent === "number") {
        return { stage: "generating" as const, text: `开始生成（成功）· ${raw.percent}%`, percent: raw.percent, indeterminate: false };
      }
      if (raw.stage === "generating") return { stage: "generating" as const, text: "开始生成（成功）", percent: raw.percent, indeterminate: true };
    }
    switch (raw.stage) {
      case "preparing":
        return { stage: "preparing" as const, text: msg || "正在准备素材…", percent: raw.percent, indeterminate: raw.percent === undefined, detail: undefined as string | undefined };
      case "submitting":
        return { stage: "submitting" as const, text: msg || "正在提交…", percent: raw.percent, indeterminate: true, detail: undefined as string | undefined };
      case "queued":
        if (msg?.includes("切换")) {
          return {
            stage: "queued" as const,
            text: "正在切换账号继续生成…",
            percent: raw.percent,
            indeterminate: true,
            detail: msg,
          };
        }
        if (raw.exact && typeof raw.percent === "number") {
          return {
            stage: "queued" as const,
            text: `正在排队 ${raw.percent}%`,
            percent: raw.percent,
            indeterminate: false,
            detail: msg && msg !== "正在排队" ? msg : undefined,
          };
        }
        return {
          stage: "queued" as const,
          text: "正在排队",
          percent: undefined as number | undefined,
          indeterminate: true,
          detail: msg && !/^正在排队[….]*$/.test(msg) ? msg : undefined,
        };
      case "downloading": {
        const pct = raw.percent ?? 94;
        return {
          stage: "downloading" as const,
          text: raw.exact ? `正在下载 ${pct}%` : "正在下载结果…",
          percent: pct,
          indeterminate: !raw.exact,
          detail: msg && !msg.startsWith("正在下载") ? msg : undefined,
        };
      }
      case "saving":
        return { stage: "saving" as const, text: "正在保存…", percent: 99, indeterminate: false, detail: undefined as string | undefined };
      default: {
        if (raw.exact && typeof raw.percent === "number") {
          const pct = Math.max(1, Math.min(99, raw.percent));
          return {
            stage: "generating" as const,
            text: `生成中 ${pct}%`,
            percent: pct,
            indeterminate: false,
            detail: msg && msg !== "生成中" ? msg : undefined,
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
            detail: msg && msg !== "生成中" ? msg : undefined,
          };
        }
        const stageElapsedSec = Math.max(0, (nowMs - (raw.stageStartedAt || startedAt.value || nowMs)) / 1000);
        const tau = task.mediaType === "video" ? 75 : task.mediaType === "image" ? 16 : 12;
        const floor = raw.percent ?? 15;
        const ceiling = 94;
        const estimated = Math.min(ceiling, Math.max(floor, Math.round(floor + (ceiling - floor) * (1 - Math.exp(-stageElapsedSec / tau)))));
        return {
          stage: "generating" as const,
          text: `生成中 ${estimated}%`,
          percent: estimated,
          indeterminate: false,
          detail: msg && msg !== "生成中" ? msg : undefined,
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
    if (status.value === "preparing") {
      return { stage: "preparing", text: "正在准备生成…", indeterminate: true, elapsedSec };
    }
    const tasks = savedTasks();
    if (!tasks.length) {
      return { stage: "submitting", text: "正在提交…", indeterminate: true, elapsedSec };
    }
    if (tasks.length === 1) {
      const task = tasks[0]!;
      const item = computeSingleProgress(task, taskProgressMap.value[task.taskId], nowMs);
      return { ...item, elapsedSec };
    }
    // 批量任务（如多段重拍）聚合进度
    const items = tasks.map(task => computeSingleProgress(task, taskProgressMap.value[task.taskId], nowMs));
    const completed = tasks.filter(task => task.state === "succeeded").length;
    const anyIndeterminate = items.every(item => item.indeterminate);
    const avgPercent = Math.round(items.reduce((sum, item) => sum + (item.percent ?? (item.stage === "queued" ? 12 : 8)), 0) / items.length);
    const primary = items.find(item => item.stage === "generating") ?? items.find(item => item.stage === "queued") ?? items[0]!;
    return {
      stage: primary.stage,
      text: anyIndeterminate ? primary.text : `生成中 ${avgPercent}%`,
      detail: `已完成 ${completed}/${tasks.length}${primary.detail ? ` · ${primary.detail}` : ""}`,
      percent: anyIndeterminate ? undefined : avgPercent,
      indeterminate: anyIndeterminate,
      elapsedSec,
    };
  });

  const taskStatus = (task: NodeGenerationTask) => ({ taskId: task.taskId, state: task.state, resumable: task.resumable });
  const getStatus = () => {
    const tasks = savedTasks();
    return { status: generating.value ? "running" : status.value, outputs: outputs.value, ...(error.value ? { error: error.value } : {}),
      ...(progress.value ? { progress: progress.value } : {}),
      ...(tasks.length === 1 ? { task: taskStatus(tasks[0]!) } : tasks.length ? { tasks: tasks.map(taskStatus) } : {}) };
  };

  nodeTools.register({
    name: "getGenerationStatus",
    description: "查询节点生成或恢复状态（idle/running/succeeded/failed）、当前输出和最近一次错误。生成或恢复失败即结束任务，可直接重新生成；仅画布关闭时中断的任务会在重新打开后自动复查",
    parameters: z.strictObject({}),
    execute: getStatus,
  });
  nodeTools.register({
    name: "cancelGeneration",
    description: "明确放弃当前任务并停止等待，允许之后重新生成；结果未知时须先核对供应商任务。cancellationRequested 表示已发出停止请求，不会删除已有输出，不能保证供应商撤销任务或费用",
    parameters: z.strictObject({}),
    async execute() {
      const cancellationRequested = generating.value || needsRecovery();
      if (cancellationRequested) await cancelGeneration();
      return { ...getStatus(), cancellationRequested };
    },
  });

  function isPending(task: NodeGenerationTask) {
    // ACT: applied 仅在成功后释放任务；替换输出不能放弃仍可能已接单的任务。
    return task.state !== "failed" && task.state !== "cancelled" && (task.state !== "succeeded" || !task.applied);
  }

  function needsRecovery() {
    const tasks = savedTasks();
    return tasks.some(isPending) && tasks.every(task => task.state !== "failed" && task.state !== "cancelled");
  }

  function ownsTask(task: NodeGenerationTask, context: NodePersistenceContext) {
    return task.nodeId === id && task.directory === context.directory && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(task.taskId)
      && ["image", "video", "audio"].includes(task.mediaType);
  }

  // ACT: 失败即终态，节点回到可发送状态；卸载或画布已关闭时保留任务，重新打开后按 ID 复查。批量中其余未完成任务一并结束。
  async function release() {
    const tasks = savedTasks().filter(isPending);
    const context = getPersistence?.();
    if (!options || !tasks.length || !context || lifetime.signal.aborted || findNode(id) !== node) return;
    for (const task of tasks) {
      task.state = "failed";
      task.resumable = false;
    }
    // 清理失败不覆盖原始错误，未落盘时下次打开仍按 ID 复查；归属无效或项目已移动的任务只在本节点结束，不请求服务端。
    await Promise.all(tasks.filter(task => ownsTask(task, context)).map(task => options.ai.cancelMedia(task.directory, task.taskId).catch(() => {})));
    await context.save().catch(() => {});
  }

  function checkTask(task: NodeGenerationTask, context: NodePersistenceContext) {
    lifetime.signal.throwIfAborted();
    if (task.state === "cancelled") throw new DOMException("生成已取消", "AbortError");
    if (findNode(id) !== node || !savedTasks().some(item => item.taskId === task.taskId) || task.directory !== context.directory || getPersistence?.()?.directory !== context.directory) {
      throw new Error("节点或工作区已变化，本次任务结果不再应用");
    }
  }

  function taskOptions(task: NodeGenerationTask, context: NodePersistenceContext, signal: AbortSignal) {
    return {
      taskId: task.taskId, nodeId: id, canvasPath: task.canvasPath,
      isCancelled: () => task.state === "cancelled",
      async onStatus(value: NodeMediaTaskStatus) {
        checkTask(task, context);
        if (value.nodeId && value.nodeId !== id) throw new Error("生成任务不属于当前节点");
        if (value.canvasPath && value.canvasPath !== task.canvasPath) throw new Error("生成任务的原画布归属不一致");
        const before = JSON.stringify([task.state, task.resumable, task.providerData]);
        if (value.state) task.state = value.state;
        if (value.resumable !== undefined) task.resumable = value.resumable;
        if (value.providerData !== undefined) task.providerData = value.providerData;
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
            ElNotification({
              title: notice.title || "账号切换提醒",
              message: notice.message,
              type: notice.type === "info" ? "info" : "warning",
              duration: 7000,
            });
          }
        }
        if (before !== JSON.stringify([task.state, task.resumable, task.providerData])) {
          const current = getPersistence?.();
          if (!current) throw new Error("画布已关闭，无法保存任务状态");
          await current.save(signal);
        }
        if (task.state === "interrupted" && task.resumable === false) {
          throw new Error([value.result?.message, "上次生成结果未知，可能已接单或扣费；重新生成前请先核对供应商任务。"].filter(Boolean).join("\n"));
        }
      },
    };
  }

  /** 等待一批任务；任一失败即停止等待其余任务，由失败处理统一取消。 */
  function waitAll<T>(items: readonly NodeGenerationTask[], signal: AbortSignal, wait: (task: NodeGenerationTask, index: number, signal: AbortSignal) => Promise<T>) {
    const batch = new AbortController();
    const waiting = AbortSignal.any([signal, batch.signal]);
    return Promise.all(items.map((task, index) => wait(task, index, waiting).catch(error => {
      batch.abort(error);
      throw error;
    })));
  }

  async function generate<T extends MediaType>(mediaType: T, input: GenerationRequest, signal: AbortSignal, recoveryData?: unknown) {
    const [results] = await generateBatch(mediaType, [{ input, recoveryData }], signal);
    return results!;
  }

  /** 合计报价只确认一次，再并行提交；全部成功才返回各任务结果。 */
  async function generateBatch<T extends MediaType>(mediaType: T, items: readonly { input: GenerationRequest; recoveryData?: unknown }[], signal: AbortSignal) {
    if (!options) throw new Error("节点未提供媒体生成能力");
    if (!items.length) throw new Error("没有可提交的生成任务");
    if (needsRecovery()) throw new Error("当前节点仍有未确认的生成任务，已结束该任务，请重新生成");
    const context = execution ? execution.context : getPersistence?.();
    if (!context || items.some(item => item.input.directory !== context.directory)) throw new Error("画布尚未就绪，无法保存生成任务");
    if (!confirmMediaCost) throw new Error("费用提醒尚未就绪，请重新加载页面后再生成");
    const waitingSignal = AbortSignal.any([lifetime.signal, signal]);
    waitingSignal.throwIfAborted();
    // 报价和提交共用同一份参数快照，包含重绘参考图、时长和供应商自定义参数。
    const requests = items.map(item => ({ ...JSON.parse(JSON.stringify(item.input)), mediaType }) as NodeMediaPriceRequest);
    const recoveries = items.map(item => item.recoveryData === undefined ? undefined : JSON.parse(JSON.stringify(item.recoveryData)));
    const first = requests[0]!;
    const getQuote = (request: NodeMediaPriceRequest, quoteSignal: AbortSignal) => options.quote ? options.quote.getQuote(request, quoteSignal)
      : findNodeModel(options.models?.value ?? [], request)?.supportsPrice ? options.ai.getMediaPrice(request, quoteSignal) : Promise.resolve(null);
    const confirmed = await confirmMediaCost(
      { providerId: first.providerId, providerLabel: findNodeModel(options.models?.value ?? [], first)?.providerLabel || first.providerId, mediaType },
      async quoteSignal => sumMediaPrices(await Promise.all(requests.map(request => getQuote(request, quoteSignal)))),
      waitingSignal,
    );
    const current = getPersistence?.();
    if (!confirmed || waitingSignal.aborted || findNode(id) !== node || current?.directory !== context.directory || current.canvasPath !== context.canvasPath) throw costCancelled;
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
    return waitAll(tasks, signal, async (task, index, requestSignal) => {
      const request = requests[index]!;
      const requestOptions = taskOptions(task, context, waitingSignal);
      try {
        const result = mediaType === "image" ? await options.ai.generateImage(request as NodeImageRequest, requestSignal, requestOptions)
          : mediaType === "video" ? await options.ai.generateVideo(request as NodeVideoRequest, requestSignal, requestOptions)
          : await options.ai.generateAudio(request as NodeAudioRequest, requestSignal, requestOptions);
        checkTask(task, context);
        signal.throwIfAborted();
        return result as Extract<NodeMediaResult, { mediaType: T }>[];
      } catch (error) {
        // 只有明确拒绝接单的响应才能释放任务；断线、超时、冲突和 5xx 仍须先按 ID 复查。
        if (task.state === "submitting" && (error as { mediaTaskRejected?: boolean })?.mediaTaskRejected === true) {
          task.state = "failed";
          task.resumable = false;
          const current = getPersistence?.();
          if (current?.directory === context.directory && findNode(id) === node && savedTasks().some(item => item.taskId === task.taskId)) await current.save();
        }
        throw error;
      }
    });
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
    try {
      await action(active.context);
      await finish(AbortSignal.any([lifetime.signal, active.controller.signal]));
      status.value = "succeeded";
    } catch (failure) {
      if (failure === costCancelled || !active.taskId && (active.controller.signal.aborted || lifetime.signal.aborted)) {
        status.value = "idle";
        return;
      }
      if (active.taskId && active.taskId === savedTasks()[0]?.taskId) await release();
      status.value = "failed";
      const message = (failure as { response?: { data?: { message?: string } } })?.response?.data?.message;
      error.value = failure instanceof Error && failure.name === "AbortError" ? "生成已取消"
        : message || (failure instanceof Error ? failure.message : "生成失败");
      throw failure;
    } finally {
      if (execution === active) execution = undefined;
      taskProgressMap.value = {};
      startedAt.value = 0;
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
      if (!tasks.every(task => ownsTask(task, context))) throw new Error("保存的生成任务归属无效，无法恢复，请重新生成");
      const results = await waitAll(tasks, signal, (task, _index, waiting) => options.ai.resumeMedia(task.directory, task.taskId, waiting, taskOptions(task, context, signal)));
      for (const task of tasks) checkTask(task, context);
      if (tasks.every(task => task.applied)) return;
      const applied = options.recover ? await options.recover(results, tasks, signal) : results[0] ?? [];
      signal.throwIfAborted();
      for (const task of tasks) checkTask(task, context);
      const result = applied[0];
      if (!result || result.mediaType !== tasks[0]!.mediaType) throw new Error("生成任务未返回对应的媒体结果");
      if (result.mediaType === "image") outputs.value.image = { dataType: "IMAGE", value: { url: result.path, mimeType: result.mimeType } };
      else if (result.mediaType === "video") outputs.value.video = { dataType: "VIDEO", value: { url: result.path, mimeType: result.mimeType } };
      else outputs.value.audio = { dataType: "AUDIO", value: { url: result.path, mimeType: result.mimeType } };
    }).finally(() => { recovering = undefined; recoveryController = undefined; });
    return recovering;
  }

  async function run(action: (directory: string) => Promise<void>) {
    if (needsRecovery()) return resume();
    return execute(context => {
      if (options && !context) throw new Error("画布尚未就绪，无法保存生成任务");
      return action(context?.directory ?? "");
    });
  }

  async function cancelGeneration(persist = true) {
    if (cancelling.value) throw new Error("任务正在取消，请稍后重试");
    cancelling.value = true;
    try {
      const tasks = savedTasks();
      const context = getPersistence?.();
      if (options && tasks.length && needsRecovery()) {
        if (!context) throw new Error("工作区已变化，无法取消此节点任务");
        // ACT: 项目移动后的旧任务仅在当前节点放弃，不请求原目录的后台任务。
        await Promise.all(tasks.filter(task => task.directory === context.directory).map(task => options.ai.cancelMedia(task.directory, task.taskId)));
        const current = getPersistence?.();
        if (savedTasks()[0]?.taskId === tasks[0]!.taskId && current?.directory === context.directory && findNode(id) === node) {
          const states = tasks.map(({ state, resumable }) => ({ state, resumable }));
          for (const task of tasks) {
            task.state = "cancelled";
            task.resumable = false;
          }
          try { if (persist) await current.save(); }
          catch (error) {
            tasks.forEach((task, index) => Object.assign(task, states[index]));
            throw error;
          }
        }
      }
      recoveryController?.abort();
      execution?.controller.abort();
      cancel();
      await recovering?.catch(() => {});
    } finally {
      cancelling.value = false;
    }
  }

  watch(() => getPersistence?.()?.canvasPath, path => {
    const task = savedTasks()[0];
    if (!path || !options || !task || generating.value || !needsRecovery() || attemptedTaskId === task.taskId) return;
    attemptedTaskId = task.taskId;
    void resume().catch(error => { if (!lifetime.signal.aborted) showNodeError(error, "生成任务恢复失败"); });
  }, { immediate: true, flush: "post" });
  watch(outputs, () => {
    // 保留用户替换或编辑的输出；未决任务仍须复查完成，不能借此重新提交。
    if (!generating.value && needsRecovery()) for (const task of savedTasks()) task.applied = true;
  }, { deep: true, flush: "sync" });
  onScopeDispose(() => {
    stopProgressTicker();
    lifetime.abort();
  });

  return { generating, running, progress, costBlocked, pendingRecovery, cancelling, run, generate, generateBatch, resume, cancel: cancelGeneration };
}
