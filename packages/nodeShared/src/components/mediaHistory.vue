<template>
  <el-button :icon="IconHistory" :disabled="disabled" text title="历史记录" aria-label="历史记录" @click.stop="visible = true">历史记录</el-button>
  <el-dialog v-model="visible" :title="`${mediaType === 'image' ? '图片' : '视频'}历史记录`" width="min(760px, calc(100vw - 32px))" appendToBody destroyOnClose>
    <div v-loading="loading" class="mediaHistory nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop>
      <section v-if="reviews.length" class="reviewTasks" aria-label="可复查的原任务">
        <strong>复查原任务</strong>
        <p>仅取回原对话中的作品，不重新生成。取回后可预览并选择是否替换当前结果。</p>
        <div class="reviewList">
          <div v-for="task in reviews" :key="task.taskId" class="reviewItem">
            <span>{{ new Date(task.createdAt).toLocaleString('zh-CN') }} · {{ task.modelId }} · {{ task.taskId.slice(0, 8) }}</span>
            <span>{{ task.state === 'running' ? '查询中' : task.state === 'cancelled' ? '已停止等待' : '未取回' }} · {{ task.accepted ? '有发送记录' : '受理待确认' }}</span>
            <el-button size="small" :loading="checking === task.taskId" :disabled="disabled || !!checking" :aria-label="`复查原任务 ${task.taskId.slice(0, 8)}`" @click.stop="review(task)">复查原任务</el-button>
          </div>
        </div>
      </section>
      <el-alert v-if="reviewMessage" :type="reviewError ? 'warning' : 'success'" :closable="false" :title="reviewMessage" />
      <el-alert v-if="loadError" type="error" :closable="false"><template #title><errorNotice :message="loadError" /></template></el-alert>
      <el-empty v-else-if="!loading && !items.length && !reviews.length" description="暂无历史记录" />
      <template v-else-if="items.length">
        <div class="historyContent">
          <div class="historyList" aria-label="历史文件">
            <button
              v-for="item in pageItems"
              :key="item.url"
              type="button"
              class="historyItem"
              :class="{ selected: selected?.url === item.url }"
              :aria-pressed="selected?.url === item.url"
              :title="item.url"
              @click="selected = item">
              <span class="fileName">{{ item.url.split('/').at(-1) }}</span>
              <span v-if="item.url === current?.url.replaceAll('\\', '/')" class="currentLabel">当前结果</span>
            </button>
          </div>
          <div class="historyPreview" v-loading="!!selected && !previewReady && !previewError" :aria-busy="preparingPreview">
            <el-alert v-if="previewError" type="error" :closable="false"><template #title><errorNotice :message="previewError" /></template></el-alert>
            <img v-else-if="mediaSrc && mediaType === 'image'" :src="mediaSrc" alt="历史图片预览" @load="readPreview" @error="previewFailed" />
            <video v-else-if="mediaSrc" :src="mediaSrc" controls playsinline preload="auto" aria-label="历史视频预览" @loadeddata="readPreview" @error="previewFailed" />
          </div>
        </div>
        <el-pagination v-model:currentPage="page" :pageSize="pageSize" :total="items.length" layout="prev, pager, next" hideOnSinglePage />
      </template>
    </div>
    <template #footer>
      <el-button @click="visible = false">关闭</el-button>
      <el-button type="primary" :disabled="disabled || loading || !selected || !previewUrl || !previewReady || !!previewError" @click="selectOutput">设为当前结果</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import errorNotice from "./errorNotice.vue";
import { computed, ref, watch } from "vue";
import { useNode } from "@vue-flow/core";
import { ElAlert, ElButton, ElDialog, ElEmpty, ElLoading, ElPagination } from "element-plus";
import { IconHistory } from "@tabler/icons-vue";
import { useNodeFiles } from "@super-agent-tv/nodes-scaffold/workspaceFiles";
import { useNodePersistence } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import { listBrowserTasks, reviewBrowserTask, type BrowserReviewItem } from "@super-agent-tv/nodes-scaffold/nodeAi";
import type { NodeMediaValue } from "@super-agent-tv/nodes-scaffold/values";
import { useMediaPreview } from "../mediaPreview";
import { getMediaMimeType } from "../mediaTypes";

const props = defineProps<{ mediaType: "image" | "video"; current?: NodeMediaValue; disabled?: boolean }>();
const emit = defineEmits<{ select: [value: NodeMediaValue] }>();
const vLoading = ElLoading.directive;
const { id, node } = useNode();
const files = useNodeFiles();
const visible = ref(false);
const loading = ref(false);
const loadError = ref("");
const previewReadError = ref("");
const previewReady = ref(false);
const items = ref<NodeMediaValue[]>([]);
const selected = ref<NodeMediaValue>();
const page = ref(1);
const pageSize = 20;
const pageItems = computed(() => items.value.slice((page.value - 1) * pageSize, page.value * pageSize));
const previewFile = computed(() => visible.value ? selected.value : undefined);
watch(previewFile, () => { previewReadError.value = ""; }, { flush: "sync" });
// ACT: 目录列表仅保存路径，每页显示 20 条，只读取选中文件；海量目录需服务端分页时再扩展 list。
const previewUrl = files.useFileUrl(previewFile, () => { previewReadError.value = "历史文件读取失败，文件可能已被移动或删除"; }, true);
const { src: mediaSrc, preparing: preparingPreview, error: mediaError, handleError, handleLoaded } = useMediaPreview(previewUrl, () => props.mediaType);
const previewError = computed(() => previewReadError.value || mediaError.value);
watch([previewFile, mediaSrc], () => { previewReady.value = false; }, { flush: "sync" });

const getPersistence = useNodePersistence();
const reviews = ref<BrowserReviewItem[]>([]);
const checking = ref("");
const reviewMessage = ref("");
const reviewError = ref(false);
let session: AbortController | undefined;

async function review(task: BrowserReviewItem) {
  const context = getPersistence?.();
  const signal = session?.signal;
  if (!signal || signal.aborted || !context || props.disabled || checking.value) return;
  checking.value = task.taskId;
  reviewMessage.value = "";
  try {
    const results = await reviewBrowserTask({ directory: context.directory, canvasPath: context.canvasPath, nodeId: id, mediaType: props.mediaType }, task.taskId, signal);
    signal.throwIfAborted();
    const current = getPersistence?.();
    if (current?.directory !== context.directory || current.canvasPath !== context.canvasPath) return;
    const recovered = results.filter(result => result.mediaType === props.mediaType).map(result => ({ url: result.path, mimeType: result.mimeType }));
    if (!recovered.length) throw new Error("未取回匹配的媒体文件");
    // 主动复查只更新同一原任务的终态，防止重开画布时自动覆盖用户当前选择。
    const saved = node.data.mediaTask;
    if (saved && !Array.isArray(saved) && saved.taskId === task.taskId && saved.nodeId === id &&
        saved.directory === context.directory && saved.canvasPath === context.canvasPath && saved.mediaType === props.mediaType) {
      saved.state = "succeeded";
      saved.applied = true;
      saved.resumable = false;
      delete saved.reviewable;
      await current.save(signal);
      signal.throwIfAborted();
    }
    reviews.value = reviews.value.filter(item => item.taskId !== task.taskId);
    items.value = [...recovered, ...items.value.filter(item => !recovered.some(file => file.url === item.url))];
    page.value = 1;
    selected.value = items.value[0];
    reviewError.value = false;
    reviewMessage.value = `已取回 ${task.taskId.slice(0, 8)} 的作品，当前节点输出保持不变。`;
  } catch (error) {
    if (!signal.aborted) {
      reviewError.value = true;
      reviewMessage.value = error instanceof Error ? error.message : "原任务复查失败，请稍后重试";
    }
  } finally {
    if (!signal.aborted) checking.value = "";
  }
}

watch(() => props.disabled, disabled => { if (disabled) visible.value = false; });
watch([() => getPersistence?.()?.directory, () => getPersistence?.()?.canvasPath], () => { visible.value = false; });
watch(visible, async (open, _previous, onCleanup) => {
  const controller = new AbortController();
  session = controller;
  let cancelled = false;
  onCleanup(() => { cancelled = true; controller.abort(); });
  reviews.value = [];
  checking.value = "";
  reviewMessage.value = "";
  items.value = [];
  selected.value = undefined;
  loadError.value = "";
  page.value = 1;
  if (!open) return;
  loading.value = true;
  try {
    const context = getPersistence?.();
    const workspace = files.getWorkspaceFiles();
    const directories = new Set([`assets/${id}`]);
    if (context) directories.add(files.nodeMediaOutputDirectory(id, props.mediaType));
    const [folders, tasks] = await Promise.all([
      Promise.all([...directories].map(folder => workspace.list(folder, controller.signal, { missingAsEmpty: true }))),
      context ? listBrowserTasks({ directory: context.directory, canvasPath: context.canvasPath, nodeId: id, mediaType: props.mediaType }, controller.signal).catch(() => {
        if (!cancelled) { reviewError.value = true; reviewMessage.value = "未能读取原任务列表，请重新打开历史记录。"; }
        return [];
      }) : [],
    ]);
    if (cancelled) return;
    reviews.value = tasks;
    const entries = folders.flatMap(folder => folder.entries);
    const results = new Map<string, NodeMediaValue>();
    for (const entry of entries) {
      const mimeType = getMediaMimeType({ name: entry.name, type: "" });
      if (entry.type === "file" && mimeType?.startsWith(`${props.mediaType}/`)) {
        const url = entry.path.replaceAll("\\", "/");
        results.set(url, { url, mimeType });
      }
    }
    // ACT: 副本使用新 ID，但当前结果仍可能引用原节点文件；只补当前结果，不继承原目录的全部历史。
    const current = props.current && { ...props.current, url: props.current.url.replaceAll("\\", "/") };
    if (current) results.set(current.url, current);
    items.value = [...results.values()].sort((left, right) => left.url.localeCompare(right.url, "zh-CN", { numeric: true }));
    selected.value = current ?? items.value[0];
    page.value = Math.floor(Math.max(0, items.value.findIndex(item => item.url === selected.value?.url)) / pageSize) + 1;
  } catch (error) {
    if (!cancelled) {
      const message = (error as { response?: { data?: { message?: string } } })?.response?.data?.message;
      loadError.value = message || (error instanceof Error ? error.message : "历史记录读取失败");
    }
  } finally {
    if (!cancelled) loading.value = false;
  }
});

function readPreview(event: Event) {
  previewReady.value = handleLoaded(event);
}

function previewFailed(event: Event) {
  previewReady.value = false;
  handleError(event);
}

function selectOutput() {
  if (props.disabled || loading.value || !selected.value || !previewUrl.value || !previewReady.value || previewError.value) return;
  emit("select", { ...selected.value });
  visible.value = false;
}
</script>

<style scoped lang="scss">
.mediaHistory {
  min-height: 300px;

  .reviewTasks {
    margin-bottom: 16px;
    p { margin: 5px 0 10px; color: var(--el-text-color-secondary); font-size: 13px; }
  }
  .reviewList { max-height: 160px; overflow: auto; }
  .reviewItem {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 12px;
    padding: 8px 2px;
    font-size: 13px;
    border-top: 1px solid var(--el-border-color-lighter);
    span:first-child { flex: 1 1 260px; overflow-wrap: anywhere; }
    span + span { color: var(--el-text-color-secondary); }
  }
  .historyContent {
    display: grid;
    grid-template-columns: minmax(140px, 1fr) minmax(0, 2fr);
    gap: 16px;

    .historyList {
      height: 360px;
      overflow: auto;

      .historyItem {
        display: block;
        width: 100%;
        padding: 10px;
        border: 1px solid transparent;
        border-radius: var(--el-border-radius-base);
        background: transparent;
        color: var(--el-text-color-primary);
        font: inherit;
        text-align: left;
        cursor: pointer;

        &:hover { background: var(--el-fill-color-light); }
        &.selected { border-color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
        &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: -2px; }
        .fileName { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .currentLabel { color: var(--el-color-primary); font-size: 12px; }
      }
    }

    .historyPreview {
      display: grid;
      place-items: center;
      height: 360px;
      min-width: 0;
      background: var(--el-fill-color-light);
      border-radius: var(--el-border-radius-base);

      img, video { width: 100%; max-height: 360px; object-fit: contain; }
    }
  }

  .el-pagination { justify-content: center; margin-top: 16px; }
}
</style>
