<template>
  <div class="mcpPanel">
    <section class="switchBar" :class="{ enabled: mcpSettings.enabled }" aria-labelledby="mcpEnabledTitle">
      <div class="switchCopy">
        <div class="heading">
          <h3 id="mcpEnabledTitle">开启 MCP</h3>
          <span class="switchState" role="status">{{ mcpSettings.enabled ? "已开启" : "已关闭" }}</span>
        </div>
        <p id="mcpDescription">允许外部 Coding 工具和 Agent 操作 Super-Agent-TV。开启后，将客户端配置添加到对应工具中。</p>
      </div>
      <dawnSwitch :modelValue="mcpSettings.enabled" :busy="saving" aria-describedby="mcpDescription" @change="setEnabled" />
    </section>

    <div class="settingsGrid">
      <div class="column">
        <section aria-labelledby="mcpConnectionTitle">
          <div class="heading">
            <h3 id="mcpConnectionTitle"><icon-activity :size="18" aria-hidden="true" />连接状态</h3>
            <span v-if="status?.enabled" class="connectionCount" role="status">{{ status.connections.length }} 个界面已连接</span>
            <el-button class="refresh" text size="small" :icon="IconRefresh" :loading="loading" :disabled="saving" @click="refreshStatus">刷新</el-button>
          </div>
          <el-alert v-if="statusError" type="error" :closable="false" showIcon><template #title><errorNotice :message="statusError" /></template></el-alert>
          <ul v-else-if="status?.enabled && status.connections.length" class="connectionList">
            <li v-for="connection in status.connections" :key="connection.id">
              <icon-folder v-if="connection.state.directory" :size="16" aria-hidden="true" />
              <icon-home v-else :size="16" aria-hidden="true" />
              <bdi>{{ connection.state.directory || "首页" }}</bdi>
              <small v-if="connection.state.directory">{{ connection.state.panel === "document" ? "文档" : "画布" }}</small>
            </li>
          </ul>
          <p>画布与节点操作需要 Super-Agent-TV 界面保持打开。</p>
        </section>

        <section aria-labelledby="mcpEndpointTitle">
          <div class="heading">
            <h3 id="mcpEndpointTitle"><icon-server :size="18" aria-hidden="true" />服务地址</h3>
            <span v-if="status?.port" class="listenerPort">当前本地监听端口：{{ status.port }}</span>
          </div>
          <el-input v-if="status?.endpoint" class="endpoint" :modelValue="status.endpoint" dir="ltr" readonly aria-label="MCP 服务地址" />
          <el-alert v-if="status?.error" type="error" :closable="false" showIcon><template #title><errorNotice :message="status.error" /></template></el-alert>
          <p v-else-if="status?.port && status.port !== status.preferredPort" class="portWarning">首选端口 {{ status.preferredPort }} 已被占用，已顺延至 {{ status.port }}。</p>
          <div class="actions">
            <el-button :icon="IconCopy" :disabled="!mcpSettings.enabled || !status?.httpAvailable || installBusy" @click="copyConfig('http')">复制 HTTP 配置</el-button>
            <el-button v-if="status?.stdio" :icon="IconTerminal2" :disabled="!mcpSettings.enabled || installBusy" @click="copyConfig('stdio')">复制 stdio 配置</el-button>
          </div>
          <p class="notice"><icon-shield-lock :size="15" aria-hidden="true" />HTTP 配置包含访问凭证，请仅提供给可信的客户端。</p>
          <div class="portSetting">
            <label for="mcpPort">首选本地端口</label>
            <el-input-number id="mcpPort" v-model="portDraft" :min="1" :max="65535" :precision="0" controlsPosition="right" size="small" :disabled="saving" />
            <el-button size="small" :loading="savingPort" :disabled="saving || portDraft == null || portDraft === (status?.preferredPort ?? mcpSettings.port)" @click="savePort">保存</el-button>
          </div>
          <p>默认 10588，占用时自动顺延。保存后自动切换 MCP 端口，地址变化后请重新复制客户端配置。</p>
        </section>
      </div>

      <div class="column">
        <section aria-labelledby="mcpInstallTitle">
          <h3 id="mcpInstallTitle"><icon-terminal-2 :size="18" aria-hidden="true" />一键安装提示词</h3>
          <p>粘贴到目标客户端，安装或更新 MCP 与 Skill。重连后可核对手册版本和画布工具。</p>
          <template v-if="mcpSettings.enabled && (status?.stdio || status?.httpAvailable)">
            <div class="optionRow">
              <span id="mcpClientLabel">目标客户端</span>
              <el-radio-group v-model="installClient" aria-labelledby="mcpClientLabel" size="small" :disabled="!!promptAction">
                <el-radio-button value="auto">自动识别</el-radio-button>
                <el-radio-button value="claude">Claude Code</el-radio-button>
                <el-radio-button value="codex">Codex</el-radio-button>
              </el-radio-group>
            </div>
            <div v-if="status?.stdio" class="optionRow">
              <span id="mcpTransportLabel">连接方式</span>
              <el-radio-group v-model="installTransport" aria-labelledby="mcpTransportLabel" size="small" :disabled="!!promptAction">
                <el-radio-button value="stdio">本机 stdio</el-radio-button>
                <el-radio-button value="http" :disabled="!status.httpAvailable">HTTP</el-radio-button>
              </el-radio-group>
            </div>
            <p v-if="transport === 'stdio'" class="notice"><icon-device-desktop :size="15" aria-hidden="true" />仅限同机使用。提示词包含本机路径，不含访问凭证。</p>
            <p v-else class="notice"><icon-shield-lock :size="15" aria-hidden="true" />HTTP 提示词和导出文件包含访问凭证，请仅提供给可信的客户端。</p>
            <div class="actions">
              <el-button type="primary" :icon="IconCopy" :loading="promptAction === 'copy'" :disabled="installBusy" @click="handlePrompt('copy')">复制安装提示词</el-button>
              <el-button :icon="IconFileText" :loading="promptAction === 'view'" :disabled="installBusy" @click="handlePrompt('view')">查看全文</el-button>
              <el-button :icon="IconDownload" :loading="promptAction === 'download'" :disabled="installBusy" @click="handlePrompt('download')">导出为文本</el-button>
            </div>
          </template>
          <p v-else-if="status?.enabled && status.endpoint" class="notice"><icon-shield-lock :size="15" aria-hidden="true" />请使用本机地址或 HTTPS 访问，并确认凭证有效。</p>
          <p v-else class="notice"><icon-plug-connected :size="15" aria-hidden="true" />开启 MCP 并确认服务地址可用后，即可复制安装提示词。</p>
          <el-alert v-if="installError" type="error" :closable="false" showIcon><template #title><errorNotice :message="installError" /></template></el-alert>
        </section>

        <section aria-labelledby="mcpSkillTitle">
          <h3 id="mcpSkillTitle"><icon-book-2 :size="18" aria-hidden="true" />Super-Agent-TV Skill</h3>
          <p>教外部 Agent 组合使用 Super-Agent-TV 工具。将 SKILL.md 安装到对应 Coding 工具的技能目录。</p>
          <div class="actions">
            <el-button :icon="IconFileText" :loading="skillAction === 'view'" :disabled="!!skillAction" @click="handleSkill('view')">查看 Skill</el-button>
            <el-button :icon="IconCopy" :loading="skillAction === 'copy'" :disabled="!!skillAction" @click="handleSkill('copy')">复制</el-button>
            <el-button :icon="IconDownload" :loading="skillAction === 'download'" :disabled="!!skillAction" @click="handleSkill('download')">导出 Skill</el-button>
          </div>
        </section>
      </div>
    </div>

    <el-dialog v-model="skillVisible" title="Super-Agent-TV Skill" width="min(760px, calc(100vw - 32px))" alignCenter appendToBody>
      <div class="skillContent"><messageMarkdown :content="skillContent" /></div>
    </el-dialog>
    <el-dialog v-model="promptVisible" title="一键安装提示词" @closed="installPrompt = ''" width="min(760px, calc(100vw - 32px))" alignCenter appendToBody>
      <p v-if="transport === 'http'" class="copyHint">此提示词包含访问凭证，请仅提供给可信的 Agent。</p>
      <el-input :modelValue="installPrompt" type="textarea" dir="ltr" :autosize="{ minRows: 12, maxRows: 22 }" readonly aria-label="一键安装提示词" />
    </el-dialog>
    <el-dialog v-model="copyVisible" :title="`复制 ${copyTitle}`" width="min(680px, calc(100vw - 32px))" alignCenter appendToBody @opened="copyInput?.select()" @closed="copyContent = ''">
      <p class="copyHint">浏览器无法自动复制，请选中文本后手动复制。{{ copyHasCredential ? "此配置包含访问凭证，请仅提供给可信的客户端。" : "" }}</p>
      <el-input ref="copyInput" :modelValue="copyContent" type="textarea" dir="ltr" :autosize="{ minRows: 8, maxRows: 18 }" readonly :aria-label="copyTitle" />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { translate } from "@super-agent-tv/i18n/vue";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import axios from "axios";
import { ElMessage, type InputInstance } from "element-plus";
import { IconActivity, IconBook2, IconCopy, IconDeviceDesktop, IconDownload, IconFileText, IconFolder, IconHome, IconPlugConnected, IconRefresh, IconServer, IconShieldLock, IconTerminal2 } from "@tabler/icons-vue";
import { saveSettings, settings } from "@/stores/settings";
import saveFile from "@/lib/saveFile";
import { writeClipboardText } from "@/lib/clipboard";
import messageMarkdown from "@/components/messageMarkdown.vue";
import dawnSwitch from "./dawnSwitch.vue";

type McpStatus = {
  enabled: boolean;
  connections: { id: string; state: { directory?: string; panel?: string; canvasId?: string } }[];
  endpoint: string | null;
  httpAvailable: boolean;
  stdio: { command: string; args: string[] } | null;
  preferredPort: number;
  port: number | null;
  error: string | null;
};

const headers = { "x-super-agent-tv-workspace": "1" };
const mcpSettings = computed(() => {
  const raw = settings.value.mcp;
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    enabled: value.enabled === true,
    token: typeof value.token === "string" ? value.token : "",
    port: typeof value.port === "number" && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535 ? value.port : 10588,
  };
});
const portDraft = ref<number | undefined>(mcpSettings.value.port);
watch(() => mcpSettings.value.port, port => { portDraft.value = port; });
const status = ref<McpStatus>();
const statusError = ref("");
const loading = ref(false);
const savingPort = ref(false);
const switching = ref(false);
const saving = computed(() => switching.value || savingPort.value);
const skillContent = ref("");
const skillVisible = ref(false);
const skillAction = ref<"view" | "copy" | "download" | "">("");
const copyVisible = ref(false);
const copyContent = ref("");
const copyTitle = ref("");
const copyHasCredential = ref(false);
const copyInput = ref<InputInstance>();
const installPrompt = ref("");
const installError = ref("");
const installClient = ref<"auto" | "claude" | "codex">("auto");
const installTransport = ref<"stdio" | "http">("stdio");
const transport = computed(() => status.value?.stdio ? installTransport.value : "http");
const promptAction = ref<"view" | "copy" | "download" | "">("");
const installBusy = computed(() => saving.value || loading.value || !!promptAction.value);
const promptVisible = ref(false);
watch([installClient, transport, () => status.value?.endpoint, () => mcpSettings.value.token, () => mcpSettings.value.enabled], () => {
  installError.value = "";
  promptVisible.value = false;
  copyVisible.value = false;
  installPrompt.value = "";
  copyContent.value = "";
});
let statusSyncTimer: ReturnType<typeof setTimeout> | undefined;

function errorMessage(error: unknown) {
  return axios.isAxiosError<{ message?: string }>(error) ? error.response?.data?.message || error.message : error instanceof Error ? error.message : translate("操作失败");
}

async function refreshStatus() {
  loading.value = true;
  statusError.value = "";
  try {
    const { data } = await axios.get<{ code: number; data: McpStatus; message?: string }>("/api/mcp/status", { headers });
    if (data.code !== 200) throw new Error(data.message || "读取 MCP 状态失败");
    if (portDraft.value === (status.value?.preferredPort ?? mcpSettings.value.port)) portDraft.value = data.data.preferredPort;
    status.value = data.data;
  } catch (error) {
    status.value = undefined;
    statusError.value = errorMessage(error);
  } finally {
    loading.value = false;
  }
}

async function setEnabled(enabled: boolean) {
  if (saving.value || enabled === mcpSettings.value.enabled) return;
  clearTimeout(statusSyncTimer);
  switching.value = true;
  try {
    await saveSettings(current => {
      const raw = current.mcp;
      const mcp = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      let token = typeof mcp.token === "string" ? mcp.token : "";
      if (enabled && token.length < 32) token = Array.from(crypto.getRandomValues(new Uint8Array(32)), value => value.toString(16).padStart(2, "0")).join("");
      return { mcp: { ...mcp, enabled, token } };
    });
    await refreshStatus();
    if (enabled && !status.value?.connections.length) {
      // ACT: 开启 MCP 后页面 SSE 握手存在短暂延迟，补刷一次使连接状态立即呈现。
      statusSyncTimer = setTimeout(() => { void refreshStatus(); }, 500);
    }
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    switching.value = false;
  }
}

async function savePort() {
  const port = portDraft.value;
  if (port === undefined || !Number.isInteger(port) || port < 1 || port > 65535) {
    ElMessage.error("端口必须是 1 到 65535 的整数");
    return;
  }
  savingPort.value = true;
  try {
    await saveSettings(current => {
      const raw = current.mcp;
      const mcp = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      return { mcp: { ...mcp, port } };
    });
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingPort.value = false;
  }
}

async function copyConfig(transport: "http" | "stdio") {
  await refreshStatus();
  if (!status.value || !mcpSettings.value.enabled || (transport === "http" && !status.value.httpAvailable)) return;
  const config = transport === "stdio" ? status.value.stdio : {
    type: "http", url: status.value.endpoint,
    headers: { Authorization: `Bearer ${mcpSettings.value.token}` },
  };
  if (!config) return;
  await copyText(JSON.stringify({ mcpServers: { superAgentTv: config } }, null, 2), translate("MCP 配置"), transport === "http");
}

async function copyText(content: string, title: string, hasCredential = false) {
  try {
    await writeClipboardText(content);
    ElMessage.success(`${title}已复制`);
    return;
  } catch {
    // ACT: HTTP 页面或剪贴板权限受限时保留手动复制入口。
  }
  copyContent.value = content;
  copyTitle.value = title;
  copyHasCredential.value = hasCredential;
  copyVisible.value = true;
}

async function handleSkill(action: "view" | "copy" | "download") {
  skillAction.value = action;
  try {
    const readSkill = () => axios.get<Blob>("/api/mcp/skill", { headers, responseType: "blob" }).then(({ data }) => data);
    if (action === "download") {
      await saveFile(readSkill, "SKILL.md");
      return;
    }
    skillContent.value = await (await readSkill()).text();
    if (action === "view") skillVisible.value = true;
    else await copyText(skillContent.value, "Skill");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    skillAction.value = "";
  }
}

async function handlePrompt(action: "view" | "copy" | "download") {
  if (installBusy.value) return;
  const params = { client: installClient.value, transport: transport.value };
  promptAction.value = action;
  installError.value = "";
  try {
    const { data } = await axios.get<{ code: number; data: { available: boolean; transport: string; prompt: string }; message?: string }>("/api/mcp/installPrompt", { headers, params });
    if (data.code !== 200) throw new Error(data.message || "生成安装提示词失败");
    if (!data.data.available || !data.data.prompt || data.data.transport !== params.transport || !mcpSettings.value.enabled) {
      await refreshStatus();
      throw new Error(translate("连接方式已不可用，请刷新 MCP 状态后重试"));
    }
    const prompt = data.data.prompt;
    if (action === "copy") await copyText(prompt, translate("安装提示词"), params.transport === "http");
    else if (action === "view") {
      installPrompt.value = prompt;
      promptVisible.value = true;
    } else {
      await saveFile(new Blob([prompt], { type: "text/markdown;charset=utf-8" }), `super-agent-tv-${params.client}-${params.transport}.md`);
    }
  } catch (error) {
    installError.value = errorMessage(error);
  } finally {
    promptAction.value = "";
  }
}

onMounted(refreshStatus);
onBeforeUnmount(() => {
  clearTimeout(statusSyncTimer);
});
</script>

<style lang="scss" scoped>
.mcpPanel {
  container-type: inline-size;
  padding: 0 4px 8px;
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.55;
  overflow-wrap: anywhere;

  .heading, h3, .actions, .portSetting, .optionRow {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  h3 {
    flex-wrap: nowrap;
    margin: 0;
    color: var(--el-text-color-primary);
    font-size: 15px;
    font-weight: 600;
    line-height: 1.5;

    svg { flex: none; color: var(--el-color-primary); }
  }

  p {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.65;
  }

  .switchBar {
    position: relative;
    isolation: isolate;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 204px;
    align-items: center;
    gap: 28px;
    padding: 18px 24px;
    border-radius: var(--ui-radius-large);
    background: radial-gradient(ellipse 55% 150% at 83% 125%, #ffe7c9, transparent 85%), linear-gradient(110deg, #e4e0f3, #f8eff4);
    color: #faf9ff;

    &::before {
      content: "";
      position: absolute;
      z-index: -1;
      inset: 0;
      border-radius: inherit;
      background:
        radial-gradient(ellipse 55% 150% at 83% 125%, #694f94, transparent 85%),
        linear-gradient(110deg, #141b3b, #282951);
    }
    @media (prefers-reduced-motion: no-preference) {
      &, &::before, .switchCopy p { transition: opacity 360ms ease, color 250ms ease; }
    }

    .switchCopy {
      .heading { gap: 14px; }
      h3 { color: inherit; font-size: 18px; }
      p { margin-top: 7px; max-width: 34em; color: #d4d8f1; }
    }

    .switchState {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;

      &::before {
        content: "";
        width: 7px;
        height: 7px;
        border-radius: 50%;
        background: #a4accf;
      }
    }

    &.enabled {
      color: #2a253f;
      &::before { opacity: 0; }
      .switchCopy p { color: #544e67; }
      .switchState::before { background: #218258; }
    }

    @container (max-width: 520px) {
      grid-template-columns: minmax(0, 1fr);
      justify-items: center;
      padding: 16px;
      gap: 16px;
      .heading { justify-content: center; }
    }
  }

  .settingsGrid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    margin-top: 18px;
    --gutter: 22px;

    .column {
      min-width: 0;
      padding: 0 var(--gutter) 0 2px;

      & + .column {
        border-inline-start: 1px solid var(--el-border-color-lighter);
        padding-inline: var(--gutter) 2px;
      }

      section {
        display: grid;
        grid-template-columns: minmax(0, 1fr);
        gap: 9px;

        & + section {
          margin-top: 16px;
          padding-top: 16px;
          border-top: 1px solid var(--el-border-color-lighter);
        }
      }
    }

    .heading {
      .connectionCount, .listenerPort { color: var(--el-text-color-secondary); font-size: 12px; }
      .listenerPort, .refresh { margin-inline-start: auto; }
    }

    .connectionList {
      display: grid;
      gap: 5px;
      margin: 0;
      padding: 0;
      list-style: none;

      li {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 10px;
        background: var(--el-fill-color-lighter);
        border-radius: var(--el-border-radius-base);

        svg, small { flex: none; color: var(--el-text-color-secondary); }
        bdi { flex: 1; min-width: 0; user-select: text; }
      }
    }

    .endpoint :deep(.el-input__inner) {
      font-family: var(--ui-code-font-family, ui-monospace, Consolas, monospace);
      font-size: 13px;
    }
    .portWarning { color: var(--el-color-warning-dark-2); }
    .portSetting {
      margin-top: 5px;
      label { margin-inline-end: auto; }
      .el-input-number { width: 114px; max-width: 100%; }
    }

    .actions {
      .el-button {
        max-width: 100%;
        height: auto;
        min-height: 32px;
        margin: 0;
        padding: 6px 10px;
        font-size: 13px;
        line-height: 1.4;
        white-space: normal;
        :deep(span) { min-width: 0; }
      }
    }

    .notice {
      display: flex;
      gap: 6px;
      svg { flex: none; margin-top: 2px; }
    }

    .optionRow {
      justify-content: space-between;
      .el-radio-group {
        max-width: 100%;
        :deep(.el-radio-button) { min-width: 0; max-width: 100%; }
        :deep(.el-radio-button__inner) { max-width: 100%; white-space: normal; line-height: 1.4; }
      }
    }

    @container (max-width: 690px) {
      grid-template-columns: minmax(0, 1fr);
      margin-top: 18px;
      .column {
        padding-inline: 0;
        & + .column {
          border-inline-start: 0;
          border-top: 1px solid var(--el-border-color-lighter);
          padding: 18px 0 0;
          margin-top: 18px;
        }
      }
    }
  }
}

.skillContent {
  max-height: 65vh;
  overflow: auto;
}

.copyHint {
  margin: 0 0 12px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}
</style>
