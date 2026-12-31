<template>
  <el-dialog v-model="visible" title="设置" width="min(1080px, calc(100vw - 32px))" alignCenter appendToBody>
    <div class="settings">
      <aside class="sidebar" aria-label="设置分类">
        <template v-for="item in settingsPanels" :key="item.id">
          <h3 v-if="item.groupLabel" class="settingsGroupLabel">{{ item.groupLabel }}</h3>
          <button
            class="settingsItem"
            type="button"
            :title="item.label"
            :aria-label="item.id === 'about' && hasDesktopUpdate ? `${item.label}，有新版本可用` : item.label"
            :aria-pressed="activePanel.id === item.id"
            @click="activePanel = item">
            <el-badge class="panelIcon" isDot :hidden="item.id !== 'about' || !hasDesktopUpdate">
              <component :is="item.icon" :size="18" aria-hidden="true" />
            </el-badge>
            <span class="itemLabel">{{ item.label }}</span>
          </button>
        </template>
      </aside>
      <section class="content" :aria-label="activePanel.label" tabindex="0">
        <h2 class="panelTitle">{{ activePanel.label }}</h2>
        <div class="panelContent">
          <keep-alive include="personalization">
            <component
              :is="activePanel.component"
              v-bind="
                ['pluginMarket', 'languageModel', 'mediaModel', 'modelSelection', 'muse', 'gemini', 'chatgpt', 'personalization', 'localModels'].includes(activePanel.id)
                  ? { visible }
                  : activePanel.id === 'doubao'
                    ? { visible, platform: 'doubao' }
                    : activePanel.id === 'dola'
                      ? { visible, platform: 'dola' }
                      : {}
              " />
          </keep-alive>
        </div>
      </section>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { translate } from "@super-agent-tv/i18n/vue";
import { computed, defineAsyncComponent, shallowRef, watch } from "vue";
import { hasDesktopUpdate } from "@/stores/desktopUpdate";
import {
  IconSettings,
  IconPalette,
  IconServer,
  IconKeyboard,
  IconListTree,
  IconPhotoVideo,
  IconBuildingStore,
  IconInfoCircle,
  IconCode,
  IconPlugConnected,
  IconUserCog,
  IconSubtitlesAi,
  IconSparkles,
  IconRobot,
  IconAdjustmentsHorizontal,
} from "@tabler/icons-vue";

const allSettingsPanels = [
  { id: "appearance", label: "外观", icon: IconPalette, groupLabel: "通用设置", component: defineAsyncComponent(() => import("./panels/general/appearance/index.vue")) },
  { id: "general", label: "常规", icon: IconSettings, component: defineAsyncComponent(() => import("./panels/general/index.vue")) },
  { id: "nodeMenu", label: "节点菜单", icon: IconListTree, component: defineAsyncComponent(() => import("./panels/general/nodeMenuSettings.vue")) },
  { id: "localModels", label: "本地模型与端口", icon: IconServer, component: defineAsyncComponent(() => import("./panels/general/localModelPort/index.vue")) },
  { id: "shortcuts", label: "快捷键", icon: IconKeyboard, component: defineAsyncComponent(() => import("./panels/general/shortcuts/index.vue")) },
  {
    id: "languageModel",
    label: "文本模型",
    icon: IconSubtitlesAi,
    groupLabel: "模型",
    component: defineAsyncComponent(() => import("./panels/languageModel/index.vue")),
  },
  { id: "mediaModel", label: "媒体模型", icon: IconPhotoVideo, component: defineAsyncComponent(() => import("./panels/mediaModel/index.vue")) },
  { id: "modelSelection", label: "模型选择管理", icon: IconAdjustmentsHorizontal, component: defineAsyncComponent(() => import("./panels/modelSelection/index.vue")) },
  { id: "chatgpt", label: "ChatGPT 账号", icon: IconSparkles, component: defineAsyncComponent(() => import("./panels/chatgpt/index.vue")) },
  { id: "doubao", label: "豆包账号", icon: IconRobot, component: defineAsyncComponent(() => import("./panels/doubao/index.vue")) },
  { id: "dola", label: "Dola 账号", icon: IconRobot, component: defineAsyncComponent(() => import("./panels/dola/index.vue")) },
  { id: "gemini", label: "Gemini 账号", icon: IconSparkles, component: defineAsyncComponent(() => import("./panels/gemini/index.vue")) },
  { id: "muse", label: "Muse 账号", icon: IconSparkles, component: defineAsyncComponent(() => import("./panels/muse/index.vue")) },
  {
    id: "pluginMarket",
    label: "插件管理",
    icon: IconBuildingStore,
    groupLabel: "插件",
    component: defineAsyncComponent(() => import("./panels/pluginMarket/index.vue")),
  },
  { id: "mcp", label: "MCP", icon: IconPlugConnected, groupLabel: "通讯", component: defineAsyncComponent(() => import("./panels/mcp/index.vue")) },
  {
    id: "personalization",
    label: "个性化",
    icon: IconUserCog,
    groupLabel: "其他",
    component: defineAsyncComponent(() => import("./panels/personalization/index.vue")),
  },
  { id: "developer", label: "开发者选项", icon: IconCode, component: defineAsyncComponent(() => import("./panels/developer/index.vue")) },
  { id: "about", label: "关于", icon: IconInfoCircle, component: defineAsyncComponent(() => import("./panels/about/index.vue")) },
];
const settingsPanels = computed(() => allSettingsPanels);
const activePanel = shallowRef(settingsPanels.value[0]!);
const visible = defineModel<boolean>({ default: false });

watch(settingsPanels, panels => {
  activePanel.value = panels.find(item => item.id === activePanel.value.id) ?? panels[0]!;
});

function openPanel(id: string) {
  const panel = settingsPanels.value.find(item => item.id === id);
  if (!panel) return false;
  activePanel.value = panel;
  visible.value = true;
  return true;
}

defineExpose({ openPanel });
</script>

<style lang="scss" scoped>
.settings {
  display: grid;
  grid-template-columns: fit-content(32%) minmax(0, 1fr);
  height: min(72vh, calc(100dvh - 140px));
  overflow: hidden;

  .sidebar {
    min-width: 160px;
    min-height: 0;
    overflow-y: auto;
    scrollbar-gutter: stable;
    padding: 2px;

    .settingsGroupLabel {
      margin: 14px 12px 6px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      font-weight: 400;
      line-height: 1.5;
    }

    .settingsItem {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      padding: 10px 12px;
      margin-bottom: 4px;
      border: 0;
      border-radius: var(--el-border-radius-base);
      background: transparent;
      color: var(--el-text-color-regular);
      font: inherit;
      text-align: start;
      cursor: pointer;

      .panelIcon {
        display: inline-flex;
        flex-shrink: 0;
      }

      .itemLabel {
        min-width: 0;
        overflow-wrap: break-word;
      }

      &:hover {
        background: var(--el-fill-color-light);
      }

      &[aria-pressed="true"] {
        background: var(--el-color-primary-light-9);
        color: var(--el-color-primary);
      }

      &:focus-visible {
        outline: 2px solid var(--el-color-primary);
      }
    }
  }

  .content {
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: 0 20px;
    overflow: hidden;

    .panelTitle {
      flex-shrink: 0;
      margin: 0 0 20px;
      font-size: 18px;
    }

    .panelContent {
      flex: 1;
      min-height: 0;
      overflow-x: hidden;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding-left: 5px;
      padding-right: 5px;
      padding-bottom: 50px;
    }
  }

  @media (max-width: 700px) {
    grid-template-columns: 44px minmax(0, 1fr);

    .sidebar {
      min-width: 0;
      scrollbar-gutter: auto;

      .settingsGroupLabel, .settingsItem .itemLabel {
        display: none;
      }

      .settingsGroupLabel + .settingsItem {
        margin-top: 12px;
      }

      .settingsItem {
        justify-content: center;
        padding: 12px 0;
      }
    }

    .content {
      padding-inline: 16px 8px;
    }
  }
}
</style>
