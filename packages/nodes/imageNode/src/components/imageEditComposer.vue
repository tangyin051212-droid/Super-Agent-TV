<template>
  <div class="imageReferencePicker" :class="{ picking }" @keydown.esc.stop="picking = false">
    <div class="referenceRow">
      <div class="referenceTitle"><span class="fieldLabel">参考图</span><span class="referenceHelp">点击添加，再点选画布图片</span></div>
      <div class="referenceScroll">
        <referenceItem v-if="refList.length" v-model="refList" @preview="setReferencePreview" @remove="removeReference" />
        <button class="addReference" type="button" :disabled="disabled || !availableCount" title="添加画布图片作为参考；没有可选图片时可上传新图片或从素材库导入" aria-label="在画布选择参考图" @click="picking = !picking">
          <icon-plus :size="18" /><span>添加</span>
        </button>
      </div>
      <button v-if="availableCount" class="canvasPickButton" :class="{ active: picking }" type="button" :disabled="disabled" @click="picking = !picking">
        <icon-focus-2 :size="14" />{{ picking ? "正在选择" : "画布选择" }}
      </button>
    </div>
    <div v-if="picking" class="pickerHint" role="status">
      <icon-hand-click :size="15" />点击其他图片节点添加为参考，Esc 取消
      <button type="button" @click="picking = false">取消</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, watch } from "vue";
import { useNode, useVueFlow } from "@vue-flow/core";
import { ElMessage } from "element-plus";
import { IconFocus2, IconHandClick, IconPlus } from "@tabler/icons-vue";
import { useNodeReferences } from "@super-agent-tv/node-shared/useNodeReferences";
import referenceItem from "@super-agent-tv/node-shared/referenceItem";

const props = defineProps<{ disabled?: boolean }>();
const { id } = useNode();
const flow = useVueFlow();
const { refList, materialMentions, selectMaterialReference, setReferencePreview, removeReference } = useNodeReferences();
const picking = ref(false);
const pickingHost = inject<{ value: boolean } | undefined>("canvasImageReferencePicking", undefined);
watch(picking, value => { if (pickingHost) pickingHost.value = value; });
const availableCount = computed(() => materialMentions.value.filter(item => item.dataType === "IMAGE" && !item.disabled).length);
let lastHover: HTMLElement | undefined;

function highlight(event: PointerEvent) {
  const element = event.target instanceof Element ? event.target.closest<HTMLElement>(".vue-flow__node") : null;
  clearHover();
  if (!element || element.getAttribute("data-id") === id || !materialMentions.value.some(item => item.source === element.getAttribute("data-id") && item.dataType === "IMAGE" && !item.disabled)) return;
  lastHover = element;
  element.style.outline = "2px solid var(--el-color-primary)";
  element.style.outlineOffset = "5px";
  element.style.borderRadius = "12px";
}
function clearHover() {
  if (!lastHover) return;
  lastHover.style.removeProperty("outline");
  lastHover.style.removeProperty("outline-offset");
  lastHover.style.removeProperty("border-radius");
  lastHover = undefined;
}
function cancelKey(event: KeyboardEvent) { if (event.key === "Escape") picking.value = false; }
function paneClick() { picking.value = false; }
function attach(value: boolean) {
  const pane = flow.vueFlowRef.value;
  if (value) {
    pane?.addEventListener("pointermove", highlight);
    window.addEventListener("keydown", cancelKey);
  } else {
    clearHover();
    pane?.removeEventListener("pointermove", highlight);
    window.removeEventListener("keydown", cancelKey);
  }
}
watch(picking, attach);
watch(() => props.disabled, value => { if (value) picking.value = false; });
const stopNodeClick = flow.onNodeClick(async ({ event, node }) => {
  if (!picking.value || props.disabled || node.id === id) return;
  event.stopPropagation();
  const material = materialMentions.value.find(item => item.dataType === "IMAGE" && item.source === node.id && !item.disabled);
  if (!material) {
    ElMessage.warning("请选择有图片内容的其他节点");
    return;
  }
  try {
    await selectMaterialReference(material.id);
    ElMessage.success("已添加参考图");
  } finally { picking.value = false; }
});
const stopPaneClick = flow.onPaneClick(paneClick);
onScopeDispose(() => {
  stopNodeClick.off();
  stopPaneClick.off();
  attach(false);
  if (pickingHost) pickingHost.value = false;
});
</script>

<style scoped lang="scss">
.imageReferencePicker { color: var(--el-text-color-primary); .referenceRow { display: flex; align-items: center; gap: 8px; min-height: 48px; } .fieldLabel { flex-shrink: 0; color: var(--el-text-color-secondary); font-size: 11px; } .referenceTitle { display: grid; flex-shrink: 0; gap: 4px; } .referenceHelp { max-width: 82px; color: var(--el-text-color-secondary); font-size: 10px; line-height: 1.4; } .referenceScroll { display: flex; align-items: center; min-width: 0; gap: 8px; overflow-x: auto; } .addReference { display: flex; align-items: center; justify-content: center; flex-direction: column; flex-shrink: 0; box-sizing: border-box; width: 48px; height: 48px; padding: 0; border: 1px dashed var(--el-border-color); border-radius: 10px; background: transparent; color: var(--el-text-color-secondary); cursor: pointer; span { font-size: 10px; } &:hover:not(:disabled) { color: var(--el-color-primary); border-color: var(--el-color-primary); } &:disabled { opacity: .4; cursor: not-allowed; } } .canvasPickButton { display: flex; align-items: center; gap: 4px; flex-shrink: 0; padding: 5px 7px; border: 0; border-radius: 6px; background: var(--el-fill-color-light); color: var(--el-text-color-secondary); font-size: 11px; cursor: pointer; &.active { color: var(--el-color-primary); background: var(--el-color-primary-light-9); } } .pickerHint { display: flex; align-items: center; gap: 5px; margin-top: 8px; color: var(--el-color-primary); font-size: 11px; } :deep(.referenceList) { flex: none; } }
</style>
