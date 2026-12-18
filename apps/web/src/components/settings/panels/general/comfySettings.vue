<template>
  <section class="settingSection" aria-labelledby="comfySettingsTitle">
    <div class="settingHeader">
      <div class="settingInfo">
        <h3 id="comfySettingsTitle">ComfyUI 工作流</h3>
        <p class="description">
          模型与工作流保留在独立 ComfyUI 项目中，画布只通过 API 调用，不复制模型文件。
          <span class="comfyState" :class="{ online: running }" role="status">{{ running ? '服务运行中' : '服务未启动' }}</span>
        </p>
      </div>
      <el-button size="small" :loading="loading" @click="refresh">刷新状态</el-button>
    </div>
    <div class="comfyForm">
      <label class="field">
        <span>服务地址</span>
        <el-input v-model="form.baseUrl" size="small" placeholder="http://127.0.0.1:8188" aria-label="ComfyUI 服务地址" />
      </label>
      <label class="field">
        <span>ComfyUI 根目录</span>
        <el-input v-model="form.root" size="small" placeholder="ComfyUI 目录" aria-label="ComfyUI 根目录" />
      </label>
      <label class="field">
        <span>工作流目录</span>
        <el-input v-model="form.workflowsDir" size="small" placeholder="user/default/workflows" aria-label="工作流目录" />
      </label>
      <label class="field">
        <span>输出目录</span>
        <el-input v-model="form.outputDir" size="small" placeholder="output 目录" aria-label="输出目录" />
      </label>
    </div>
    <div class="comfySummary">
      <span>工作流 {{ counts.workflows }} 个</span>
      <span>模型组 {{ counts.models }} 组</span>
    </div>
    <div class="comfyActions">
      <el-button size="small" type="primary" :loading="saving" @click="save">保存</el-button>
      <el-button size="small" :disabled="!dirty" @click="reset">恢复已保存值</el-button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import http from "@/lib/http";

type ComfySettings = { baseUrl: string; root: string; workflowsDir: string; outputDir: string };
type Status = { settings: ComfySettings; running: boolean; workflows?: unknown[]; models?: unknown[] };
const form = reactive<ComfySettings>({ baseUrl: "", root: "", workflowsDir: "", outputDir: "" });
const saved = ref<ComfySettings>({ baseUrl: "", root: "", workflowsDir: "", outputDir: "" });
const loading = ref(false);
const saving = ref(false);
const running = ref(false);
const counts = reactive({ workflows: 0, models: 0 });
const dirty = computed(() => JSON.stringify(form) !== JSON.stringify(saved.value));

onMounted(() => { void refresh(); });

async function refresh() {
  if (loading.value) return;
  loading.value = true;
  try {
    const result = await http<Status>({ method: "GET", url: "/api/comfy/status", headers: { "x-super-agent-tv-workspace": "1" }, timeout: 60000 });
    Object.assign(form, result.settings);
    saved.value = { ...result.settings };
    running.value = result.running === true;
    counts.workflows = result.workflows?.length ?? 0;
    counts.models = result.models?.length ?? 0;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "读取 ComfyUI 状态失败");
  } finally {
    loading.value = false;
  }
}

async function save() {
  saving.value = true;
  try {
    const result = await http<ComfySettings>({ method: "PUT", url: "/api/comfy/save", data: { ...form }, headers: { "x-super-agent-tv-workspace": "1" }, timeout: 30000 });
    Object.assign(form, result);
    saved.value = { ...result };
    ElMessage.success("ComfyUI 设置已保存");
    void refresh();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存 ComfyUI 设置失败");
  } finally {
    saving.value = false;
  }
}

function reset() {
  Object.assign(form, saved.value);
}
</script>

<style scoped lang="scss">
.comfyState {
  margin-left: 6px;
  color: var(--el-text-color-secondary);

  &.online { color: var(--el-color-success); }
}

.comfyForm {
  display: grid;
  gap: 10px;
  margin-top: 12px;
  max-width: 640px;

  .field {
    display: grid;
    gap: 4px;
    font-size: 12px;
    color: var(--el-text-color-regular);
  }
}

.comfySummary {
  display: flex;
  gap: 16px;
  margin-top: 10px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.comfyActions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
</style>
