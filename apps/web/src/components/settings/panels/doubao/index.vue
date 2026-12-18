<template>
  <div class="accountPanel">
    <loginAccountHeader
      :count="status?.accounts.length"
      :active="sessionActive"
      :starting="startingSession"
      :loading="loading"
      :loadError="loadError"
      @login="sessionActive ? openDirectLoginDialog() : openSessionDialog()"
      @importAccounts="openImportDialog"
      @refresh="refreshStatus" />

    <div v-if="sessionState && (sessionState.active || sessionNoticeVisible)" class="loginBanner" role="status">
      <span>{{ sessionBannerTitle }}</span>
      <el-tag size="small" :type="sessionTagType" effect="plain">{{ sessionStatusLabel }}</el-tag>
      <div class="bannerActions">
        <el-button v-if="sessionActive && desktopVisible" plain size="small" @click="handleFocusChrome">显示窗口</el-button>
        <el-button v-if="sessionActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
          {{ sessionState.mode === "verify" ? "完成并关闭" : "确认登录" }}
        </el-button>
        <el-button v-if="sessionActive" size="small" @click="handleCancelSession">
          {{ sessionState.mode === "verify" ? "关闭窗口" : "取消登录" }}
        </el-button>
        <el-button v-else text size="small" @click="sessionNoticeVisible = false">关闭</el-button>
      </div>
    </div>

    <div v-if="accounts.length" class="accountList">
      <loginAccountRow
        v-for="(account, index) in accounts"
        :key="account.id"
        :account="account"
        :index="index"
        :busyAction="accountBusyMap[account.id]"
        :subtitle="accountSubtitle(account)"
        unit="点数"
        :remaining="account.officialQuotaRemaining"
        :total="account.officialQuotaTotal"
        @toggle="handleToggleEnabled(account, $event)"
        @edit="openEditDialog(account, $event)"
        @proxy="openProxyDialog(account)"
        @remove="handleDeleteAccount(account, $event)">
        <template #status>
          <el-tag size="small" :type="healthTagType(account)" effect="plain">{{ healthTagText(account) }}</el-tag>
          <span v-if="healthDetail(account)" class="healthReason" :title="healthDetail(account)">{{ healthDetail(account) }}</span>
        </template>
        <template #action>
          <el-button
            size="small"
            :disabled="isAccountBusy(account.id)"
            :loading="isAccountBusy(account.id, 'test')"
            @click="handleTestAccount(account)">
            重新校验
          </el-button>
        </template>
        <template #more>
          <el-dropdown-item :disabled="sessionActive" @click="handleOpenAccountChrome(account, account.health === 'logged_out' ? 'relogin' : 'verify')">
            {{ account.health === 'logged_out' ? '重新登录' : account.health === 'captcha' ? '完成验证' : '打开账号' }}
          </el-dropdown-item>
        </template>
      </loginAccountRow>
    </div>

    <section aria-labelledby="doubaoConfigTitle">
      <el-collapse v-model="configExpanded">
        <el-collapse-item name="runtime">
          <template #title>
            <span id="doubaoConfigTitle" class="collapseTitle">运行设置</span>
          </template>
          <div class="configForm">
            <div class="configGrid">
              <div class="configRow">
                <label for="doubaoConcurrency">豆包与 Dola 总并发</label>
                <el-input-number id="doubaoConcurrency" v-model="configDraft.concurrency" :min="1" :max="16" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoperAccount">豆包 单账号并发</label>
                <el-input-number id="doubaoperAccount" v-model="configDraft.perAccount" :min="1" :max="4" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaodolaConcurrency">Dola 单账号并发</label>
                <el-input-number id="doubaodolaConcurrency" v-model="configDraft.dolaConcurrency" :min="1" :max="4" :precision="0" controlsPosition="right" size="small" />
              </div>
            </div>

            <div class="configActions">
              <el-button type="primary" size="small" :loading="savingConfig" @click="handleSaveConfig">保存设置</el-button>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
    </section>

    <!-- 登录前平台与代理配置弹窗 -->
    <el-dialog
      v-model="sessionDialogVisible"
      title="登录豆包 / Dola"
      width="min(500px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div v-if="!sessionDialogTarget" class="fieldGroup">
          <label>账号平台</label>
          <el-radio-group v-model="sessionForm.platform" size="small">
            <el-radio-button value="doubao">豆包</el-radio-button>
            <el-radio-button value="dola">Dola 国际版</el-radio-button>
          </el-radio-group>
        </div>

        <div class="fieldGroup">
          <label>代理地址（可选）</label>
          <el-input
            v-model="sessionForm.proxyServer"
            dir="ltr"
            placeholder="留空使用直连"
            clearable />
        </div>
        <div v-if="sessionForm.proxyServer.trim()" class="fieldGrid">
          <div class="fieldGroup">
            <label>代理用户名（可选）</label>
            <el-input v-model="sessionForm.proxyUsername" dir="ltr" clearable />
          </div>
          <div class="fieldGroup">
            <label>代理密码（可选）</label>
            <el-input v-model="sessionForm.proxyPassword" type="password" showPassword dir="ltr" clearable />
          </div>
        </div>
      </div>
      <template #footer>
        <el-button @click="sessionDialogVisible = false">取消</el-button>
        <el-button type="primary" :icon="IconBrowser" :loading="startingSession" @click="handleStartSession">
          开始登录
        </el-button>
      </template>
    </el-dialog>

    <!-- 豆包 / Dola 原生直登与扫码弹窗 -->
    <el-dialog
      v-model="directLoginVisible"
      :title="sessionBannerTitle"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false">
      <div class="directLoginBody">
        <el-alert v-if="activePrompt?.hasCaptcha" title="请在登录窗口完成安全验证。" type="warning" :closable="false" showIcon />
        <el-alert v-else-if="activePrompt?.errorMessage" type="error" :closable="false" showIcon>
          <template #title><errorNotice message="登录失败" /></template>
        </el-alert>
        <div v-if="startingSession || !activePrompt?.ready" class="directLoginLoading" v-show="!activePrompt?.hasCaptcha && !activePrompt?.errorMessage">
          <div class="loadingDots" aria-hidden="true" />
          <p class="loadingTitle">正在加载 {{ sessionState?.platform === "dola" ? "Dola" : "豆包" }} 登录表单…</p>
        </div>

        <template v-else>
          <div v-if="activePrompt.qrCodeDataUrl" class="directQrBox">
            <img :src="activePrompt.qrCodeDataUrl" alt="登录二维码" class="directQrImg" />
            <span class="directQrHint">请使用手机扫码确认登录</span>
          </div>

          <div v-if="activePrompt.inputs.length" class="directInputs">
            <template v-for="item in activePrompt.inputs" :key="item.id">
              <el-checkbox v-if="item.kind === 'checkbox'" v-model="stepChecks[item.id]" class="directCheckbox">
                {{ item.label }}
              </el-checkbox>
              <div v-else class="fieldGroup">
                <label>{{ item.label }}</label>
                <el-input
                  v-model="stepValues[item.id]"
                  @input="value => (item.kind === 'email' || item.kind === 'tel') && loginDisplay.change(sessionState?.sessionId, value)"
                  :type="item.kind === 'password' ? 'password' : item.kind === 'email' ? 'email' : item.kind === 'tel' ? 'tel' : 'text'"
                  :showPassword="item.kind === 'password'"
                  :autocomplete="item.kind === 'otp' ? 'one-time-code' : item.kind === 'password' ? 'current-password' : 'username'"
                  :maxlength="item.maxLength"
                  :placeholder="item.placeholder || item.label"
                  :disabled="stepSubmitting"
                  size="large"
                  clearable
                  @keyup.enter="handleSubmitPrimaryStep" />
              </div>
            </template>
          </div>

          <div v-if="activePrompt.actions.length" class="directActions">
            <el-button
              v-for="action in activePrompt.actions"
              :key="action.id"
              :type="action.primary ? 'primary' : 'default'"
              :size="action.primary ? 'large' : 'default'"
              :class="{ fullWidthAction: action.primary }"
              :loading="stepSubmitting && submittingActionId === action.id"
              :disabled="isActionDisabled(action)"
              @click="handleSubmitStep(action)">
              {{ action.label }}
            </el-button>
          </div>
        </template>
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <div>
            <el-button v-if="desktopVisible && sessionActive" plain size="small" :icon="IconBrowser" @click="handleFocusChrome">
              显示窗口
            </el-button>
          </div>
          <div class="proxyDialogRight">
            <el-button v-if="sessionActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
              {{ sessionState?.mode === "verify" ? "完成并关闭" : "确认登录" }}
            </el-button>
            <el-button size="small" @click="handleCancelSession">取消登录</el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 导入 Cookie 弹窗 -->
    <el-dialog
      v-model="importDialogVisible"
      title="导入豆包 / Dola Cookie"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="modeRow">
          <el-radio-group v-model="importForm.platform" size="small">
            <el-radio-button value="doubao">豆包</el-radio-button>
            <el-radio-button value="dola">Dola</el-radio-button>
          </el-radio-group>
          <el-radio-group v-model="importForm.batch" size="small">
            <el-radio-button :value="false">单条导入</el-radio-button>
            <el-radio-button :value="true">批量导入</el-radio-button>
          </el-radio-group>
        </div>

        <div class="fieldGroup">
          <label>Cookie 内容</label>
          <el-input
            v-model="importForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="6"
            :placeholder="importForm.batch ? '每行一条 Cookie' : '粘贴 Cookie 字符串或 JSON'" />
        </div>

        <div class="fieldGroup">
          <label>代理地址（可选）</label>
          <el-input
            v-model="importForm.proxyServer"
            dir="ltr"
            placeholder="留空使用直连"
            clearable />
        </div>

        <div v-if="!importForm.batch" class="fieldGroup">
          <label>登录账号</label>
          <el-input v-model="importForm.loginAccount" placeholder="自动识别，未识别时可补充" aria-label="登录账号" :maxlength="254" autocomplete="off" clearable />
        </div>
        <div class="fieldGroup">
          <label>备注（可选）</label>
          <el-input v-model="importForm.notes" placeholder="可选备注" clearable />
        </div>
      </div>
      <template #footer>
        <el-button @click="importDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="handleImportSubmit">确认导入</el-button>
      </template>
    </el-dialog>

    <!-- 编辑账号 / 更新 Cookie 弹窗 -->
    <el-dialog
      v-model="editDialogVisible"
      :title="editCookieMode ? '更新 Cookie' : '编辑账号'"
      width="min(560px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div v-if="!editCookieMode" class="fieldGroup">
          <label>登录账号</label>
          <el-input v-model="editForm.loginAccount" :placeholder="editForm.placeholder" aria-label="登录账号" :maxlength="254" autocomplete="off" clearable />
        </div>
        <div v-if="!editCookieMode" class="fieldGroup">
          <label>备注</label>
          <el-input v-model="editForm.notes" placeholder="可选备注" clearable />
        </div>
        <div v-else class="fieldGroup">
          <label>新 Cookie（保存后覆盖原内容）</label>
          <el-input
            v-model="editForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="5"
            placeholder="粘贴 Cookie 字符串或 JSON" />
        </div>
      </div>
      <template #footer>
        <el-button @click="editDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="savingEdit" @click="handleEditSubmit">保存</el-button>
      </template>
    </el-dialog>

    <!-- 单账号代理配置弹窗 -->
    <el-dialog
      v-model="proxyDialogVisible"
      title="代理设置"
      width="min(540px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="fieldGroup">
          <label>代理地址</label>
          <el-input
            v-model="proxyForm.server"
            dir="ltr"
            placeholder="留空使用直连"
            clearable />
        </div>
        <div class="fieldGrid">
          <div class="fieldGroup">
            <label>用户名（可选）</label>
            <el-input v-model="proxyForm.username" dir="ltr" clearable />
          </div>
          <div class="fieldGroup">
            <label>密码（可选）</label>
            <el-input
              v-model="proxyForm.password"
              type="password"
              showPassword
              dir="ltr"
              :placeholder="proxyForm.hasSavedPassword ? '留空保留已保存的密码' : '无密码可留空'"
              clearable />
          </div>
        </div>
        <el-alert
          v-if="proxyTestResult"
          :title="proxyTestResult.summary"
          :type="proxyTestResult.ok ? 'success' : 'error'"
          :closable="false"
          showIcon />
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <el-button :loading="testingProxy" @click="handleTestProxy">测试连通性</el-button>
          <div class="proxyDialogRight">
            <el-button v-if="proxyTarget?.proxy" type="warning" plain :loading="savingProxy" @click="handleClearProxy">
              清除代理
            </el-button>
            <el-button @click="proxyDialogVisible = false">取消</el-button>
            <el-button type="primary" :loading="savingProxy" @click="handleSaveProxy">保存代理</el-button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { IconBrowser } from "@tabler/icons-vue";
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { maskedLogin, useLoginDisplay } from "@/lib/loginAccount";
import loginAccountHeader from "../loginAccountHeader.vue";
import loginAccountRow from "../loginAccountRow.vue";
import type { LoginPromptAction } from "@/api/muse";
import {
  addDoubaoAccounts,
  cancelDoubaoSession,
  captureDoubaoSessionNow,
  deleteDoubaoAccount,
  focusDoubaoSession,
  getDoubaoSessionStatus,
  getDoubaoStatus,
  saveDoubaoConfig,
  startDoubaoSession,
  submitDoubaoLoginStep,
  testDoubaoAccount,
  testDoubaoProxy,
  updateDoubaoAccount,
  type DoubaoConfig,
  type DoubaoInteractiveSessionState,
  type DoubaoPlatform,
  type DoubaoPublicAccount,
  type DoubaoStatusResponse,
} from "@/api/doubao";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const loading = ref(false);
const loadError = ref("");
const status = ref<DoubaoStatusResponse | null>(null);
const loginDisplay = useLoginDisplay();
const sessionState = ref<DoubaoInteractiveSessionState | null>(null);
const sessionNoticeVisible = ref(false);
const captureBusy = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive({
  concurrency: 6,
  perAccount: 3,
  dolaConcurrency: 2,
});

// 登录 / 验证弹窗 + 原生直登弹窗
const sessionDialogVisible = ref(false);
const directLoginVisible = ref(false);
const sessionDialogTarget = ref<DoubaoPublicAccount | null>(null);
const sessionDialogMode = ref<"add" | "relogin" | "verify">("add");
const startingSession = ref(false);
const stepSubmitting = ref(false);
const submittingActionId = ref("");
const stepValues = reactive<Record<string, string>>({});
const stepChecks = reactive<Record<string, boolean>>({});
let lastPromptSignature = "";
const sessionForm = reactive({
  platform: "doubao" as DoubaoPlatform,
  proxyServer: "",
  proxyUsername: "",
  proxyPassword: "",
});

// 导入 Cookie 弹窗
const importDialogVisible = ref(false);
const importing = ref(false);
const importForm = reactive({
  loginAccount: "",
  platform: "doubao" as DoubaoPlatform,
  batch: false,
  rawCookies: "",
  proxyServer: "",
  notes: "",
});

// 编辑 / 更新 Cookie 弹窗
const editDialogVisible = ref(false);
const editCookieMode = ref(false);
const savingEdit = ref(false);
const editForm = reactive({
  loginAccount: "",
  placeholder: "",
  id: "",
  notes: "",
  rawCookies: "",
});

// 代理配置弹窗
const proxyDialogVisible = ref(false);
const proxyTarget = ref<DoubaoPublicAccount | null>(null);
const savingProxy = ref(false);
const testingProxy = ref(false);
const proxyTestResult = ref<{ ok: boolean; summary: string } | null>(null);
const proxyForm = reactive({
  server: "",
  username: "",
  password: "",
  hasSavedPassword: false,
});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;

const accounts = computed(() => status.value?.accounts ?? []);
const sessionActive = computed(() => sessionState.value?.active === true);
const desktopVisible = computed(() => status.value?.desktop?.visible === true);
const activePrompt = computed(() => sessionState.value?.prompt ?? null);

const sessionBannerTitle = computed(() => {
  const platform = sessionState.value?.platform === "dola" ? "Dola" : "豆包";
  if (sessionState.value?.mode === "verify") return `${platform} 账号`;
  if (sessionState.value?.mode === "relogin") return `重新登录${platform}`;
  return `登录${platform}`;
});

const sessionTagType = computed(() => {
  const s = sessionState.value?.status;
  if (s === "success") return "success";
  if (s === "error") return "danger";
  if (s === "capturing") return "warning";
  return "primary";
});

const sessionStatusLabel = computed(() => {
  const map: Record<string, string> = {
    idle: "空闲",
    waiting: "等待操作中",
    capturing: "确认中",
    success: "已完成",
    cancelled: "已取消",
    error: "登录异常",
  };
  return map[sessionState.value?.status ?? "idle"] ?? "未知";
});

function accountSubtitle(account: DoubaoPublicAccount) {
  const hasLoginIdentity = Boolean(maskedLogin(account.loginAccount ?? "") || maskedLogin(account.label ?? ""));
  const nickname = hasLoginIdentity ? account.nickname?.trim() : "";
  const platformLabel = account.platform === "dola" ? "Dola" : "豆包";
  return [nickname, platformLabel, account.subscriptionLabel].filter(Boolean).join(" · ");
}

function isAccountBusy(id: string, action?: string) {
  const current = accountBusyMap[id];
  return action ? current === action : Boolean(current);
}

function healthTagType(account: DoubaoPublicAccount) {
  if (account.health === "captcha" || account.health === "logged_out") return "danger";
  if (account.imagePool?.tier === "C" || account.videoPool?.tier === "C") return "warning";
  switch (account.health) {
    case "healthy":
      return "success";
    case "cooling":
    case "quota_exhausted":
      return "warning";
    default:
      return "info";
  }
}

function healthTagText(account: DoubaoPublicAccount) {
  if (account.health === "logged_out") return "登录已失效";
  if (account.health === "captcha") return "需验证";
  if (account.health === "cooling") return "暂不可用";
  const imageOut = account.imagePool?.tier === "C";
  const videoOut = account.videoPool?.tier === "C";
  if (imageOut && videoOut) return "图片与视频额度已用完";
  if (imageOut) return "图片额度已用完";
  if (videoOut) return "视频额度已用完";
  if (account.health === "quota_exhausted") return "额度已用完";
  if (account.health === "healthy") return "正常";
  return "未检测";
}

function cleanHealthReason(value?: string | null, maxLength = 160) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function healthDetail(account: DoubaoPublicAccount) {
  const parts: string[] = [];
  const lastError = cleanHealthReason(account.lastError);
  const pools: Array<[string, DoubaoPublicAccount["imagePool"]]> = [];
  if (account.imagePool?.tier === "C") pools.push(["图片额度", account.imagePool]);
  if (account.videoPool?.tier === "C") pools.push(["视频额度", account.videoPool]);
  if (pools.length) {
    parts.push(pools.map(([label, pool]) => {
      const reason = cleanHealthReason(pool.exhaustedReason) || (pools.length === 1 ? lastError : "") || "额度已用完";
      const model = cleanHealthReason(pool.exhaustedModel);
      return `${label}：${reason}${model ? `（涉及模型：${model}）` : ""}`;
    }).join("；"));
  }
  if (account.health === "cooling") {
    const waitMs = account.cooldownRemainingMs ?? 0;
    const waitText = waitMs > 0
      ? (waitMs >= 60000 ? `约 ${Math.ceil(waitMs / 60000)} 分钟后恢复` : `约 ${Math.max(1, Math.ceil(waitMs / 1000))} 秒后恢复`)
      : "";
    const reason = lastError || "账号临时冷却中";
    parts.push(waitText ? `${reason}（${waitText}）` : reason);
  } else if (account.health === "captcha") {
    parts.push(lastError || "需要完成人机验证");
  } else if (account.health === "logged_out") {
    parts.push(lastError || "登录状态已失效，请重新登录");
  } else if (account.health === "quota_exhausted") {
    if (!parts.length) parts.push(lastError || "可用额度已用完");
  } else if (lastError && !parts.some(part => part.includes(lastError))) {
    parts.push(lastError);
  }
  return parts.filter(Boolean).join("；");
}

function syncConfigDraft(config: DoubaoConfig) {
  configDraft.concurrency = config.concurrency;
  configDraft.perAccount = config.perAccount ?? 3;
  configDraft.dolaConcurrency = config.dolaConcurrency ?? 2;
}

function resetStepDraft() {
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  lastPromptSignature = "";
}

function syncPromptInputs(nextState: DoubaoInteractiveSessionState | null) {
  const prompt = nextState?.prompt;
  if (!prompt || !prompt.ready) return;
  const sig = `${prompt.pageUrl}|${prompt.heading}|${prompt.inputs.map(item => `${item.id}:${item.kind}:${item.label}`).join(",")}`;
  if (sig === lastPromptSignature) return;
  lastPromptSignature = sig;
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  for (const item of prompt.inputs) {
    if (item.kind === "checkbox") {
      stepChecks[item.id] = Boolean(item.checked);
    } else {
      stepValues[item.id] = item.value ?? "";
    }
  }
}

function isActionDisabled(action: LoginPromptAction) {
  if (stepSubmitting.value || startingSession.value) return true;
  if (!action.disabled) return false;
  if (/\d+\s*[sS秒]/.test(action.label)) return true;
  const hasInteractiveInputs = (activePrompt.value?.inputs.length ?? 0) > 0;
  if (
    hasInteractiveInputs
    && (action.primary || /继续|登录|下一步|确认|验证|获取验证码|发送验证码|continue|next|sign in|log in|verify/i.test(action.label))
  ) {
    return false;
  }
  return true;
}

function stopSessionPolling() {
  if (sessionPollTimer) {
    clearInterval(sessionPollTimer);
    sessionPollTimer = null;
  }
}

function startSessionPolling() {
  stopSessionPolling();
  sessionPollTimer = setInterval(async () => {
    try {
      const next = await getDoubaoSessionStatus();
      const prevStatus = sessionState.value?.status;
      sessionState.value = next;
      syncPromptInputs(next);
      if (!next.active) {
        stopSessionPolling();
        if (next.status === "success" && prevStatus !== "success") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = true;
          resetStepDraft();
          ElMessage.success("账号状态已更新");
          await refreshLoginAccount(next);
        } else if (next.status === "error" || next.status === "cancelled") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = true;
          resetStepDraft();
        }
      }
    } catch {
      // 忽略单次轮询网络抖动
    }
  }, 1000);
}

async function refreshLoginAccount(result: { sessionId: string; accountId: string | null }) {
  const loginAccount = loginDisplay.take(result.sessionId);
  await refreshStatus();
  if (loginAccount && result.accountId && !maskedLogin(accounts.value.find(a => a.id === result.accountId)?.loginAccount ?? "")) {
    try { await updateDoubaoAccount({ id: result.accountId, loginAccount }); }
    catch { ElMessage.error("账号标识保存失败，请稍后重试"); }
    await refreshStatus();
  }
}

async function refreshStatus() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await getDoubaoStatus();
    status.value = data;
    sessionState.value = data.login;
    syncPromptInputs(data.login);
    syncConfigDraft(data.config);
    if (data.login.active) {
      sessionNoticeVisible.value = true;
      startSessionPolling();
    } else {
      stopSessionPolling();
    }
  } catch {
    loadError.value = "账号加载失败，请刷新重试";
  } finally {
    loading.value = false;
  }
}

function openDirectLoginDialog() {
  directLoginVisible.value = true;
}

function openSessionDialog(target?: DoubaoPublicAccount, mode?: "add" | "relogin" | "verify") {
  sessionDialogTarget.value = target ?? null;
  sessionDialogMode.value = mode ?? (target ? "relogin" : "add");
  sessionForm.platform = target?.platform ?? "doubao";
  sessionForm.proxyServer = target?.proxy?.server ?? "";
  sessionForm.proxyUsername = target?.proxy?.username ?? "";
  sessionForm.proxyPassword = "";
  sessionDialogVisible.value = true;
}

async function handleOpenAccountChrome(account: DoubaoPublicAccount, mode: "relogin" | "verify") {
  accountBusyMap[account.id] = "open";
  resetStepDraft();
  try {
    const state = await startDoubaoSession({
      platform: account.platform,
      mode,
      accountId: account.id,
      label: account.label,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    sessionNoticeVisible.value = true;
    if (mode !== "verify" || !desktopVisible.value) {
      directLoginVisible.value = true;
    }
    startSessionPolling();
  } catch {
    ElMessage.error("无法打开账号，请稍后重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleFocusChrome() {
  try {
    await focusDoubaoSession();
  } catch {
    ElMessage.warning("无法显示窗口，请稍后重试");
  }
}

async function handleStartSession() {
  startingSession.value = true;
  resetStepDraft();
  try {
    const proxy = sessionForm.proxyServer.trim()
      ? {
          server: sessionForm.proxyServer.trim(),
          username: sessionForm.proxyUsername.trim() || undefined,
          password: sessionForm.proxyPassword.trim() || undefined,
        }
      : undefined;
    const state = await startDoubaoSession({
      platform: sessionForm.platform,
      mode: sessionDialogMode.value,
      accountId: sessionDialogTarget.value?.id,
      label: sessionDialogTarget.value?.label,
      proxy,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    sessionNoticeVisible.value = true;
    sessionDialogVisible.value = false;
    directLoginVisible.value = true;
    startSessionPolling();
  } catch {
    ElMessage.error("无法开始登录，请稍后重试");
  } finally {
    startingSession.value = false;
  }
}

async function handleSubmitStep(action?: LoginPromptAction) {
  if (stepSubmitting.value || !sessionActive.value) return;
  const prompt = activePrompt.value;
  if (action?.primary && prompt) {
    const textInputs = prompt.inputs.filter(item => item.kind !== "checkbox");
    if (textInputs.length > 0 && textInputs.every(item => !(stepValues[item.id] ?? "").trim())) {
      ElMessage.warning("请先填写登录信息");
      return;
    }
  }
  stepSubmitting.value = true;
  submittingActionId.value = action?.id ?? "";
  try {
    const values: Record<string, string> = {};
    const checks: Record<string, boolean> = {};
    for (const item of prompt?.inputs ?? []) {
      if (item.kind === "checkbox") checks[item.id] = Boolean(stepChecks[item.id]);
      else values[item.id] = stepValues[item.id] ?? "";
    }
    const next = await submitDoubaoLoginStep({
      values,
      checks,
      clickActionId: action?.id,
      clickLabel: action?.label,
      pressEnter: !action,
    });
    sessionState.value = next;
    syncPromptInputs(next);
    if (!next.active) {
      stopSessionPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      if (next.status === "success") {
        sessionNoticeVisible.value = true;
        ElMessage.success("账号状态已更新");
        await refreshLoginAccount(next);
      }
    }
  } catch {
    ElMessage.error("登录未完成，请检查登录信息后重试");
  } finally {
    stepSubmitting.value = false;
    submittingActionId.value = "";
  }
}

function handleSubmitPrimaryStep() {
  const primary = activePrompt.value?.actions.find(item => item.primary) ?? activePrompt.value?.actions[0];
  void handleSubmitStep(primary);
}

async function handleCaptureNow() {
  captureBusy.value = true;
  try {
    const state = await captureDoubaoSessionNow();
    sessionState.value = state;
    if (state.status === "success") {
      stopSessionPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      ElMessage.success("账号状态已更新");
      await refreshLoginAccount(state);
    } else {
      ElMessage.warning("登录尚未完成");
    }
  } catch {
    ElMessage.error("确认失败，请稍后重试");
  } finally {
    captureBusy.value = false;
  }
}

async function handleCancelSession() {
  try {
    const state = await cancelDoubaoSession();
    sessionState.value = state;
    stopSessionPolling();
    directLoginVisible.value = false;
    resetStepDraft();
    ElMessage.info("已取消登录");
  } catch {
    ElMessage.error("取消登录失败，请重试");
  }
}

function openImportDialog() {
  importForm.platform = "doubao";
  importForm.batch = false;
  importForm.loginAccount = "";
  importForm.rawCookies = "";
  importForm.proxyServer = "";
  importForm.notes = "";
  importDialogVisible.value = true;
}

async function handleImportSubmit() {
  if (!importForm.rawCookies.trim()) {
    ElMessage.warning("请先粘贴 Cookie 内容");
    return;
  }
  importing.value = true;
  try {
    const result = await addDoubaoAccounts({
      platform: importForm.platform,
      rawCookies: importForm.rawCookies,
      notes: importForm.notes.trim() || undefined,
      proxy: importForm.proxyServer.trim() || undefined,
      batch: importForm.batch,
      loginAccount: importForm.batch ? undefined : importForm.loginAccount.trim() || undefined,
    });
    importDialogVisible.value = false;
    if (result.failed.length > 0) {
      ElMessage.warning(`成功导入 ${result.added.length} 个账号，${result.failed.length} 行格式异常已跳过`);
    } else {
      ElMessage.success(result.added.length > 1 ? `成功导入 ${result.added.length} 个账号` : "账号已导入");
    }
    await refreshStatus();
  } catch {
    ElMessage.error("导入失败，请检查内容后重试");
  } finally {
    importing.value = false;
  }
}

function openEditDialog(account: DoubaoPublicAccount, cookieMode: boolean) {
  editCookieMode.value = cookieMode;
  editForm.id = account.id;
  editForm.loginAccount = "";
  editForm.placeholder = account.loginAccount || "邮箱或手机号";
  editForm.notes = account.notes;
  editForm.rawCookies = "";
  editDialogVisible.value = true;
}

async function handleEditSubmit() {
  if (editCookieMode.value && !editForm.rawCookies.trim()) {
    ElMessage.warning("请粘贴新的 Cookie 内容");
    return;
  }
  savingEdit.value = true;
  try {
    await updateDoubaoAccount({
      id: editForm.id,
      ...(editCookieMode.value ? { rawCookies: editForm.rawCookies.trim() } : { notes: editForm.notes.trim(), loginAccount: editForm.loginAccount.trim() || undefined }),
    });
    editDialogVisible.value = false;
    ElMessage.success(editCookieMode.value ? "Cookie 已更新" : "备注已保存");
    await refreshStatus();
  } catch {
    ElMessage.error("保存失败，请检查内容后重试");
  } finally {
    savingEdit.value = false;
  }
}

function openProxyDialog(account: DoubaoPublicAccount) {
  proxyTarget.value = account;
  proxyForm.server = account.proxy?.server ?? "";
  proxyForm.username = account.proxy?.username ?? "";
  proxyForm.password = "";
  proxyForm.hasSavedPassword = account.proxy?.hasPassword ?? false;
  proxyTestResult.value = null;
  proxyDialogVisible.value = true;
}

async function handleTestProxy() {
  const target = proxyTarget.value;
  if (!target) return;
  testingProxy.value = true;
  proxyTestResult.value = null;
  try {
    const proxy = proxyForm.server.trim()
      ? {
          server: proxyForm.server.trim(),
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        }
      : null;
    const res = await testDoubaoProxy({
      platform: target.platform,
      proxy,
      accountId: target.id,
      keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
    });
    proxyTestResult.value = { ok: res.ok, summary: res.ok ? "连接正常" : "连接失败，请检查代理设置" };
  } catch {
    proxyTestResult.value = { ok: false, summary: "连接失败，请检查代理设置" };
  } finally {
    testingProxy.value = false;
  }
}

async function handleSaveProxy() {
  const target = proxyTarget.value;
  if (!target) return;
  savingProxy.value = true;
  try {
    const server = proxyForm.server.trim();
    if (!server) {
      await updateDoubaoAccount({ id: target.id, clearProxy: true });
    } else {
      await updateDoubaoAccount({
        id: target.id,
        proxy: {
          server,
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        },
        keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
      });
    }
    proxyDialogVisible.value = false;
    ElMessage.success(server ? "代理配置已保存" : "已切换为直连");
    await refreshStatus();
  } catch {
    ElMessage.error("代理保存失败，请检查设置后重试");
  } finally {
    savingProxy.value = false;
  }
}

async function handleClearProxy() {
  const target = proxyTarget.value;
  if (!target) return;
  savingProxy.value = true;
  try {
    await updateDoubaoAccount({ id: target.id, clearProxy: true });
    proxyDialogVisible.value = false;
    ElMessage.success("已清除该账号代理配置");
    await refreshStatus();
  } catch {
    ElMessage.error("清除代理失败，请重试");
  } finally {
    savingProxy.value = false;
  }
}

async function handleToggleEnabled(account: DoubaoPublicAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateDoubaoAccount({ id: account.id, enabled });
    await refreshStatus();
  } catch {
    ElMessage.error("账号状态更新失败，请重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleTestAccount(account: DoubaoPublicAccount) {
  accountBusyMap[account.id] = "test";
  try {
    const result = await testDoubaoAccount(account.id);
    if (result.ok) ElMessage.success("账号校验完成");
    else ElMessage.warning("校验未通过，请检查账号状态");
    await refreshStatus();
  } catch {
    ElMessage.error("账号校验失败，请稍后重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleDeleteAccount(account: DoubaoPublicAccount, displayAccount: string) {
  try {
    await ElMessageBox.confirm(`确定删除登录账号「${displayAccount}」吗？删除后需要重新登录或导入。`, "删除确认", {
      type: "warning",
      confirmButtonText: "删除",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteDoubaoAccount(account.id);
    ElMessage.success("账号已删除");
    await refreshStatus();
  } catch {
    ElMessage.error("账号删除失败，请重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleSaveConfig() {
  savingConfig.value = true;
  try {
    await saveDoubaoConfig({
      concurrency: configDraft.concurrency,
      perAccount: configDraft.perAccount,
      dolaConcurrency: configDraft.dolaConcurrency,
    });
    ElMessage.success("豆包 / Dola 运行配置已保存");
    await refreshStatus();
  } catch {
    ElMessage.error("设置保存失败，请重试");
  } finally {
    savingConfig.value = false;
  }
}

watch(
  () => props.visible,
  visible => {
    if (visible) {
      void refreshStatus();
    } else {
      stopSessionPolling();
    }
  },
);

let usageTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  usageTimer = setInterval(async () => {
    if (!props.visible || loading.value || !status.value) return;
    const next = await getDoubaoStatus().catch(() => null);
    if (next && status.value) status.value.accounts = next.accounts;
  }, 4000);
  if (props.visible) {
    void refreshStatus();
  }
});

onBeforeUnmount(() => {
  clearInterval(usageTimer);
  stopSessionPolling();
});
</script>

<style lang="scss" scoped src="../loginAccountPanel.scss"></style>
<style lang="scss" scoped>
.healthReason {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
</style>
