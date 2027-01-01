<template>
  <el-dialog v-model="resultVisible" title="版本更新" width="min(480px, 92vw)" alignCenter appendToBody>
    <div class="updateResult" aria-live="polite" :aria-busy="working">
      <div class="resultHeader">
        <span class="resultIcon" :class="{ warning: !!updateError, success: !working && !updateError && !hasDesktopUpdate }">
          <icon-refresh v-if="working" class="loadingIcon" :size="22" aria-hidden="true" />
          <icon-alert-circle v-else-if="updateError" :size="22" aria-hidden="true" />
          <icon-arrow-up-circle v-else-if="hasDesktopUpdate" :size="22" aria-hidden="true" />
          <icon-circle-check v-else :size="22" aria-hidden="true" />
        </span>
        <div class="resultCopy">
          <h3>{{ resultTitle }}</h3>
          <errorNotice v-if="(snapshot?.installFailure || updateError) && snapshot?.channel !== 'dev'" :message="snapshot?.installFailure?.message || updateError" />
          <p v-else>{{ resultMessage }}</p>
        </div>
      </div>
      <div
        v-if="!snapshot?.installFailure && (action === 'download' || updateProgress || (snapshot?.updateReady && !updateInProgress))"
        class="updateProgress">
        <div v-if="updateInProgress || snapshot?.resumable" class="progressHeader">
          <span>{{ !updateInProgress ? "已保留下载进度" : updateProgress?.phase === "preparing" ? (snapshot?.usesSystemInstaller ? "正在校验" : "正在解压并校验更新包") : "下载进度" }}</span>
          <span v-if="updateProgress && (updateProgress.received > 0 || updateProgress.total)">
            {{ formatBytes(updateProgress.received) }}<template v-if="updateProgress.total"> / {{ formatBytes(updateProgress.total) }}</template>
          </span>
        </div>
        <el-progress
          v-if="updateProgress?.total || (!updateInProgress && snapshot?.updateReady)"
          :percentage="updatePercentage"
          :status="!updateInProgress && snapshot?.updateReady ? 'success' : undefined" />
      </div>
      <div v-if="!checking && snapshot && hasDesktopUpdate" class="releaseInfo">
        <div class="versionComparison">
          <div class="versionItem">
            <span>当前版本</span>
            <strong>v{{ currentVersion }}</strong>
          </div>
          <icon-arrow-right class="versionArrow" :size="18" aria-hidden="true" />
          <div class="versionItem latestVersion">
            <span>最新版本</span>
            <strong>v{{ snapshot.latestVersion }}</strong>
          </div>
        </div>
        <p v-if="isPatchUpdate" class="patchNotice">这是同版本的小补丁更新，版本号保持不变。</p>
        <p v-if="snapshot.releaseNotes" class="releaseNotes" tabindex="0">{{ snapshot.releaseNotes }}</p>
        <div v-if="snapshot.channel || snapshot.latestHash" class="releaseMeta">
          <el-tag v-if="snapshot.channel" type="info" size="small" round>{{ snapshot.channel }}</el-tag>
          <code v-if="snapshot.latestHash" :title="snapshot.latestHash">{{ snapshot.latestHash }}</code>
        </div>
      </div>
      <p v-if="startup" class="reminderTip">选择暂不提示，下次启动时会再次提醒。选择永不提示，将关闭自动检查，可在设置的「关于」页重新开启。</p>
    </div>
    <template #footer>
      <template v-if="startup">
        <el-button size="small" text :loading="desktopAutoUpdateSaving" @click="saveDesktopAutoUpdate(false)">永不提示</el-button>
        <el-button size="small" :disabled="desktopAutoUpdateSaving" @click="resultVisible = false">暂不提示</el-button>
      </template>
      <el-button v-else size="small" @click="resultVisible = false">关闭</el-button>
      <el-button v-if="updateError && !snapshot?.installFailure && !updateInProgress" tag="a" size="small" :href="releasePageUrl" target="_blank" rel="noopener noreferrer">前往 GitHub 发布页</el-button>
      <el-button v-if="snapshot?.installFailure" tag="a" size="small" :href="snapshot.installFailure.downloadUrl" target="_blank" rel="noopener noreferrer">前往下载页</el-button>
      <el-button v-if="!updateInProgress && (snapshot?.installFailure || (updateError && !hasDesktopUpdate))" size="small" type="primary" :loading="working" @click="runUpdate('check')">重新检查更新</el-button>
      <el-button v-else-if="snapshot?.updating && !working" size="small" type="primary" @click="runUpdate('read')">重新读取状态</el-button>
      <el-button
        v-else-if="snapshot?.canUpdate && hasDesktopUpdate"
        size="small"
        :type="snapshot.updateReady ? 'danger' : 'primary'"
        :loading="working"
        :disabled="desktopAutoUpdateSaving"
        @click="runUpdate(snapshot.updateReady ? 'apply' : 'download')">
        {{ snapshot.updateReady ? (snapshot.usesSystemInstaller ? "打开系统安装器" : "重启并安装") : snapshot.resumable ? "继续下载" : "立即下载安装" }}
      </el-button>
      <el-button
        v-else-if="!checking && !updateError && hasDesktopUpdate"
        tag="a"
        size="small"
        type="primary"
        :href="releasePageUrl"
        target="_blank"
        rel="noopener noreferrer">
        前往 GitHub 下载
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { translate, t } from "@super-agent-tv/i18n/vue";
import { computed } from "vue";
import { ElMessage } from "element-plus";
import {
  IconRefresh,
  IconAlertCircle,
  IconArrowUpCircle,
  IconCircleCheck,
  IconArrowRight,
} from "@tabler/icons-vue";
import {
  desktopUpdateSnapshot as snapshot,
  desktopUpdateError as updateError,
  desktopUpdateAction as action,
  desktopUpdateChecking as checking,
  desktopUpdateDialogMode,
  desktopReleasePageUrl as releasePageUrl,
  desktopAutoUpdateSaving,
  saveDesktopAutoUpdate,
  hasDesktopUpdate,
  runDesktopUpdate,
} from "@/stores/desktopUpdate";

const resultVisible = computed({
  get: () => !!desktopUpdateDialogMode.value,
  set: visible => { if (!visible) desktopUpdateDialogMode.value = null; },
});
const startup = computed(() => desktopUpdateDialogMode.value === "startup");
const currentVersion = computed(() => snapshot.value?.version || import.meta.env.appVersion);
const working = computed(() => !!action.value);
const isPatchUpdate = computed(() => !!snapshot.value?.updateAvailable && snapshot.value.latestVersion === snapshot.value.version);
const updateInProgress = computed(() => working.value || !!snapshot.value?.updating);
const updateProgress = computed(() => snapshot.value?.updateProgress);
const updatePercentage = computed(() => !updateInProgress.value && snapshot.value?.updateReady ? 100
  : updateProgress.value?.total ? Math.min(100, Math.floor(updateProgress.value.received / updateProgress.value.total * 100)) : 0);

const resultTitle = computed(() => {
  if (snapshot.value?.installFailure) return translate("上次更新未成功");
  if (snapshot.value?.resumable && !working.value) return translate("可继续下载更新");
  if (updateError.value && hasDesktopUpdate.value) return translate("更新未完成");
  if (updateError.value) return translate("检查更新未完成");
  if (checking.value) return translate("正在检查更新");
  if (action.value === "read") return translate("正在读取更新状态");
  if (action.value === "apply") return snapshot.value?.usesSystemInstaller ? translate("正在准备更新") : translate("正在重启并更新");
  if (working.value) return translate("正在准备更新");
  if (snapshot.value?.updateReady) return translate("更新已准备完成");
  if (isPatchUpdate.value) return translate("发现小补丁更新");
  return snapshot.value?.updateAvailable ? translate("发现新版本") : translate("当前已是最新版本");
});
const resultMessage = computed(() => {
  if (snapshot.value?.installFailure) return snapshot.value.installFailure.message;
  if (updateError.value) return updateError.value;
  if (checking.value) return translate("正在获取最新版本信息…");
  if (action.value === "read") return translate("正在确认客户端的更新状态，请稍候…");
  if (snapshot.value?.usesSystemInstaller && (action.value === "apply" || snapshot.value.updateReady)) {
    return translate("打开安装器后，请保存工作并退出 Super-Agent-TV。安装完成后重新打开应用。");
  }
  if (action.value === "apply") return translate("客户端即将关闭，更新完成后会自动重新打开。");
  if (working.value) return translate("正在下载并校验更新包，可以关闭此弹窗继续使用。");
  if (snapshot.value?.updateReady) return translate("请先保存工作。点击“重启并安装”后，将在原安装目录更新并自动重新打开客户端。");
  if (snapshot.value?.resumable) return translate("已保留上次下载的文件。点击“继续下载”从中断处恢复。");
  if (!snapshot.value?.updateAvailable) return t`当前已是最新版本 v${currentVersion.value}`;
  if (snapshot.value.usesSystemInstaller) return translate("下载完成后，可通过系统安装器更新。");
  return snapshot.value.canUpdate
    ? translate("下载并校验完成后，可一键重启并安装。")
    : translate("GitHub 仓库已发布新版本，请点击下方按钮前往发布页下载最新安装包。");
});

function formatBytes(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

async function runUpdate(nextAction: "read" | "check" | "download" | "apply") {
  if (working.value || desktopAutoUpdateSaving.value) return;
  desktopUpdateDialogMode.value = "manual";
  try {
    const result = await runDesktopUpdate(nextAction);
    if (nextAction === "apply" && result.usesSystemInstaller && !result.error) {
      ElMessage.success(translate("已打开系统安装器"));
    }
  } catch {
    // 错误与交接状态由全局 Store 保留，关闭面板不取消更新观察。
  }
}
</script>

<style lang="scss" scoped>
.updateResult {
  padding: 8px 0;

  .reminderTip {
    margin: 14px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    line-height: 1.6;
  }

  .resultHeader {
    display: flex;
    align-items: flex-start;
    gap: 12px;

    .resultIcon {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 40px;
      height: 40px;
      border-radius: calc(var(--ui-radius) * 1.25);
      background: var(--el-color-primary-light-9);
      color: var(--el-color-primary);

      &.warning {
        background: var(--el-color-warning-light-9);
        color: var(--el-color-warning);
      }
      &.success {
        background: var(--el-color-success-light-9);
        color: var(--el-color-success);
      }
      .loadingIcon {
        animation: spin 1.2s linear infinite;
      }
    }

    .resultCopy {
      min-width: 0;

      h3 {
        margin: 0 0 6px;
        color: var(--el-text-color-primary);
        font-size: 15px;
        font-weight: 600;
      }
      p {
        margin: 0;
        color: var(--el-text-color-secondary);
        font-size: 13px;
        line-height: 1.6;
        overflow-wrap: anywhere;
      }
    }
  }

  .updateProgress {
    margin-top: 20px;

    .progressHeader {
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 8px;
      color: var(--el-text-color-secondary);
      font-size: 12px;
    }
  }

  .releaseInfo {
    .releaseNotes {
      max-height: min(30vh, 220px);
      overflow: auto;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      margin: 12px 0 0;
      line-height: 1.65;
      font-size: 13px;
    }

    margin-top: 20px;
    padding: 14px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: calc(var(--ui-radius) * 1);

    .versionComparison {
      display: flex;
      align-items: center;
      gap: 16px;

      .versionItem {
        display: flex;
        flex: 1;
        flex-direction: column;
        gap: 8px;
        min-width: 0;

        span {
          color: var(--el-text-color-secondary);
          font-size: 12px;
        }
        strong {
          color: var(--el-text-color-primary);
          font-size: 18px;
          font-weight: 600;
          overflow-wrap: anywhere;
        }
        &.latestVersion strong {
          color: var(--el-color-primary);
        }
      }

      .versionArrow {
        flex-shrink: 0;
        color: var(--el-text-color-placeholder);
      }
    }

    .patchNotice {
      margin: 12px 0 0;
      color: var(--el-text-color-secondary);
      font-size: 13px;
      line-height: 1.6;
    }

    .releaseMeta {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--el-border-color-lighter);

      code {
        color: var(--el-text-color-secondary);
        font-size: 12px;
        overflow-wrap: anywhere;
      }
    }
  }
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
