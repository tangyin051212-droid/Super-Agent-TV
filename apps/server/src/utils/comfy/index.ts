import { randomUUID } from "node:crypto";
import { join } from "node:path";
import conf from "@/utils/conf";
import {
  analyzeComfyWorkflow,
  extractWorkflowParameters,
  loadWorkflowGraph,
  workflowFromApiOrUi,
  type ApiPrompt,
  type ComfyObjectInfo,
  type UiGraph,
} from "@/utils/comfy/workflow";

/**
 * ComfyUI 集成：模型和工作流仍留在独立 ComfyUI 项目中，
 * 画布只保存服务地址与目录路径，通过 HTTP API 调用。
 */

export type ComfySettings = {
  baseUrl: string;
  root: string;
  workflowsDir: string;
  outputDir: string;
};

const defaults: ComfySettings = {
  baseUrl: "http://127.0.0.1:8188",
  root: "D:\\AI\\comfy UI\\ComfyUI-aki-v3.7\\ComfyUI",
  workflowsDir: "D:\\AI\\comfy UI\\ComfyUI-aki-v3.7\\ComfyUI\\user\\default\\workflows",
  outputDir: "D:\\AI\\comfy UI\\ComfyUI-aki-v3.7\\ComfyUI\\output",
};

export function getComfySettings(): ComfySettings {
  const saved = conf.get("settings", {}).comfy as Partial<ComfySettings> | undefined;
  return {
    baseUrl: typeof saved?.baseUrl === "string" && saved.baseUrl.trim() ? saved.baseUrl.trim().replace(/\/+$/, "") : defaults.baseUrl,
    root: typeof saved?.root === "string" && saved.root.trim() ? saved.root.trim() : defaults.root,
    workflowsDir: typeof saved?.workflowsDir === "string" && saved.workflowsDir.trim() ? saved.workflowsDir.trim() : defaults.workflowsDir,
    outputDir: typeof saved?.outputDir === "string" && saved.outputDir.trim() ? saved.outputDir.trim() : defaults.outputDir,
  };
}

export type ComfyWorkflow = {
  id: string;
  name: string;
  path: string;
  mode: "textToImage" | "imageEdit" | "regionEdit" | "textToVideo" | "imageToVideo" | "videoUpscale" | "multimodalVideo" | "freeCanvas" | "general";
  description?: string;
  /** 转换后的 API 格式提示词，节点可直接提交。 */
  prompt?: ApiPrompt;
  parameters?: { nodeId: string; name: string; value: unknown; type: string }[];
  graph?: UiGraph;
  error?: string;
};

let objectInfoCache: { baseUrl: string; data: ComfyObjectInfo; fetchedAt: number } | undefined;

export async function getComfyObjectInfo(signal?: AbortSignal, force = false): Promise<ComfyObjectInfo | undefined> {
  const baseUrl = getComfySettings().baseUrl;
  const now = Date.now();
  if (!force && objectInfoCache && objectInfoCache.baseUrl === baseUrl && now - objectInfoCache.fetchedAt < 60_000) {
    return objectInfoCache.data;
  }
  try {
    // ACT: ComfyUI 满载生成时 /object_info 可能要十几秒，超时放宽到 30 秒；
    // 失败或超时一律回退到旧缓存（见 catch），不阻塞模型列表读取。
    const timeout = AbortSignal.timeout(30000);
    const reqSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(`${baseUrl}/object_info`, { signal: reqSignal, headers: { Accept: "application/json" } });
    if (!response.ok) return objectInfoCache?.baseUrl === baseUrl ? objectInfoCache.data : undefined;
    const data = await response.json() as ComfyObjectInfo;
    objectInfoCache = { baseUrl, data, fetchedAt: now };
    return data;
  } catch {
    // 超时/网络错误时沿用旧缓存，并把它的有效期顺延 60 秒，
    // 避免 ComfyUI 持续繁忙时每个请求都重新等一遍 30 秒超时。
    if (objectInfoCache?.baseUrl === baseUrl) {
      objectInfoCache.fetchedAt = now;
      return objectInfoCache.data;
    }
    return undefined;
  }
}

function classifyWorkflowMode(name: string, prompt?: ApiPrompt): ComfyWorkflow["mode"] {
  const lower = name.toLowerCase();
  const hints = prompt ? analyzeComfyWorkflow(prompt) : undefined;
  // SeedVR2 图片超分：名字含 seedvr 但工作流里没有视频输出、只有图片输出（TESpeedVOSR2Image），
  // 按「图片编辑」处理，否则会被名字里的 seedvr 误判成视频工作流。
  const isImageSuperResolution = Boolean(
    hints && !hints.hasVideoOutput && hints.imageLoaders.length > 0
    && /seedvr|vosr/i.test(name) && Object.values(prompt ?? {}).some(node => /VOSR2Image|ImageScale|Upscale/.test(node.class_type)),
  );
  const isVideo = !isImageSuperResolution && (hints?.hasVideoOutput
    || lower.includes("视频")
    || lower.includes("video")
    || lower.includes("h3")
    || lower.includes("pika")
    || lower.includes("seedvr"));

  if (isVideo) {
    const hasVideoIn = (hints?.videoLoaders.length ?? 0) > 0;
    const hasAudioIn = (hints?.audioLoaders.length ?? 0) > 0;
    const hasImageIn = (hints?.imageLoaders.length ?? 0) > 0;
    if (hasVideoIn && !hasImageIn && !hasAudioIn) return "videoUpscale";
    if ((hasVideoIn || hasAudioIn) && (hasImageIn || lower.includes("多模态"))) return "multimodalVideo";
    if (hasImageIn || lower.includes("首尾") || lower.includes("多图") || lower.includes("参考")) return "imageToVideo";
    return "textToVideo";
  }

  if (hints?.hasBoundingBoxes || lower.includes("区域") || lower.includes("框") || lower.includes("排版") || lower.includes("bbox")) {
    return "regionEdit";
  }
  if ((hints?.imageLoaders.length ?? 0) > 0 || lower.includes("编辑") || lower.includes("edit") || lower.includes("修复")) {
    return "imageEdit";
  }
  if (lower.includes("t2i") || lower.includes("文生图") || lower.includes("rgba") || lower.includes("透明底")) {
    return "textToImage";
  }
  return "general";
}

export async function listComfyWorkflows(signal?: AbortSignal): Promise<ComfyWorkflow[]> {
  const { workflowsDir } = getComfySettings();
  const { readdir, lstat } = await import("@super-agent-tv/file");
  const entries = await readdir(workflowsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const objectInfo = await getComfyObjectInfo(signal);
  const workflows: ComfyWorkflow[] = [];
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (entry.name.startsWith(".") || !entry.name.toLowerCase().endsWith(".json")) continue;
    const path = join(workflowsDir, entry.name);
    if (!(await lstat(path)).isFile()) continue;
    const workflow: ComfyWorkflow = {
      id: entry.name,
      name: entry.name.replace(/\.json$/i, ""),
      path,
      mode: "general",
    };
    try {
      const graph = await loadWorkflowGraph(path);
      workflow.graph = graph;
      workflow.prompt = workflowFromApiOrUi(graph, objectInfo, signal);
      workflow.parameters = extractWorkflowParameters(graph);
      workflow.mode = classifyWorkflowMode(entry.name, workflow.prompt);
    } catch (error) {
      workflow.mode = classifyWorkflowMode(entry.name);
      workflow.error = error instanceof Error ? error.message : "工作流无法解析";
    }
    workflows.push(workflow);
  }
  return workflows.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

export async function getComfyWorkflow(id: string, signal?: AbortSignal): Promise<ComfyWorkflow> {
  const workflows = await listComfyWorkflows(signal);
  const workflow = workflows.find(item => item.id === id);
  if (!workflow) throw Object.assign(new Error("所选 ComfyUI 工作流不存在"), { status: 404 });
  if (workflow.error || !workflow.prompt) throw new Error(workflow.error || "ComfyUI 工作流无法解析");
  return workflow;
}

export type ComfyModelGroup = { type: string; models: string[] };

export async function listComfyModels(signal?: AbortSignal): Promise<ComfyModelGroup[]> {
  const info = await getComfyObjectInfo(signal, true);
  if (!info) throw new Error("读取 ComfyUI 模型失败，请确认 ComfyUI 服务已启动");
  const groups = new Map<string, Set<string>>();
  const keys = [
    "checkpoint_name", "ckpt_name", "unet_name", "vae_name", "clip_name", "clip_vision_name", "lora_name",
    "control_net_name", "model_name", "upscale_model_name", "style_model_name", "audio_model_name",
  ];
  for (const node of Object.values(info)) {
    const inputs = { ...node.input?.required, ...node.input?.optional };
    for (const key of keys) {
      const value = inputs[key];
      if (!Array.isArray(value)) continue;
      const options = Array.isArray(value[0])
        ? value[0]
        : value[0] === "COMBO" && Array.isArray((value[1] as { options?: unknown } | undefined)?.options)
          ? (value[1] as { options: unknown[] }).options
          : undefined;
      if (!options || options.some(item => typeof item !== "string")) continue;
      const group = groups.get(key) ?? new Set<string>();
      for (const model of options as string[]) group.add(model);
      groups.set(key, group);
    }
  }
  return [...groups].map(([type, models]) => ({ type, models: [...models].sort() }));
}

export async function comfyStatus(signal?: AbortSignal) {
  const settings = getComfySettings();
  try {
    const response = await fetch(`${settings.baseUrl}/system_stats`, { signal: signal ?? AbortSignal.timeout(5000) });
    if (!response.ok) return { settings, running: false };
    const stats = await response.json() as { devices?: unknown[] };
    return { settings, running: true, devices: stats.devices?.length ?? 0 };
  } catch {
    return { settings, running: false };
  }
}

export type ComfyRunInput = {
  workflowId: string;
  prompt: ApiPrompt;
  outputPrefix?: string;
};

export type ComfyOutputItem = {
  filename: string;
  subfolder: string;
  type: string;
};

type ComfyHistoryOutput = {
  images?: { filename: string; subfolder?: string; type?: string }[];
  gifs?: { filename: string; subfolder?: string; type?: string }[];
  videos?: { filename: string; subfolder?: string; type?: string }[];
  audio?: { filename: string; subfolder?: string; type?: string }[];
  audios?: { filename: string; subfolder?: string; type?: string }[];
};

type ComfyHistoryEntry = {
  outputs?: Record<string, ComfyHistoryOutput>;
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: [string, Record<string, unknown>][];
  };
};

/**
 * 把 ComfyUI history 的失败状态翻译成可读错误。
 * 区分三类：显存不足、被中断（队列清理或手动取消）、节点执行异常。
 */
function describeComfyFailure(status: NonNullable<ComfyHistoryEntry["status"]>) {
  const messages = status.messages ?? [];
  const execErr = messages.find(([kind]) => kind === "execution_error")?.[1];
  const raw = execErr?.exception_message ? String(execErr.exception_message).trim() : "";
  const nodeType = execErr?.node_type ? `[${String(execErr.node_type)}] ` : "";
  // 显存不足是 8GB 显卡上最常见的失败原因，单独给出可操作的提示。
  if (/out of memory|exceed allowed memory|Allocation on device/i.test(raw)) {
    const detail = raw.split("\n")[0]!.slice(0, 200);
    return `显存不足，ComfyUI 无法完成生成：${detail}。请减少同时进行的生成任务、降低分辨率或关闭其他占用显存的程序后重试。`;
  }
  if (!raw) {
    // execution_interrupted 等状态没有异常信息，说明任务被中断而非执行报错。
    const interrupted = messages.some(([kind]) => kind === "execution_interrupted");
    return interrupted ? "ComfyUI 任务被中断（队列被清理或被手动取消），未产生结果" : "ComfyUI 工作流执行失败";
  }
  return `ComfyUI 执行失败：${nodeType}${raw.slice(0, 600)}`;
}

export type ComfyProgressCallback = (progress: { stage: "preparing" | "queued" | "generating" | "downloading"; percent?: number; exact?: boolean; message?: string }) => void;
/** 提交成功后的回调：宿主应立即把 promptId 落盘，供断线后按 ID 只读恢复。 */
export type ComfySubmittedCallback = (promptId: string) => void | Promise<void>;

type ComfyNodePhase = "load" | "model" | "encode" | "sample" | "decode" | "save" | "other";

/** 按节点类型划分工作流环节：加载素材/模型、编码提示词、采样、解码、保存输出。 */
function comfyNodePhase(classType: string): ComfyNodePhase {
  if (/^Save|^VHS_VideoCombine|^CreateVideo|^PreviewImage|^PreviewAudio/.test(classType)) return "save";
  // MiniMaxH3* 是本地视频生成节点，耗时与采样同级。
  if (/Sampler|Guider|Sigmas|Noise|Scheduler|^MiniMaxH3/i.test(classType)) return "sample";
  if (/VAEDecode/.test(classType)) return "decode";
  if (/^Load|Loader$|Checkpoint|UNETLoad|VAELoad|CLIPLoad|LoraLoad|ControlNetLoad|UpscaleModelLoad|DownloadAndLoad/i.test(classType)) return "load";
  if (/TextEncode|CLIPTextEncode|Conditioning|TextGenerate|StringMultiline|Prompt/i.test(classType)) return "encode";
  return "other";
}

type ComfyPhasePlan = {
  /** 节点 id → 环节 */
  phases: Map<string, ComfyNodePhase>;
  /** 每个节点按拓扑顺序铺在 12–88 上的百分比区间，环节权重决定跨度。 */
  nodeRanges: Map<string, [number, number]>;
  /** 节点总数 */
  total: number;
};

/** 预先按工作流拓扑把 12–88 的执行段划分给各节点/环节，保证百分比只会前进不会回退。 */
function planComfyPhases(prompt: ApiPrompt): ComfyPhasePlan {
  const phases = new Map<string, ComfyNodePhase>();
  for (const [id, node] of Object.entries(prompt)) phases.set(id, comfyNodePhase(node.class_type));
  // 拓扑排序（Kahn），失败时退回原始顺序，只影响区间粒度不影响正确性。
  const indegree = new Map<string, number>();
  const downstream = new Map<string, string[]>();
  for (const [id, node] of Object.entries(prompt)) {
    indegree.set(id, 0);
    for (const value of Object.values(node.inputs)) {
      if (Array.isArray(value) && value.length === 2 && typeof value[0] === "string" && prompt[value[0]]) {
        downstream.set(value[0], [...(downstream.get(value[0]) ?? []), id]);
        indegree.set(id, (indegree.get(id) ?? 0) + 1);
      }
    }
  }
  const order: string[] = [];
  const queue = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of downstream.get(id) ?? []) {
      const degree = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, degree);
      if (degree === 0) queue.push(next);
    }
  }
  if (order.length !== phases.size) order.splice(0, order.length, ...phases.keys());
  // 环节权重：采样占大头，加载/编码/解码/保存占小头；按拓扑顺序把权重铺到 12–88。
  const weight: Record<ComfyNodePhase, number> = { load: 1, model: 1, encode: 1, sample: 8, decode: 2, save: 1, other: 1 };
  const totalWeight = order.reduce((sum, id) => sum + weight[phases.get(id)!], 0) || 1;
  const nodeRanges = new Map<string, [number, number]>();
  let cursor = 12;
  for (const id of order) {
    const span = (weight[phases.get(id)!] / totalWeight) * 76;
    nodeRanges.set(id, [cursor, Math.min(88, cursor + span)]);
    cursor += span;
  }
  return { phases, nodeRanges, total: order.length };
}

export async function runComfyWorkflow(
  input: ComfyRunInput,
  signal?: AbortSignal,
  onProgress?: ComfyProgressCallback,
  onSubmitted?: ComfySubmittedCallback,
): Promise<{ promptId: string; outputs: string[]; items: ComfyOutputItem[] }> {
  const baseUrl = getComfySettings().baseUrl;
  const clientId = randomUUID();
  const promptId = randomUUID();
  const plan = planComfyPhases(input.prompt);
  // 所有百分比都随执行单调前进：进入采样、切换节点都不会回退。
  let executingNode: string | undefined;
  let reportedPercent = 12;
  let executionStarted = false;
  let lastWsEventAt = Date.now();
  const reportGenerating = (percent: number, message: string, exact: boolean) => {
    executionStarted = true;
    reportedPercent = Math.max(reportedPercent, Math.min(88, Math.round(percent)));
    onProgress?.({ stage: "generating", percent: reportedPercent, exact, message });
  };
  const phaseNames: Record<ComfyNodePhase, string> = {
    load: "加载模型与素材", model: "加载模型与素材", encode: "编码提示词",
    sample: "采样生成", decode: "解码画面", save: "保存输出", other: "执行工作流",
  };

  // WebSocket 断线自动重连（同 clientId）：只恢复事件监听，绝不重新提交 /prompt。
  let ws: WebSocket | undefined;
  let wsClosed = false;
  let wsAttempt = 0;
  const handleWsMessage = (event: MessageEvent) => {
    if (typeof event.data !== "string") return;
    try {
      const msg = JSON.parse(event.data) as { type?: string; data?: Record<string, unknown> };
      if (msg.data?.prompt_id && msg.data.prompt_id !== promptId) return;
      lastWsEventAt = Date.now();
      if (msg.type === "execution_start" && msg.data?.prompt_id === promptId) {
        reportGenerating(reportedPercent, "ComfyUI 正在执行工作流…", false);
      } else if (msg.type === "execution_cached" && Array.isArray(msg.data?.nodes)) {
        if (msg.data.nodes.length) reportGenerating(reportedPercent, "ComfyUI 复用缓存节点…", false);
      } else if (msg.type === "progress") {
        const val = Number(msg.data?.value);
        const max = Number(msg.data?.max);
        if (Number.isFinite(val) && Number.isFinite(max) && max > 0) {
          // 步数只映射到该节点自己的区间（采样/加载等），绝不回退到全局低百分比。
          const nodeId = String(msg.data?.node ?? executingNode ?? "");
          const [start, end] = plan.nodeRanges.get(nodeId) ?? [12, 88];
          const phase = plan.phases.get(nodeId) ?? "other";
          const pct = start + (Math.min(val, max) / max) * (end - start);
          reportGenerating(pct, phase === "sample" ? `ComfyUI 采样中 (${Math.min(val, max)}/${max})` : `ComfyUI ${phaseNames[phase]} (${Math.min(val, max)}/${max})`, true);
        }
      } else if (msg.type === "executing") {
        executingNode = msg.data?.node === null ? undefined : String(msg.data?.node ?? "") || undefined;
        if (executingNode) {
          const [start] = plan.nodeRanges.get(executingNode) ?? [12, 88];
          const phase = plan.phases.get(executingNode) ?? "other";
          reportGenerating(start, `ComfyUI ${phaseNames[phase]}…`, true);
        }
      }
    } catch { /* 忽略非进度消息 */ }
  };
  const connectWs = () => {
    if (wsClosed) return;
    wsAttempt++;
    try {
      const wsUrl = baseUrl.replace(/^http/i, "ws") + `/ws?clientId=${encodeURIComponent(clientId)}`;
      const socket = new WebSocket(wsUrl);
      ws = socket;
      socket.onopen = () => { wsAttempt = 0; lastWsEventAt = Date.now(); };
      socket.onmessage = handleWsMessage;
      socket.onclose = () => {
        if (ws === socket) ws = undefined;
        if (!wsClosed && !signal?.aborted) {
          // 断线重连退避 1s→2s→4s→…上限 10s；history 轮询仍在并行推进。
          const delay = Math.min(10000, 1000 * 2 ** Math.min(4, wsAttempt));
          setTimeout(connectWs, delay);
        }
      };
      socket.onerror = () => { try { socket.close(); } catch { /* ignore */ } };
    } catch { /* 无法建立 WS 时继续走 /history 轮询，稍后重试 */ }
  };
  connectWs();

  const onAbort = () => {
    const cancel = async () => {
      const result = await fetch(`${baseUrl}/api/jobs/${promptId}/cancel`, { method: "POST" }).catch(() => undefined);
      if (result?.ok) return;
      await fetch(`${baseUrl}/queue`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      });
    };
    void cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(`${baseUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, prompt: input.prompt, prompt_id: promptId }),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`ComfyUI 提交失败（HTTP ${response.status}）：${detail.slice(0, 800)}`);
    }
    // 提交成功立刻通知宿主落盘 promptId：断线、重启后都能按 ID 只读恢复，绝不重复提交。
    try { await onSubmitted?.(promptId); }
    catch (error) { console.warn("ComfyUI promptId 落盘失败，断线后将无法自动恢复：", error); }
    // WebSocket 的执行事件可能先于提交回执到达。
    if (!executionStarted) onProgress?.({ stage: "queued", percent: 12, exact: true, message: "已提交到 ComfyUI，正在排队…" });
    // 等待执行完成：轮询 history（临时网络错误重试，不中断任务）。
    let historyFailures = 0;
    for (let attempt = 0; attempt < 3600; attempt++) {
      signal?.throwIfAborted();
      await new Promise(resolve => setTimeout(resolve, 1000));
      let history: Response;
      try {
        history = await fetch(`${baseUrl}/history/${promptId}`, { signal, headers: { Accept: "application/json" } });
        historyFailures = 0;
      } catch (error) {
        // 断线重试：ComfyUI 重启或网络抖动时继续等待，只在任务被取消时退出。
        if (++historyFailures % 30 === 1) {
          const reason = error instanceof Error ? error.message : String(error);
          onProgress?.({ stage: executionStarted ? "generating" : "queued", percent: reportedPercent, exact: false, message: "ComfyUI 连接中断，正在重试…" });
          console.warn(`ComfyUI history 查询失败（第 ${historyFailures} 次），继续重试：${reason}`);
        }
        continue;
      }
      if (!history.ok) continue;
      const items = await history.json() as Record<string, ComfyHistoryEntry>;
      const item = items[promptId];
      if (!item) continue;

      if (item.status?.status_str === "error") {
        throw new Error(describeComfyFailure(item.status));
      }

      const collected: ComfyOutputItem[] = [];
      for (const nodeOutput of Object.values(item.outputs ?? {})) {
        const mediaList = [
          ...(nodeOutput.videos ?? []),
          ...(nodeOutput.gifs ?? []),
          ...(nodeOutput.images ?? []),
          ...(nodeOutput.audio ?? []),
          ...(nodeOutput.audios ?? []),
        ];
        for (const media of mediaList) {
          if (!media?.filename) continue;
          collected.push({
            filename: media.filename,
            subfolder: (media.subfolder ?? "").replace(/\\/g, "/"),
            type: media.type || "output",
          });
        }
      }
      // 正式输出（type === "output"）排在临时预览（type === "temp"）前面。
      collected.sort((a, b) => Number(a.type !== "output") - Number(b.type !== "output"));
      const outputs = collected.map(entry => entry.subfolder ? `${entry.subfolder}/${entry.filename}` : entry.filename);
      onProgress?.({ stage: "downloading", percent: 92, exact: true, message: "ComfyUI 生成完成，正在读取结果…" });
      return { promptId, outputs, items: collected };
    }
    throw new Error("ComfyUI 工作流执行超时");
  } finally {
    signal?.removeEventListener("abort", onAbort);
    wsClosed = true;
    try { ws?.close(); } catch { /* ignore */ }
  }
}

/** 按 promptId 只读复查已提交任务：返回排队中 / 已完成输出 / 不存在，绝不重新提交。 */
export async function checkComfyPrompt(
  promptId: string,
  signal?: AbortSignal,
  onProgress?: ComfyProgressCallback,
): Promise<{ state: "queued" | "running" | "completed" | "error" | "missing"; outputs?: string[]; items?: ComfyOutputItem[]; message?: string }> {
  const baseUrl = getComfySettings().baseUrl;
  try {
    const queueResponse = await fetch(`${baseUrl}/queue`, { signal, headers: { Accept: "application/json" } });
    if (queueResponse.ok) {
      // ComfyUI 原生队列是 [序号, promptId, ...]，部分代理返回对象。
      type QueueEntry = unknown[] | { prompt_id?: string };
      const queue = await queueResponse.json() as { queue_running?: QueueEntry[]; queue_pending?: QueueEntry[] };
      const isCurrent = (item: QueueEntry) => (Array.isArray(item) ? item[1] : item.prompt_id) === promptId;
      const running = queue.queue_running?.some(isCurrent);
      const pending = queue.queue_pending?.some(isCurrent);
      if (running) {
        onProgress?.({ stage: "generating", percent: 20, exact: false, message: "ComfyUI 正在执行工作流（重连后继续）…" });
        return { state: "running" };
      }
      if (pending) {
        onProgress?.({ stage: "queued", percent: 12, exact: true, message: "ComfyUI 正在排队（重连后继续）…" });
        return { state: "queued" };
      }
    }
    const historyResponse = await fetch(`${baseUrl}/history/${promptId}`, { signal, headers: { Accept: "application/json" } });
    if (!historyResponse.ok) return { state: "missing", message: `ComfyUI history 查询失败（HTTP ${historyResponse.status}）` };
    const items = await historyResponse.json() as Record<string, ComfyHistoryEntry>;
    const item = items[promptId];
    if (!item) return { state: "missing", message: "ComfyUI 队列与历史中均无此任务（可能已被清空）" };
    if (item.status?.status_str === "error") {
      return { state: "error", message: describeComfyFailure(item.status) };
    }
    if (item.status?.completed !== true && item.status?.status_str !== "success") return { state: "running" };
    const collected: ComfyOutputItem[] = [];
    for (const nodeOutput of Object.values(item.outputs ?? {})) {
      const mediaList = [...(nodeOutput.videos ?? []), ...(nodeOutput.gifs ?? []), ...(nodeOutput.images ?? []), ...(nodeOutput.audio ?? []), ...(nodeOutput.audios ?? [])];
      for (const media of mediaList) {
        if (!media?.filename) continue;
        collected.push({ filename: media.filename, subfolder: (media.subfolder ?? "").replace(/\\/g, "/"), type: media.type || "output" });
      }
    }
    collected.sort((a, b) => Number(a.type !== "output") - Number(b.type !== "output"));
    const outputs = collected.map(entry => entry.subfolder ? `${entry.subfolder}/${entry.filename}` : entry.filename);
    return { state: "completed", outputs, items: collected };
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    return { state: "missing", message: `ComfyUI 连接失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 通过 ComfyUI /view 接口读取生成文件（兼容 output/temp 及任意子目录）。 */
export async function fetchComfyOutput(item: ComfyOutputItem, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  const baseUrl = getComfySettings().baseUrl;
  const query = new URLSearchParams({ filename: item.filename, type: item.type || "output" });
  if (item.subfolder) query.set("subfolder", item.subfolder);
  try {
    const response = await fetch(`${baseUrl}/view?${query}`, { signal });
    if (response.ok) return new Uint8Array(await response.arrayBuffer());
  } catch { /* 回退到本地目录读取 */ }
  const { readFile } = await import("@super-agent-tv/file");
  const rel = item.subfolder ? `${item.subfolder}/${item.filename}` : item.filename;
  return readFile(comfyOutputPath(rel), { signal }).catch(() => undefined);
}

export function comfyOutputPath(fileName: string) {
  const { outputDir } = getComfySettings();
  const normalized = fileName.replace(/\\/g, "/");
  if (normalized.includes("..") || normalized.startsWith("/")) throw new Error("输出文件名无效");
  return join(outputDir, normalized);
}

export { generateComfyMedia, generateRegion, listComfyMediaModels } from "./generate";
