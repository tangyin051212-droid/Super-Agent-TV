<template>
  <div class="settingHeader">
    <h3>登录账号<span v-if="count != null">{{ count }}</span></h3>
    <div class="headerActions">
      <el-button type="primary" size="small" :loading="starting" @click="emit('login')">
        {{ active ? '继续登录' : '添加账号' }}
      </el-button>
      <el-button size="small" :icon="IconCookie" @click="emit('importAccounts')">导入 Cookie</el-button>
      <el-button text size="small" :icon="IconRefresh" :loading="loading" @click="emit('refresh')">刷新</el-button>
    </div>
  </div>
  <el-alert v-if="loadError" type="error" :closable="false" showIcon>
    <template #title><errorNotice :message="loadError" /></template>
  </el-alert>
  <p v-else-if="!loading && !count" class="emptyBox">暂无登录账号</p>
</template>

<script setup lang="ts">
import { IconCookie, IconRefresh } from "@tabler/icons-vue";
import errorNotice from "@super-agent-tv/node-shared/errorNotice";

defineProps<{
  count?: number;
  active: boolean;
  starting: boolean;
  loading: boolean;
  loadError: string;
}>();
const emit = defineEmits<{
  login: [];
  importAccounts: [];
  refresh: [];
}>();
</script>

<style lang="scss" scoped>
.settingHeader {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;

  h3 {
    margin: 0;
    color: var(--el-text-color-primary);
    font-size: 14px;
    font-weight: 600;

    span {
      margin-left: 6px;
      color: var(--el-text-color-secondary);
      font-weight: 400;
    }
  }
  .headerActions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    min-width: 0;

    .el-button { margin-left: 0; }
  }
}
.emptyBox {
  margin: 0;
  padding: 24px 0;
  color: var(--el-text-color-secondary);
  text-align: center;
  font-size: 13px;
}
</style>
