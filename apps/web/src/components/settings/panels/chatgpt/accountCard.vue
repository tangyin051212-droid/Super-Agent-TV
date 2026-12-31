<template>
  <loginAccountCard
    :avatar="avatarSrc"
    :name="displayName"
    :login="loginLabel"
    :plan="planLabel"
    :state="accountState"
    :notice="stateNotice"
    :enabled="account.enabled"
    :busy="!!busyAction"
    :busyAction="busyAction"
    :switchBusy="busyAction === 'toggle'"
    :recheckBusy="busyAction === 'refresh'"
    @toggle="emit('toggle', account, $event)"
    @recheck="emit('refreshAccount', account)"
    @open="emit('openAccount', account)"
    @relogin="emit('relogin', account)"
    @remove="emit('remove', account)"
  >
    <template #quota>
      <div v-if="isFreePlan" class="quotaItem">
        <div class="quotaHead">
          <span>免费版图片额度</span>
          <strong>{{ freeDaily.remaining }} / {{ freeDaily.limit }} 张剩余</strong>
        </div>
        <div class="progressTrack">
          <div
            class="progressFill"
            :class="progressClass(freeDaily.remaining, freeDaily.limit)"
            :style="{ width: `${percentOf(freeDaily.remaining, freeDaily.limit)}%` }"
          />
        </div>
        <small>24 小时已用 {{ freeDaily.used }} 张 · 滚动 24 小时恢复</small>
      </div>

      <div v-else class="quotaGrid">
        <div class="quotaItem">
          <div class="quotaHead">
            <span>5 小时限额</span>
            <strong>{{ formatPercent(account.quota?.fiveHours) }}</strong>
          </div>
          <div class="progressTrack">
            <div
              class="progressFill"
              :class="windowClass(account.quota?.fiveHours)"
              :style="{ width: `${windowWidth(account.quota?.fiveHours)}%` }"
            />
          </div>
          <small>{{ account.quota?.fiveHours?.resetsIn || "重置时间未知" }}</small>
        </div>
        <div class="quotaItem">
          <div class="quotaHead">
            <span>每周限额</span>
            <strong>{{ formatPercent(account.quota?.week) }}</strong>
          </div>
          <div class="progressTrack">
            <div
              class="progressFill"
              :class="windowClass(account.quota?.week)"
              :style="{ width: `${windowWidth(account.quota?.week)}%` }"
            />
          </div>
          <small>{{ account.quota?.week?.resetsIn || "重置时间未知" }}</small>
        </div>
      </div>
      <p v-if="!isFreePlan && account.quota?.imageCredits !== undefined" class="credits">额度余额：{{ account.quota.imageCredits }}</p>
    </template>

    <template #more>
      <el-dropdown-item @click="emit('updateCredential', account)">更新 Cookie</el-dropdown-item>
      <el-dropdown-item @click="emit('edit', account)">编辑备注</el-dropdown-item>
    </template>
  </loginAccountCard>
</template>

<script setup lang="ts">
import { computed } from "vue";
import type { ChatGptAccount, ChatGptFreeDailyQuota, ChatGptQuotaWindow } from "@/api/chatgpt";
import { maskedLogin } from "@/lib/loginAccount";
import { accountStateOf, hasAccountProfile, type AccountSessionState } from "@/lib/accountState";
import loginAccountCard from "../loginAccountCard.vue";

const props = defineProps<{
  account: ChatGptAccount;
  busyAction?: string;
}>();

const emit = defineEmits<{
  toggle: [account: ChatGptAccount, enabled: boolean];
  refreshAccount: [account: ChatGptAccount];
  relogin: [account: ChatGptAccount];
  openAccount: [account: ChatGptAccount];
  updateCredential: [account: ChatGptAccount];
  edit: [account: ChatGptAccount];
  remove: [account: ChatGptAccount];
}>();

const avatarSrc = computed(() => props.account.identity?.avatar || "");
const displayName = computed(() => props.account.identity?.name || props.account.label || "ChatGPT 账号");

const planLabel = computed(() => {
  const kind = props.account.identity?.planKind;
  const labels: Record<string, string> = {
    free: "Free 免费版",
    plus: "Plus",
    pro: "Pro",
    team: "Team",
    enterprise: "Enterprise",
    edu: "Edu",
  };
  if (kind && labels[kind]) return labels[kind]!;
  return props.account.identity?.plan || "";
});

/** 后端健康度 → 统一账号状态口径的会话档位。 */
const CHATGPT_SESSION_BY_HEALTH: Record<ChatGptAccount["health"], AccountSessionState> = {
  ready: "ready",
  waiting: "waiting",
  expired: "expired",
  unknown: "unknown",
};

/** 五平台统一的账号状态判定：最近一次整套识别结果优先于会话健康度。 */
const accountState = computed(() => {
  const account = props.account;
  return accountStateOf({
    enabled: account.enabled,
    session: CHATGPT_SESSION_BY_HEALTH[account.health] ?? "unknown",
    hasProfile: hasAccountProfile(account.identity ?? {}, account.quota),
    profileStatus: account.identity?.profileStatus,
    profileNotice: account.identity?.profileNotice,
    lastError: account.message,
  });
});

const stateNotice = computed(() => {
  const state = accountState.value;
  if (state.key === "ok" || state.key === "disabled") return "";
  if (state.key === "waiting") return state.detail;
  return state.detail || state.text;
});

const loginLabel = computed(() => {
  const masked = maskedLogin(props.account.identity?.email || "");
  if (masked) return masked;
  const key = accountState.value.key;
  if (key === "reauth") return "登录已过期，请重新登录";
  if (key === "network") return "暂时读不到账号页面";
  return "暂未识别邮箱或手机号";
});

const isFreePlan = computed(() => {
  const kind = props.account.identity?.planKind;
  if (kind === "free") return true;
  if (kind && kind !== "unknown") return false;
  return props.account.identity?.plan?.toLowerCase() === "free" || Boolean(props.account.quota?.freeDaily);
});

const freeDaily = computed<ChatGptFreeDailyQuota>(() => props.account.quota?.freeDaily ?? {
  limit: 4,
  used: 0,
  remaining: 4,
  dateKey: "",
  resetAt: 0,
});

function clampPercent(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function percentOf(value: number, total: number) {
  if (!total || total <= 0) return 0;
  return clampPercent((value / total) * 100);
}

function progressClass(remaining: number, total: number) {
  const percent = percentOf(remaining, total);
  if (percent <= 0) return "danger";
  if (percent <= 20) return "warning";
  return "normal";
}

function windowWidth(window?: ChatGptQuotaWindow) {
  if (window?.remainingPercent !== undefined) return clampPercent(window.remainingPercent);
  if (window?.usedPercent !== undefined) return clampPercent(100 - window.usedPercent);
  return 0;
}

function windowClass(window?: ChatGptQuotaWindow) {
  if (!window) return "empty";
  const remaining = window.remainingPercent !== undefined
    ? window.remainingPercent
    : window.usedPercent !== undefined ? 100 - window.usedPercent : undefined;
  if (remaining === undefined) return "empty";
  if (remaining <= 0) return "danger";
  if (remaining <= 20) return "warning";
  return "normal";
}

function formatPercent(window?: ChatGptQuotaWindow) {
  if (window?.remainingPercent !== undefined) return `剩余 ${window.remainingPercent}%`;
  if (window?.usedPercent !== undefined) return `剩余 ${Math.max(0, 100 - window.usedPercent)}%`;
  return "未读取";
}
</script>

<style lang="scss" scoped>
.quotaGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.quotaItem {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 8px;
  background: var(--el-fill-color-light);

  small {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }
}

.quotaHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;

  strong { font-size: 14px; }
}

.progressTrack {
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--el-fill-color-dark);
}

.progressFill {
  height: 100%;
  border-radius: inherit;
  transition: width 0.25s ease;
  background: var(--el-color-success);
}
.progressFill.warning { background: var(--el-color-warning); }
.progressFill.danger { background: var(--el-color-danger); }
.progressFill.empty { background: var(--el-fill-color); }

.credits {
  margin: 8px 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

@media (max-width: 680px) {
  .quotaGrid { grid-template-columns: 1fr; }
}
</style>
