<template>
  <div class="accountPanel">
    <loginAccountHeader
      :count="status?.accounts.length"
      :active="loginActive"
      :starting="startingLogin"
      :loading="loading"
      :loadError="loadError"
      @login="loginActive ? openDirectLoginDialog() : handleQuickLogin()"
      @importAccounts="openImportDialog"
      @refresh="refreshStatus" />

    <div v-if="loginState && (loginState.active || loginNoticeVisible)" class="loginBanner" role="status">
      <span>{{ directLoginTitle }}</span>
      <el-tag size="small" :type="loginTagType" effect="plain">{{ loginStatusLabel }}</el-tag>
      <div class="bannerActions">
        <el-button v-if="loginActive && desktopVisible" plain size="small" @click="handleFocusChrome">显示窗口</el-button>
        <el-button v-if="loginActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
          {{ loginState.mode === "session" ? "完成并关闭" : "确认登录" }}
        </el-button>
        <el-button v-if="loginActive" size="small" @click="handleCancelLogin">
          {{ loginState.mode === "session" ? "关闭窗口" : "取消登录" }}
        </el-button>
        <el-button v-else text size="small" @click="loginNoticeVisible = false">关闭</el-button>
      </div>
    </div>

    <div v-if="accounts.length" class="accountList">
      <loginAccountRow
        v-for="(account, index) in accounts"
        :key="account.id"
        :account="account"
        :index="index"
        :busyAction="accountBusyMap[account.id]"
        :subtitle="account.quota?.plan"
        unit="词元"
        :remaining="account.tokenRemaining ?? account.quota?.tokenRemaining"
        :total="account.tokenTotal ?? account.quota?.tokenTotal"
        :weeklyUsedPct="account.quota?.weeklyUsedPct"
        @toggle="handleToggleEnabled(account, $event)"
        @edit="openEditDialog(account, $event)"
        @proxy="openProxyDialog(account)"
        @remove="handleDeleteAccount(account, $event)">
        <template #status>
          <el-tag size="small" :type="accountStatusType(account)" effect="plain">{{ accountStatusText(account) }}</el-tag>
          <span v-if="accountStatusDetail(account)" class="healthReason" :title="accountStatusDetail(account)">{{ accountStatusDetail(account) }}</span>
        </template>
        <template #action>
          <el-button
            size="small"
            :disabled="isAccountBusy(account.id)"
            :loading="isAccountBusy(account.id, 'quota')"
            @click="handleQueryQuota(account)">
            查额度
          </el-button>
        </template>
        <template #more>
          <el-dropdown-item :disabled="loginActive" @click="handleOpenAccountSession(account)">打开账号</el-dropdown-item>
          <el-dropdown-item :disabled="loginActive" @click="handleOpenAccountChrome(account)">重新登录</el-dropdown-item>
        </template>
      </loginAccountRow>
    </div>

    <section aria-labelledby="museConfigTitle">
      <el-collapse v-model="configExpanded">
        <el-collapse-item name="runtime">
          <template #title>
            <span id="museConfigTitle" class="collapseTitle">运行设置</span>
          </template>
          <div class="configForm">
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

        <el-collapse v-model="loginOptionExpanded" class="directOptionCollapse">
          <el-collapse-item name="options">
            <template #title>
              <span class="directOptionTitle">代理设置</span>
            </template>
            <div class="dialogForm">
              <div class="fieldGroup">
                <label>登录代理（可选）</label>
                <el-input
                  v-model="loginForm.proxyServer"
                  dir="ltr"
                  placeholder="留空使用直连"
                  clearable />
              </div>
              <div v-if="loginForm.proxyServer.trim()" class="fieldGrid">
                <div class="fieldGroup">
                  <label>代理用户名（可选）</label>
                  <el-input v-model="loginForm.proxyUsername" dir="ltr" clearable />
                </div>
                <div class="fieldGroup">
                  <label>代理密码（可选）</label>
                  <el-input v-model="loginForm.proxyPassword" type="password" showPassword dir="ltr" clearable />
                </div>
              </div>
              <div class="directOptionActions">
                <el-button size="small" type="primary" plain :loading="startingLogin" @click="handleStartLogin">
                  应用并重新加载
                </el-button>
              </div>
            </div>
          </el-collapse-item>
        </el-collapse>
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
          <div>
            <el-button v-if="desktopVisible && loginActive" plain size="small" :icon="IconBrowser" @click="handleFocusChrome">
              显示窗口
            </el-button>
          </div>
          <div class="proxyDialogRight">
            <el-button v-if="loginActive" size="small" :loading="captureBusy" @click="handleCaptureNow">
              确认登录
            </el-button>
            <el-button size="small" @click="handleCancelLogin">取消登录</el-button>
          </div>
        </div>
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
      </div>
      <template #footer>
        <div class="proxyDialogFooter">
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
import {
  addMuseAccounts,
  cancelMuseLogin,
  captureMuseLoginNow,
  deleteMuseAccount,
  focusMuseLogin,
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

const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: true });

const loading = ref(false);
const loadError = ref("");
const status = ref<MuseStatusResponse | null>(null);
const loginDisplay = useLoginDisplay();
const loginState = ref<MuseInteractiveLoginState | null>(null);
const loginNoticeVisible = ref(false);
const captureBusy = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive({
  concurrency: 2,
  perAccount: 2,
});

// 原生直登弹窗
const directLoginVisible = ref(false);
const loginDialogTarget = ref<MusePublicAccount | null>(null);
const startingLogin = ref(false);
const stepSubmitting = ref(false);
const submittingActionId = ref("");
const loginOptionExpanded = ref<string[]>([]);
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

// 代理配置弹窗
const proxyDialogVisible = ref(false);
const proxyTarget = ref<MusePublicAccount | null>(null);
const savingProxy = ref(false);
const proxyForm = reactive({
  server: "",
  username: "",
  password: "",
  hasSavedPassword: false,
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

function isExpired(account: MusePublicAccount) {
  return account.expiresSource === "real" && !!account.expiresAt && account.expiresAt <= Date.now() / 1000;
}

function hasRecentError(account: MusePublicAccount) {
  return Boolean(account.lastError?.trim());
}

function accountStatusType(account: MusePublicAccount) {
  if (isExpired(account)) return "danger";
  if (account.status === "error") return "danger";
  if (hasRecentError(account)) return "warning";
  if (account.status === "ok") return "success";
  return "info";
}

function accountStatusText(account: MusePublicAccount) {
  if (isExpired(account)) return "登录已过期";
  if (account.status === "error") return "异常";
  if (hasRecentError(account)) return "最近异常";
  if (account.status === "ok") return "正常";
  return "未检测";
}

function cleanStatusReason(value?: string | null, maxLength = 160) {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function formatExpireAt(seconds: number) {
  const date = new Date(seconds * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function accountStatusDetail(account: MusePublicAccount) {
  const lastError = cleanStatusReason(account.lastError);
  if (isExpired(account)) {
    const expiredAt = account.expiresAt ? `（${formatExpireAt(account.expiresAt)} 到期）` : "";
    return lastError ? `登录凭证已过期${expiredAt}；最近异常：${lastError}` : `登录凭证已过期${expiredAt}，请重新登录或更新 Cookie`;
  }
  if (account.status === "error") return lastError || "账号检测异常，请重新校验";
  if (lastError) return `最近异常：${lastError}`;
  return "";
}

function syncConfigDraft(config: MuseConfig) {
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
  loginOptionExpanded.value = [];
  resetStepDraft();
  directLoginVisible.value = true;
  await handleStartLogin();
}

async function handleOpenAccountSession(account: MusePublicAccount) {
  accountBusyMap[account.id] = "session";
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
  accountBusyMap[account.id] = "open";
  try {
    await handleQuickLogin(account);
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleFocusChrome() {
  try {
    await focusMuseLogin();
  } catch {
    ElMessage.warning("无法显示窗口，请稍后重试");
  }
}

async function handleStartLogin() {
  startingLogin.value = true;
  resetStepDraft();
  try {
    const proxy = loginForm.proxyServer.trim()
      ? {
          server: loginForm.proxyServer.trim(),
          username: loginForm.proxyUsername.trim() || undefined,
          password: loginForm.proxyPassword.trim() || undefined,
        }
      : undefined;
    const state = await startMuseLogin({
      label: loginDialogTarget.value?.label,
      accountId: loginDialogTarget.value?.id,
      proxy,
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

async function handleCaptureNow() {
  captureBusy.value = true;
  try {
    const state = await captureMuseLoginNow();
    loginState.value = state;
    if (state.status === "success") {
      stopLoginPolling();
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
      proxy: importForm.proxyServer.trim() || undefined,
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
  accountBusyMap[account.id] = "quota";
  try {
    const quota = await queryMuseAccountQuota(account.id);
    if (quota.tokenRemaining != null || quota.tokenTotal != null) ElMessage.success("已更新词元额度");
    else ElMessage.info(quota.weeklyUsedPct != null ? "仅查询到本周使用比例" : "平台暂未提供词元数值");
  } catch {
    ElMessage.error("词元额度查询失败，请稍后重试");
  } finally {
    await refreshStatus();
    delete accountBusyMap[account.id];
  }
}

function openProxyDialog(account: MusePublicAccount) {
  proxyTarget.value = account;
  proxyForm.server = account.proxy?.server ?? "";
  proxyForm.username = account.proxy?.username ?? "";
  proxyForm.password = "";
  proxyForm.hasSavedPassword = account.proxy?.hasPassword ?? false;
  proxyDialogVisible.value = true;
}

async function handleSaveProxy() {
  if (!proxyTarget.value) return;
  savingProxy.value = true;
  try {
    const server = proxyForm.server.trim();
    if (!server) {
      await updateMuseAccount({ id: proxyTarget.value.id, clearProxy: true });
      ElMessage.success("已清除代理，恢复直连");
    } else {
      await updateMuseAccount({
        id: proxyTarget.value.id,
        proxy: {
          server,
          username: proxyForm.username.trim() || undefined,
          password: proxyForm.password.trim() || undefined,
        },
        keepProxyPassword: proxyForm.hasSavedPassword && !proxyForm.password.trim(),
      });
      ElMessage.success("账号代理已保存");
    }
    proxyDialogVisible.value = false;
    await refreshStatus();
  } catch {
    ElMessage.error("代理保存失败，请检查设置后重试");
  } finally {
    savingProxy.value = false;
  }
}

async function handleClearProxy() {
  if (!proxyTarget.value) return;
  savingProxy.value = true;
  try {
    await updateMuseAccount({ id: proxyTarget.value.id, clearProxy: true });
    proxyDialogVisible.value = false;
    ElMessage.success("已清除该账号代理");
    await refreshStatus();
  } catch {
    ElMessage.error("清除代理失败，请重试");
  } finally {
    savingProxy.value = false;
  }
}

async function handleDeleteAccount(account: MusePublicAccount, displayAccount: string) {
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
.healthReason {
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.directOptionCollapse {
  margin-top: 4px;

  .directOptionTitle {
    font-size: 12px;
    color: var(--el-text-color-secondary);
  }

  .directOptionActions {
    display: flex;
    justify-content: flex-end;
  }
}
</style>
