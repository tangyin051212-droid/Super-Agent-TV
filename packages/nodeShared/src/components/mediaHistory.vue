<template>
  <el-popover v-if="!disabled && replies.length" trigger="click" placement="bottom" width="min(360px, calc(100vw - 24px))" :showArrow="false">
    <template #reference><el-button text>Muse 回复</el-button></template>
    <div class="savedReplies nodrag nopan nowheel" tabindex="0" @pointerdown.stop @mousedown.stop @dblclick.stop @wheel.stop>
      <div v-for="task in replies" :key="task.taskId" class="savedReply">
        <strong>{{ task.timedOut ? "等待超时" : task.state === "succeeded" ? "生成完成" : task.state === "cancelled" ? "已取消" : task.state === "failed" ? "生成失败" : "生成中断" }}</strong>
        <div class="replyText">{{ task.replyText }}</div>
      </div>
    </div>
  </el-popover>
  <el-button :icon="IconHistory" :disabled="disabled" text title="历史记录" aria-label="历史记录" @click.stop="visible = true">历史记录</el-button>
  <el-dialog v-model="visible" :title="`${mediaType === 'image' ? '图片' : '视频'}历史记录`" width="min(760px, calc(100vw - 32px))" appendToBody destroyOnClose>
    <div v-loading="loading" class="mediaHistory nodrag nopan nowheel" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop>
      <el-alert v-if="loadError" type="error" :closable="false"><template #title><errorNotice :message="loadError" /></template></el-alert>
      <el-empty v-else-if="!loading && !items.length" description="暂无历史记录" />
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
import { ElAlert, ElButton, ElDialog, ElEmpty, ElLoading, ElPagination, ElPopover } from "element-plus";
import { IconHistory } from "@tabler/icons-vue";
import { useNodeFiles } from "@super-agent-tv/nodes-scaffold/workspaceFiles";
import { useNodePersistence } from "@super-agent-tv/nodes-scaffold/nodeDocument";
import type { NodeMediaValue } from "@super-agent-tv/nodes-scaffold/values";
import { useMediaPreview } from "../mediaPreview";
import { getMediaMimeType } from "../mediaTypes";
import type { NodeGenerationTask } from "../useNodeGeneration";

const props = defineProps<{ mediaType: "image" | "video"; current?: NodeMediaValue; disabled?: boolean }>();
const emit = defineEmits<{ select: [value: NodeMediaValue] }>();
const vLoading = ElLoading.directive;
const { id, node } = useNode();
const replies = computed(() => {
  const saved = node.data.mediaTask as NodeGenerationTask | NodeGenerationTask[] | undefined;
  return [saved ?? []].flat().filter(task => task?.providerId === "muse" && task.nodeId === id && task.mediaType === props.mediaType
    && task.state !== "running" && task.state !== "submitting" && task.replyText);
});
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
const previewUrl = files.useFileUrl(previewFile, () => { previewReadError.value = "历史文件读取失败，文件可能已被移动或删除"; }, true);
const { src: mediaSrc, preparing: preparingPreview, error: mediaError, handleError, handleLoaded } = useMediaPreview(previewUrl, () => props.mediaType);
const previewError = computed(() => previewReadError.value || mediaError.value);
watch([previewFile, mediaSrc], () => { previewReady.value = false; }, { flush: "sync" });

const getPersistence = useNodePersistence();

watch(() => props.disabled, disabled => { if (disabled) visible.value = false; });
watch([() => getPersistence?.()?.directory, () => getPersistence?.()?.canvasPath], () => { visible.value = false; });
watch(visible, async (open, _previous, onCleanup) => {
  const controller = new AbortController();
  let cancelled = false;
  onCleanup(() => { cancelled = true; controller.abort(); });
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
    const folders = await Promise.all(
      [...directories].map(folder => workspace.list(folder, controller.signal, { missingAsEmpty: true })),
    );
    if (cancelled) return;
    const entries = folders.flatMap(folder => folder.entries);
    const results = new Map<string, NodeMediaValue>();
    for (const entry of entries) {
      const mimeType = getMediaMimeType({ name: entry.name, type: "" });
      if (entry.type === "file" && mimeType?.startsWith(`${props.mediaType}/`)) {
        const url = entry.path.replaceAll("\\", "/");
        results.set(url, { url, mimeType });
      }
    }
    const current = props.current && { ...props.current, url: props.current.url.replaceAll("\\", "/") };
    if (current) results.set(current.url, current);
    items.value = [...results.values()].sort((left, right) => {
      if (current && left.url === current.url) return -1;
      if (current && right.url === current.url) return 1;
      return right.url.localeCompare(left.url, "zh-CN", { numeric: true });
    });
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
.savedReplies {
  max-height: min(320px, 50vh);
  overflow: auto;
  user-select: text;

  .savedReply {
    & + .savedReply { margin-top: 12px; }
    .replyText { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
  }
}

.mediaHistory {
  min-height: 300px;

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
