<template>
  <div class="modelSelectionPanel">
    <p class="description">拖动手柄或点击箭头调整分区和区内模型的顺序，置顶会把分区或模型排到所有分区的最前面，修改后自动保存。隐藏模型只会将它移出选择列表。</p>

    <div class="categoryBar" role="tablist" aria-label="模型分类">
      <button
        v-for="tab in categoryTabs"
        :key="tab.id"
        class="categoryTab"
        type="button"
        role="tab"
        :aria-selected="activeCategory === tab.id"
        @click="activeCategory = tab.id">
        <span>{{ tab.label }}</span>
        <span class="tabCount">{{ categoryCounts[tab.id].visible }} / {{ categoryCounts[tab.id].total }}</span>
      </button>
    </div>

    <div class="toolbar">
      <el-input
        v-model="searchQuery"
        class="searchInput"
        size="small"
        placeholder="搜索模型名称、ID 或分区…"
        aria-label="搜索模型"
        clearable />
      <div class="actions">
        <el-button size="small" :disabled="!hasCustomOrder || busy" @click="resetCategoryOrder">恢复默认排序</el-button>
        <el-button text size="small" :icon="IconRefresh" :loading="loading" :disabled="saving" @click="loadCatalog">刷新</el-button>
      </div>
    </div>

    <p v-if="query" class="sortHint">清空搜索后可调整分区和模型顺序。</p>
    <el-alert v-if="loadError" type="error" :closable="false" showIcon><template #title><errorNotice :message="loadError" /></template></el-alert>
    <div v-if="loading && !groups.length" class="emptyBox" role="status">正在加载模型列表…</div>
    <div v-else-if="!groups.length" class="emptyBox">当前分类下暂无可用模型，请先在左侧配置对应模型供应商或账号。</div>

    <div v-else :key="activeCategory" class="sortingPanel">
      <section class="groupPanel" aria-label="分区排序">
        <header class="listHeader">
          <h3>分区排序</h3>
          <button type="button" class="allGroups" :aria-pressed="!selectedGroup" @click="selectedGroup = ''">全部分区</button>
        </header>
        <orderList
          :items="groups"
          :selectedKey="selectedGroup"
          :filtered="!!query"
          :disabled="busy"
          aria-label="分区排序"
          @reorder="reorderGroups"
          @pin="pinGroup">
          <template #default="{ item }">
            <button
              type="button"
              class="groupButton"
              :aria-pressed="selectedGroup === item.key"
              @click="selectedGroup = item.key">
              <span>{{ item.label }}</span>
              <span class="groupCount">{{ item.visible }} / {{ item.models.length }}</span>
            </button>
          </template>
        </orderList>
      </section>

      <section class="modelPanel" aria-label="区内模型排序">
        <header class="listHeader">
          <h3>区内模型排序</h3>
          <div class="actions">
            <el-button text size="small" :disabled="!filteredGroups.length || busy" @click="setAllVisible(true)">
              {{ isFiltered ? "显示当前筛选" : "全部显示" }}
            </el-button>
            <el-button text size="small" :disabled="!filteredGroups.length || busy" @click="setAllVisible(false)">
              {{ isFiltered ? "隐藏当前筛选" : "全部隐藏" }}
            </el-button>
          </div>
        </header>
        <div v-if="!filteredGroups.length" class="emptyBox">没有符合筛选条件的模型。</div>
        <section v-for="group in filteredGroups" :key="group.key" class="modelGroup">
          <h4>{{ group.label }}</h4>
          <orderList
            :items="group.models"
            :filtered="!!query"
            :disabled="busy"
            :aria-label="group.label"
            @reorder="reorderModels"
            @pin="pinModel">
            <template #default="{ item }">
              <div class="modelMain" :class="{ hidden: item.hidden }">
                <div class="modelHeader">
                  <modelIcon :model="item.modelId" :size="17" class="modelRowIcon" />
                  <span>{{ item.label }}</span>
                  <el-tag v-if="item.hidden" size="small" effect="plain" type="warning">已隐藏</el-tag>
                </div>
                <code>{{ item.modelId }}</code>
              </div>
            </template>
            <template #after="{ item }">
              <el-switch
                :modelValue="!item.hidden"
                :disabled="busy"
                :aria-label="`${item.hidden ? '显示' : '隐藏'}模型 ${item.label}`"
                @change="value => setVisible([item.key], value === true)" />
            </template>
          </orderList>
        </section>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { ElMessage } from "element-plus";
import { IconRefresh } from "@tabler/icons-vue";
import { modelIcon } from "@super-agent-tv/model-icons";
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { groupNodeModels, modelSelectionKey } from "@super-agent-tv/node-shared/groupNodeModels";
import http from "@/lib/http";
import { modelSelectionSettings, saveModelSelection, type ModelSelectionCategory, type ModelSelectionSettings } from "@/stores/settings";
import orderList from "./orderList.vue";

type ApiModel = { providerId: string; providerLabel: string; modelId: string; label: string };
type ApiMediaModel = ApiModel & { type: "image" | "video" | "audio" };
type ApiRegionStatus = { regionModels?: Omit<ApiModel, "providerLabel">[] };
type CatalogItem = ApiModel & { key: string; type: ModelSelectionCategory };
type Catalog = Record<ModelSelectionCategory, CatalogItem[]>;

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });
const categoryTabs: Array<{ id: ModelSelectionCategory; label: string }> = [
  { id: "language", label: "文本模型" },
  { id: "image", label: "图片模型" },
  { id: "video", label: "视频模型" },
  { id: "audio", label: "音频模型" },
];

const activeCategory = ref<ModelSelectionCategory>("image");
const searchQuery = ref("");
const selectedGroup = ref("");
const loading = ref(false);
const saving = ref(false);
const busy = computed(() => loading.value || saving.value);
const loadError = ref("");
const catalog = ref<Catalog>({ language: [], image: [], video: [], audio: [] });

const categoryCounts = computed(() => {
  const counts = {} as Record<ModelSelectionCategory, { visible: number; total: number }>;
  for (const { id } of categoryTabs) {
    const items = catalog.value[id];
    const hidden = new Set(modelSelectionSettings.value.hidden?.[id]);
    counts[id] = { total: items.length, visible: items.filter(item => !hidden.has(item.key)).length };
  }
  return counts;
});

const order = computed(() => modelSelectionSettings.value.order?.[activeCategory.value] ?? []);
const groupOrder = computed(() => modelSelectionSettings.value.groupOrder?.[activeCategory.value] ?? []);
const hasCustomOrder = computed(() => !!(order.value.length || groupOrder.value.length));
const groups = computed(() => {
  const hidden = new Set(modelSelectionSettings.value.hidden?.[activeCategory.value]);
  const items = catalog.value[activeCategory.value].map(item => ({ ...item, hidden: hidden.has(item.key) }));
  return groupNodeModels(items, order.value, groupOrder.value).map(({ id, label, models }) => ({
    key: id, label, models, visible: models.filter(item => !item.hidden).length,
  }));
});

const query = computed(() => searchQuery.value.trim().toLowerCase());
const isFiltered = computed(() => Boolean(query.value || selectedGroup.value));
const filteredGroups = computed(() => {
  const selected = groups.value.filter(group => !selectedGroup.value || selectedGroup.value === group.key);
  if (!query.value) return selected;
  return selected.map(group => ({
    ...group,
    models: group.models.filter(item => [item.label, item.modelId, group.label, item.providerId].some(text => text.toLowerCase().includes(query.value))),
  })).filter(group => group.models.length);
});

watch(activeCategory, () => { selectedGroup.value = ""; });

async function loadCatalog() {
  if (loading.value) return;
  loading.value = true;
  loadError.value = "";
  try {
    const [languageModels, mediaModels, regionStatus] = await Promise.all([
      http<ApiModel[]>({ method: "GET", url: "/api/ai/models", params: { includeHidden: 1 } }),
      http<ApiMediaModel[]>({ method: "GET", url: "/api/ai/media/models", params: { includeHidden: 1 } }),
      http<ApiRegionStatus>({ method: "GET", url: "/api/comfy/status", params: { catalog: "region", includeHidden: 1 } })
        .catch(() => ({ regionModels: [] })),
    ]);
    const next: Catalog = { language: [], image: [], video: [], audio: [] };
    const seen = new Set<string>();
    function add(type: ModelSelectionCategory, item: ApiModel) {
      const key = modelSelectionKey(item.providerId, item.modelId);
      if (seen.has(`${type}:${key}`)) return;
      seen.add(`${type}:${key}`);
      next[type].push({
        key, type, providerId: item.providerId, providerLabel: item.providerLabel || item.providerId,
        modelId: item.modelId, label: item.label || item.modelId,
      });
    }
    for (const item of languageModels) add("language", item);
    for (const item of mediaModels) {
      if (item.type === "image" || item.type === "video" || item.type === "audio") add(item.type, item);
    }
    for (const item of regionStatus.regionModels ?? []) add("image", { ...item, providerLabel: "ComfyUI 本地" });
    catalog.value = next;
    if (!groups.value.some(group => group.key === selectedGroup.value)) selectedGroup.value = "";
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : "加载模型列表失败，请稍后重试";
  } finally {
    loading.value = false;
  }
}

async function persistSelection(changes: Partial<Record<keyof ModelSelectionSettings, string[]>>) {
  if (busy.value) return;
  const category = activeCategory.value;
  const next = { ...modelSelectionSettings.value };
  for (const field of ["hidden", "order", "groupOrder"] as const) {
    const keys = changes[field];
    if (!keys) continue;
    const bucket = { ...next[field] };
    if (keys.length) bucket[category] = keys;
    else delete bucket[category];
    next[field] = bucket;
  }
  saving.value = true;
  try {
    await saveModelSelection(next);
    return true;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存模型选择设置失败");
  } finally {
    saving.value = false;
  }
}

function setVisible(keys: string[], visible: boolean) {
  const hidden = new Set(modelSelectionSettings.value.hidden?.[activeCategory.value]);
  for (const key of keys) {
    if (visible) hidden.delete(key);
    else hidden.add(key);
  }
  return persistSelection({ hidden: [...hidden] });
}

function setAllVisible(visible: boolean) {
  return setVisible(filteredGroups.value.flatMap(group => group.models.map(item => item.key)), visible);
}

// 仅替换本次参与排序的项，保留其他分区和暂时离线的模型原有位置。
function mergeOrder(previous: string[], keys: string[]) {
  const changed = new Set(keys);
  let index = 0;
  const result = [...new Set(previous)].map(key => changed.has(key) ? keys[index++]! : key);
  return result.concat(keys.slice(index));
}

function reorderGroups(keys: string[]) {
  return persistSelection({ groupOrder: mergeOrder(groupOrder.value, keys) });
}

// 置顶要跨分区生效：分区顺序和区内模型顺序一起改写，节点默认模型才会真正选中它。
function pinModel(key: string) {
  const group = groups.value.find(item => item.models.some(model => model.key === key));
  if (!group) return;
  const nextOrder = [key, ...groups.value.flatMap(item => item.models.map(model => model.key)).filter(item => item !== key)];
  const nextGroups = [group.key, ...groups.value.map(item => item.key).filter(item => item !== group.key)];
  if (nextOrder.join("\u0000") === order.value.join("\u0000") && nextGroups.join("\u0000") === groupOrder.value.join("\u0000")) return;
  return persistSelection({ order: nextOrder, groupOrder: nextGroups });
}

function pinGroup(key: string) {
  const nextGroups = [key, ...groups.value.map(item => item.key).filter(item => item !== key)];
  if (nextGroups.join("\u0000") === groupOrder.value.join("\u0000")) return;
  return persistSelection({ groupOrder: nextGroups });
}

function reorderModels(keys: string[]) {
  // 首次调整区内顺序时固定当前分区顺序，避免旧版扁平排序把该分区带到最前面。
  return persistSelection({
    order: mergeOrder(order.value, keys),
    groupOrder: groupOrder.value.length ? groupOrder.value : groups.value.map(group => group.key),
  });
}

async function resetCategoryOrder() {
  if (await persistSelection({ order: [], groupOrder: [] })) await loadCatalog();
}

onMounted(loadCatalog);
watch(() => props.visible, visible => {
  if (visible) void loadCatalog();
});
</script>

<style lang="scss" scoped>
.modelSelectionPanel {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-size: 13px;
  color: var(--el-text-color-regular);

  .description, .sortHint {
    margin: 0;
    line-height: 1.6;
    color: var(--el-text-color-secondary);
  }

  .categoryTab, .groupButton, .allGroups {
    font: inherit;
    color: inherit;
    cursor: pointer;

    &:focus-visible {
      outline: 2px solid var(--el-color-primary);
      outline-offset: 1px;
    }
  }

  .categoryBar, .toolbar, .actions, .listHeader {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .categoryTab {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 12px;
    border: 1px solid var(--el-border-color);
    border-radius: var(--el-border-radius-base);
    background: var(--el-bg-color);

    &:hover {
      border-color: var(--el-color-primary-light-5);
    }

    &[aria-selected="true"] {
      border-color: var(--el-color-primary);
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);
    }

    .tabCount {
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }
  }

  .toolbar {
    justify-content: space-between;

    .searchInput {
      width: min(300px, 100%);
    }
  }

  .actions {
    gap: 4px;

    :deep(.el-button) {
      margin: 0;
    }
  }

  .emptyBox {
    padding: 36px 20px;
    text-align: center;
    color: var(--el-text-color-secondary);
  }

  .sortingPanel {
    display: grid;
    grid-template-columns: minmax(264px, 34%) minmax(0, 1fr);
    gap: 16px;
    align-items: start;

    .groupPanel, .modelPanel {
      border: 1px solid var(--el-border-color-lighter);
      border-radius: var(--el-border-radius-base);
      background: var(--el-bg-color);
      min-width: 0;
    }

    .listHeader {
      justify-content: space-between;
      padding: 8px 12px;
      min-height: 26px;

      h3 {
        margin: 0;
        font-size: 14px;
        font-weight: 600;
        color: var(--el-text-color-primary);
      }
    }

    .groupPanel {
      position: sticky;
      top: 0;
      max-height: calc(72vh - 64px);
      overflow-y: auto;

      .allGroups, .groupButton {
        border: 0;
        background: transparent;
        padding: 2px 0;

        &:hover, &[aria-pressed="true"] {
          color: var(--el-color-primary);
        }
      }

      .allGroups {
        font-size: 12px;
        min-height: 24px;
      }

      .groupButton {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        flex: 1;
        min-width: 0;
        min-height: 30px;
        text-align: start;
        overflow-wrap: anywhere;

        .groupCount {
          flex: none;
          font-size: 12px;
          color: var(--el-text-color-secondary);
          font-variant-numeric: tabular-nums;
        }
      }
    }

    .modelGroup {
      h4 {
        margin: 0;
        padding: 7px 12px;
        background: var(--el-fill-color-light);
        border-block-start: 1px solid var(--el-border-color-lighter);
        font-size: 13px;
        font-weight: 600;
        overflow-wrap: anywhere;
      }

      .modelMain {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;

        .modelHeader {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
          font-weight: 500;
          color: var(--el-text-color-primary);

          .modelRowIcon {
            flex: none;
          }
        }

        code {
          display: block;
          margin-top: 3px;
          color: var(--el-text-color-secondary);
          font-family: var(--el-font-family-mono, ui-monospace, monospace);
          font-size: 12px;
        }

        &.hidden .modelHeader {
          color: var(--el-text-color-secondary);
        }
      }
    }
  }

  @container (max-width: 390px) {
    .categoryBar {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));

      .categoryTab {
        flex-direction: column;
        gap: 2px;
        padding-inline: 4px;
      }
    }

    .sortingPanel {
      .modelGroup .modelMain {
        flex-basis: 70%;
      }

      .groupPanel .groupButton {
        flex-direction: column;
        align-items: start;
        gap: 2px;
      }
    }
  }

  @container (max-width: 680px) {
    .sortingPanel {
      grid-template-columns: minmax(0, 1fr);

      .groupPanel {
        position: static;
        max-height: none;
      }
    }
  }
}
</style>
