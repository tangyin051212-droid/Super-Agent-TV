<template>
  <div class="general">
    <section v-if="!publicWeb" class="settingSection" aria-labelledby="extensionAssociationsTitle">
      <div class="settingHeader">
        <div class="settingInfo">
          <h3 id="extensionAssociationsTitle">默认打开方式</h3>
          <p class="description">按文件类型选择默认扩展。</p>
        </div>
        <el-button size="small" aria-label="设置默认打开方式" @click="associationsVisible = true">设置</el-button>
      </div>
    </section>
    <section class="settingSection" aria-labelledby="startupTitle">
      <div class="settingHeader">
        <div class="settingInfo">
          <h3 id="startupTitle">启动动画</h3>
          <p class="description">启动时播放动画。关闭可加快启动速度，可能出现闪屏，下次启动生效。</p>
        </div>
        <el-switch
          :modelValue="uiSettings.startupAnimation"
          aria-label="启动动画"
          @change="(value) => updateUiSettings({ startupAnimation: value === true })" />
      </div>
    </section>
    <section v-if="actualPlatform.isLocalDesktop && !publicWeb && desktopUpdateSnapshot?.channel !== 'dev'" class="settingSection" aria-labelledby="updateTitle">
      <div class="settingHeader">
        <div class="settingInfo">
          <h3 id="updateTitle">版本更新</h3>
          <p class="description">{{ desktopUpdateSource === "github" ? "启动时自动检查 GitHub 更新" : "启动时自动检查更新" }}</p>
        </div>
        <div class="updateControls">
          <el-switch aria-label="启动时检查更新并提醒" :modelValue="desktopAutoUpdate" :loading="desktopAutoUpdateSaving"
            @change="value => saveDesktopAutoUpdate(value === true)" />
          <el-button size="small" :loading="desktopUpdateChecking" @click="openDesktopUpdate">
            {{ desktopUpdateSnapshot?.updating || hasDesktopUpdate ? "查看更新" : "检查更新" }}
          </el-button>
        </div>
      </div>
    </section>
    <section class="settingSection" aria-labelledby="agentNotificationsTitle">
      <div class="settingHeader">
        <div class="settingInfo">
          <h3 id="agentNotificationsTitle">Agent 通知</h3>
          <p class="description">
            窗口未激活时，Agent 完成回答或等待确认会发送通知。
            <template v-if="!actualPlatform.isDesktop && generalSettings.agentNotificationsEnabled">
              <template v-if="notificationPermission === 'default'">
                浏览器需授权，<el-button class="permissionAction" link type="primary" :loading="requestingPermission" @click="authorizeNotifications">点击授权</el-button>。
              </template>
              <template v-else-if="notificationPermission === 'granted'">浏览器已授权。</template>
              <template v-else-if="notificationPermission === 'denied'">请在浏览器的网站设置中允许通知。</template>
              <template v-else-if="notificationPermission === 'insecure'">浏览器通知需要 HTTPS 或 localhost。</template>
              <template v-else>当前浏览器不支持系统通知。</template>
            </template>
          </p>
        </div>
        <el-switch
          :modelValue="generalSettings.agentNotificationsEnabled"
          aria-label="Agent 通知"
          @change="(value) => updateGeneralSettings({ agentNotificationsEnabled: value === true })" />
      </div>
    </section>
    <section v-if="currentUser?.role !== 'user'" class="settingSection" aria-labelledby="assetFoldersExpandedTitle">
      <div class="settingHeader">
        <div class="settingInfo">
          <h3 id="assetFoldersExpandedTitle">素材库文件夹默认展开</h3>
          <p class="description">打开素材库时展开全部文件夹。关闭后默认收起，下次打开素材库生效。</p>
        </div>
        <el-switch
          :modelValue="generalSettings.assetFoldersExpanded"
          aria-label="素材库文件夹默认展开"
          @change="(value) => updateGeneralSettings({ assetFoldersExpanded: value === true })" />
      </div>
    </section>
    <extensionAssociationsDialog v-if="!publicWeb" v-model="associationsVisible" />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";
import { generalSettings, uiSettings, updateGeneralSettings, updateUiSettings } from "@/stores/settings";
import { currentUser, publicWeb } from "@/stores/multiTenant";
import { getNotificationPermission, requestNotificationPermission } from "@/lib/notification";
import { actualPlatform } from "@/lib/platform";
import {
  desktopAutoUpdate, desktopAutoUpdateSaving, desktopUpdateChecking, desktopUpdateSnapshot,
  desktopUpdateSource, hasDesktopUpdate, openDesktopUpdate, saveDesktopAutoUpdate,
} from "@/stores/desktopUpdate";
import extensionAssociationsDialog from "./extensionAssociationsDialog.vue";

const associationsVisible = ref(false);
const notificationPermission = ref(getNotificationPermission());
const requestingPermission = ref(false);

function refreshNotificationPermission() {
  notificationPermission.value = getNotificationPermission();
}

async function authorizeNotifications() {
  if (requestingPermission.value) return;
  requestingPermission.value = true;
  try { notificationPermission.value = await requestNotificationPermission(); }
  catch { ElMessage.error("请求通知授权失败，请检查浏览器的网站设置"); }
  finally { requestingPermission.value = false; }
}

onMounted(() => window.addEventListener("focus", refreshNotificationPermission));
onBeforeUnmount(() => window.removeEventListener("focus", refreshNotificationPermission));
</script>

<style lang="scss" scoped>
.general {
  display: flex;
  flex-direction: column;
  gap: 20px;
  padding: 0 4px 8px;

  .settingSection {
    .settingHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;

      > .el-switch { flex-shrink: 0; }

      .updateControls {
        display: flex;
        align-items: center;
        gap: 12px;
      }

      .settingInfo {
        min-width: 0;

        h3 {
          margin: 0;
          color: var(--el-text-color-primary);
          font-size: 14px;
          font-weight: 600;
        }

        .description {
          margin: 6px 0 0;
          color: var(--el-text-color-secondary);
          font-size: 12px;
          line-height: 1.6;

          .permissionAction {
            padding: 0;
            font-size: inherit;
            vertical-align: baseline;
          }
        }
      }
    }
  }
}
</style>
