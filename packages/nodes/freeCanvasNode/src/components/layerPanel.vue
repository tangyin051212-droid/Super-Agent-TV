<template>
  <Teleport :to="floatTarget || 'body'" :disabled="!isFloating || !floatTarget">
    <section
      ref="panelRoot"
      class="layerFloatPanel"
      :class="{ docked: !isFloating, floating: isFloating, collapsed: panelCollapsed }"
      :style="panelStyle"
      role="region"
      aria-label="图层面板"
      @pointerdown.stop
      @wheel.stop
    >
      <div class="panelHeader" :class="{ draggable: isFloating }" title="图层面板（类似 PS 图层逻辑：单击选中、Ctrl 多选、Shift 连选、右键菜单编组或合并）" @pointerdown="startPanelDrag" @dblclick="toggleFloatingMode">
        <div class="headerTitleGroup">
          <span class="panelTitle">图层</span>
          <span class="layerCount">{{ layers.length }}</span>
        </div>
        <div class="headerControls">
          <button
            type="button"
            class="headerButton shortcutSettingsButton"
            :title="shortcutSettingsTitle"
            aria-label="图层快捷键设置"
            @click.stop="emit('openShortcutSettings')"
          >
            <icon-keyboard :size="14" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="headerButton dockToggleButton"
            :class="{ active: !isFloating }"
            :title="isFloating ? '镶嵌到界面右下角（停靠在右侧栏底部）' : '当前已镶嵌在右下角（点击切换为悬浮面板）'"
            aria-label="切换图层面板镶嵌或悬浮"
            :aria-pressed="!isFloating"
            @click.stop="toggleFloatingMode"
          >
            <icon-pinned v-if="!isFloating" :size="13" aria-hidden="true" />
            <icon-pin v-else :size="13" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="headerButton collapsePanelButton"
            :title="panelCollapsed ? '展开图层面板' : '折叠图层面板'"
            :aria-label="panelCollapsed ? '展开图层面板' : '折叠图层面板'"
            :aria-expanded="!panelCollapsed"
            @click.stop="panelCollapsed = !panelCollapsed"
          >
            <icon-chevron-down v-if="!panelCollapsed" :size="14" aria-hidden="true" />
            <icon-chevron-up v-else :size="14" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div v-if="!panelCollapsed" class="panelBody">
        <div class="opacityRow" @pointerdown="emit('beginAdjust')">
          <span class="fieldLabel">不透明度</span>
          <el-slider
            class="opacitySlider"
            :modelValue="opacityPercent"
            :min="0"
            :max="100"
            size="small"
            aria-label="图层不透明度"
            :disabled="busy || !activeLayerLayer"
            @update:modelValue="handleOpacityUpdate"
          />
          <span class="opacityValue">{{ opacityPercent }}%</span>
        </div>

        <div class="layerList" role="listbox" aria-label="图层列表" aria-multiselectable="true">
          <template v-for="row in layerRows" :key="row.key">
            <div
              v-if="row.type === 'group'"
              class="groupItem"
              :data-group-id="row.groupId"
              @click="emit('selectIndices', row.groupIndices.filter(i => i > 0))"
              @contextmenu.prevent.stop="openContextMenu($event, 'group', row)"
            >
              <button
                type="button"
                class="groupChevronButton"
                :title="row.collapsed ? '展开编组' : '折叠编组'"
                :aria-label="`展开或折叠编组 ${row.groupName}`"
                :aria-expanded="!row.collapsed"
                @click.stop="toggleGroupCollapse(row.groupId)"
              >
                <icon-chevron-down class="chevronIcon" :class="{ rotated: row.collapsed }" :size="12" aria-hidden="true" />
              </button>
              <icon-folder-open v-if="!row.collapsed" class="groupFolderIcon" :size="14" aria-hidden="true" />
              <icon-folder v-else class="groupFolderIcon" :size="14" aria-hidden="true" />
              <input
                v-if="renamingGroupId === row.groupId"
                v-model="renamingGroupName"
                class="renameInput"
                type="text"
                maxlength="120"
                aria-label="编组名称"
                @click.stop
                @pointerdown.stop
                @keyup.enter="finishRenameGroup"
                @keyup.esc.stop="cancelRenameGroup"
                @blur="finishRenameGroup"
              />
              <span v-else class="groupName" :title="`${row.groupName}（双击重命名编组）`" @dblclick.stop="startRenameGroup(row)">{{ row.groupName }}</span>
              <button
                type="button"
                class="rowIconButton groupEyeButton"
                :title="row.groupAllHidden ? '显示整组图层' : '隐藏整组图层'"
                :aria-label="`显示或隐藏编组 ${row.groupName}`"
                :disabled="busy"
                @click.stop="emit('toggleGroupHidden', row.groupId)"
              >
                <icon-eye-off v-if="row.groupAllHidden" :size="13" aria-hidden="true" />
                <icon-eye v-else :size="13" aria-hidden="true" />
              </button>
            </div>

            <div
              v-else-if="row.layer"
              class="layerItem"
              :class="{ active: activeLayer === row.index, selected: selectedSet.has(row.layer.id), locked: row.layer.locked, hiddenLayer: row.layer.hidden, indented: row.indented }"
              role="option"
              :aria-selected="selectedSet.has(row.layer.id)"
              :data-layer-id="row.layer.id"
              @pointerdown="keepPanelFocus"
              @click="handleRowClick($event, row)"
              @dblclick.stop="startRenameLayer(row.index)"
              @contextmenu.prevent.stop="openContextMenu($event, 'layer', row)"
            >
              <button
                type="button"
                class="rowIconButton visibilityLayerButton"
                :title="row.layer.hidden ? '显示图层' : '隐藏图层'"
                :aria-label="`显示或隐藏图层 ${row.layer.name}`"
                :aria-pressed="!row.layer.hidden"
                :disabled="busy"
                @click.stop="emit('toggleHidden', row.index)"
              >
                <icon-eye v-if="!row.layer.hidden" :size="14" aria-hidden="true" />
                <icon-eye-off v-else :size="14" aria-hidden="true" />
              </button>
              <span class="layerThumbWrap" title="双击编辑图层像素（填充 / 擦除）" @dblclick.stop="handleThumbDoubleClick($event, row)">
                <img v-if="thumbnails[row.layer.id]" class="layerThumb" :src="thumbnails[row.layer.id]" alt="" draggable="false" />
              </span>
              <div class="layerInfo">
                <input
                  v-if="renamingLayerId === row.layer.id"
                  v-model="renamingLayerName"
                  class="renameInput layerRenameInput"
                  type="text"
                  maxlength="120"
                  aria-label="图层名称"
                  @click.stop
                  @dblclick.stop
                  @pointerdown.stop
                  @keyup.enter="finishRenameLayer(row.index)"
                  @keyup.esc.stop="cancelRenameLayer"
                  @blur="finishRenameLayer(row.index)"
                />
                <span v-else class="layerName" :title="row.layer.name"><span v-if="regionBadge(row.layer)" class="regionBadge">{{ regionBadge(row.layer) }}</span>{{ row.layer.name }}</span>
              </div>
              <button
                v-if="row.layer.locked"
                type="button"
                class="rowIconButton lockLayerButton rowLockBadge"
                title="图层已固定（点击取消固定解锁）"
                :aria-label="`取消固定图层 ${row.layer.name}`"
                :aria-pressed="true"
                @click.stop="emit('toggleLock', row.index)"
              >
                <icon-lock :size="12" aria-hidden="true" />
              </button>
            </div>
          </template>
        </div>

        <div class="layerBottomBar" role="toolbar" aria-label="图层工具栏">
          <button
            type="button"
            class="barIconButton lockActiveButton"
            :class="{ active: !!activeLayerLayer?.locked }"
            :title="activeLayerLayer?.locked ? '取消固定当前图层（解锁）' : '固定当前图层（锁定位置与编辑）'"
            aria-label="固定当前图层"
            :aria-pressed="!!activeLayerLayer?.locked"
            :disabled="!activeLayerLayer"
            @click="emit('toggleLock', activeLayer)"
          >
            <icon-lock v-if="activeLayerLayer?.locked" :size="14" aria-hidden="true" />
            <icon-lock-open v-else :size="14" aria-hidden="true" />
          </button>
          <button type="button" class="barIconButton duplicateLayerButton" title="复制图层" aria-label="复制图层" :disabled="busy || !activeLayerLayer" @click="emit('duplicate')">
            <icon-copy :size="14" aria-hidden="true" />
          </button>
          <button type="button" class="barIconButton" title="上移一层" aria-label="上移一层" :disabled="busy || !canMoveUp" @click="emit('reorder', 'up')">
            <icon-chevron-up :size="14" aria-hidden="true" />
          </button>
          <button type="button" class="barIconButton" title="下移一层" aria-label="下移一层" :disabled="busy || !canMoveDown" @click="emit('reorder', 'down')">
            <icon-chevron-down :size="14" aria-hidden="true" />
          </button>
          <span class="barSpacer" />
          <button type="button" class="barIconButton addLayerButton" title="新建图层（新建一个图层选框）" aria-label="新建图层" :disabled="busy" @click="emit('add')">
            <icon-plus :size="15" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="barIconButton deleteLayerButton"
            title="删除图层（背景层不可删除）"
            aria-label="删除图层"
            :disabled="busy || activeLayer <= 0 || layers.length <= 1 || !!activeLayerLayer?.locked"
            @click="emit('remove')"
          >
            <icon-trash :size="14" aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  </Teleport>

  <Teleport to="body">
    <div
      v-if="contextMenu"
      ref="contextMenuEl"
      class="layerContextMenu"
      :style="{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }"
      role="menu"
      aria-label="图层上下文菜单"
      @pointerdown.stop
      @contextmenu.prevent.stop
    >
      <template v-if="contextMenu.kind === 'layer'">
        <button type="button" class="menuItem groupMenuItem" role="menuitem" :disabled="selectedNonBackgroundCount < 2" @click="runMenuAction(() => emit('group'))">
          <span class="menuLabel">编组</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.group) }}</span>
        </button>
        <button type="button" class="menuItem ungroupMenuItem" role="menuitem" :disabled="!selectedGroupIds.length" @click="runMenuAction(() => emit('ungroup'))">
          <span class="menuLabel">取消编组</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.ungroup) }}</span>
        </button>
        <div class="menuDivider" role="separator" />
        <button type="button" class="menuItem mergeDownMenuItem" role="menuitem" :disabled="!canMergeDown" @click="runMenuAction(() => emit('mergeDown'))">
          <span class="menuLabel">向下合并</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.mergeDown) }}</span>
        </button>
        <button type="button" class="menuItem mergeSelectedMenuItem" role="menuitem" :disabled="selectedIndices.length < 2" @click="runMenuAction(() => emit('mergeSelected'))">
          <span class="menuLabel">合并所选图层</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.mergeSelected) }}</span>
        </button>
        <button type="button" class="menuItem mergeVisibleMenuItem" role="menuitem" :disabled="visibleMergeableCount < 2" @click="runMenuAction(() => emit('mergeVisible'))">
          <span class="menuLabel">合并可见图层</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.mergeVisible) }}</span>
        </button>
        <div class="menuDivider" role="separator" />
        <button type="button" class="menuItem" role="menuitem" :disabled="busy || !activeLayerLayer" @click="runMenuAction(() => emit('duplicate'))">
          <span class="menuLabel">复制图层</span>
        </button>
        <button type="button" class="menuItem lockMenuItem" role="menuitem" :disabled="!activeLayerLayer" @click="runMenuAction(() => emit('toggleLock', activeLayer))">
          <span class="menuLabel">{{ activeLayerLayer?.locked ? '取消固定图层' : '固定图层' }}</span>
        </button>
        <button
          type="button"
          class="menuItem dangerMenuItem"
          role="menuitem"
          :disabled="busy || activeLayer <= 0 || layers.length <= 1 || !!activeLayerLayer?.locked"
          @click="runMenuAction(() => emit('remove'))"
        >
          <span class="menuLabel">删除图层</span>
        </button>
      </template>
      <template v-else>
        <button type="button" class="menuItem" role="menuitem" @click="runMenuAction(() => emit('toggleGroupHidden', contextMenu!.groupId))">
          <span class="menuLabel">切换整组显隐</span>
        </button>
        <button type="button" class="menuItem ungroupMenuItem" role="menuitem" @click="runMenuAction(() => emit('ungroupGroup', contextMenu!.groupId))">
          <span class="menuLabel">取消编组</span><span class="menuShortcut">{{ layerShortcutLabel(shortcuts.ungroup) }}</span>
        </button>
      </template>
    </div>
  </Teleport>

  <Teleport to="body">
    <div
      v-if="thumbEditor && thumbTargetLayer"
      ref="thumbEditorEl"
      class="layerThumbEditPopover"
      :style="{ left: `${thumbEditor.x}px`, top: `${thumbEditor.y}px` }"
      role="region"
      aria-label="图层像素编辑面板"
      @pointerdown.stop
      @dblclick.stop
      @contextmenu.prevent.stop
    >
      <div class="popoverHeader">
        <div class="popoverTitle">
          <span class="popoverTitleText">图层编辑</span>
          <span class="popoverLayerName">{{ thumbTargetLayer.name }}</span>
        </div>
        <button type="button" class="popoverCloseButton" aria-label="关闭图层编辑面板" title="关闭" @click="closeThumbEditor">×</button>
      </div>
      <div class="popoverBody">
        <div class="fillColorRow">
          <span class="popoverFieldLabel">填充颜色</span>
          <div class="fillColorControls">
            <input
              type="color"
              class="fillColorPicker"
              :value="fillColor"
              aria-label="填充颜色选择"
              title="选择填充颜色"
              :disabled="busy"
              @input="onFillColorPickerInput"
            />
            <input
              type="text"
              class="fillColorHexInput"
              :value="fillColor"
              maxlength="7"
              aria-label="填充颜色色值"
              placeholder="#ff0000"
              :disabled="busy"
              @input="onFillColorTextInput"
              @change="commitFillColorText"
              @keyup.enter="commitFillColorText"
            />
          </div>
        </div>

        <div class="currentSelectionPixels">
          <h4>当前选区像素</h4>
          <p class="popoverScopeHint">作用于：{{ thumbScopeLabel }}</p>
          <div class="selectionActions">
            <button type="button" class="selectionActionButton fillSelectionButton" :disabled="busy || !!thumbTargetLayer.locked" @click="handlePopoverFill">填充</button>
            <button type="button" class="selectionActionButton eraseSelectionButton" :disabled="busy || !!thumbTargetLayer.locked" @click="handlePopoverErase">擦除</button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onScopeDispose, ref, watch } from "vue";
import { ElSlider } from "element-plus";
import {
  IconChevronDown, IconChevronUp, IconCopy, IconEye, IconEyeOff, IconFolder, IconFolderOpen, IconKeyboard,
  IconLock, IconLockOpen, IconPin, IconPinned, IconPlus, IconTrash,
} from "@tabler/icons-vue";
import type { Layer } from "./canvasEditing";
import { layerShortcutLabel, type FreeCanvasShortcuts } from "./layerShortcuts";

const props = defineProps<{
  layers: Layer[];
  activeLayer: number;
  selectedLayerIds: string[];
  shortcuts: FreeCanvasShortcuts;
  busy: boolean;
  previewVersion?: number;
  floatTarget?: HTMLElement | null;
  regions?: { id: string; x: number; y: number; width: number; height: number }[];
  backgroundImage?: HTMLCanvasElement | null;
  stageCanvas?: HTMLCanvasElement | null;
}>();

const emit = defineEmits<{
  rowSelect: [index: number, mode: "single" | "toggle" | "range"];
  selectIndices: [indices: number[]];
  add: [];
  duplicate: [];
  remove: [];
  reorder: [mode: "up" | "down"];
  toggleHidden: [index: number];
  toggleLock: [index: number];
  renameLayer: [index: number, name: string];
  beginAdjust: [];
  updateOpacity: [value: number];
  group: [];
  ungroup: [];
  ungroupGroup: [groupId: string];
  renameGroup: [groupId: string, name: string];
  toggleGroupHidden: [groupId: string];
  mergeDown: [];
  mergeSelected: [];
  mergeVisible: [];
  openShortcutSettings: [];
  fillPixels: [index: number, hexColor: string];
  erasePixels: [index: number];
}>();

type LayerRow = {
  key: string;
  type: "group" | "layer";
  index: number;
  layer?: Layer;
  groupId: string;
  groupName: string;
  groupIndices: number[];
  collapsed: boolean;
  groupAllHidden: boolean;
  indented: boolean;
};

type ContextMenuState = { x: number; y: number; kind: "layer" | "group"; index: number; groupId: string };

const panelRoot = ref<HTMLElement>();
const isFloating = ref(false);
const panelCollapsed = ref(false);
const panelPosition = ref<{ x: number; y: number } | null>(null);
const collapsedGroupIds = ref<string[]>([]);
const renamingLayerId = ref("");
const renamingLayerName = ref("");
const renamingGroupId = ref("");
const renamingGroupName = ref("");
const thumbnails = ref<Record<string, string>>({});
const contextMenu = ref<ContextMenuState | null>(null);
const contextMenuEl = ref<HTMLElement>();
type ThumbEditorState = { layerId: string; index: number; x: number; y: number };
const thumbEditor = ref<ThumbEditorState | null>(null);
const thumbEditorEl = ref<HTMLElement>();
const fillColor = ref("#ff0000");
const thumbTargetLayer = computed(() => thumbEditor.value ? props.layers[thumbEditor.value.index] : undefined);
const thumbScopeLabel = computed(() => {
  const layer = thumbTargetLayer.value;
  if (!layer) return "";
  if (layer.regionId && props.regions) {
    const index = props.regions.findIndex(region => region.id === layer.regionId);
    if (index >= 0) return `选区 ${index + 1}（当前选区）`;
  }
  return `图层「${layer.name}」全部像素`;
});

const panelStyle = computed(() => {
  if (!isFloating.value) return {};
  if (panelPosition.value) return { left: `${panelPosition.value.x}px`, top: `${panelPosition.value.y}px` };
  return { right: "14px", bottom: "14px" };
});
const shortcutSettingsTitle = computed(() => [
  "图层快捷键设置（在「设置 → 通用设置」中修改）",
  `编组 ${layerShortcutLabel(props.shortcuts.group)} · 取消编组 ${layerShortcutLabel(props.shortcuts.ungroup)}`,
  `向下合并 ${layerShortcutLabel(props.shortcuts.mergeDown)} · 合并所选 ${layerShortcutLabel(props.shortcuts.mergeSelected)}`,
  `合并可见 ${layerShortcutLabel(props.shortcuts.mergeVisible)}`,
].join("\n"));

const activeLayerLayer = computed(() => props.layers[props.activeLayer]);
const opacityPercent = computed(() => Math.round((activeLayerLayer.value?.opacity ?? 1) * 100));
const selectedSet = computed(() => new Set(props.selectedLayerIds));
const selectedIndices = computed(() => props.layers.map((layer, index) => selectedSet.value.has(layer.id) ? index : -1).filter(index => index >= 0));
const selectedNonBackgroundCount = computed(() => selectedIndices.value.filter(index => index > 0).length);
const selectedGroupIds = computed(() => {
  const groups = new Set<string>();
  const sourceIds = props.selectedLayerIds.length ? selectedSet.value : new Set(activeLayerLayer.value ? [activeLayerLayer.value.id] : []);
  for (const layer of props.layers) {
    if (layer.groupId && sourceIds.has(layer.id)) groups.add(layer.groupId);
  }
  return [...groups];
});
const visibleMergeableCount = computed(() => props.layers.filter(layer => !layer.hidden && !layer.locked).length);
const canMoveUp = computed(() => {
  const layer = activeLayerLayer.value;
  return !!layer && props.activeLayer > 0 && props.activeLayer < props.layers.length - 1 && !layer.locked;
});
const canMoveDown = computed(() => {
  const layer = activeLayerLayer.value;
  return !!layer && props.activeLayer > 1 && !layer.locked;
});
const canMergeDown = computed(() => {
  const active = activeLayerLayer.value;
  const below = props.layers[props.activeLayer - 1];
  return !!active && !!below && props.activeLayer > 0 && !active.locked && !below.locked;
});

const layerRows = computed<LayerRow[]>(() => {
  const rows: LayerRow[] = [];
  const visitedGroups = new Set<string>();
  for (let index = props.layers.length - 1; index >= 0; index--) {
    const layer = props.layers[index]!;
    if (layer.groupId) {
      if (visitedGroups.has(layer.groupId)) continue;
      visitedGroups.add(layer.groupId);
      const groupIndices: number[] = [];
      for (let j = props.layers.length - 1; j >= 0; j--) {
        if (props.layers[j]!.groupId === layer.groupId) groupIndices.push(j);
      }
      const collapsed = collapsedGroupIds.value.includes(layer.groupId);
      rows.push({
        key: `group:${layer.groupId}`,
        type: "group",
        index: -1,
        groupId: layer.groupId,
        groupName: layer.groupName || "编组",
        groupIndices,
        collapsed,
        groupAllHidden: groupIndices.every(j => !!props.layers[j]!.hidden),
        indented: false,
      });
      if (!collapsed) {
        for (const j of groupIndices) {
          const member = props.layers[j]!;
          rows.push({
            key: member.id,
            type: "layer",
            index: j,
            layer: member,
            groupId: member.groupId ?? "",
            groupName: member.groupName ?? "",
            groupIndices,
            collapsed: false,
            groupAllHidden: false,
            indented: true,
          });
        }
      }
      continue;
    }
    rows.push({
      key: layer.id,
      type: "layer",
      index,
      layer,
      groupId: "",
      groupName: "",
      groupIndices: [],
      collapsed: false,
      groupAllHidden: false,
      indented: false,
    });
  }
  return rows;
});

function regionBadge(layer: Layer): string {
  if (!layer.regionId || !props.regions) return "";
  const index = props.regions.findIndex(region => region.id === layer.regionId);
  return index >= 0 ? `框${index + 1}` : "";
}

function keepPanelFocus(event: PointerEvent) {
  if (event.target instanceof Element && event.target.closest("input, button")) return;
  event.preventDefault();
}

function handleRowClick(event: MouseEvent, row: LayerRow) {
  if (event.shiftKey) emit("rowSelect", row.index, "range");
  else if (event.ctrlKey || event.metaKey) emit("rowSelect", row.index, "toggle");
  else emit("rowSelect", row.index, "single");
}

function toggleGroupCollapse(groupId: string) {
  collapsedGroupIds.value = collapsedGroupIds.value.includes(groupId)
    ? collapsedGroupIds.value.filter(id => id !== groupId)
    : [...collapsedGroupIds.value, groupId];
}

function handleOpacityUpdate(value: number | number[]) {
  const raw = Array.isArray(value) ? value[0] ?? 0 : value;
  emit("updateOpacity", Math.max(0, Math.min(100, raw)) / 100);
}

function startRenameLayer(index: number) {
  const layer = props.layers[index];
  if (!layer) return;
  renamingGroupId.value = "";
  renamingLayerId.value = layer.id;
  renamingLayerName.value = layer.name;
  void nextTick(() => {
    const input = panelRoot.value?.querySelector<HTMLInputElement>(".layerRenameInput");
    input?.focus();
    input?.select();
  });
}

function finishRenameLayer(index: number) {
  if (!renamingLayerId.value) return;
  const layer = props.layers[index];
  const name = renamingLayerName.value.trim().slice(0, 120);
  renamingLayerId.value = "";
  if (layer && name) emit("renameLayer", index, name);
}

function cancelRenameLayer() {
  renamingLayerId.value = "";
}

function startRenameGroup(row: LayerRow) {
  renamingLayerId.value = "";
  renamingGroupId.value = row.groupId;
  renamingGroupName.value = row.groupName;
  void nextTick(() => {
    const input = panelRoot.value?.querySelector<HTMLInputElement>(".renameInput");
    input?.focus();
    input?.select();
  });
}

function finishRenameGroup() {
  if (!renamingGroupId.value) return;
  const groupId = renamingGroupId.value;
  const name = renamingGroupName.value.trim().slice(0, 120);
  renamingGroupId.value = "";
  if (name) emit("renameGroup", groupId, name);
}

function cancelRenameGroup() {
  renamingGroupId.value = "";
}

/* ---------------- 右键上下文菜单 ---------------- */
async function openContextMenu(event: MouseEvent, kind: "layer" | "group", row: LayerRow) {
  if (kind === "layer") {
    if (!selectedSet.value.has(row.layer!.id)) emit("rowSelect", row.index, "single");
  } else {
    emit("selectIndices", row.groupIndices.filter(i => i > 0));
  }
  contextMenu.value = { x: event.clientX, y: event.clientY, kind, index: row.index, groupId: row.groupId };
  bindContextMenuDismiss();
  await nextTick();
  const menu = contextMenuEl.value;
  if (!menu) return;
  const x = Math.max(8, Math.min(window.innerWidth - menu.offsetWidth - 8, event.clientX));
  const y = Math.max(8, Math.min(window.innerHeight - menu.offsetHeight - 8, event.clientY));
  contextMenu.value = { ...contextMenu.value, x, y };
}

function runMenuAction(action: () => void) {
  action();
  closeContextMenu();
}

function closeContextMenu() {
  contextMenu.value = null;
  unbindContextMenuDismiss();
}

function onMenuOutsidePointer(event: PointerEvent) {
  if (contextMenuEl.value && event.target instanceof Node && !contextMenuEl.value.contains(event.target)) closeContextMenu();
}

function onMenuKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
}

function bindContextMenuDismiss() {
  window.addEventListener("pointerdown", onMenuOutsidePointer, true);
  window.addEventListener("keydown", onMenuKeyDown, true);
  window.addEventListener("blur", closeContextMenu);
}

function unbindContextMenuDismiss() {
  window.removeEventListener("pointerdown", onMenuOutsidePointer, true);
  window.removeEventListener("keydown", onMenuKeyDown, true);
  window.removeEventListener("blur", closeContextMenu);
}

onScopeDispose(unbindContextMenuDismiss);

/* ---------------- 缩略图双击像素编辑悬浮面板 ---------------- */
async function handleThumbDoubleClick(event: MouseEvent, row: LayerRow) {
  if (!row.layer) return;
  event.preventDefault();
  event.stopPropagation();
  closeContextMenu();
  renamingLayerId.value = "";
  renamingGroupId.value = "";
  emit("rowSelect", row.index, "single");
  const anchor = (event.currentTarget as HTMLElement).getBoundingClientRect();
  thumbEditor.value = { layerId: row.layer.id, index: row.index, x: Math.max(8, anchor.left - 258), y: Math.max(8, anchor.top - 8) };
  bindThumbEditorDismiss();
  await nextTick();
  const pop = thumbEditorEl.value;
  if (!pop || !thumbEditor.value) return;
  const x = Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, thumbEditor.value.x));
  const y = Math.max(8, Math.min(window.innerHeight - pop.offsetHeight - 8, thumbEditor.value.y));
  thumbEditor.value = { ...thumbEditor.value, x: Math.round(x), y: Math.round(y) };
}

function closeThumbEditor() {
  thumbEditor.value = null;
  unbindThumbEditorDismiss();
}

function onThumbOutsidePointer(event: PointerEvent) {
  if (!thumbEditorEl.value) return;
  if (event.target instanceof Node && (thumbEditorEl.value.contains(event.target) || panelRoot.value?.contains(event.target))) return;
  closeThumbEditor();
}

function onThumbKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closeThumbEditor();
}

function bindThumbEditorDismiss() {
  window.removeEventListener("pointerdown", onThumbOutsidePointer, true);
  window.removeEventListener("keydown", onThumbKeyDown, true);
  window.addEventListener("pointerdown", onThumbOutsidePointer, true);
  window.addEventListener("keydown", onThumbKeyDown, true);
  window.addEventListener("blur", closeThumbEditor);
}

function unbindThumbEditorDismiss() {
  window.removeEventListener("pointerdown", onThumbOutsidePointer, true);
  window.removeEventListener("keydown", onThumbKeyDown, true);
  window.removeEventListener("blur", closeThumbEditor);
}

watch(() => props.layers.map(layer => layer.id).join("|"), () => {
  if (!thumbEditor.value) return;
  const nextIndex = props.layers.findIndex(layer => layer.id === thumbEditor.value!.layerId);
  if (nextIndex < 0) closeThumbEditor();
  else if (nextIndex !== thumbEditor.value.index) thumbEditor.value = { ...thumbEditor.value, index: nextIndex };
});

function normalizeHexColor(value: string) {
  const trimmed = value.trim();
  const withHash = trimmed.startsWith("#") ? trimmed : `#${trimmed}`;
  return /^#[\da-f]{6}$/i.test(withHash) ? withHash.toLowerCase() : null;
}

function onFillColorPickerInput(event: Event) {
  const normalized = normalizeHexColor((event.target as HTMLInputElement).value);
  if (normalized) fillColor.value = normalized;
}

function onFillColorTextInput(event: Event) {
  const normalized = normalizeHexColor((event.target as HTMLInputElement).value);
  if (normalized) fillColor.value = normalized;
}

function commitFillColorText(event: Event) {
  const input = event.target as HTMLInputElement;
  const normalized = normalizeHexColor(input.value);
  fillColor.value = normalized || "#ff0000";
  input.value = fillColor.value;
}

function handlePopoverFill() {
  const index = thumbEditor.value?.index;
  if (index === undefined || props.busy) return;
  emit("fillPixels", index, fillColor.value);
}

function handlePopoverErase() {
  const index = thumbEditor.value?.index;
  if (index === undefined || props.busy) return;
  emit("erasePixels", index);
}

/* ---------------- 悬浮 / 镶嵌切换与拖动 ---------------- */
function toggleFloatingMode() {
  isFloating.value = !isFloating.value;
  panelPosition.value = null;
}

function clampPanelToHost() {
  const root = panelRoot.value;
  const host = props.floatTarget;
  if (!root || !host || !isFloating.value || !panelPosition.value) return;
  const maxX = Math.max(0, host.clientWidth - root.offsetWidth);
  const maxY = Math.max(0, host.clientHeight - root.offsetHeight);
  panelPosition.value = {
    x: Math.max(0, Math.min(maxX, panelPosition.value.x)),
    y: Math.max(0, Math.min(maxY, panelPosition.value.y)),
  };
}

type PanelDrag = { pointerId: number; startX: number; startY: number; origX: number; origY: number };
let panelDrag: PanelDrag | undefined;

function startPanelDrag(event: PointerEvent) {
  if (!isFloating.value || !event.isPrimary || event.button !== 0) return;
  if (event.target instanceof Element && event.target.closest("button, input")) return;
  const root = panelRoot.value;
  const host = props.floatTarget;
  if (!root || !host) return;
  event.preventDefault();
  if (!panelPosition.value) {
    const rootRect = root.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    panelPosition.value = { x: rootRect.left - hostRect.left, y: rootRect.top - hostRect.top };
  }
  panelDrag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origX: panelPosition.value.x, origY: panelPosition.value.y };
  window.addEventListener("pointermove", movePanelDrag);
  window.addEventListener("pointerup", finishPanelDrag);
  window.addEventListener("pointercancel", finishPanelDrag);
}

function movePanelDrag(event: PointerEvent) {
  if (!panelDrag || event.pointerId !== panelDrag.pointerId) return;
  const root = panelRoot.value;
  const host = props.floatTarget;
  const maxX = host && root ? Math.max(0, host.clientWidth - root.offsetWidth) : 8192;
  const maxY = host && root ? Math.max(0, host.clientHeight - root.offsetHeight) : 8192;
  const x = Math.max(0, Math.min(maxX, panelDrag.origX + event.clientX - panelDrag.startX));
  const y = Math.max(0, Math.min(maxY, panelDrag.origY + event.clientY - panelDrag.startY));
  panelPosition.value = { x: Math.round(x), y: Math.round(y) };
}

function finishPanelDrag() {
  panelDrag = undefined;
  window.removeEventListener("pointermove", movePanelDrag);
  window.removeEventListener("pointerup", finishPanelDrag);
  window.removeEventListener("pointercancel", finishPanelDrag);
}

watch(() => props.floatTarget, (host, _old, onCleanup) => {
  if (!host || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => clampPanelToHost());
  observer.observe(host);
  onCleanup(() => observer.disconnect());
}, { immediate: true });

onScopeDispose(() => {
  finishPanelDrag();
  closeContextMenu();
  closeThumbEditor();
});

let thumbFrame = 0;
function scheduleThumbs() {
  if (thumbFrame) return;
  thumbFrame = requestAnimationFrame(() => {
    thumbFrame = 0;
    const size = 32;
    const scratch = document.createElement("canvas");
    scratch.width = size;
    scratch.height = size;
    const context = scratch.getContext("2d");
    if (!context) return;
    const next: Record<string, string> = {};
    for (const [index, layer] of props.layers.entries()) {
      context.clearRect(0, 0, size, size);
      context.fillStyle = "#f4f4f5";
      context.fillRect(0, 0, size, size);
      context.fillStyle = "#dedee3";
      for (let y = 0; y < size; y += 6) {
        for (let x = 0; x < size; x += 6) {
          if ((x + y) % 12 === 0) context.fillRect(x, y, 6, 6);
        }
      }
      if (index === 0) {
        const source = props.backgroundImage ?? layer.canvas;
        if (source.width && source.height) {
          const scale = Math.min(size / source.width, size / source.height);
          const drawW = source.width * scale;
          const drawH = source.height * scale;
          context.drawImage(source, (size - drawW) / 2, (size - drawH) / 2, drawW, drawH);
        }
      } else if (layer.regionId) {
        const region = props.regions?.find(item => item.id === layer.regionId);
        const source = props.stageCanvas ?? props.backgroundImage ?? layer.canvas;
        if (region && region.width > 0 && region.height > 0 && source.width > 0) {
          const scale = Math.min(size / region.width, size / region.height);
          const drawW = region.width * scale;
          const drawH = region.height * scale;
          context.drawImage(source, region.x, region.y, region.width, region.height, (size - drawW) / 2, (size - drawH) / 2, drawW, drawH);
        }
      } else if (layer.canvas.width && layer.canvas.height) {
        const scale = Math.min(size / layer.canvas.width, size / layer.canvas.height);
        const drawW = layer.canvas.width * scale;
        const drawH = layer.canvas.height * scale;
        context.drawImage(layer.canvas, (size - drawW) / 2, (size - drawH) / 2, drawW, drawH);
      }
      next[layer.id] = scratch.toDataURL("image/png");
    }
    thumbnails.value = next;
  });
}

watch(() => [props.layers, props.previewVersion, props.regions, props.backgroundImage] as const, scheduleThumbs, { deep: true, immediate: true });
onScopeDispose(() => { if (thumbFrame) cancelAnimationFrame(thumbFrame); });
</script>

<style lang="scss">
.layerFloatPanel {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  color: var(--el-text-color-primary);
  user-select: none;

  &.docked {
    position: relative;
    z-index: 1;
    flex-shrink: 0;
    width: 100%;
    max-width: 100%;
    height: 300px;
    max-height: calc(100% - 40px);
    border: 0;
    border-top: 1px solid var(--el-border-color-light);
    border-radius: 0;
    background: var(--el-bg-color-overlay);
    box-shadow: none;
  }

  &.floating {
    position: absolute;
    z-index: 120;
    width: 248px;
    height: 300px;
    max-width: calc(100% - 24px);
    max-height: calc(100% - 24px);
    overflow: hidden;
    border: 1px solid var(--el-border-color-light);
    border-radius: 8px;
    background: var(--el-bg-color-overlay);
    box-shadow: 0 10px 28px rgb(0 0 0 / 16%);
  }

  .panelHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-shrink: 0;
    gap: 6px;
    height: 32px;
    padding: 0 8px 0 10px;
    box-sizing: border-box;
    background: var(--el-fill-color-light);
    color: var(--el-text-color-primary);

    &.draggable { cursor: move; touch-action: none; }
  }

  &.docked .panelHeader { border-bottom: 1px solid var(--el-border-color-lighter); }
  &.collapsed .panelHeader { border-bottom: 0; }
  &.collapsed { height: auto !important; }

  .headerTitleGroup {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;

    .panelTitle { font-size: 12px; font-weight: 600; }

    .layerCount {
      padding: 0 5px;
      border-radius: 7px;
      background: var(--el-fill-color);
      color: var(--el-text-color-secondary);
      font-size: 10px;
      line-height: 15px;
    }
  }

  .headerControls {
    display: flex;
    align-items: center;
    gap: 2px;
  }

  .headerButton {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--el-text-color-secondary);
    cursor: pointer;

    &:hover { background: var(--el-fill-color); color: var(--el-text-color-primary); }
    &.active { color: var(--el-color-primary); }
  }

  .panelBody {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    gap: 6px;
    box-sizing: border-box;
    min-height: 0;
    padding: 7px 9px 0;
    overflow: hidden;

    .opacityRow {
      display: flex;
      align-items: center;
      flex-shrink: 0;
      gap: 8px;

      .fieldLabel { flex-shrink: 0; color: var(--el-text-color-secondary); font-size: 11px; }
      .opacitySlider { flex: 1; min-width: 0; padding: 0 4px; }
      .opacityValue { flex-shrink: 0; width: 33px; color: var(--el-text-color-secondary); font-size: 11px; text-align: right; }
    }

    .layerList {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      gap: 2px;
      min-height: 0;
      overflow-y: auto;
      padding: 3px;
      border: 1px solid var(--el-border-color-lighter);
      border-radius: 4px;
      background: var(--el-fill-color-lighter);
      scrollbar-width: thin;
    }

    .layerBottomBar {
      position: relative;
      z-index: 2;
      display: flex;
      align-items: center;
      flex-shrink: 0;
      gap: 2px;
      box-sizing: border-box;
      height: 32px;
      margin: auto -9px 0 -9px;
      padding: 0 8px;
      border-top: 1px solid var(--el-border-color-lighter);
      background: var(--el-fill-color-light);

      .barSpacer { flex: 1; }

      .barIconButton {
        display: grid;
        place-items: center;
        width: 26px;
        height: 24px;
        padding: 0;
        border: 0;
        border-radius: 4px;
        background: transparent;
        color: var(--el-text-color-regular);
        cursor: pointer;

        &:hover:not(:disabled) { background: var(--el-fill-color); color: var(--el-color-primary); }
        &.active { color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
        &:disabled { opacity: 0.35; cursor: not-allowed; }
      }
    }
  }

  .rowIconButton {
    display: grid;
    place-items: center;
    flex-shrink: 0;
    width: 20px;
    height: 22px;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: transparent;
    color: var(--el-text-color-secondary);
    cursor: pointer;

    &:hover:not(:disabled) { background: var(--el-fill-color); color: var(--el-color-primary); }
    &:disabled { opacity: 0.35; cursor: not-allowed; }
  }

  .groupItem {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 4px;
    min-height: 28px;
    padding: 1px 5px 1px 2px;
    border-radius: 4px;
    background: var(--el-color-primary-light-9);
    cursor: pointer;

    .groupChevronButton {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 16px;
      height: 20px;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--el-text-color-secondary);
      cursor: pointer;

      .chevronIcon {
        transition: transform 0.15s ease;
        &.rotated { transform: rotate(-90deg); }
      }
    }

    .groupFolderIcon { flex-shrink: 0; color: var(--el-color-primary); }

    .groupName {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      font-size: 12px;
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  }

  .layerItem {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    gap: 6px;
    min-height: 34px;
    padding: 2px 5px;
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    cursor: pointer;

    &.indented { margin-left: 12px; }
    &:hover { background: var(--el-fill-color-light); }
    &.selected { background: color-mix(in srgb, var(--el-color-primary) 12%, transparent); }
    &.active { border-color: color-mix(in srgb, var(--el-color-primary) 45%, transparent); background: var(--el-color-primary-light-9); }
    &.hiddenLayer .layerThumbWrap, &.hiddenLayer .layerName { opacity: 0.45; }

    .visibilityLayerButton {
      color: var(--el-text-color-regular);
      &.muted, &[aria-pressed="false"] { color: var(--el-text-color-placeholder); }
    }

    .layerThumbWrap {
      flex-shrink: 0;
      width: 28px;
      height: 28px;
      overflow: hidden;
      border: 1px solid var(--el-border-color-lighter);
      border-radius: 3px;
      background: var(--el-bg-color);

      .layerThumb { display: block; width: 28px; height: 28px; object-fit: contain; }
    }

    .layerInfo {
      flex: 1;
      min-width: 0;

      .layerName {
        display: block;
        overflow: hidden;
        font-size: 12px;
        line-height: 1.3;
        text-overflow: ellipsis;
        white-space: nowrap;

        .regionBadge {
          margin-right: 5px;
          color: var(--el-color-primary);
          font-size: 10px;
        }
      }
    }

    .rowLockBadge { color: var(--el-color-primary); }
  }

  .renameInput {
    box-sizing: border-box;
    width: 100%;
    min-width: 0;
    height: 22px;
    padding: 0 4px;
    border: 1px solid var(--el-color-primary);
    border-radius: 3px;
    background: var(--el-bg-color);
    color: var(--el-text-color-primary);
    font-size: 12px;
    outline: none;
    user-select: text;
  }
}

.layerThumbEditPopover {
  position: fixed;
  z-index: 4600;
  display: flex;
  flex-direction: column;
  width: 244px;
  box-sizing: border-box;
  border: 1px solid var(--el-border-color-light);
  border-radius: 9px;
  background: var(--el-bg-color-overlay);
  box-shadow: 0 10px 28px rgb(0 0 0 / 18%), 0 2px 8px rgb(0 0 0 / 8%);
  color: var(--el-text-color-primary);
  user-select: none;
  overflow: hidden;

  .popoverHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 32px;
    padding: 0 8px 0 10px;
    border-bottom: 1px solid var(--el-border-color-lighter);
    background: var(--el-fill-color-light);

    .popoverTitle { display: flex; align-items: center; gap: 6px; min-width: 0; }
    .popoverTitleText { font-size: 12px; font-weight: 600; flex-shrink: 0; }
    .popoverLayerName { font-size: 11px; color: var(--el-text-color-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

    .popoverCloseButton {
      width: 20px;
      height: 20px;
      padding: 0;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--el-text-color-secondary);
      font-size: 15px;
      line-height: 1;
      cursor: pointer;

      &:hover { background: var(--el-fill-color); color: var(--el-text-color-primary); }
    }
  }

  .popoverBody {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 10px 12px 12px;
  }

  .fillColorRow {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;

    .popoverFieldLabel { font-size: 12px; color: var(--el-text-color-secondary); }

    .fillColorControls {
      display: flex;
      align-items: center;
      gap: 6px;

      .fillColorPicker {
        width: 30px;
        height: 26px;
        padding: 1px;
        box-sizing: border-box;
        border: 1px solid var(--el-border-color);
        border-radius: 4px;
        background: var(--el-bg-color);
        cursor: pointer;
      }

      .fillColorHexInput {
        width: 80px;
        height: 26px;
        padding: 0 6px;
        box-sizing: border-box;
        border: 1px solid var(--el-border-color);
        border-radius: 4px;
        background: var(--el-bg-color);
        color: var(--el-text-color-primary);
        font-size: 12px;
        font-family: monospace;
        outline: none;
        user-select: text;

        &:focus { border-color: var(--el-color-primary); }
      }
    }
  }

  .currentSelectionPixels {
    display: grid;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--el-border-color-lighter);

    h4 { margin: 0; font-size: 13px; font-weight: 600; color: var(--el-text-color-primary); }
    .popoverScopeHint { margin: 0; font-size: 11px; color: var(--el-text-color-secondary); line-height: 1.4; }

    .selectionActions {
      display: flex;
      gap: 8px;

      .selectionActionButton {
        flex: 1;
        height: 28px;
        border: 1px solid var(--el-border-color);
        border-radius: 5px;
        background: var(--el-bg-color);
        color: var(--el-text-color-primary);
        font-size: 12px;
        cursor: pointer;

        &:hover:not(:disabled) { border-color: var(--el-color-primary); color: var(--el-color-primary); }
        &:disabled { opacity: 0.45; cursor: not-allowed; }
      }
    }
  }
}

.layerContextMenu {
  position: fixed;
  z-index: 4500;
  display: flex;
  flex-direction: column;
  min-width: 198px;
  padding: 4px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 7px;
  background: var(--el-bg-color-overlay);
  box-shadow: var(--el-box-shadow-light);
  user-select: none;

  .menuItem {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    width: 100%;
    height: 28px;
    padding: 0 8px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--el-text-color-primary);
    font-size: 12px;
    text-align: left;
    cursor: pointer;

    &:hover:not(:disabled) { background: var(--el-color-primary-light-9); color: var(--el-color-primary); }
    &:disabled { opacity: 0.4; cursor: not-allowed; }
    &.dangerMenuItem:hover:not(:disabled) { background: var(--el-color-danger-light-9); color: var(--el-color-danger); }

    .menuShortcut { color: var(--el-text-color-secondary); font-size: 11px; }
  }

  .menuDivider {
    height: 1px;
    margin: 4px 4px;
    background: var(--el-border-color-lighter);
  }
}
</style>
