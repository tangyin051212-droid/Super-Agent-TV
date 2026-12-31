<template>
  <section class="accountCard" :class="{ disabledCard: !enabled }">
    <div class="accountHeader">
      <div class="identity">
        <div class="avatarWrap">
          <img v-if="avatar && !avatarFailed" :src="avatar" alt="账号头像" @error="avatarFailed = true" />
          <span v-else class="avatarFallback">{{ avatarInitial }}</span>
        </div>
        <div class="identityText">
          <strong :title="displayName">{{ displayName }}</strong>
          <span :title="login || undefined">{{ login || "暂未显示邮箱或手机号" }}</span>
        </div>
      </div>
      <div class="headerTags">
        <el-tag v-if="plan" size="small" type="primary" effect="plain" :title="plan">{{ plan }}</el-tag>
        <el-tag size="small" :type="state.tone" effect="light" :title="state.detail || undefined">
          {{ state.text }}
        </el-tag>
      </div>
    </div>

    <p v-if="notice" class="message" :title="notice">{{ notice }}</p>

    <div v-if="$slots.quota" class="quotaArea">
      <slot name="quota" />
    </div>

    <div class="toolbar">
      <el-switch
        size="small"
        :modelValue="enabled"
        :aria-label="`启用或停用 ${displayName}`"
        :disabled="busy || switchBusy"
        :loading="switchBusy"
        @change="value => emit('toggle', value === true)"
      />
      <el-button
        size="small"
        :disabled="busy"
        :loading="recheckBusy"
        @click="emit('recheck')"
      >
        重新识别
      </el-button>
      <el-button size="small" :disabled="busy" :loading="busyAction === 'open'" @click="emit('open')">
        打开账号
      </el-button>
      <el-button size="small" :disabled="busy" :loading="busyAction === 'relogin'" @click="emit('relogin')">
        重新登录
      </el-button>
      <el-button size="small" type="danger" plain :disabled="busy" :loading="busyAction === 'delete'" @click="emit('remove')">
        删除账号
      </el-button>
      <el-dropdown v-if="$slots.more" trigger="click" placement="bottom-end" :disabled="busy">
        <el-button size="small" text :disabled="busy" :aria-label="`${displayName} 的更多操作`">更多</el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <slot name="more" />
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";

type CardStateTone = "success" | "warning" | "danger" | "info";

const props = withDefaults(defineProps<{
  avatar?: string;
  name?: string;
  login?: string;
  fallbackInitial?: string;
  plan?: string;
  state: { text: string; tone: CardStateTone; detail?: string };
  notice?: string;
  enabled: boolean;
  busy?: boolean;
  recheckBusy?: boolean;
  switchBusy?: boolean;
  busyAction?: string;
}>(), {
  avatar: "",
  name: "",
  login: "",
  fallbackInitial: "A",
  plan: "",
  notice: "",
  busy: false,
  recheckBusy: false,
  switchBusy: false,
  busyAction: "",
});

const emit = defineEmits<{
  toggle: [enabled: boolean];
  recheck: [];
  open: [];
  relogin: [];
  remove: [];
}>();

const avatarFailed = ref(false);
watch(() => props.avatar, () => { avatarFailed.value = false; });

const displayName = computed(() => props.name?.trim() || "登录账号");
const avatarInitial = computed(() => Array.from(displayName.value.trim())[0]?.toUpperCase() || props.fallbackInitial || "A");
</script>

<style lang="scss" scoped>
.accountCard {
  padding: 16px;
  border: 1px solid var(--el-border-color-light);
  border-radius: 12px;
  background: var(--el-bg-color-overlay);
  transition: border-color 0.2s ease, opacity 0.2s ease;

  &.disabledCard {
    opacity: 0.78;
  }
}

.accountHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.identity {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  min-width: 0;
  gap: 12px;
}

.avatarWrap {
  width: 42px;
  height: 42px;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border-radius: 50%;
  background: var(--el-fill-color);

  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
}

.avatarFallback {
  color: var(--el-color-primary);
  font-size: 18px;
  font-weight: 600;
}

.identityText {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 3px;

  strong,
  span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  strong {
    color: var(--el-text-color-primary);
    font-size: 14px;
  }

  span {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }
}

.headerTags {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.message {
  margin: 8px 0 0;
  overflow: hidden;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.quotaArea {
  margin-top: 12px;
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 12px;

  :deep(.el-button) {
    margin-left: 0;
  }

  :deep(.el-dropdown) {
    margin-left: 0;
  }
}
</style>
