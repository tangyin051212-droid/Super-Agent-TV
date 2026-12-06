<template>
  <div class="homeAccount" :class="{ collapsed }">
    <el-dropdown class="accountDropdown" trigger="click" placement="top-start" popperClass="homeAccountMenu" @command="handleCommand">
      <button class="accountTrigger" type="button" aria-label="更多" title="更多" aria-haspopup="menu">
        <icon-dots class="moreIcon" :size="18" aria-hidden="true" />
        <span class="moreLabel">更多</span>
      </button>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item class="accountMenuItem" :icon="IconSettings" command="settings">设置</el-dropdown-item>
          <el-dropdown-item v-if="!publicWeb" class="accountMenuItem" :class="{ connected: deviceHubEnabled || mobileConnection.online === true }" command="deviceLink" :icon="deviceHubEnabled || mobileConnection.mode === 'remote' ? IconDeviceDesktop : IconQrcode">
            <span>{{ mobileConnectionLabel }}</span>
          </el-dropdown-item>
          <el-dropdown-item class="accountMenuItem" :icon="IconBrandGithub" command="github">Github</el-dropdown-item>
          <el-dropdown-item v-if="publicWeb && currentUser" class="accountMenuItem" :icon="IconLogout" command="logout" :disabled="loggingOut">退出登录</el-dropdown-item>
        </el-dropdown-menu>
      </template>
    </el-dropdown>
    <el-badge v-if="updateDownloading || hasDesktopUpdate" class="updateBadge" isDot :hidden="updateDownloading">
      <el-button v-if="updateDownloading" class="updateButton" type="primary" plain size="small" loading title="正在下载" aria-label="正在下载" @click="emit('openUpdate')">
        <span class="updateLabel">{{ updatePercentage === undefined ? "正在下载" : `${updatePercentage}%` }}</span>
      </el-button>
      <el-button v-else class="updateButton" type="primary" plain size="small" :icon="IconDownload" title="发现新版本" aria-label="发现新版本" @click="emit('openUpdate')"><span class="updateLabel">新版</span></el-button>
    </el-badge>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { ElMessage } from "element-plus";
import { IconBrandGithub, IconDeviceDesktop, IconDownload, IconLogout, IconQrcode, IconSettings } from "@tabler/icons-vue";
import { translate } from "@toonflow/i18n/vue";
import http from "@/lib/http";
import { currentUser, publicWeb } from "@/stores/multiTenant";
import { desktopUpdateAction, desktopUpdateSnapshot, hasDesktopUpdate } from "@/stores/desktopUpdate";
import { deviceHubEnabled, mobileConnection, mobileConnectionLabel } from "@/lib/mobile";

defineProps<{ collapsed: boolean }>();
const emit = defineEmits<{ openSettings: []; openUpdate: []; openDeviceLink: [] }>();
const updateDownloading = computed(() => desktopUpdateAction.value === "download"
  || (!!desktopUpdateSnapshot.value?.updating && !desktopUpdateSnapshot.value.updateReady));
const updatePercentage = computed(() => {
  const progress = desktopUpdateSnapshot.value?.updateProgress;
  return progress?.total ? Math.min(100, Math.floor(progress.received / progress.total * 100)) : undefined;
});
const loggingOut = ref(false);

async function handleCommand(command: string) {
  if (command === "settings") emit("openSettings");
  if (command === "deviceLink") emit("openDeviceLink");
  if (command === "github") window.open("https://github.com/HBAI-Ltd/Toonflow-app", "_blank", "noopener,noreferrer");
  if (command !== "logout" || loggingOut.value) return;
  loggingOut.value = true;
  try {
    await http({ method: "POST", url: "/api/multiTenant/user/logout" });
    window.location.reload();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : translate("退出登录失败"));
  } finally {
    loggingOut.value = false;
  }
}
</script>

<style lang="scss" scoped>
.homeAccount {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;

  .accountDropdown { flex: 1; min-width: 0; }

  .accountTrigger {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-width: 0;
    min-height: 48px;
    padding: 8px;
    border: 0;
    border-radius: var(--ui-radius);
    background: transparent;
    color: var(--el-text-color-primary);
    font: inherit;
    font-size: 13px;
    text-align: start;
    cursor: pointer;

    .accountInfo {
      display: grid;
      flex: 1;
      min-width: 0;
      gap: 4px;

      .accountName { min-width: 0; overflow: hidden; font-size: 14px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
    }
    .moreIcon { flex-shrink: 0; color: var(--el-text-color-secondary); }
    .moreLabel { color: var(--el-text-color-regular); font-size: 14px; }
    &:hover { background: var(--el-fill-color-light); }
    &:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
  }

  .updateBadge {
    flex-shrink: 0;

    .updateButton { min-height: 32px; margin: 0; padding-inline: 8px; }
  }

  &.collapsed {
    flex-direction: column;

    .accountDropdown { width: 100%; }
    .accountTrigger {
      justify-content: center;
      min-height: 42px;
      padding: 0;
      .moreLabel { display: none; }
    }
    .updateLabel { display: none; }
    .updateBadge .updateButton { width: 42px; min-height: 36px; padding: 0; :deep(.el-icon + span) { margin-left: 0; } }
  }

  @media (max-width: 900px) {
    flex-direction: column;

    .accountDropdown { width: 100%; }
    .accountTrigger {
      justify-content: center;
      min-height: 42px;
      padding: 0;
      .moreLabel { display: none; }
    }
    .updateLabel { display: none; }
    .updateBadge .updateButton { width: 42px; min-height: 36px; padding: 0; :deep(.el-icon + span) { margin-left: 0; } }
  }
}
</style>

<style lang="scss">
.homeAccountMenu {
  min-width: 216px;
  max-width: calc(100vw - 24px);

  .el-dropdown-menu { padding: 6px; }

  .accountMenuItem {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 42px;
    padding: 8px 12px;
    border-radius: var(--ui-radius);
    font-size: 14px;

    > .el-icon { margin-right: 0; }
    &.connected { color: var(--el-color-success); }
  }
}
</style>
