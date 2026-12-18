import { computed, onScopeDispose, ref, watch, type ComputedRef, type Ref } from "vue";
import type { NodeGenerationProgress } from "@super-agent-tv/nodes-scaffold/nodeAi";
import type { MediaToolResultState } from "./mediaTools";

/** 无精确百分比的本地处理（转文字、 ffmpeg 剪辑等）：按耗时平滑估算，只前进不后退。 */
export function useEstimatedProgress(active: Readonly<Ref<boolean>>, label: string, tau = 12) {
  const nowTick = ref(Date.now());
  let startedAt = 0;
  let shownPercent = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  watch(active, value => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    shownPercent = 0;
    if (!value) return;
    startedAt = nowTick.value = Date.now();
    timer = setInterval(() => { nowTick.value = Date.now(); }, 500);
  }, { immediate: true });
  onScopeDispose(() => { if (timer !== undefined) clearInterval(timer); });

  const progress = computed<NodeGenerationProgress | null>(() => {
    if (!active.value) return null;
    const elapsedSec = Math.max(0, Math.floor((nowTick.value - startedAt) / 1000));
    const estimated = Math.min(92, Math.max(4, Math.round(4 + 88 * (1 - Math.exp(-elapsedSec / tau)))));
    shownPercent = Math.max(shownPercent, estimated);
    return { stage: "generating", text: `${label} ${shownPercent}%`, percent: shownPercent, indeterminate: false, elapsedSec };
  });
  return { progress };
}

/**
 * 把素材处理任务（剪辑/变速/音效/人声分离等）转换成节点进度圆环数据：
 * 有精确百分比时直接展示；未知时按耗时平滑估算，且百分比只前进不后退。
 */
export function useToolProgress(task: ComputedRef<MediaToolResultState | undefined>, fallbackText = "正在处理音频…") {
  const nowTick = ref(Date.now());
  let startedAt = 0;
  let shownPercent = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const active = computed(() => !!task.value);

  watch(active, value => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    shownPercent = 0;
    if (!value) return;
    startedAt = nowTick.value = Date.now();
    timer = setInterval(() => { nowTick.value = Date.now(); }, 500);
  }, { immediate: true });
  onScopeDispose(() => { if (timer !== undefined) clearInterval(timer); });

  const progress = computed<NodeGenerationProgress | null>(() => {
    const state = task.value;
    if (!state) return null;
    const elapsedSec = Math.max(0, Math.floor((nowTick.value - startedAt) / 1000));
    if (state.cancelling) {
      return { stage: "saving", text: "正在取消…", percent: undefined, indeterminate: true, elapsedSec };
    }
    const label = state.label ? `正在${state.label}` : fallbackText;
    // 处理通常几秒到几十秒：tau 取 12s，最多估到 92，等待真实完成。
    const estimated = Math.min(92, Math.max(4, Math.round(4 + 88 * (1 - Math.exp(-elapsedSec / 12)))));
    const raw = typeof state.percent === "number" && Number.isFinite(state.percent)
      ? Math.max(0, Math.min(99, state.percent)) : estimated;
    shownPercent = Math.max(shownPercent, raw);
    return {
      stage: "generating",
      text: `${label} ${shownPercent}%`,
      detail: state.label,
      percent: shownPercent,
      indeterminate: false,
      elapsedSec,
    };
  });

  return { progress };
}