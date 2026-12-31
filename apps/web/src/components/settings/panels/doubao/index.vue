<template>
  <div class="doubaoPanel">
    <section class="introCard">
      <loginAccountHeader
        :count="accounts.length"
        :active="sessionActive"
        :starting="startingSession"
        :loading="loading"
        :loadError="loadError"
        @login="sessionActive ? openDirectLoginDialog() : openSessionDialog()"
        @importAccounts="openImportDialog"
        @refresh="refreshStatus"
      />
      <p class="compactHint">{{ panelHintText }}</p>
      <details v-if="fixedPlatform === 'doubao'" class="pointRateDetails">
        <summary>查看豆包官方点数参考标准（按模型 / 时长 / 清晰度）</summary>
        <div class="pointRateTableWrap">
          <table class="pointRateTable">
            <thead><tr><th>类型 / 模型</th><th>清晰度</th><th>官方参考扣点</th></tr></thead>
            <tbody>
              <tr><td>Seedream 4.5</td><td>2K</td><td>约 6 点 / 张</td></tr>
              <tr><td>Seedream 5.0 Flash</td><td>2K</td><td>约 9 点 / 张</td></tr>
              <tr><td>Seedream 5.5</td><td>2K</td><td>约 12 点 / 张（实测 12.00 点）</td></tr>
              <tr><td>Seedream 5.0 Pro</td><td>2K</td><td>约 24 点 / 张</td></tr>
              <tr><td>Seedance 2.0 Mini</td><td>720P</td><td>约 53.04 点 / 秒（5s≈265.20 点）</td></tr>
              <tr><td>Seedance 2.0 Fast</td><td>720P</td><td>约 84.62 点 / 秒（4s≈338.49 点）</td></tr>
              <tr><td>Seedance 2.0</td><td>720P</td><td>约 169.24 点 / 秒</td></tr>
              <tr><td>Seedance 2.5 Flash</td><td>720P</td><td>约 126.93 点 / 秒</td></tr>
              <tr><td>Seedance 2.5</td><td>720P / 1080P</td><td>约 190.40 点/秒（1080P 按像素折算）</td></tr>
              <tr><td>Seedance 2.6 Flash</td><td>720P / 1080P</td><td>约 126.93 点 / 秒（1080P 按比例折算）</td></tr>
              <tr><td>Seedance 2.6</td><td>720P / 1080P / 4K</td><td>约 253.86 点 / 秒（1080P/4K 按像素折算）</td></tr>
            </tbody>
          </table>
          <p class="pointRateNote">以上参考豆包官网「订阅与额度管理 → 额度消耗明细」与官方倍率整理；实际扣点以豆包官网实时明细为准。</p>
        </div>
      </details>
    </section>

    <div v-if="sessionState && ((sessionState.active && sessionState.mode !== 'session') || (!sessionState.active && sessionNoticeVisible))" class="sessionBanner" :class="sessionBannerClass" role="status">
      <div class="sessionBannerBody">
        <strong>{{ sessionBannerTitle }}</strong>
        <p>{{ sessionState.message }}</p>
      </div>
      <el-tag size="small" :type="sessionTagType" effect="plain">{{ sessionStatusLabel }}</el-tag>
    </div>

    <div class="accountList">
      <loginAccountCard
        v-for="account in accounts"
        :key="account.id"
        :avatar="account.avatar || ''"
        :name="account.nickname || (account.platform === 'dola' ? 'Dola 账号' : '豆包账号')"
        :login="loginLabel(account)"
        :plan="subscriptionTierLabel(account)"
        :state="accountState(account)"
        :notice="stateNotice(account)"
        :enabled="account.enabled"
        :busy="isAccountBusy(account.id)"
        :busyAction="accountBusyMap[account.id]"
        :switchBusy="isAccountBusy(account.id, 'toggle')"
        :recheckBusy="isAccountBusy(account.id, 'test')"
        @toggle="value => handleToggleEnabled(account, value)"
        @recheck="handleTestAccount(account)"
        @open="handleOpenAccountSession(account)"
        @relogin="handleOpenAccountChrome(account, 'relogin')"
        @remove="handleDeleteAccount(account)"
      >
        <template #quota>
          <div class="quotaMetaTop">
            <el-tag size="small" type="info" effect="plain">{{ fixedPlatform === 'dola' ? 'Dola' : '豆包' }}</el-tag>
            <span v-if="account.busy" class="mutedSmall">任务执行中</span>
          </div>
          <div v-if="fixedPlatform === 'doubao'" class="quotaGrid">
            <div class="quotaItem">
              <span class="quotaLabel">可用额度点</span>
              <strong class="quotaValue">{{ pointsBalanceText(account) }}</strong>
              <small>{{ doubaoBreakdownText(account) }}</small>
            </div>
            <div class="quotaItem">
              <span class="quotaLabel">套餐 / 赠送点数</span>
              <strong class="quotaValueSmall">{{ doubaoSubGiftText(account) }}</strong>
              <small>{{ account.officialQuotaTotal !== null ? `总池 ${formatNumber(account.officialQuotaTotal)} 点` : "来自官方订阅与额度接口" }}</small>
            </div>
            <div class="quotaItem">
              <span class="quotaLabel">最近点数消耗</span>
              <strong class="quotaValueSmall">{{ lastCostPointsText(account) }}</strong>
              <small :title="lastCostModelText(account)">{{ lastCostModelText(account) }}</small>
            </div>
          </div>
          <div v-else class="quotaGrid">
            <div class="quotaItem">
              <span class="quotaLabel">免费生图计次</span>
              <strong class="quotaValueSmall">{{ dolaImageFreeText(account) }}</strong>
              <small>按官方每日免费次数，不扣点数</small>
            </div>
            <div class="quotaItem">
              <span class="quotaLabel">免费视频状态</span>
              <strong class="quotaValueSmall">{{ dolaVideoFreeText(account) }}</strong>
              <small :title="dolaVideoFreeHint(account)">{{ dolaVideoFreeHint(account) }}</small>
            </div>
            <div class="quotaItem">
              <span class="quotaLabel">免费额度更新</span>
              <strong class="quotaValueSmall">{{ pointsUpdateText(account) }}</strong>
              <small>{{ lastCheckedText(account) }}</small>
            </div>
          </div>
        </template>
        <template #more>
          <el-dropdown-item v-if="account.health === 'captcha'" @click="handleOpenAccountChrome(account, 'verify')">完成安全验证</el-dropdown-item>
          <el-dropdown-item @click="openEditDialog(account, true)">更新 Cookie</el-dropdown-item>
          <el-dropdown-item @click="openEditDialog(account, false)">编辑备注</el-dropdown-item>
        </template>
      </loginAccountCard>
    </div>
    <el-empty v-if="!loading && !accounts.length" :description="fixedPlatform === 'dola' ? '尚未添加 Dola 账号' : '尚未添加豆包账号'" :image-size="60" />

    <section class="configSection">
      <el-collapse v-model="configExpanded">
        <el-collapse-item title="运行设置" name="runtime">
          <div class="configForm">
            <div class="configRow">
              <label for="doubaoChromiumPath">Chrome / Edge 路径（留空自动探测）</label>
              <el-input
                id="doubaoChromiumPath"
                v-model="configDraft.chromiumPath"
                dir="ltr"
                clearable
                :placeholder="status?.chromium.path || '自动探测本机 Chrome / Edge 路径'"
              />
            </div>
            <div class="configGrid">
              <div class="configRow">
                <label for="doubaoConcurrency">最大并发账号数</label>
                <el-input-number id="doubaoConcurrency" v-model="configDraft.concurrency" :min="1" :max="16" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoImageTimeout">生图超时（秒）</label>
                <el-input-number id="doubaoImageTimeout" v-model="configDraft.imageTimeoutSec" :min="60" :max="1200" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
              <div class="configRow">
                <label for="doubaoVideoTimeout">生视频超时（秒）</label>
                <el-input-number id="doubaoVideoTimeout" v-model="configDraft.videoTimeoutSec" :min="120" :max="1800" :step="30" :precision="0" controlsPosition="right" size="small" />
              </div>
            </div>
            <div>
              <el-button type="primary" size="small" :loading="savingConfig" @click="handleSaveConfig">保存设置</el-button>
            </div>
          </div>
        </el-collapse-item>
      </el-collapse>
    </section>

    <el-dialog
      v-model="sessionDialogVisible"
      :title="sessionDialogTitle"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
    >
      <div class="dialogForm">
        <div v-if="!sessionDialogTarget" class="fieldGroup">
          <label>账号平台</label>
          <div><el-tag type="primary" effect="plain">{{ fixedPlatform === 'dola' ? 'Dola (dola.com)' : '豆包 (doubao.com)' }}</el-tag></div>
        </div>
        <div v-if="!sessionDialogTarget" class="fieldGroup">
          <label>账号备注（可选）</label>
          <el-input v-model="sessionForm.label" placeholder="留空自动编号" clearable />
        </div>
        <p class="dialogTip">{{ fixedPlatform === 'dola' ? '登录成功后将自动识别头像、名称、订阅与官方免费额度状态（仅归 Dola 账号池使用）。' : '登录成功后将自动识别头像、名称、订阅与官方额度点数余额（仅归豆包账号池使用）。' }}</p>
      </div>
      <template #footer>
        <el-button @click="sessionDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="startingSession" @click="handleStartSession">打开登录窗口</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="directLoginVisible"
      :title="sessionBannerTitle || (fixedPlatform === 'dola' ? '登录 Dola 账号' : '登录豆包账号')"
      width="min(480px, calc(100vw - 32px))"
      alignCenter
      appendToBody
      :closeOnClickModal="false"
    >
      <div class="directLoginBody">
        <div v-if="startingSession || !activePrompt?.ready" class="directLoginLoading">
          <p class="loadingTitle">正在连接 {{ sessionState?.platform === "dola" ? "Dola" : "豆包" }} 登录页…</p>
        </div>
        <template v-else>
          <div class="directStepHeader">
            <h4 class="directStepHeading">{{ activePrompt.heading || "登录账号" }}</h4>
            <p v-if="activePrompt.description" class="directStepDesc">{{ activePrompt.description }}</p>
          </div>
          <el-alert v-if="activePrompt.errorMessage" :title="activePrompt.errorMessage" type="error" :closable="false" show-icon />
          <el-alert v-if="activePrompt.hasCaptcha" title="请在弹出的浏览器窗口中完成安全验证。" type="warning" :closable="false" show-icon />
          <div v-if="activePrompt.qrCodeDataUrl" class="directQrBox">
            <img :src="activePrompt.qrCodeDataUrl" alt="登录二维码" class="directQrImg" />
            <span class="directQrHint">{{ fixedPlatform === 'dola' ? '请使用 Dola / 抖音 / 飞书 App 或官方支持方式扫码确认登录' : '请使用豆包 / 飞书 App 扫码确认登录' }}</span>
          </div>
          <div v-if="activePrompt.inputs.length" class="directInputs">
            <template v-for="item in activePrompt.inputs" :key="item.id">
              <el-checkbox v-if="item.kind === 'checkbox'" v-model="stepChecks[item.id]">{{ item.label }}</el-checkbox>
              <div v-else class="fieldGroup">
                <label>{{ item.label }}</label>
                <el-input
                  v-model="stepValues[item.id]"
                  :type="item.kind === 'password' ? 'password' : item.kind === 'email' ? 'email' : item.kind === 'tel' ? 'tel' : 'text'"
                  :showPassword="item.kind === 'password'"
                  :autocomplete="item.kind === 'otp' ? 'one-time-code' : item.kind === 'password' ? 'current-password' : 'username'"
                  :maxlength="item.maxLength"
                  :placeholder="item.placeholder || item.label"
                  :disabled="stepSubmitting"
                  size="large"
                  clearable
                  @keyup.enter="handleSubmitPrimaryStep"
                />
              </div>
            </template>
          </div>
          <div v-if="activePrompt.actions.length" class="directActions">
            <el-button
              v-for="action in activePrompt.actions"
              :key="action.id"
              :type="action.primary ? 'primary' : 'default'"
              :loading="stepSubmitting && submittingActionId === action.id"
              :disabled="isActionDisabled(action)"
              @click="handleSubmitStep(action)"
            >
              {{ action.label }}
            </el-button>
          </div>
        </template>
      </div>
      <template #footer>
        <el-button @click="handleCancelSession">取消</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="importDialogVisible"
      :title="fixedPlatform === 'dola' ? '导入 Dola Cookie' : '导入豆包 Cookie'"
      width="min(620px, calc(100vw - 32px))"
      alignCenter
      appendToBody
    >
      <div class="dialogForm">
        <div class="fieldGroup">
          <label>账号平台</label>
          <div><el-tag type="primary" effect="plain">{{ fixedPlatform === 'dola' ? 'Dola (dola.com)' : '豆包 (doubao.com)' }}</el-tag></div>
        </div>
        <div class="fieldGroup">
          <el-radio-group v-model="importForm.batch" size="small">
            <el-radio-button :value="false">单条导入</el-radio-button>
            <el-radio-button :value="true">批量导入</el-radio-button>
          </el-radio-group>
        </div>
        <div class="fieldGroup">
          <label>{{ importForm.batch ? "标签前缀（可选）" : "账号备注（可选）" }}</label>
          <el-input v-model="importForm.label" placeholder="留空自动命名" clearable />
        </div>
        <div class="fieldGroup">
          <label>Cookie 内容</label>
          <el-input
            v-model="importForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="6"
            :placeholder="importForm.batch ? '每行一条，支持：标签 | sessionid=xxx; sid_guard=yyy' : '粘贴包含 sessionid / sid_guard 的 Cookie 字符串或 Cookie JSON'"
          />
        </div>
      </div>
      <template #footer>
        <el-button @click="importDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="importing" @click="handleImportSubmit">导入并识别</el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="editDialogVisible"
      :title="editCookieMode ? '更新 Cookie' : '编辑备注'"
      width="min(560px, calc(100vw - 32px))"
      alignCenter
      appendToBody
    >
      <div class="dialogForm">
        <div v-if="!editCookieMode" class="fieldGroup">
          <label>备注</label>
          <el-input v-model="editForm.notes" placeholder="可选备注" clearable />
        </div>
        <div v-else class="fieldGroup">
          <label>新 Cookie</label>
          <el-input
            v-model="editForm.rawCookies"
            type="textarea"
            dir="ltr"
            :rows="5"
            placeholder="粘贴包含 sessionid / sid_guard 的 Cookie 字符串或 Cookie JSON"
          />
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
import {
  addDoubaoAccounts,
  cancelDoubaoSession,
  deleteDoubaoAccount,
  getDoubaoSessionStatus,
  getDoubaoStatus,
  saveDoubaoConfig,
  startDoubaoSession,
  submitDoubaoLoginStep,
  testDoubaoAccount,
  updateDoubaoAccount,
  type DoubaoConfig,
  type DoubaoInteractiveSessionState,
  type DoubaoPlatform,
  type DoubaoPublicAccount,
  type DoubaoStatusResponse,
} from "@/api/doubao";
import type { LoginPromptAction } from "@/api/muse";
import { accountFailureNotice, accountStateOf, hasAccountProfile, type AccountSessionState } from "@/lib/accountState";
import { maskedLogin } from "@/lib/loginAccount";
import loginAccountHeader from "../loginAccountHeader.vue";
import loginAccountCard from "../loginAccountCard.vue";

const props = withDefaults(defineProps<{ visible?: boolean; platform?: DoubaoPlatform }>(), { visible: true, platform: "doubao" });
const fixedPlatform = computed<DoubaoPlatform>(() => (props.platform === "dola" ? "dola" : "doubao"));
const panelTitle = computed(() => (fixedPlatform.value === "dola" ? "Dola" : "豆包"));
const panelHintText = computed(() =>
  fixedPlatform.value === "dola"
    ? "独立管理 Dola 账号池。Dola 按官方每日 / 近 7 天免费次数规则计次，不消耗豆包额度点数；后台任务全程无头静默执行，完成后自动归档官方会话。"
    : "独立管理豆包账号池。豆包已取消每日免费额度，生图与视频均按官方额度点数扣减；后台任务全程无头静默执行，完成后自动归档官方会话。登录后自动识别头像、名称与套餐/赠送点数。",
);

const loading = ref(false);
const loadError = ref("");
const status = ref<DoubaoStatusResponse | null>(null);
const sessionState = ref<DoubaoInteractiveSessionState | null>(null);
const sessionNoticeVisible = ref(false);
const savingConfig = ref(false);
const configExpanded = ref<string[]>([]);
const accountBusyMap = reactive<Record<string, string>>({});

const configDraft = reactive<DoubaoConfig>({
  chromiumPath: "",
  concurrency: 2,
  imageTimeoutSec: 240,
  videoTimeoutSec: 600,
  preferPlatform: "auto",
});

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
  label: "",
});

const importDialogVisible = ref(false);
const importing = ref(false);
const importForm = reactive({
  platform: "doubao" as DoubaoPlatform,
  batch: false,
  label: "",
  rawCookies: "",
});

const editDialogVisible = ref(false);
const editCookieMode = ref(false);
const savingEdit = ref(false);
const editForm = reactive({
  id: "",
  label: "",
  notes: "",
  rawCookies: "",
});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;

const accounts = computed(() => (status.value?.accounts ?? []).filter(account => account.platform === fixedPlatform.value));
const sessionActive = computed(() => sessionState.value?.active === true);
const desktopVisible = computed(() => status.value?.desktop?.visible === true);
const activePrompt = computed(() => sessionState.value?.prompt ?? null);

const sessionDialogTitle = computed(() => {
  if (sessionDialogTarget.value) return `打开账号：${sessionDialogTarget.value.label}`;
  return "打开登录窗口";
});

const sessionBannerClass = computed(() => {
  const s = sessionState.value?.status;
  if (s === "success") return "isSuccess";
  if (s === "error") return "isError";
  return "isActive";
});

const sessionBannerTitle = computed(() => {
  if (!sessionState.value) return "";
  const platformName = sessionState.value.platform === "dola" ? "Dola" : "豆包";
  if (sessionState.value.mode === "session") return `${platformName} 账号页面`;
  if (sessionState.value.mode === "verify") return `${platformName} 账号会话`;
  if (sessionState.value.mode === "relogin") return `${platformName} 重新登录`;
  return `登录新 ${platformName} 账号`;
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
    waiting: "进行中",
    capturing: "同步中",
    success: "已完成",
    cancelled: "已取消",
    error: "异常",
  };
  return map[sessionState.value?.status ?? "idle"] ?? "未知";
});

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请稍后重试";
}

function isAccountBusy(id: string, action?: string) {
  const current = accountBusyMap[id];
  return action ? current === action : Boolean(current);
}

const DOUBAO_SESSION_BY_HEALTH: Record<string, AccountSessionState> = {
  healthy: "ready",
  cooling: "ready",
  quota_exhausted: "exhausted",
  captcha: "failed",
  logged_out: "expired",
  unknown: "unknown",
};

function accountState(account: DoubaoPublicAccount) {
  const session = account.officialQuotaRemaining === 0 && account.platform === "doubao"
    ? "exhausted"
    : (DOUBAO_SESSION_BY_HEALTH[account.health] ?? "unknown");
  return accountStateOf({
    enabled: account.enabled,
    session,
    hasProfile: hasAccountProfile(account, account),
    profileStatus: account.profileStatus,
    profileNotice: account.profileNotice,
    lastError: "",
  });
}

function stateNotice(account: DoubaoPublicAccount) {
  const state = accountState(account);
  if (state.key === "ok" || state.key === "disabled") return "";
  return state.detail || state.text;
}

function loginLabel(account: DoubaoPublicAccount) {
  const raw = account.loginAccount?.trim() || "";
  if (raw) return maskedLogin(raw) || raw;
  const key = accountState(account).key;
  if (key === "reauth") return "登录已过期，请重新登录";
  if (key === "network") return "暂时读不到账号页面";
  return "暂未显示邮箱或手机号";
}

function subscriptionTierLabel(account: DoubaoPublicAccount) {
  if (account.subscriptionLabel && account.subscriptionLabel !== "免费体验") return account.subscriptionLabel;
  switch (account.subscriptionTier) {
    case "pro": return "高级套餐";
    case "plus": return "加强套餐";
    case "std": return "标准套餐";
    case "exp_work": return "工作体验·免费创作";
    case "dola_free": return "Dola 免费档";
    default: return account.platform === "dola" ? "Dola 免费档" : (account.subscriptionLabel || "免费账号");
  }
}

function formatPoints(value: number) {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function formatNumber(value: number) {
  return Number.isFinite(value) ? value.toLocaleString("zh-CN") : "0";
}

function formatTime(epochSec: number) {
  if (!epochSec) return "";
  const date = new Date(epochSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function pointsBalanceText(account: DoubaoPublicAccount) {
  if (account.officialQuotaRemaining !== null) return `${formatNumber(account.officialQuotaRemaining)} 点`;
  return "点击重新识别读取";
}

function doubaoBreakdownText(account: DoubaoPublicAccount) {
  const sub = account.subscriptionQuotaRemaining;
  const gift = account.giftQuotaRemaining;
  if (sub !== null || gift !== null) {
    return `套餐 ${sub !== null ? formatNumber(sub) : "—"} · 赠送 ${gift !== null ? formatNumber(gift) : "—"}`;
  }
  return account.officialQuotaTotal !== null ? `总额 ${formatNumber(account.officialQuotaTotal)} 点` : "套餐 + 活动赠送额度点";
}

function doubaoSubGiftText(account: DoubaoPublicAccount) {
  const sub = account.subscriptionQuotaRemaining;
  const gift = account.giftQuotaRemaining;
  if (sub === null && gift === null) return "识别后显示明细";
  return `套餐 ${sub !== null ? formatNumber(sub) : 0} / 赠送 ${gift !== null ? formatNumber(gift) : 0}`;
}

function dolaImageFreeText(account: DoubaoPublicAccount) {
  if (account.imagePool.tier === "C" || account.health === "quota_exhausted") return "今日免费次数已用完";
  const limit = account.imagePool.bCountThreshold || 8;
  return `今日已用 ${account.imagePool.usedCount}/${limit} 次`;
}

function dolaVideoFreeText(account: DoubaoPublicAccount) {
  if (account.videoPool.tier === "C") return "免费次数已用完";
  return "官方免费次数可用";
}

function dolaVideoFreeHint(account: DoubaoPublicAccount) {
  if (account.videoPool.exhaustedReason) return account.videoPool.exhaustedReason.slice(0, 40);
  if (account.videoPool.tier === "C") return "按官方每日 / 近 7 天周期重置";
  return "官方每日 / 近 7 天免费规则，不扣豆包点数";
}

function pointsHintText(account: DoubaoPublicAccount) {
  return account.platform === "dola" ? "Dola 免费额度按官方次数限制" : "点击重新识别读取";
}

function pointsUpdateText(account: DoubaoPublicAccount) {
  if (accountBusyMap[account.id] === "test") return "正在更新…";
  const st = account.profileStatus;
  if (st === "unavailable") return "网络异常，显示上次值";
  if (st === "reauth") return "登录已过期";
  const ts = account.profileCheckedAt || account.subscriptionDetectedAt;
  return ts ? "已更新" : "待识别";
}

function lastCheckedText(account: DoubaoPublicAccount) {
  const ts = account.profileCheckedAt || account.lastCheckedAt || account.subscriptionDetectedAt;
  return ts ? `最近识别 ${formatTime(ts)}` : "尚未整套识别";
}

function lastCostPointsText(account: DoubaoPublicAccount) {
  const last = account.pointCostHistory?.[account.pointCostHistory.length - 1];
  return last ? `${formatPoints(last.points)} 点` : "暂无记录";
}

function lastCostModelText(account: DoubaoPublicAccount) {
  const last = account.pointCostHistory?.[account.pointCostHistory.length - 1];
  if (!last) return "生成后自动记录消耗";
  const src = last.source === "official_balance_delta" ? "官方差值" : last.source === "history_average" ? "历史均值" : "估算";
  return `${last.model} · ${src}`;
}

function syncConfigDraft(config: DoubaoConfig) {
  configDraft.chromiumPath = config.chromiumPath;
  configDraft.concurrency = config.concurrency;
  configDraft.imageTimeoutSec = config.imageTimeoutSec;
  configDraft.videoTimeoutSec = config.videoTimeoutSec;
  configDraft.preferPlatform = config.preferPlatform;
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
    if (item.kind === "checkbox") stepChecks[item.id] = Boolean(item.checked);
    else stepValues[item.id] = item.value ?? "";
  }
}

function isActionDisabled(action: LoginPromptAction) {
  if (stepSubmitting.value || startingSession.value) return true;
  if (!action.disabled) return false;
  if (/\d+\s*[sS秒]/.test(action.label)) return true;
  const hasInteractiveInputs = (activePrompt.value?.inputs.length ?? 0) > 0;
  return !(hasInteractiveInputs && (action.primary || /继续|登录|下一步|确认|验证|获取验证码|发送验证码|continue|next|sign in|log in|verify/i.test(action.label)));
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
      const prevMode = sessionState.value?.mode;
      const next = await getDoubaoSessionStatus(props.platform);
      const prevStatus = sessionState.value?.status;
      sessionState.value = next;
      syncPromptInputs(next);
      if (!next.active) {
        stopSessionPolling();
        if (next.status === "success" && prevStatus !== "success") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = prevMode !== "session";
          resetStepDraft();
          if (prevMode === "session") ElMessage.success("已同步账号最新资料与点数");
          else ElMessage.success("账号登录成功，正在识别资料");
          await refreshStatus();
        } else if (next.status === "error" || next.status === "cancelled") {
          directLoginVisible.value = false;
          sessionNoticeVisible.value = true;
          resetStepDraft();
        }
      }
    } catch {
      // 单次轮询抖动忽略
    }
  }, 1000);
}

async function refreshStatus() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await getDoubaoStatus(props.platform);
    status.value = data;
    const loginForThisPanel = data.login.platform === props.platform ? data.login : null;
    sessionState.value = loginForThisPanel;
    syncPromptInputs(loginForThisPanel);
    syncConfigDraft(data.config);
    if (loginForThisPanel?.active) {
      sessionNoticeVisible.value = true;
      startSessionPolling();
    } else {
      stopSessionPolling();
      // 同时主动查一次本平台的会话状态，避免豆包面板正在登录时 Dola 面板显示为空
      void getDoubaoSessionStatus(props.platform).then(st => {
        if (st.platform === props.platform) {
          sessionState.value = st;
          if (st.active) {
            sessionNoticeVisible.value = true;
            startSessionPolling();
          }
        }
      }).catch(() => {});
    }
  } catch (error) {
    loadError.value = errorMessage(error);
  } finally {
    loading.value = false;
  }
}

function openDirectLoginDialog() {
  directLoginVisible.value = true;
}

function openSessionDialog() {
  sessionDialogTarget.value = null;
  sessionDialogMode.value = "add";
  sessionForm.platform = props.platform;
  sessionForm.label = "";
  sessionDialogVisible.value = true;
}

async function handleOpenAccountSession(account: DoubaoPublicAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "open";
  resetStepDraft();
  try {
    const state = await startDoubaoSession({
      platform: account.platform,
      mode: "session",
      accountId: account.id,
      label: account.label,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    directLoginVisible.value = false;
    sessionNoticeVisible.value = false;
    startSessionPolling();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleOpenAccountChrome(account: DoubaoPublicAccount, mode: "relogin" | "verify") {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = mode === "relogin" ? "relogin" : "open";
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
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleStartSession() {
  startingSession.value = true;
  resetStepDraft();
  try {
    const state = await startDoubaoSession({
      platform: props.platform,
      mode: sessionDialogMode.value,
      accountId: sessionDialogTarget.value?.id,
      label: sessionForm.label.trim() || undefined,
    });
    sessionState.value = state;
    syncPromptInputs(state);
    sessionNoticeVisible.value = true;
    sessionDialogVisible.value = false;
    directLoginVisible.value = true;
    startSessionPolling();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    startingSession.value = false;
  }
}

async function handleSubmitStep(action?: LoginPromptAction) {
  if (stepSubmitting.value || !sessionActive.value) return;
  const prompt = activePrompt.value;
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
      platform: props.platform,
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
        ElMessage.success(next.message || "账号登录成功");
        await refreshStatus();
      }
    }
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    stepSubmitting.value = false;
    submittingActionId.value = "";
  }
}

function handleSubmitPrimaryStep() {
  const primary = activePrompt.value?.actions.find(item => item.primary) ?? activePrompt.value?.actions[0];
  void handleSubmitStep(primary);
}

async function handleCancelSession() {
  try {
    const state = await cancelDoubaoSession(props.platform);
    sessionState.value = state;
    stopSessionPolling();
    directLoginVisible.value = false;
    resetStepDraft();
    ElMessage.info("已取消登录");
  } catch (error) {
    ElMessage.error(errorMessage(error));
  }
}

function openImportDialog() {
  importForm.platform = props.platform;
  importForm.batch = false;
  importForm.label = "";
  importForm.rawCookies = "";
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
      label: importForm.label.trim() || undefined,
    });
    importDialogVisible.value = false;
    if (result.failed.length > 0) {
      ElMessage.warning(`成功导入 ${result.added.length} 个账号，${result.failed.length} 行格式异常已跳过`);
    } else {
      ElMessage.success(result.added.length > 1 ? `成功导入 ${result.added.length} 个账号，正在后台自动识别资料与点数` : "账号已导入并完成资料识别");
    }
    await refreshStatus();
    if (result.added.length > 1) {
      setTimeout(() => { void refreshStatus(); }, 20_000);
      setTimeout(() => { void refreshStatus(); }, 50_000);
    }
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    importing.value = false;
  }
}

function openEditDialog(account: DoubaoPublicAccount, cookieMode: boolean) {
  editCookieMode.value = cookieMode;
  editForm.id = account.id;
  editForm.label = account.label;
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
      notes: editForm.notes.trim(),
      ...(editCookieMode.value ? { rawCookies: editForm.rawCookies.trim() } : {}),
    });
    editDialogVisible.value = false;
    ElMessage.success(editCookieMode.value ? "Cookie 已更新" : "备注已保存");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingEdit.value = false;
  }
}

async function handleToggleEnabled(account: DoubaoPublicAccount, enabled: boolean) {
  accountBusyMap[account.id] = "toggle";
  try {
    await updateDoubaoAccount({ id: account.id, enabled });
    account.enabled = enabled;
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleTestAccount(account: DoubaoPublicAccount) {
  if (isAccountBusy(account.id)) return;
  accountBusyMap[account.id] = "test";
  try {
    const result = await testDoubaoAccount(account.id);
    const pub = result.account;
    const key = pub ? accountState(pub).key : (result.ok ? "ok" : "network");
    if (result.ok) {
      const bal = account.platform === "doubao" && pub?.officialQuotaRemaining !== null && pub?.officialQuotaRemaining !== undefined ? `，剩余 ${formatNumber(pub.officialQuotaRemaining)} 点` : "";
      ElMessage.success(account.platform === "dola" ? "已重新识别 Dola 账号资料与免费额度状态" : `已重新识别账号资料与点数${bal}`);
    } else if (key === "reauth") {
      ElMessage.error("登录已过期，请重新登录");
      try {
        await ElMessageBox.confirm("重新登录后，系统会自动识别账号资料与点数。", "登录已过期", {
          type: "warning",
          confirmButtonText: "重新登录",
          cancelButtonText: "稍后",
        });
        await handleOpenAccountChrome(account, "relogin");
      } catch {
        // 用户选择稍后处理，卡片上保留「重新登录」按钮。
      }
    } else {
      ElMessage.warning("网络连接异常：页面暂时读不到，已保留上次识别资料");
    }
  } catch (error) {
    const failure = accountFailureNotice(error);
    if (failure.key === "reauth") ElMessage.error(`${failure.title}，请重新登录`);
    else ElMessage.warning(`${failure.title}：${failure.detail}`);
  } finally {
    await refreshStatus();
    delete accountBusyMap[account.id];
  }
}

async function handleDeleteAccount(account: DoubaoPublicAccount) {
  try {
    await ElMessageBox.confirm(
      `确定删除账号「${account.nickname || account.label}」吗？删除后需要重新登录或导入 Cookie。`,
      "删除账号",
      { type: "warning", confirmButtonText: "删除", cancelButtonText: "取消" },
    );
  } catch {
    return;
  }
  accountBusyMap[account.id] = "delete";
  try {
    await deleteDoubaoAccount(account.id);
    ElMessage.success("账号已删除");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    delete accountBusyMap[account.id];
  }
}

async function handleSaveConfig() {
  savingConfig.value = true;
  try {
    await saveDoubaoConfig({
      chromiumPath: configDraft.chromiumPath.trim(),
      concurrency: configDraft.concurrency,
      imageTimeoutSec: configDraft.imageTimeoutSec,
      videoTimeoutSec: configDraft.videoTimeoutSec,
      preferPlatform: configDraft.preferPlatform,
    });
    ElMessage.success("运行设置已保存");
    await refreshStatus();
  } catch (error) {
    ElMessage.error(errorMessage(error));
  } finally {
    savingConfig.value = false;
  }
}

watch(() => props.visible, visible => {
  if (visible) void refreshStatus();
  else stopSessionPolling();
});

onMounted(() => {
  if (props.visible) void refreshStatus();
});

onBeforeUnmount(() => {
  stopSessionPolling();
});
</script>

<style lang="scss" scoped>
.doubaoPanel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  overflow: auto;
  padding-bottom: 16px;
}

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

.sessionBanner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-radius: var(--el-border-radius-base);
  background: var(--el-fill-color-light);
  font-size: 12px;

  &.isError { background: var(--el-color-danger-light-9); }
  &.isSuccess { background: var(--el-color-success-light-9); }
}

.sessionBannerBody {
  min-width: 0;

  p {
    margin: 4px 0 0;
    color: var(--el-text-color-secondary);
    overflow-wrap: anywhere;
  }
}

.accountList {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.quotaMetaTop {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.mutedSmall {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.quotaGrid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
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

  .quotaValue {
    color: var(--el-text-color-primary);
    font-size: 16px;
  }

  .quotaValueSmall {
    color: var(--el-text-color-primary);
    font-size: 13px;
  }

  small {
    overflow: hidden;
    color: var(--el-text-color-secondary);
    font-size: 11px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.configSection {
  margin-top: 4px;
}

.configForm {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding-top: 6px;
}

.configGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  gap: 12px;
}

.configRow {
  display: flex;
  flex-direction: column;
  gap: 6px;

  label {
    color: var(--el-text-color-regular);
    font-size: 12px;
  }
}

.dialogForm {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .dialogTip {
    margin: 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }
}

.fieldGroup {
  display: flex;
  flex-direction: column;
  gap: 6px;

  label {
    color: var(--el-text-color-regular);
    font-size: 12px;
  }
}

.directLoginBody {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.directLoginLoading {
  padding: 20px 0;
  text-align: center;
}

.directStepHeading {
  margin: 0;
  font-size: 15px;
}

.directStepDesc {
  margin: 4px 0 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.directQrBox {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 12px;
  background: #fff;
  border-radius: 8px;
}

.directQrImg {
  width: 196px;
  height: 196px;
  object-fit: contain;
}

.directQrHint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.directInputs {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.directActions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;

  :deep(.el-button) { margin-left: 0; }
}

@media (max-width: 680px) {
  .quotaGrid { grid-template-columns: 1fr; }
}
</style>

<style lang="scss" scoped>
.pointRateDetails {
  margin-top: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary);

  summary {
    cursor: pointer;
    user-select: none;
    color: var(--el-color-primary);
  }

  .pointRateTableWrap {
    margin-top: 8px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: 8px;
    padding: 8px 10px;
    background: var(--el-fill-color-blank);
  }

  .pointRateTable {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;

    th, td {
      text-align: left;
      padding: 5px 8px;
      border-bottom: 1px solid var(--el-border-color-lighter);
    }
    th { color: var(--el-text-color-primary); font-weight: 600; }
  }

  .pointRateNote {
    margin: 8px 0 2px;
    line-height: 1.5;
  }
}
</style>
