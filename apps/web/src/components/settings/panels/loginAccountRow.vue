<template>
  <article class="accountRow">
    <div class="identity">
      <div class="avatarWrap">
        <img v-if="account.avatar" class="avatar" :src="account.avatar" alt="账号头像" />
        <span v-else class="avatarFallback">{{ avatarInitial }}</span>
      </div>
      <div class="identityText">
        <strong class="displayName" :title="displayName">{{ displayName }}</strong>
        <span class="loginAccount" :title="unrecognized ? '平台尚未显示可识别的手机号或邮箱，登录或检查账号时将自动更新' : displayAccount">{{ displayAccount }}</span>
        <span v-if="subtitle" class="subtitle" :title="subtitle">{{ subtitle }}</span>
      </div>
    </div>
    <div class="accountInfo">
      <el-tag v-if="!account.enabled" size="small" type="info" effect="plain">已停用</el-tag>
      <slot name="status" />
      <el-tag v-if="account.enabled && account.taskLimit" size="small" :type="account.busy ? 'warning' : 'info'" effect="plain">{{ account.busy ? '运行中' : '空闲' }} {{ account.activeTasks }}/{{ account.taskLimit }}</el-tag>
      <div class="quota">
        <span>剩余{{ unit }} <strong>{{ formatAmount(remaining) ?? "未知" }}</strong></span>
        <span v-if="totalText != null">总计 {{ totalText }}</span>
        <span v-if="weeklyText != null">本周已用 {{ weeklyText }}%</span>
      </div>
    </div>
    <div class="rowActions">
      <el-switch
        size="small"
        :modelValue="account.enabled"
        :aria-label="`启用或停用 ${displayAccount}`"
        :disabled="!!busyAction"
        :loading="busyAction === 'toggle'"
        @change="value => emit('toggle', value === true)" />
      <slot name="action" />
      <el-dropdown trigger="click" placement="bottom-end" :disabled="!!busyAction">
        <el-button size="small" text :loading="moreBusy" :disabled="!!busyAction" :aria-label="`${displayAccount} 的更多操作`">更多</el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <slot name="more" />
            <el-dropdown-item :icon="IconEdit" @click="emit('edit', false)">编辑账号</el-dropdown-item>
            <el-dropdown-item :icon="IconCookie" @click="emit('edit', true)">更新 Cookie</el-dropdown-item>
            <el-dropdown-item divided :icon="IconTrash" :disabled="account.busy" @click="emit('remove', displayAccount)">删除账号</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { maskedLogin } from "@/lib/loginAccount";
import { IconCookie, IconEdit, IconTrash } from "@tabler/icons-vue";

const props = defineProps<{
  account: { id: string; platform?: string; loginAccount?: string; nickname?: string; avatar?: string; label: string; enabled: boolean; busy: boolean; activeTasks: number; taskLimit: number };
  index: number;
  subtitle?: string;
  busyAction?: string;
  unit: string;
  remaining?: number | null;
  total?: number | null;
  weeklyUsedPct?: number | null;
}>();
const emit = defineEmits<{
  toggle: [enabled: boolean];
  edit: [cookieMode: boolean];
  remove: [displayAccount: string];
}>();

const moreBusy = computed(() => ["open", "session", "delete"].includes(props.busyAction ?? ""));
const totalText = computed(() => formatAmount(props.total));
const weeklyText = computed(() => formatAmount(props.weeklyUsedPct));
const platformName = computed(() => props.account.platform === "doubao" ? "豆包" : props.account.platform === "dola" ? "Dola" : "Muse");
const recognizedAccount = computed(() => {
  const { loginAccount, label } = props.account;
  const display = maskedLogin(loginAccount ?? "") || maskedLogin(label ?? "");
  if (display) return display;
  // 兼容旧版“平台（邮箱/手机号）”标签，不把备注或短别名当成账号。
  const legacy = label?.match(/[（(]([^（）()]{3,254})[）)]\s*$/)?.[1];
  return maskedLogin(legacy ?? "");
});
const normalizedNickname = computed(() => props.account.nickname?.trim() || "");
const displayName = computed(() => normalizedNickname.value || `${platformName.value} 账号`);
const displayAccount = computed(() => {
  if (recognizedAccount.value) return recognizedAccount.value;
  if (normalizedNickname.value) return normalizedNickname.value;
  const number = props.account.id.match(/_([a-f0-9]{10})$/i)?.[1]?.slice(-5).toUpperCase();
  return `${platformName.value} · 未识别账号 ${number ?? `#${props.index + 1}`}`;
});
const unrecognized = computed(() => !recognizedAccount.value && !normalizedNickname.value);
const avatarInitial = computed(() => Array.from(displayName.value.trim())[0]?.toUpperCase() || "A");

function formatAmount(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value.toLocaleString("zh-CN") : null;
}
</script>

<style lang="scss" scoped>
.accountRow {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 2fr) auto;
  align-items: center;
  gap: 8px 16px;
  padding: 12px 0;
  border-top: 1px solid var(--el-border-color-lighter);
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.5;

  .identity {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 2px;
    min-width: 0;

    .identityText {
      display: flex;
      min-width: 0;
      flex-direction: column;
      gap: 2px;
    }

    .displayName,
    .loginAccount,
    .subtitle {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .avatarWrap {
      grid-row: 1 / span 3;
      width: 36px;
      height: 36px;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      border-radius: 50%;
      background: var(--el-fill-color);
    }
    .avatar {
      width: 100%;
      height: 100%;
      border-radius: 50%;
      object-fit: cover;
      background: var(--el-fill-color);
    }
    .avatarFallback {
      color: var(--el-color-primary);
      font-size: 16px;
      font-weight: 600;
    }
    .displayName {
      color: var(--el-text-color-primary);
      font-weight: 600;
    }
    .loginAccount {
      color: var(--el-text-color-secondary);
    }
    .subtitle {
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }
  }

  .accountInfo, .rowActions, .quota {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
    min-width: 0;
  }
  .accountInfo {
    .quota {
      font-variant-numeric: tabular-nums;
      overflow-wrap: anywhere;
      font-size: 12px;

      strong {
        font-size: 13px;
        color: var(--el-text-color-primary);
      }
    }
  }
  .rowActions { justify-content: flex-end; }

  @container (max-width: 560px) {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr);
    .rowActions { grid-column: 1 / -1; }
  }
  @container (max-width: 320px) {
    grid-template-columns: minmax(0, 1fr);
    .rowActions { justify-content: flex-start; }
  }
}
</style>
