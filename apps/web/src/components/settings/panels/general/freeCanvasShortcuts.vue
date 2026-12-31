<template>
  <section id="freeCanvasShortcutsSection" class="freeCanvasShortcuts" aria-labelledby="freeCanvasShortcutsTitle">
    <div class="shortcutHeader">
      <h3 id="freeCanvasShortcutsTitle">自由画布图层快捷键</h3>
      <div class="shortcutActions">
        <el-dropdown trigger="click" @command="changeBindMode" @visibleChange="bindModeVisible = $event">
          <el-button text size="small" aria-label="自由画布快捷键绑定方式">
            {{ bindMode === 'listen' ? '按键录制' : '手动填写' }}
            <component :is="bindModeVisible ? IconChevronUp : IconChevronDown" :size="14" aria-hidden="true" />
          </el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="listen" :icon="IconKeyboard">按键录制</el-dropdown-item>
              <el-dropdown-item command="input" :icon="IconEdit">手动填写</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button text size="small" :icon="IconRestore" aria-label="恢复自由画布快捷键默认" @click="resetShortcuts">恢复默认</el-button>
      </div>
    </div>
    <p class="description">
      在「自由画布」编辑器内对图层生效（编组、取消编组、合并图层）。支持 Ctrl / Shift 点击图层多选后使用快捷键；与外层工作区画布快捷键互不影响。
    </p>
    <el-form class="shortcutList">
      <el-form-item v-for="field in freeCanvasShortcutFields" :key="`${field.id}:${resetKey}`" class="shortcutItem" :error="issues[field.id]">
        <div class="shortcutRow">
          <div class="shortcutInfo">
            <span class="shortcutName">{{ field.label }}</span>
            <span class="shortcutHint">{{ field.hint }}</span>
          </div>
          <keyInput
            class="shortcutInput"
            :code="generalSettings.freeCanvasShortcuts[field.id]"
            :mode="bindMode"
            :label="`自由画布${field.label}快捷键`"
            @change="setShortcut(field.id, $event)" />
        </div>
      </el-form-item>
    </el-form>
  </section>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { t, translate } from "@super-agent-tv/i18n/vue";
import { IconRestore, IconChevronDown, IconChevronUp, IconKeyboard, IconEdit } from "@tabler/icons-vue";
import { generalSettings, updateGeneralSettings } from "@/stores/settings";
import { defaultFreeCanvasShortcuts, freeCanvasShortcutFields, getShortcutBindings, isShortcutAllowed, normalizeShortcut, type FreeCanvasShortcutAction } from "@/lib/canvasShortcuts";
import keyInput from "./keyInput.vue";

const bindMode = ref<"listen" | "input">("listen");
const bindModeVisible = ref(false);
const resetKey = ref(0);
const issues = ref<Partial<Record<FreeCanvasShortcutAction, string>>>({});

function changeBindMode(mode: "listen" | "input") {
  bindMode.value = mode;
  issues.value = {};
}

function setShortcut(action: FreeCanvasShortcutAction, value: string) {
  const binding = normalizeShortcut(value);
  if (binding === undefined || !isShortcutAllowed({}, binding)) {
    issues.value[action] = binding === undefined ? translate("请输入有效按键，例如 Ctrl+KeyG。") : translate("此操作需要普通按键，例如 KeyG 或 Ctrl+KeyE。");
    return;
  }
  const bindings = getShortcutBindings(binding);
  const conflict = freeCanvasShortcutFields.find(other => other.id !== action
    && getShortcutBindings(generalSettings.value.freeCanvasShortcuts[other.id]).some(item => bindings.includes(item)));
  if (conflict) {
    issues.value[action] = t`与自由画布「${conflict.label}」重复，请换一个快捷键。`;
    return;
  }
  delete issues.value[action];
  updateGeneralSettings({ freeCanvasShortcuts: { ...generalSettings.value.freeCanvasShortcuts, [action]: binding } });
}

function resetShortcuts() {
  issues.value = {};
  resetKey.value++;
  updateGeneralSettings({ freeCanvasShortcuts: { ...defaultFreeCanvasShortcuts } });
}
</script>

<style lang="scss" scoped>
.freeCanvasShortcuts {
  container-type: inline-size;

  .shortcutHeader {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;

    h3 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--el-text-color-primary);
    }

    .shortcutActions {
      display: flex;
      align-items: center;
      gap: 4px;

      .el-button { margin-left: 0; }
      svg { margin-left: 4px; }
    }
  }

  .description {
    margin: 8px 0 12px;
    font-size: 12px;
    line-height: 1.6;
    color: var(--el-text-color-secondary);
  }

  .shortcutList {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: 4px 28px;

    .shortcutItem {
      min-width: 0;
      margin: 0;
      padding: 5px 0;

      :deep(.el-form-item__content) { min-width: 0; }
      :deep(.el-form-item__error) {
        position: static;
        padding-top: 4px;
        line-height: 1.5;
      }

      .shortcutRow {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        width: 100%;
        min-height: 32px;

        .shortcutInfo {
          flex-shrink: 0;
          max-width: 50%;
          line-height: 1.5;

          .shortcutName { font-size: 13px; }
          .shortcutHint {
            display: block;
            color: var(--el-text-color-secondary);
            font-size: 11px;
          }
        }

        .shortcutInput { flex: 1; min-width: 0; }
      }
    }
  }

  @container (max-width: 560px) {
    .shortcutList { grid-template-columns: minmax(0, 1fr); }
  }
}
</style>
