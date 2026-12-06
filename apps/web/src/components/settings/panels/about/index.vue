<template>
  <div class="about">
    <div class="brand">
      <div class="brandMark"><img class="brandLogo" :src="brandLogoUrl" alt="Super-Agent-TV Logo" /></div>
      <div class="brandInfo">
        <h3>Super-Agent-TV</h3>
        <div class="brandMeta">
          <span v-if="currentVersion">v{{ currentVersion }}</span>
          <el-tag v-if="clientBuild?.channel || snapshot?.channel" type="info" size="small" round>{{ clientBuild?.channel || snapshot?.channel }}</el-tag>
        </div>
      </div>
    </div>

    <el-card v-if="!publicWeb && (isMobile || !isRemoteConnection)" class="infoCard updateCard" shadow="never">
      <div class="cardHeader">
        <div class="updateCopy">
          <div class="cardLabel">
            <icon-refresh :size="18" aria-hidden="true" />
            <span>版本更新</span>
          </div>
          <p class="cardDescription">在设置页手动检查更新，联网后直接从 GitHub 仓库获取最新版本信息。</p>
        </div>
        <div class="updateActions">
          <el-button tag="a" size="small" :href="releasePageUrl" target="_blank" rel="noopener noreferrer">
            GitHub 发布页
          </el-button>
          <template v-if="!isMobile">
            <el-select v-if="customUpdateUrl" :modelValue="updateSource" aria-label="更新源" size="small" :disabled="working || sourceSaving" @change="saveUpdateSource">
              <template #prefix>
                <icon-brand-github :size="14" aria-hidden="true" />
              </template>
              <el-option label="GitHub" value="github" />
              <el-option label="自定义源" value="custom" />
            </el-select>
            <el-badge isDot :hidden="!hasDesktopUpdate">
              <el-button size="small" type="primary" plain :loading="checking" :disabled="sourceSaving" @click="openUpdate">
                {{ snapshot?.installFailure ? "查看更新失败原因" : snapshot?.updateReady ? "更新已就绪" : snapshot?.updating || action === "download" ? "查看更新进度" : "检查更新" }}
              </el-button>
            </el-badge>
          </template>
        </div>
      </div>
      <div v-if="!isMobile && statusSummary" class="updateStatusRow" :class="statusTone">
        <span>{{ statusSummary }}</span>
        <el-button
          v-if="!checking && !updateError && snapshot?.updateAvailable && !snapshot.canUpdate"
          tag="a"
          type="primary"
          link
          size="small"
          :href="releasePageUrl"
          target="_blank"
          rel="noopener noreferrer">
          前往 GitHub 下载
        </el-button>
      </div>
      <div v-if="!isMobile && snapshot?.hash" class="buildInfo">
        <span>构建标识</span>
        <code>{{ snapshot.hash }}</code>
      </div>
      <div v-if="!isMobile && snapshot?.installFailure" class="installFailureNotice" role="alert">
        <strong>上次更新未成功</strong>
        <p>{{ snapshot.installFailure.message }}</p>
        <p>请前往 GitHub 最新发布页选择适合当前系统的完整安装包，关闭客户端后重新安装。</p>
        <el-button tag="a" type="primary" size="small" :href="snapshot.installFailure.downloadUrl" target="_blank" rel="noopener noreferrer">前往下载页</el-button>
      </div>
    </el-card>

    <el-card class="infoCard repositoryCard" shadow="never">
      <a class="repositoryLink" :href="repositoryUrl" target="_blank" rel="noopener noreferrer" aria-label="GitHub 仓库：tangyin051212-droid/Super-Agent-TV">
        <icon-brand-github class="repositoryIcon" :size="22" aria-hidden="true" />
        <div class="repositoryInfo">
          <span class="repositoryTitle">GitHub 仓库</span>
          <span class="repositoryUrl" dir="ltr">{{ repositoryUrl }}</span>
        </div>
        <icon-external-link class="externalIcon" :size="16" aria-hidden="true" />
      </a>
    </el-card>

    <el-card class="infoCard communityCard" shadow="never">
      <div class="communityRow">
        <div class="communityCopy">
          <div class="cardLabel">
            <icon-qrcode :size="18" aria-hidden="true" />
            <span>加入交流群</span>
          </div>
          <p class="cardDescription">扫描右侧二维码加入 Super-Agent-TV 交流群，欢迎反馈建议、交流创作技巧与使用心得。</p>
          <el-button class="qrZoomButton" size="small" :icon="IconQrcode" @click="qrVisible = true">查看大图</el-button>
        </div>
        <button class="communityQrThumb" type="button" aria-label="放大查看交流群二维码" @click="qrVisible = true">
          <img :src="communityQrCodeUrl" alt="Super-Agent-TV 交流群二维码" />
        </button>
      </div>
    </el-card>

    <el-card class="infoCard acknowledgementCard" shadow="never">
      <div class="cardLabel">
        <icon-git-fork :size="18" aria-hidden="true" />
        <span>开源参考与致谢</span>
      </div>
      <p class="acknowledgementCopy">
        Super-Agent-TV 借鉴参考自开源项目 Toonflow，并在此基础上进行了持续深度定制与独立开发。特此注明来源，感谢原项目团队的开源贡献。
      </p>
      <a class="upstreamLink" :href="upstreamRepositoryUrl" target="_blank" rel="noopener noreferrer" aria-label="Toonflow 原项目仓库">
        <icon-brand-github :size="16" aria-hidden="true" />
        <span>原项目参考：Toonflow</span>
        <code dir="ltr">{{ upstreamRepositoryUrl }}</code>
        <icon-external-link class="externalIcon" :size="14" aria-hidden="true" />
      </a>
    </el-card>

    <el-card class="infoCard" shadow="never">
      <div class="cardHeader">
        <div class="cardLabel">
          <icon-shield-lock :size="20" aria-hidden="true" />
          <span>隐私说明</span>
        </div>
        <el-button size="small" aria-haspopup="dialog" @click="privacyVisible = true">查看</el-button>
      </div>
    </el-card>

    <el-dialog v-model="qrVisible" title="加入交流群" width="min(360px, calc(100vw - 32px))" alignCenter appendToBody>
      <div class="qrDialogBody">
        <div class="qrFrame">
          <img :src="communityQrCodeUrl" alt="Super-Agent-TV 交流群二维码" />
        </div>
        <p class="tips">扫码加入 Super-Agent-TV 交流群，欢迎文明交流、分享工作流与反馈问题。</p>
      </div>
    </el-dialog>

    <el-dialog v-model="privacyVisible" title="隐私说明" width="min(560px, calc(100vw - 32px))" alignCenter appendToBody destroyOnClose>
      <privacy />
    </el-dialog>

    <el-dialog v-model="resultVisible" title="版本更新" width="min(480px, 92vw)" alignCenter appendToBody>
      <div class="updateResult" aria-live="polite" :aria-busy="working">
        <div class="resultHeader">
          <span class="resultIcon" :class="{ warning: !!updateError, success: !working && !updateError && !snapshot?.updateAvailable }">
            <icon-refresh v-if="working" class="loadingIcon" :size="22" aria-hidden="true" />
            <icon-alert-circle v-else-if="updateError" :size="22" aria-hidden="true" />
            <icon-arrow-up-circle v-else-if="snapshot?.updateAvailable" :size="22" aria-hidden="true" />
            <icon-circle-check v-else :size="22" aria-hidden="true" />
          </span>
          <div class="resultCopy">
            <h3>{{ resultTitle }}</h3>
            <p>{{ resultMessage }}</p>
          </div>
        </div>
        <div
          v-if="!updateError && !snapshot?.installFailure && (action === 'download' || updateProgress || (snapshot?.updateReady && !updateInProgress))"
          class="updateProgress">
          <div v-if="updateInProgress" class="progressHeader">
            <span>{{ updateProgress?.phase === "preparing" ? (snapshot?.usesSystemInstaller ? "正在校验" : "正在解压并校验更新包") : "下载进度" }}</span>
            <span v-if="updateProgress && (updateProgress.received > 0 || updateProgress.total)">
              {{ formatBytes(updateProgress.received) }}<template v-if="updateProgress.total"> / {{ formatBytes(updateProgress.total) }}</template>
            </span>
          </div>
          <el-progress
            v-if="updateProgress?.total || (!updateInProgress && snapshot?.updateReady)"
            :percentage="updatePercentage"
            :status="!updateInProgress && snapshot?.updateReady ? 'success' : undefined" />
        </div>
        <div v-if="!checking && !updateError && snapshot?.updateAvailable" class="releaseInfo">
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
          <div v-if="snapshot.channel || snapshot.latestHash" class="releaseMeta">
            <el-tag v-if="snapshot.channel" type="info" size="small" round>{{ snapshot.channel }}</el-tag>
            <code v-if="snapshot.latestHash" :title="snapshot.latestHash">{{ snapshot.latestHash }}</code>
          </div>
        </div>
      </div>
      <template #footer>
        <el-button size="small" @click="resultVisible = false">关闭</el-button>
        <el-button v-if="updateError && !snapshot?.installFailure && !updateInProgress" tag="a" size="small" :href="releasePageUrl" target="_blank" rel="noopener noreferrer">前往 GitHub 发布页</el-button>
        <el-button v-if="snapshot?.installFailure" tag="a" type="primary" size="small" :href="snapshot.installFailure.downloadUrl" target="_blank" rel="noopener noreferrer">前往下载页</el-button>
        <el-button v-else-if="snapshot?.updating && !working" size="small" type="primary" @click="runUpdate('read')">重新读取状态</el-button>
        <el-button
          v-else-if="snapshot?.canUpdate && snapshot.updateAvailable"
          size="small"
          :type="snapshot.updateReady ? 'danger' : 'primary'"
          :loading="working"
          @click="runUpdate(snapshot.updateReady ? 'apply' : 'download')">
          {{ snapshot.updateReady ? (snapshot.usesSystemInstaller ? "打开系统安装器" : "重启并更新") : "下载更新" }}
        </el-button>
        <el-button
          v-else-if="!checking && !updateError && snapshot?.updateAvailable"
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
  </div>
</template>

<script setup lang="ts">
import { translate, t } from "@toonflow/i18n/vue";
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref } from "vue";
import { publicWeb } from "@/stores/multiTenant";
import axios from "axios";
import { ElMessage } from "element-plus";
import { actualPlatform, isMobile, isRemoteConnection } from "@/lib/platform";
import {
  IconRefresh,
  IconBrandGithub,
  IconExternalLink,
  IconAlertCircle,
  IconArrowUpCircle,
  IconCircleCheck,
  IconArrowRight,
  IconQrcode,
  IconGitFork,
  IconShieldLock,
} from "@tabler/icons-vue";
import communityQrCodeUrl from "@toonflow/assets/communityQrCode.png";
import { brandLogoUrl } from "@/lib/appearance";
import { saveSettings } from "@/stores/settings";
import {
  desktopUpdateSource as updateSource,
  desktopUpdateCustomUrl as customUpdateUrl,
  desktopUpdateSnapshot as snapshot,
  desktopUpdateError as updateError,
  desktopUpdateAction as action,
  desktopUpdateChecking,
  desktopUpdateChecked,
  hasDesktopUpdate,
  runDesktopUpdate,
} from "@/stores/desktopUpdate";

const privacy = defineAsyncComponent(() => import("./privacy.vue"));
const repositoryUrl = "https://github.com/tangyin051212-droid/Super-Agent-TV";
const upstreamRepositoryUrl = "https://github.com/HBAI-Ltd/Toonflow-app";
const releasePageUrl = computed(() => snapshot.value?.releaseUrl || `${repositoryUrl}/releases/latest`);
const clientBuild = ref<{ version: string; channel: string }>();
const currentVersion = computed(() => actualPlatform.isDesktop && actualPlatform.isRemoteConnection
  ? clientBuild.value?.version || "" : snapshot.value?.version || import.meta.env.appVersion);
const isPatchUpdate = computed(() => !!snapshot.value?.updateAvailable && snapshot.value.latestVersion === snapshot.value.version);
const sourceSaving = ref(false);
const checking = computed(() => desktopUpdateChecking.value);
const working = computed(() => !!action.value);
const updateInProgress = computed(() => working.value || !!snapshot.value?.updating);
const updateProgress = computed(() => snapshot.value?.updateProgress);
const updatePercentage = computed(() => !updateInProgress.value && snapshot.value?.updateReady ? 100
  : updateProgress.value?.total ? Math.min(100, Math.floor(updateProgress.value.received / updateProgress.value.total * 100)) : 0);
const resultVisible = ref(false);
const privacyVisible = ref(false);
const qrVisible = ref(false);
const controller = new AbortController();

const statusSummary = computed(() => {
  if (!actualPlatform.isLocalDesktop) return "";
  if (checking.value) return translate("正在从 GitHub 仓库检查新版本…");
  if (snapshot.value?.installFailure) return "";
  if (updateError.value) return updateError.value;
  if (snapshot.value?.updateAvailable) return t`发现新版本 v${snapshot.value.latestVersion}`;
  if (desktopUpdateChecked.value && currentVersion.value) return t`当前已是最新版本 v${currentVersion.value}`;
  return "";
});
const statusTone = computed(() => {
  if (checking.value) return "muted";
  if (updateError.value) return "warning";
  if (snapshot.value?.updateAvailable) return "primary";
  return "success";
});

const resultTitle = computed(() => {
  if (snapshot.value?.installFailure) return translate("上次更新未成功");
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
  if (checking.value) return translate("正在联网获取 GitHub 仓库最新版本信息…");
  if (action.value === "read") return translate("正在确认客户端的更新状态，请稍候…");
  if (snapshot.value?.usesSystemInstaller && (action.value === "apply" || snapshot.value.updateReady)) {
    return translate("打开安装器后，请保存工作并退出 Super-Agent-TV。安装完成后重新打开应用。");
  }
  if (action.value === "apply") return translate("客户端即将关闭，更新完成后会自动重新打开。");
  if (working.value) return translate("正在下载并校验更新包，可以关闭此弹窗继续使用。");
  if (snapshot.value?.updateReady) return translate("点击“重启并更新”安装新版本，请先完成正在进行的任务。");
  if (!snapshot.value?.updateAvailable) return t`当前已是最新版本 v${currentVersion.value}`;
  if (snapshot.value.usesSystemInstaller) return translate("下载完成后，可通过系统安装器更新。");
  return snapshot.value.canUpdate
    ? translate("GitHub 仓库有新版本可用，下载完成后可重启更新。")
    : translate("GitHub 仓库已发布新版本，请点击下方按钮前往发布页下载最新安装包。");
});

onMounted(async () => {
  if (!actualPlatform.isDesktop) return;
  try {
    if (actualPlatform.isRemoteConnection) {
      const { data } = await axios.get<{ data: { version: string; channel: string } }>("/api/desktop/update", { signal: controller.signal, timeout: 10000 });
      clientBuild.value = data.data;
      return;
    }
    const localSnapshot = await runDesktopUpdate("read");
    if (!controller.signal.aborted && !desktopUpdateChecked.value && localSnapshot.channel !== "dev" && !localSnapshot.updating && !localSnapshot.installFailure) {
      await runDesktopUpdate("check").catch(() => {});
    }
  } catch {
    // ACT: 本机版本读取或联网检查失败不阻塞关于页展示。
  }
});
onBeforeUnmount(() => controller.abort());

function openUpdate() {
  resultVisible.value = true;
  if (working.value || snapshot.value?.updateReady || snapshot.value?.installFailure) return;
  void runUpdate("check");
}

async function saveUpdateSource(source: string) {
  if (actualPlatform.isRemoteConnection) return;
  if (source === updateSource.value || sourceSaving.value || working.value) return;
  if (source !== "github" && (source !== "custom" || !customUpdateUrl.value)) return;
  sourceSaving.value = true;
  try {
    await saveSettings(() => ({ desktopUpdateSource: source }));
  } catch (error) {
    ElMessage.error(getUpdateError(error));
  } finally {
    sourceSaving.value = false;
  }
}

function getUpdateError(error: unknown) {
  return axios.isAxiosError<{ message?: string }>(error) ? error.response?.data?.message || error.message : String(error);
}

function formatBytes(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

async function runUpdate(nextAction: "read" | "check" | "download" | "apply") {
  if (working.value || sourceSaving.value) return;
  updateError.value = "";
  try {
    const result = await runDesktopUpdate(nextAction);
    if (nextAction === "apply" && result.usesSystemInstaller && !result.error) {
      ElMessage.success(translate("已打开系统安装器"));
    }
    if (snapshot.value?.channel === "dev") updateError.value = "开发版本不提供更新检查，请使用正式桌面客户端。";
  } catch {
    // 错误与交接状态由全局 Store 保留，关闭面板不取消更新观察。
  }
}
</script>

<style lang="scss" scoped>
.about {
  display: flex;
  flex-direction: column;
  gap: 12px;

  .brand {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 4px 0 12px;

    .brandMark {
      display: grid;
      place-items: center;
      flex-shrink: 0;
      width: 60px;
      height: 60px;
      border-radius: calc(var(--ui-radius) * 1.5);
      background: var(--el-fill-color-light);

      html.warm & {
        background: #f3e7dc;
        border: 1px solid #e1cebd;
      }

      .brandLogo {
        width: 42px;
        height: 42px;
        object-fit: contain;
      }
    }

    .brandInfo {
      min-width: 0;

      h3 {
        margin: 0 0 8px;
        color: var(--el-text-color-primary);
        font-size: 20px;
        font-weight: 600;
      }

      .brandMeta {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        color: var(--el-text-color-secondary);
        font-size: 12px;
      }
    }
  }

  .infoCard {
    min-width: 0;
    border-radius: calc(var(--ui-radius) * 1);

    :deep(.el-card__body) {
      padding: 14px;
    }

    .cardLabel {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--el-text-color-primary);
      font-size: 14px;
      font-weight: 600;
    }

    .cardDescription {
      margin: 6px 0 0;
      color: var(--el-text-color-secondary);
      font-size: 12px;
      line-height: 1.6;
    }

    .cardHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }

    &.updateCard {
      .cardHeader {
        align-items: flex-start;

        .updateCopy {
          flex: 1;
          min-width: 180px;
        }

        .updateActions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;

          a {
            text-decoration: none;
          }

          :deep(.el-select) {
            width: 120px;
          }
        }
      }

      .updateStatusRow {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        margin-top: 10px;
        padding: 8px 10px;
        border-radius: var(--ui-radius);
        background: var(--el-fill-color-light);
        font-size: 12px;
        line-height: 1.5;

        &.muted { color: var(--el-text-color-secondary); }
        &.success { color: var(--el-color-success); }
        &.primary {
          background: var(--el-color-primary-light-9);
          color: var(--el-color-primary);
          font-weight: 500;
        }
        &.warning {
          background: var(--el-color-warning-light-9);
          color: var(--el-color-warning);
        }

        a { text-decoration: none; }
      }
    }

    .buildInfo {
      display: flex;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px 12px;
      margin-top: 12px;
      color: var(--el-text-color-secondary);
      font-size: 12px;

      code {
        overflow-wrap: anywhere;
      }
    }

    .installFailureNotice {
      margin-top: 14px;
      padding: 12px;
      border-radius: var(--ui-radius);
      background: var(--el-color-danger-light-9);

      strong { color: var(--el-color-danger); }
      p { margin: 8px 0 12px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
    }

    &.repositoryCard {
      transition: border-color 0.2s;

      :deep(.el-card__body) {
        padding: 0;
      }
      &:hover {
        border-color: var(--el-border-color-darker);
      }

      .repositoryLink {
        display: flex;
        align-items: center;
        gap: 12px;
        padding: 14px;
        color: var(--el-text-color-primary);
        text-decoration: none;

        &:focus-visible {
          outline: 2px solid var(--el-color-primary);
          outline-offset: -2px;
          border-radius: calc(var(--ui-radius) * 1);
        }

        .repositoryIcon,
        .externalIcon {
          flex-shrink: 0;
        }
        .externalIcon {
          color: var(--el-text-color-secondary);
        }

        .repositoryInfo {
          display: flex;
          flex: 1;
          flex-direction: column;
          gap: 4px;
          min-width: 0;

          .repositoryTitle {
            font-size: 14px;
            font-weight: 600;
          }

          .repositoryUrl {
            color: var(--el-text-color-secondary);
            font-size: 12px;
            overflow-wrap: anywhere;
          }
        }
      }
    }

    &.communityCard {
      .communityRow {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 16px;

        .communityCopy {
          flex: 1 1 220px;
          min-width: 0;

          .qrZoomButton {
            margin-top: 12px;
          }
        }

        .communityQrThumb {
          display: grid;
          place-items: center;
          flex-shrink: 0;
          width: 120px;
          height: 120px;
          padding: 8px;
          border: 1px solid var(--el-border-color-light);
          border-radius: var(--ui-radius);
          background: #ffffff;
          cursor: pointer;
          transition: border-color 0.2s, transform 0.2s;

          &:hover {
            border-color: var(--el-color-primary);
            transform: scale(1.02);
          }

          &:focus-visible {
            outline: 2px solid var(--el-color-primary);
            outline-offset: 2px;
          }

          img {
            display: block;
            width: 100%;
            height: 100%;
            object-fit: contain;
          }
        }
      }
    }

    &.acknowledgementCard {
      .acknowledgementCopy {
        margin: 8px 0 12px;
        color: var(--el-text-color-regular);
        font-size: 13px;
        line-height: 1.7;
      }

      .upstreamLink {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        padding: 10px 12px;
        border: 1px solid var(--el-border-color-lighter);
        border-radius: var(--ui-radius);
        background: var(--el-fill-color-extra-light);
        color: var(--el-text-color-primary);
        font-size: 13px;
        text-decoration: none;
        transition: border-color 0.2s, background-color 0.2s;

        &:hover {
          border-color: var(--el-color-primary);
          background: var(--el-fill-color-light);
        }

        code {
          color: var(--el-text-color-secondary);
          font-size: 12px;
          overflow-wrap: anywhere;
        }

        .externalIcon {
          margin-left: auto;
          flex-shrink: 0;
          color: var(--el-text-color-secondary);
        }
      }
    }
  }
}

.qrDialogBody {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;

  .qrFrame {
    display: grid;
    place-items: center;
    width: 260px;
    max-width: 100%;
    aspect-ratio: 1;
    padding: 12px;
    border-radius: var(--ui-radius);
    background: #ffffff;
    border: 1px solid var(--el-border-color-lighter);

    img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
  }
}

.tips {
  margin: 0;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  line-height: 1.7;
  text-align: center;
}

.updateResult {
  padding: 8px 0;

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
