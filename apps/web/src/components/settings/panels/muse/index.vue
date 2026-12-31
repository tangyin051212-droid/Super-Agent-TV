<template>
  <div class="accountPanel">
    <section class="introCard">
      <loginAccountHeader
        :count="status?.accounts.length"
        :active="loginActive"
        :starting="startingLogin"
        :loading="loading"
        :loadError="loadError"
        @login="loginActive ? openDirectLoginDialog() : handleQuickLogin()"
        @importAccounts="openImportDialog"
        @refresh="refreshStatus"
      />
      <p class="compactHint">登录后自动识别头像、名称、邮箱或手机号、订阅和词元额度。</p>
    </section>

    <div v-if="loginState && (loginState.active || loginNoticeVisible)" class="loginBanner" role="status">
      <span>{{ directLoginTitle }}</span>
      <el-tag size="small" :type="loginTagType" effect="plain">{{ loginStatusLabel }}</el-tag>
      <span class="bannerMsg">{{ loginState.message }}</span>
    </div>

    <div v-if="accounts.length" class="accountList">
      <loginAccountCard
        v-for="account in accounts"
        :key="account.id"
        :avatar="account.avatar || ''"
        :name="account.nickname || 'Muse 账号'"
        :login="museLoginLabel(account)"
        :plan="account.subscriptionLabel || account.quota?.plan || ''"
        :state="accountState(account)"
        :notice="museStateNotice(account)"
        :enabled="account.enabled"
        :busy="isAccountBusy(account.id)"
        :busyAction="accountBusyMap[account.id]"
        :switchBusy="isAccountBusy(account.id, 'toggle')"
        :recheckBusy="isAccountBusy(account.id, 'quota')"
        @toggle="handleToggleEnabled(account, $event)"
        @recheck="handleQueryQuota(account)"
        @open="handleOpenAccountSession(account)"
        @relogin="handleOpenAccountChrome(account)"
        @remove="handleDeleteAccount(account)"
      >
        <template #quota>
          <div class="quotaGrid">
            <div class="quotaItem">
              <span class="quotaLabel">词元余额</span>
              <strong>{{ tokenBalanceText(account) }}</strong>
              <small>{{ account.tokenTotal || account.quota?.tokenTotal ? `总计 ${formatTokenTotal(account.tokenTotal ?? account.quota?.tokenTotal)}` : "平台词元余额" }}</small>
            </div>
            <div class="quotaItem">
              <span class="quotaLabel">本周用量</span>
              <strong>{{ account.quota?.weeklyUsedPct != null ? `已用 ${account.quota.weeklyUsedPct}%` : "未知" }}</strong>
              <small>{{ account.quota?.weeklyReset ? `重置时间 ${account.quota.weeklyReset}` : (museLimitHint(account) || "周限额使用情况") }}</small>
            </div>
          </div>
        </template>
        <template #more>
          <el-dropdown-item @click="openEditDialog(account, true)">更新 Cookie</el-dropdown-item>
          <el-dropdown-item @click="openEditDialog(account, false)">编辑备注</el-dropdown-item>
        </template>
      </loginAccountCard>
    </div>
    <el-empty v-if="!accounts.length && !loading" description="尚未添加 Muse 账号" :image-size="60" />

    <section aria-labelledby="museConfigTitle">
      <el-collapse v-model="configExpanded">
        <el-collapse-item name="runtime">
          <template #title>
            <span id="museConfigTitle" class="collapseTitle">运行设置</span>
          </template>
          <div class="configForm">
            <div class="configRow">
              <label for="museChromiumPath">Chrome / Edge 路径（留空自动探测）</label>
              <el-input
                id="museChromiumPath"
                v-model="configDraft.chromiumPath"
                dir="ltr"
                clearable
                :placeholder="status?.chromium.path || '自动探测本机 Chrome / Edge 路径'" />
            </div>

            <div class="configGrid">
              <div class="configRow">
                <label for="museConcurrency">Muse 总并发</label>
                <el-input-number id="museConcurrency" v-model="configDraft.concurrency" :min="1" :max="16" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="museperAccount">Muse 单账号并发</label>
                <el-input-number id="museperAccount" v-model="configDraft.perAccount" :min="1" :max="4" :precision="0" controlsPosition="right" size="small" />
              </div>
            </div>

            <div class="configActions">
              <el-button type="primary" size="small" :loading="savingConfig" @click="handleSaveConfig">保存设置</el-button>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
    </section>

    <!-- Muse 原生直登弹窗 -->
    <el-dialog
      v-model="directLoginVisible"
      :title="directLoginTitle"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false">
      <div class="directLoginBody">
        <el-alert v-if="activePrompt?.hasCaptcha" title="请在登录窗口完成安全验证。" type="warning" :closable="false" showIcon />
        <el-alert v-else-if="activePrompt?.errorMessage" type="error" :closable="false" showIcon>
          <template #title><errorNotice message="登录失败" /></template>
        </el-alert>
        <div v-if="startingLogin || !activePrompt?.ready" class="directLoginLoading" v-show="!activePrompt?.hasCaptcha && !activePrompt?.errorMessage">
          <div class="loadingDots" aria-hidden="true" />
          <p class="loadingTitle">正在连接 Muse 登录页…</p>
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
                  @input="value => (item.kind === 'email' || item.kind === 'tel') && loginDisplay.change(loginState?.sessionId, value)"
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
        <el-button @click="handleCancelLogin">取消</el-button>
      </template>
    </el-dialog>

    <!-- 导入 Cookie 弹窗 -->
    <el-dialog
      v-model="importDialogVisible"
      title="导入 Muse Cookie"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody>
      <div class="dialogForm">
        <div class="modeRow">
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

  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { maskedLogin, useLoginDisplay } from "@/lib/loginAccount";
import loginAccountHeader from "../loginAccountHeader.vue";
import loginAccountCard from "../loginAccountCard.vue";
import {
  addMuseAccounts,
  cancelMuseLogin,
  deleteMuseAccount,
  getMuseLoginStatus,
  getMuseStatus,
  queryMuseAccountQuota,
  saveMuseConfig,
  startMuseLogin,
  submitMuseLoginStep,
  updateMuseAccount,
  type LoginPromptAction,
  type MuseConfig,
  type MuseInteractiveLoginState,
  type MusePublicAccount,
  type MuseStatusResponse,
} from "@/api/muse";
import {
  accountFailureNotice,
  accountStateOf,
  hasAccountProfile,
  shortenStateDetail,
  type AccountSessionState,
} from "@/lib/accountState";

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const loading = ref(false);
const loadError = ref("");
const status = ref<MuseStatusResponse | null>(null);
const loginDisplay = useLoginDisplay();
const loginState = ref<MuseInteractiveLoginState | null>(null);
const loginNoticeVisible = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive({
  chromiumPath: "",
  concurrency: 2,
  perAccount: 2,
});

// 原生直登弹窗
const directLoginVisible = ref(false);
const loginDialogTarget = ref<MusePublicAccount | null>(null);
const startingLogin = ref(false);
const stepSubmitting = ref(false);
const submittingActionId = ref("");
const stepValues = reactive<Record<string, string>>({});
const stepChecks = reactive<Record<string, boolean>>({});
let lastPromptSignature = "";
const loginForm = reactive({
  proxyServer: "",
  proxyUsername: "",
  proxyPassword: "",
});

// Cookie 导入弹窗
const importDialogVisible = ref(false);
const importing = ref(false);
const importForm = reactive({
  loginAccount: "",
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

let loginPollTimer: ReturnType<typeof setInterval> | null = null;

const accounts = computed(() => status.value?.accounts ?? []);
const loginActive = computed(() => loginState.value?.active === true);
const desktopVisible = computed(() => status.value?.desktop?.visible === true);
const activePrompt = computed(() => loginState.value?.prompt ?? null);

const directLoginTitle = computed(() => {
  if (loginState.value?.mode === "session") return "Muse 账号";
  if (loginState.value?.mode === "relogin" || loginDialogTarget.value) return "重新登录 Muse";
  return "登录 Muse";
});

const loginTagType = computed(() => {
  const s = loginState.value?.status;
  if (s === "success") return "success";
  if (s === "error") return "danger";
  if (s === "capturing") return "warning";
  return "primary";
});

const loginStatusLabel = computed(() => {
  const isSession = loginState.value?.mode === "session";
  const map: Record<string, string> = {
    idle: "空闲",
    waiting: isSession ? "已打开" : "等待登录中",
    capturing: "确认中",
    success: isSession ? "已同步" : "登录成功",
    cancelled: isSession ? "已关闭" : "已取消",
    error: "登录异常",
  };
  return map[loginState.value?.status ?? "idle"] ?? "未知";
});

function isAccountBusy(id: string, action?: string) {
  const current = accountBusyMap[id];
  return action ? current === action : Boolean(current);
}

/** 后端会话状态 → 统一账号状态口径的会话档位。 */
const MUSE_SESSION_BY_STATUS: Record<string, AccountSessionState> = {
  ok: "ready",
  expired: "expired",
  error: "failed",
  unknown: "unknown",
};

/** 五平台统一的账号状态判定：最近一次整套识别结果优先于会话健康度。 */
function accountState(account: MusePublicAccount) {
  return accountStateOf({
    enabled: account.enabled,
    session: MUSE_SESSION_BY_STATUS[account.status] ?? "unknown",
    hasProfile: hasAccountProfile(account, account.quota ?? account),
    profileStatus: account.profileStatus,
    profileNotice: account.profileNotice,
    lastError: account.lastError,
  });
}

function accountStatusType(account: MusePublicAccount) {
  return accountState(account).tone;
}

function accountStatusText(account: MusePublicAccount) {
  return accountState(account).text;
}

function museLoginLabel(account: MusePublicAccount) {
  const masked = maskedLogin(account.loginAccount || "") || (account.loginAccount?.includes("@") ? account.loginAccount : "");
  if (masked) return masked;
  const key = accountState(account).key;
  if (key === "reauth") return "登录已过期，请重新登录";
  if (key === "network") return "暂时读不到账号页面";
  return "暂未识别邮箱或手机号";
}

function museStateNotice(account: MusePublicAccount) {
  const state = accountState(account);
  if (state.key === "ok" || state.key === "disabled") return "";
  return shortenStateDetail(state.detail || state.text, 88);
}

function formatTokenTotal(value?: number) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("zh-CN") : "";
}

function tokenBalanceText(account: MusePublicAccount) {
  const v = account.tokenRemaining ?? account.quota?.tokenRemaining;
  return typeof v === "number" && Number.isFinite(v) ? `${v.toLocaleString("zh-CN")} 词元` : "未读取";
}

function museLimitHint(account: MusePublicAccount) {
  if (account.videoLimit === "weekly") return "本周视频次数已用尽";
  if (account.videoLimit === "quota") return "视频额度不足";
  if (account.imageLimited) return "图片额度不足";
  return "";
}

function formatExpireAt(seconds: number) {
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function accountStatusDetail(account: MusePublicAccount) {
  const state = accountState(account);
  if (state.key === "reauth" && account.expiresAt && account.expiresAt <= Date.now() / 1000)
    return `登录凭证已于 ${formatExpireAt(account.expiresAt)} 到期，请重新登录或导入新的 Cookie`;
  return state.detail;
}

function syncConfigDraft(config: MuseConfig) {
  configDraft.chromiumPath = config.chromiumPath ?? "";
  configDraft.concurrency = config.concurrency;
  configDraft.perAccount = config.perAccount ?? 2;
}

function resetStepDraft() {
  for (const key of Object.keys(stepValues)) delete stepValues[key];
  for (const key of Object.keys(stepChecks)) delete stepChecks[key];
  lastPromptSignature = "";
}

function syncPromptInputs(nextState: MuseInteractiveLoginState | null) {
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
  if (stepSubmitting.value || startingLogin.value) return true;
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

function stopLoginPolling() {
  if (loginPollTimer) {
    clearInterval(loginPollTimer);
    loginPollTimer = null;
  }
}

function startLoginPolling() {
  stopLoginPolling();
  loginPollTimer = setInterval(async () => {
    try {
      const next = await getMuseLoginStatus();
      const prevStatus = loginState.value?.status;
      loginState.value = next;
      syncPromptInputs(next);
      if (!next.active) {
        stopLoginPolling();
        if (next.status === "success" && prevStatus !== "success") {
          directLoginVisible.value = false;
          loginNoticeVisible.value = true;
          resetStepDraft();
          ElMessage.success("账号状态已更新");
          await refreshLoginAccount(next);
        } else if (next.status === "error" || next.status === "cancelled") {
          directLoginVisible.value = false;
          loginNoticeVisible.value = true;
          resetStepDraft();
        }
      }
    } catch {
      // 忽略单次轮询抖动
    }
  }, 1000);
}

async function refreshLoginAccount(result: { sessionId: string; accountId: string | null }) {
  const loginAccount = loginDisplay.take(result.sessionId);
  await refreshStatus();
  if (loginAccount && result.accountId && !maskedLogin(accounts.value.find(a => a.id === result.accountId)?.loginAccount ?? "")) {
    try { await updateMuseAccount({ id: result.accountId, loginAccount }); }
    catch { ElMessage.error("账号标识保存失败，请稍后重试"); }
    await refreshStatus();
  }
}

async function refreshStatus() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await getMuseStatus();
    status.value = data;
    loginState.value = data.login;
    syncPromptInputs(data.login);
    syncConfigDraft(data.config);
    if (data.login.active) {
      loginNoticeVisible.value = true;
      startLoginPolling();
    } else {
      stopLoginPolling();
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

async function handleQuickLogin(target?: MusePublicAccount) {
  loginDialogTarget.value = target ?? null;
  loginForm.proxyServer = target?.proxy?.server ?? "";
  loginForm.proxyUsername = target?.proxy?.username ?? "";
  loginForm.proxyPassword = "";
  resetStepDraft();
  directLoginVisible.value = true;
  await handleStartLogin();
}

async function handleOpenAccountSession(account: MusePublicAccount) {
  accountBusyMap[account.id] = "open";
  loginDialogTarget.value = account;
  resetStepDraft();
  try {
    const state = await startMuseLogin({
      accountId: account.id,
      label: account.label,
      mode: "session",
    });
    loginState.value = state;
    syncPromptInputs(state);
    loginNoticeVisible.value = true;
    if (!desktopVisible.value) {
      directLoginVisible.value = true;
    }
    startLoginPolling();
  } catch {
    ElMessage.error("无法打开账号，请稍后重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleOpenAccountChrome(account: MusePublicAccount) {
  accountBusyMap[account.id] = "relogin";
  try {
    await handleQuickLogin(account);
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleStartLogin() {
  startingLogin.value = true;
  resetStepDraft();
  try {
    const state = await startMuseLogin({
      label: loginDialogTarget.value?.label,
      accountId: loginDialogTarget.value?.id,
    });
    loginState.value = state;
    syncPromptInputs(state);
    loginNoticeVisible.value = true;
    directLoginVisible.value = true;
    startLoginPolling();
  } catch {
    directLoginVisible.value = false;
    ElMessage.error("无法开始登录，请稍后重试");
  } finally {
    startingLogin.value = false;
  }
}

async function handleSubmitStep(action?: LoginPromptAction) {
  if (stepSubmitting.value || !loginActive.value) return;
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
    const next = await submitMuseLoginStep({
      values,
      checks,
      clickActionId: action?.id,
      clickLabel: action?.label,
      pressEnter: !action,
    });
    loginState.value = next;
    syncPromptInputs(next);
    if (!next.active) {
      stopLoginPolling();
      directLoginVisible.value = false;
      resetStepDraft();
      if (next.status === "success") {
        loginNoticeVisible.value = true;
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

async function handleCancelLogin() {
  try {
    const state = await cancelMuseLogin();
    loginState.value = state;
    stopLoginPolling();
    directLoginVisible.value = false;
    resetStepDraft();
    ElMessage.info("已取消登录");
  } catch {
    ElMessage.error("取消登录失败，请重试");
  }
}

function openImportDialog() {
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
    const result = await addMuseAccounts({
      rawCookies: importForm.rawCookies,
      notes: importForm.notes.trim() || undefined,
      batch: importForm.batch,
      loginAccount: importForm.batch ? undefined : importForm.loginAccount.trim() || undefined,
    });
    importDialogVisible.value = false;
    if (result.failed.length > 0) {
      ElMessage.warning(`成功导入 ${result.added.length} 个账号，${result.failed.length} 行格式异常已跳过`);
    } else {
      ElMessage.success(result.added.length > 1 ? `成功导入 ${result.added.length} 个 Muse 账号` : "Muse 账号已导入");
    }
    await refreshStatus();
  } catch {
    ElMessage.error("导入失败，请检查内容后重试");
  } finally {
    importing.value = false;
  }
}

function openEditDialog(account: MusePublicAccount, cookieMode: boolean) {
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
    await updateMuseAccount({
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

async function handleToggleEnabled(account: MusePublicAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateMuseAccount({ id: account.id, enabled });
    account.enabled = enabled;
    await refreshStatus();
  } catch {
    ElMessage.error("账号状态更新失败，请重试");
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleQueryQuota(account: MusePublicAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "quota";
  try {
    const quota = await queryMuseAccountQuota(account.id);
    if (quota.tokenRemaining != null || quota.tokenTotal != null) ElMessage.success("已重新识别账号资料与词元额度");
    else if (quota.weeklyUsedPct != null) ElMessage.success("账号资料已重新识别（平台暂未提供词元余额数值）");
    else ElMessage.success("账号资料已重新识别");
  } catch (error) {
    const failure = accountFailureNotice(error);
    if (failure.key === "reauth") {
      ElMessage.error("登录已过期，请重新登录");
      try {
        await ElMessageBox.confirm("重新登录后，系统会自动识别账号资料与词元额度。", "登录已过期", {
          type: "warning",
          confirmButtonText: "重新登录",
          cancelButtonText: "稍后",
        });
        void handleOpenAccountChrome(account);
      } catch {
        // 用户选择稍后处理，卡片上保留「重新登录」入口。
      }
    } else if (failure.key === "network") {
      ElMessage.warning("网络连接异常：页面暂时读不到，已保留上次识别资料");
    } else {
      ElMessage.warning(failure.detail || failure.title);
    }
  } finally {
    await refreshStatus();
    delete accountBusyMap[account.id];
  }
}

async function handleDeleteAccount(account: MusePublicAccount, displayAccount?: string) {
  const labelText = displayAccount || account.nickname || account.loginAccount || account.label;
  try {
    await ElMessageBox.confirm(`确定删除登录账号「${labelText}」吗？删除后需要重新登录或导入。`, "删除确认", {
      type: "warning",
      confirmButtonText: "删除",
      cancelButtonText: "取消",
    });
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteMuseAccount(account.id);
    ElMessage.success("Muse 账号已删除");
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
    const saved = await saveMuseConfig({ ...configDraft });
    syncConfigDraft(saved);
    ElMessage.success("Muse 运行配置已保存");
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
    if (visible) void refreshStatus();
    else stopLoginPolling();
  },
);

let usageTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  void refreshStatus();
  usageTimer = setInterval(async () => {
    if (!props.visible || loading.value || !status.value) return;
    const next = await getMuseStatus().catch(() => null);
    if (next && status.value) status.value.accounts = next.accounts;
  }, 4000);
});
onBeforeUnmount(() => {
  clearInterval(usageTimer);
  stopLoginPolling();
});
</script>

<style lang="scss" scoped src="../loginAccountPanel.scss"></style>
<style lang="scss" scoped>
.introCard {
  padding: 16px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 12px;
  background: var(--el-bg-color-overlay);
}

.compactHint {
  margin: 6px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.6;
}

.accountList {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.loginBanner {
  font-size: 12px;

  .bannerMsg {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    color: var(--el-text-color-secondary);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.quotaGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.quotaItem {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--el-fill-color-light);

  .quotaLabel {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  strong {
    color: var(--el-text-color-primary);
    font-size: 15px;
  }

  small {
    overflow: hidden;
    color: var(--el-text-color-secondary);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

@media (max-width: 680px) {
  .quotaGrid { grid-template-columns: 1fr; }
}
</style>
