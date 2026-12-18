<template>
  <section class="settingSection" aria-labelledby="voiceSettingsTitle">
    <div class="settingHeader">
      <div class="settingInfo">
        <h3 id="voiceSettingsTitle">本地语音（Breeze-TTS-2）</h3>
        <p class="description">
          音色设计、声音克隆与声音替换使用项目内置的 Breeze-TTS-2 本地服务（模型位于 data/model/breeze-tts-2），也可按需在下方覆盖路径。
          <span class="voiceState" :class="{ online: running }" role="status">{{ running ? '服务运行中' : '服务未启动' }}</span>
        </p>
      </div>
      <el-button size="small" :loading="loading" @click="refresh">刷新状态</el-button>
    </div>
    <div class="voiceForm">
      <label class="field">
        <span>服务地址</span>
        <el-input v-model="form.baseUrl" size="small" placeholder="http://127.0.0.1:8080" aria-label="语音服务地址" />
      </label>
      <label class="field">
        <span>可执行文件</span>
        <el-input v-model="form.serverPath" size="small" placeholder="breeze-server.exe 路径" aria-label="语音服务可执行文件" />
      </label>
      <label class="field">
        <span>模型文件</span>
        <el-input v-model="form.modelPath" size="small" placeholder="breeze-tts-2-q8_0.gguf 路径" aria-label="语音模型文件" />
      </label>
      <label class="field">
        <span>音色目录</span>
        <el-input v-model="form.voicesDir" size="small" placeholder="voices 目录" aria-label="音色目录" />
      </label>
      <label class="toggleField">
        <span>服务未运行时自动启动</span>
        <el-switch v-model="form.autoStart" aria-label="自动启动语音服务" />
      </label>
    </div>
    <div class="voiceActions">
      <el-button size="small" type="primary" :loading="saving" @click="save">保存</el-button>
      <el-button size="small" :disabled="!dirty" @click="reset">恢复已保存值</el-button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import http from "@/lib/http";

type VoiceSettings = { baseUrl: string; serverPath: string; modelPath: string; voicesDir: string; autoStart: boolean };
const form = reactive<VoiceSettings>({ baseUrl: "", serverPath: "", modelPath: "", voicesDir: "", autoStart: true });
const saved = ref<VoiceSettings>({ baseUrl: "", serverPath: "", modelPath: "", voicesDir: "", autoStart: true });
const loading = ref(false);
const saving = ref(false);
const running = ref(false);
const dirty = computed(() => JSON.stringify(form) !== JSON.stringify(saved.value));

onMounted(() => { void refresh(); });

async function refresh() {
  if (loading.value) return;
  loading.value = true;
  try {
    const result = await http<{ settings: VoiceSettings; running: boolean }>({
      method: "GET", url: "/api/tts/status", headers: { "x-super-agent-tv-workspace": "1" }, timeout: 60000,
    });
    Object.assign(form, result.settings);
    saved.value = { ...result.settings };
    running.value = result.running === true;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "读取语音服务状态失败");
  } finally {
    loading.value = false;
  }
}

async function save() {
  saving.value = true;
  try {
    const result = await http<VoiceSettings>({
      method: "PUT", url: "/api/tts/save", data: { ...form },
      headers: { "x-super-agent-tv-workspace": "1" }, timeout: 30000,
    });
    Object.assign(form, result);
    saved.value = { ...result };
    ElMessage.success("语音设置已保存");
    void refresh();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存语音设置失败");
  } finally {
    saving.value = false;
  }
}

function reset() {
  Object.assign(form, saved.value);
}
</script>

<style scoped lang="scss">
.voiceState {
  margin-left: 6px;
  color: var(--el-text-color-secondary);

  &.online { color: var(--el-color-success); }
}

.voiceForm {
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

  .toggleField {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 12px;
    color: var(--el-text-color-regular);
  }
}

.voiceActions {
  display: flex;
  gap: 8px;
  margin-top: 12px;
}
</style>
