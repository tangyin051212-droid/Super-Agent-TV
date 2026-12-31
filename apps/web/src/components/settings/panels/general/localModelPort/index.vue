<template>
  <div class="localModelsPanel">
    <localModels :visible="visible" />
    <template v-if="!publicWeb">
      <section class="settingSection">
        <voiceSettings />
      </section>
      <section class="settingSection">
        <comfySettings />
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { publicWeb } from "@/stores/multiTenant";
import localModels from "../../pluginMarket/localModels.vue";
import voiceSettings from "../voiceSettings.vue";
import comfySettings from "../comfySettings.vue";

const { visible = true } = defineProps<{ visible?: boolean }>();
</script>

<style lang="scss" scoped>
.localModelsPanel {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 0 4px 8px;

  .settingSection {
    padding: 16px;
    border: 1px solid var(--el-border-color-light);
    border-radius: var(--el-border-radius-base);
    background: var(--el-bg-color-overlay);

    :deep(.settingHeader) {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;

      h3 {
        margin: 0;
        color: var(--el-text-color-primary);
        font-size: 14px;
        font-weight: 600;
      }

      .description {
        margin: 6px 0 0;
        color: var(--el-text-color-secondary);
        font-size: 12px;
        line-height: 1.6;
      }

      .el-button { flex-shrink: 0; }
    }

    @media (max-width: 700px) {
      :deep(.settingHeader) { flex-wrap: wrap; }
    }
  }
}
</style>
