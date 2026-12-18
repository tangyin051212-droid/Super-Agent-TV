<template>
  <div class="modelSelectionPanel">
    <section class="panelIntro">
      <p class="description">
        控制各模型在画布节点与对话下拉列表中的<strong>显示状态</strong>与<strong>展示顺序</strong>。隐藏模型不会删除供应商配置或账号，仅从下拉选项中隐藏以减少选择干扰。
      </p>
    </section>

    <div class="categoryBar" role="tablist" aria-label="模型分类">
      <button
        v-for="tab in categoryTabs"
        :key="tab.id"
        class="categoryTab"
        type="button"
        role="tab"
        :aria-selected="activeCategory === tab.id"
        @click="activeCategory = tab.id">
        <span class="tabLabel">{{ tab.label }}</span>
        <span class="tabCount">{{ categoryCounts[tab.id].visible }} / {{ categoryCounts[tab.id].total }}</span>
      </button>
    </div>

    <div class="toolbar">
      <div class="filterGroup">
        <el-input
          v-model="searchQuery"
          class="searchInput"
          size="small"
          placeholder="搜索模型名称、ID 或供应商…"
          aria-label="搜索模型"
          clearable />
        <el-select
          v-model="selectedProvider"
          class="providerSelect"
          size="small"
          placeholder="全部供应商"
          aria-label="按供应商筛选"
          clearable>
          <el-option label="全部供应商" value="" />
          <el-option
            v-for="provider in providerOptions"
            :key="provider.id"
            :label="provider.label"
            :value="provider.id" />
        </el-select>
      </div>
      <div class="actionGroup">
        <el-button size="small" :disabled="!filteredItems.length || saving" @click="setAllVisible(true)">
          {{ isFiltered ? "显示当前筛选" : "全部显示" }}
        </el-button>
        <el-button size="small" :disabled="!filteredItems.length || saving" @click="setAllVisible(false)">
          {{ isFiltered ? "隐藏当前筛选" : "全部隐藏" }}
        </el-button>
        <el-button size="small" :disabled="!hasCustomOrder || saving" @click="resetCategoryOrder">
          恢复默认排序
        </el-button>
        <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="loadCatalog">刷新</el-button>
      </div>
    </div>

    <p v-if="isFiltered && filteredItems.length" class="sortHint">
      当前已开启筛选，清空搜索与供应商筛选后可拖拽或上下调整全局排序。
    </p>
    <p v-else-if="filteredItems.length > 1" class="sortHint">
      支持按住左侧手柄拖拽排序，或点击右侧置顶 / 上移 / 下移按钮调整在模型下拉框中的展示顺序。
    </p>

    <el-alert v-if="loadError" type="error" :closable="false" showIcon class="panelAlert"><template #title><errorNotice :message="loadError" /></template></el-alert>

    <div v-if="loading && !currentItems.length" class="emptyBox" role="status">正在加载模型列表…</div>
    <div v-else-if="!currentItems.length" class="emptyBox">
      当前分类下暂无可用模型，请先在左侧配置对应模型供应商或账号。
    </div>
    <div v-else-if="!filteredItems.length" class="emptyBox">
      没有符合筛选条件的模型。
    </div>

    <div v-else class="modelList" role="list" :aria-label="`${activeTabLabel}选项列表`">
      <div
        v-for="(item, index) in filteredItems"
        :key="item.key"
        class="modelRow"
        :class="{
          hidden: item.hidden,
          dragging: draggingKey === item.key,
          dragOver: dragOverKey === item.key && draggingKey !== item.key,
          draggable: canReorder,
        }"
        role="listitem"
        :draggable="canReorder"
        @dragstart="onDragStart(item.key, $event)"
        @dragover.prevent="onDragOver(item.key)"
        @dragleave="onDragLeave(item.key)"
        @drop.prevent="onDrop(item.key)"
        @dragend="onDragEnd">
        <span class="dragHandle" :class="{ disabled: !canReorder }" :title="canReorder ? '拖拽调整顺序' : '清空筛选后可拖拽排序'" aria-hidden="true">
          <IconGripVertical :size="16" />
        </span>

        <span class="rankIndex">{{ index + 1 }}</span>

        <div class="modelMain">
          <div class="modelHeader">
            <modelIcon :model="item.modelId" :size="18" class="modelRowIcon" />
            <span class="modelLabel">{{ item.label }}</span>
            <el-tag size="small" effect="plain" type="info">{{ item.providerLabel }}</el-tag>
            <el-tag v-if="item.hidden" size="small" effect="plain" type="warning">已隐藏</el-tag>
          </div>
          <div class="modelSub">
            <code class="modelId">{{ item.modelId }}</code>
          </div>
        </div>

        <div class="rowControls">
          <div v-if="canReorder" class="orderButtons">
            <el-button
              text
              size="small"
              :icon="IconArrowBarToUp"
              :disabled="index === 0 || saving"
              title="置顶"
              aria-label="置顶"
              @click="moveToTop(item.key)" />
            <el-button
              text
              size="small"
              :icon="IconArrowUp"
              :disabled="index === 0 || saving"
              title="上移"
              aria-label="上移"
              @click="moveStep(item.key, -1)" />
            <el-button
              text
              size="small"
              :icon="IconArrowDown"
              :disabled="index === filteredItems.length - 1 || saving"
              title="下移"
              aria-label="下移"
              @click="moveStep(item.key, 1)" />
          </div>
          <el-switch
            :modelValue="!item.hidden"
            :disabled="saving"
            :aria-label="`${item.hidden ? '显示' : '隐藏'}模型 ${item.label}`"
            @change="(value) => toggleModelVisible(item.key, value === true)" />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { computed, onMounted, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import {
  IconArrowBarToUp,
  IconArrowDown,
  IconArrowUp,
  IconGripVertical,
  IconRefresh,
} from "@tabler/icons-vue";
import { modelIcon } from "@super-agent-tv/model-icons";
import http from "@/lib/http";
import {
  modelSelectionSettings,
  saveModelSelection,
  type ModelSelectionCategory,
  type ModelSelectionSettings,
} from "@/stores/settings";

type CatalogItem = {
  key: string;
  category: ModelSelectionCategory;
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
};

type ApiLanguageModel = {
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
};

type ApiMediaModel = {
  providerId: string;
  providerLabel: string;
  modelId: string;
  label: string;
  type: "image" | "video" | "audio";
};

type ApiRegionStatus = {
  regionModels?: Array<{
    providerId: string;
    modelId: string;
    label: string;
  }>;
};

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const categoryTabs: Array<{ id: ModelSelectionCategory; label: string }> = [
  { id: "language", label: "文本模型" },
  { id: "image", label: "图片模型" },
  { id: "video", label: "视频模型" },
  { id: "audio", label: "音频模型" },
];

const activeCategory = ref<ModelSelectionCategory>("image");
const searchQuery = ref("");
const selectedProvider = ref("");
const loading = ref(false);
const saving = ref(false);
const loadError = ref("");
const catalogByCategory = ref<Record<ModelSelectionCategory, CatalogItem[]>>({
  language: [],
  image: [],
  video: [],
  audio: [],
});

const draggingKey = ref("");
const dragOverKey = ref("");

function makeKey(providerId: string, modelId: string) {
  return `${providerId}:${modelId}`;
}

function getHiddenSet(category: ModelSelectionCategory) {
  return new Set(modelSelectionSettings.value.hidden?.[category] ?? []);
}

function getOrderList(category: ModelSelectionCategory) {
  return modelSelectionSettings.value.order?.[category] ?? [];
}

function orderedItemsFor(category: ModelSelectionCategory) {
  const base = catalogByCategory.value[category] ?? [];
  const hiddenSet = getHiddenSet(category);
  const order = getOrderList(category);
  const rankMap = new Map<string, number>();
  order.forEach((key, index) => {
    if (!rankMap.has(key)) rankMap.set(key, index);
  });
  return base
    .map((item, originalIndex) => ({
      ...item,
      hidden: hiddenSet.has(item.key),
      originalIndex,
      rank: rankMap.has(item.key) ? rankMap.get(item.key)! : Number.MAX_SAFE_INTEGER,
    }))
    .sort((left, right) => (left.rank !== right.rank ? left.rank - right.rank : left.originalIndex - right.originalIndex));
}

const currentItems = computed(() => orderedItemsFor(activeCategory.value));

const activeTabLabel = computed(() => categoryTabs.find(tab => tab.id === activeCategory.value)?.label ?? "模型");

const categoryCounts = computed(() => {
  const summary: Record<ModelSelectionCategory, { visible: number; total: number }> = {
    language: { visible: 0, total: 0 },
    image: { visible: 0, total: 0 },
    video: { visible: 0, total: 0 },
    audio: { visible: 0, total: 0 },
  };
  for (const tab of categoryTabs) {
    const items = orderedItemsFor(tab.id);
    summary[tab.id] = {
      total: items.length,
      visible: items.filter(item => !item.hidden).length,
    };
  }
  return summary;
});

const providerOptions = computed(() => {
  const map = new Map<string, string>();
  for (const item of currentItems.value) {
    if (!map.has(item.providerId)) map.set(item.providerId, item.providerLabel);
  }
  return [...map.entries()].map(([id, label]) => ({ id, label }));
});

const isFiltered = computed(() => Boolean(searchQuery.value.trim() || selectedProvider.value));
const canReorder = computed(() => !isFiltered.value && currentItems.value.length > 1);
const hasCustomOrder = computed(() => getOrderList(activeCategory.value).length > 0);

const filteredItems = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  const provider = selectedProvider.value;
  return currentItems.value.filter(item => {
    if (provider && item.providerId !== provider) return false;
    if (!q) return true;
    return (
      item.label.toLowerCase().includes(q)
      || item.modelId.toLowerCase().includes(q)
      || item.providerLabel.toLowerCase().includes(q)
      || item.providerId.toLowerCase().includes(q)
    );
  });
});

watch(activeCategory, () => {
  selectedProvider.value = "";
  draggingKey.value = "";
  dragOverKey.value = "";
});

async function loadCatalog() {
  loading.value = true;
  loadError.value = "";
  try {
    const [languageModels, mediaModels, regionStatus] = await Promise.all([
      http<ApiLanguageModel[]>({ method: "GET", url: "/api/ai/models", params: { includeHidden: 1 } }),
      http<ApiMediaModel[]>({ method: "GET", url: "/api/ai/media/models", params: { includeHidden: 1 } }),
      http<ApiRegionStatus>({ method: "GET", url: "/api/comfy/status", params: { catalog: "region", includeHidden: 1 } })
        .catch(() => ({ regionModels: [] })),
    ]);

    const next: Record<ModelSelectionCategory, CatalogItem[]> = {
      language: [],
      image: [],
      video: [],
      audio: [],
    };
    const seen: Record<ModelSelectionCategory, Set<string>> = {
      language: new Set(),
      image: new Set(),
      video: new Set(),
      audio: new Set(),
    };

    const push = (item: CatalogItem) => {
      if (seen[item.category].has(item.key)) return;
      seen[item.category].add(item.key);
      next[item.category].push(item);
    };

    for (const item of Array.isArray(languageModels) ? languageModels : []) {
      push({
        key: makeKey(item.providerId, item.modelId),
        category: "language",
        providerId: item.providerId,
        providerLabel: item.providerLabel || item.providerId,
        modelId: item.modelId,
        label: item.label || item.modelId,
      });
    }

    for (const item of Array.isArray(mediaModels) ? mediaModels : []) {
      if (item.type !== "image" && item.type !== "video" && item.type !== "audio") continue;
      push({
        key: makeKey(item.providerId, item.modelId),
        category: item.type,
        providerId: item.providerId,
        providerLabel: item.providerLabel || item.providerId,
        modelId: item.modelId,
        label: item.label || item.modelId,
      });
    }

    for (const item of Array.isArray(regionStatus?.regionModels) ? regionStatus.regionModels : []) {
      push({
        key: makeKey(item.providerId, item.modelId),
        category: "image",
        providerId: item.providerId,
        providerLabel: "ComfyUI 本地",
        modelId: item.modelId,
        label: item.label || item.modelId,
      });
    }

    catalogByCategory.value = next;
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : "加载模型列表失败，请稍后重试";
  } finally {
    loading.value = false;
  }
}

async function persistSelection(updater: (draft: {
  hidden: Record<ModelSelectionCategory, string[]>;
  order: Record<ModelSelectionCategory, string[]>;
}) => void) {
  saving.value = true;
  try {
    const current = modelSelectionSettings.value;
    const draft: {
      hidden: Record<ModelSelectionCategory, string[]>;
      order: Record<ModelSelectionCategory, string[]>;
    } = {
      hidden: {
        language: [...(current.hidden?.language ?? [])],
        image: [...(current.hidden?.image ?? [])],
        video: [...(current.hidden?.video ?? [])],
        audio: [...(current.hidden?.audio ?? [])],
      },
      order: {
        language: [...(current.order?.language ?? [])],
        image: [...(current.order?.image ?? [])],
        video: [...(current.order?.video ?? [])],
        audio: [...(current.order?.audio ?? [])],
      },
    };
    updater(draft);
    const cleaned: ModelSelectionSettings = {
      hidden: Object.fromEntries(
        categoryTabs.flatMap(tab => (draft.hidden[tab.id].length ? [[tab.id, [...new Set(draft.hidden[tab.id])]]] : [])),
      ),
      order: Object.fromEntries(
        categoryTabs.flatMap(tab => (draft.order[tab.id].length ? [[tab.id, [...new Set(draft.order[tab.id])]]] : [])),
      ),
    };
    await saveModelSelection(cleaned);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存模型选择设置失败");
  } finally {
    saving.value = false;
  }
}

async function toggleModelVisible(key: string, visible: boolean) {
  const category = activeCategory.value;
  await persistSelection(draft => {
    const set = new Set(draft.hidden[category]);
    if (visible) set.delete(key);
    else set.add(key);
    draft.hidden[category] = [...set];
  });
}

async function setAllVisible(visible: boolean) {
  const category = activeCategory.value;
  const targetKeys = filteredItems.value.map(item => item.key);
  if (!targetKeys.length) return;
  await persistSelection(draft => {
    const set = new Set(draft.hidden[category]);
    for (const key of targetKeys) {
      if (visible) set.delete(key);
      else set.add(key);
    }
    draft.hidden[category] = [...set];
  });
}

async function applyReorderedKeys(keys: string[]) {
  const category = activeCategory.value;
  await persistSelection(draft => {
    draft.order[category] = keys;
  });
}

async function moveStep(key: string, delta: -1 | 1) {
  if (!canReorder.value) return;
  const keys = currentItems.value.map(item => item.key);
  const from = keys.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= keys.length) return;
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved!);
  await applyReorderedKeys(keys);
}

async function moveToTop(key: string) {
  if (!canReorder.value) return;
  const keys = currentItems.value.map(item => item.key);
  const from = keys.indexOf(key);
  if (from <= 0) return;
  const [moved] = keys.splice(from, 1);
  keys.unshift(moved!);
  await applyReorderedKeys(keys);
}

async function resetCategoryOrder() {
  const category = activeCategory.value;
  await persistSelection(draft => {
    draft.order[category] = [];
  });
  await loadCatalog();
}

function onDragStart(key: string, event: DragEvent) {
  if (!canReorder.value) return;
  draggingKey.value = key;
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
  }
}

function onDragOver(key: string) {
  if (!canReorder.value || !draggingKey.value) return;
  dragOverKey.value = key;
}

function onDragLeave(key: string) {
  if (dragOverKey.value === key) dragOverKey.value = "";
}

async function onDrop(targetKey: string) {
  const sourceKey = draggingKey.value;
  draggingKey.value = "";
  dragOverKey.value = "";
  if (!canReorder.value || !sourceKey || sourceKey === targetKey) return;
  const keys = currentItems.value.map(item => item.key);
  const from = keys.indexOf(sourceKey);
  const to = keys.indexOf(targetKey);
  if (from < 0 || to < 0 || from === to) return;
  const [moved] = keys.splice(from, 1);
  keys.splice(to, 0, moved!);
  await applyReorderedKeys(keys);
}

function onDragEnd() {
  draggingKey.value = "";
  dragOverKey.value = "";
}

onMounted(() => {
  void loadCatalog();
});

watch(() => props.visible, visible => {
  if (visible) void loadCatalog();
});
</script>

<style lang="scss" scoped>
.modelSelectionPanel {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.panelIntro {
  .description {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 13px;
    line-height: 1.6;
  }
}

.categoryBar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.categoryTab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 14px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--el-border-radius-base);
  background: var(--el-bg-color);
  color: var(--el-text-color-regular);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s, color 0.15s;

  &:hover {
    border-color: var(--el-color-primary-light-5);
    color: var(--el-text-color-primary);
  }

  &[aria-selected="true"] {
    border-color: var(--el-color-primary);
    background: var(--el-color-primary-light-9);
    color: var(--el-color-primary);
    font-weight: 500;
  }

  .tabCount {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  &[aria-selected="true"] .tabCount {
    color: var(--el-color-primary);
  }
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.filterGroup {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: 1 1 260px;

  .searchInput {
    width: min(240px, 100%);
  }

  .providerSelect {
    width: 170px;
  }
}

.actionGroup {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.sortHint {
  margin: -4px 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.panelAlert {
  margin-top: 2px;
}

.emptyBox {
  padding: 36px 20px;
  text-align: center;
  color: var(--el-text-color-secondary);
  font-size: 13px;
  border: 1px dashed var(--el-border-color);
  border-radius: var(--el-border-radius-base);
}

.modelList {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.modelRow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--el-border-radius-base);
  background: var(--el-bg-color);
  transition: opacity 0.15s, border-color 0.15s, background-color 0.15s;

  &.draggable {
    cursor: grab;
  }

  &:hover {
    border-color: var(--el-border-color);
    background: var(--el-fill-color-blank);
  }

  &.hidden {
    opacity: 0.56;
    background: var(--el-fill-color-lighter);
  }

  &.dragging {
    opacity: 0.4;
    cursor: grabbing;
  }

  &.dragOver {
    border-color: var(--el-color-primary);
    box-shadow: 0 0 0 1px var(--el-color-primary-light-5);
  }
}

.dragHandle {
  display: inline-flex;
  align-items: center;
  color: var(--el-text-color-placeholder);
  flex-shrink: 0;

  &.disabled {
    opacity: 0.35;
  }
}

.rankIndex {
  width: 24px;
  text-align: center;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.modelMain {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.modelHeader {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;

  .modelRowIcon {
    flex-shrink: 0;
  }

  .modelLabel {
    font-size: 14px;
    font-weight: 500;
    color: var(--el-text-color-primary);
    overflow-wrap: anywhere;
  }
}

.modelSub {
  .modelId {
    font-size: 12px;
    color: var(--el-text-color-secondary);
    font-family: var(--el-font-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
    overflow-wrap: anywhere;
  }
}

.rowControls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.orderButtons {
  display: inline-flex;
  align-items: center;
  gap: 2px;

  :deep(.el-button) {
    padding: 4px 6px;
    margin-left: 0;
  }
}
</style>
