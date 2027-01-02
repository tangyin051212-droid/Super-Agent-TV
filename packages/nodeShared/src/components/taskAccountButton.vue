<template>
  <div v-if="accounts?.length" class="taskAccounts nodrag nopan nowheel" :class="{ compact }" @pointerdown.stop @mousedown.stop @dblclick.stop @keydown.stop>
    <el-dropdown v-if="compact && accounts.length > 1" trigger="click" @command="openAccount">
      <el-button size="small" :icon="IconExternalLink" @click.stop>打开账号</el-button>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item v-for="account in accounts" :key="account.id" :command="account" :disabled="opening.has(account.id)">
            打开账号 {{ account.index }}
          </el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
    <template v-else>
      <el-button
        v-for="account in accounts"
        :key="account.id"
        size="small"
        :icon="IconExternalLink"
        :loading="opening.has(account.id)"
        title="打开本次任务使用的账号页面"
        @click.stop="openAccount(account)">
        打开账号{{ account.index ? ` ${account.index}` : "" }}
      </el-button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { inject, reactive, type Ref } from "vue";
import { ElButton, ElDropdown, ElDropdownItem, ElDropdownMenu, ElMessage } from "element-plus";
import { IconExternalLink } from "@tabler/icons-vue";
import type { NodeTaskAccount } from "../useNodeGeneration";

defineProps<{ compact?: boolean }>();
const accounts = inject<Readonly<Ref<NodeTaskAccount[]>> | undefined>("nodeTaskAccounts", undefined);
const opening = reactive(new Set<string>());

async function openAccount(account: NodeTaskAccount) {
  if (opening.has(account.id)) return;
  opening.add(account.id);
  try {
    await account.open();
  } catch (error) {
    if (accounts?.value.some(item => item.id === account.id)) {
      ElMessage.error(error instanceof Error ? error.message : "无法打开账号，请稍后重试");
    }
  } finally {
    opening.delete(account.id);
  }
}
</script>

<style scoped lang="scss">
.taskAccounts {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin: 6px 0;

  &.compact { margin: 0; }
  .el-button {
    margin: 0;
    color: var(--el-text-color-primary);
    background: var(--el-bg-color);
    border-color: color-mix(in srgb, var(--el-color-primary) 55%, var(--el-border-color));
    &:hover, &:focus-visible {
      border-color: var(--el-color-primary);
      background: color-mix(in srgb, var(--el-color-primary) 14%, var(--el-bg-color));
    }
  }
}
</style>
