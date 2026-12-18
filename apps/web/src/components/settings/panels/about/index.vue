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
          <div v-if="actualPlatform.isLocalDesktop && snapshot?.channel !== 'dev'" class="cardDescription updateReminder">
            <span>启动时检查更新并提醒</span>
            <el-switch size="small" aria-label="启动时检查更新并提醒" :modelValue="desktopAutoUpdate" :loading="desktopAutoUpdateSaving"
              @change="value => saveDesktopAutoUpdate(value === true)" />
          </div>
        </div>
        <div class="updateActions">
          <el-button tag="a" size="small" :href="releasePageUrl" target="_blank" rel="noopener noreferrer">
            GitHub 发布页
          </el-button>
          <template v-if="actualPlatform.isLocalDesktop && !isMobile">
            <el-select v-if="customUpdateUrl" :modelValue="updateSource" aria-label="更新源" size="small" :disabled="working || sourceSaving" @change="saveUpdateSource">
              <template #prefix>
                <icon-brand-github :size="14" aria-hidden="true" />
              </template>
              <el-option label="GitHub" value="github" />
              <el-option label="自定义源" value="custom" />
            </el-select>
            <el-badge isDot :hidden="!hasDesktopUpdate">
              <el-button size="small" type="primary" :loading="checking || (action === 'read' && !snapshot?.updating)" :disabled="sourceSaving" @click="openUpdate">
                {{ snapshot?.installFailure ? "查看更新失败原因" : snapshot?.updateReady ? "更新已就绪" : snapshot?.updating || action === "download" ? "查看更新进度" : "检查更新" }}
              </el-button>
            </el-badge>
          </template>
        </div>
      </div>
      <div v-if="!isMobile && statusSummary" class="updateStatusRow" :class="statusTone">
        <errorNotice v-if="updateError && snapshot?.channel !== 'dev'" :message="updateError" />
        <span v-else>{{ statusSummary }}</span>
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
        <p><errorNotice :message="snapshot.installFailure.message" /></p>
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
  </div>
</template>

<script setup lang="ts">
import errorNotice from "@super-agent-tv/node-shared/errorNotice";
import { translate, t } from "@super-agent-tv/i18n/vue";
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref } from "vue";
import { publicWeb } from "@/stores/multiTenant";
import axios from "axios";
import { ElMessage } from "element-plus";
import { actualPlatform, isMobile, isRemoteConnection } from "@/lib/platform";
import {
  IconRefresh,
  IconBrandGithub,
  IconExternalLink,
  IconQrcode,
  IconShieldLock,
} from "@tabler/icons-vue";
import communityQrCodeUrl from "@super-agent-tv/assets/communityQrCode.png";
import { brandLogoUrl } from "@/lib/appearance";
import { saveSettings } from "@/stores/settings";
import {
  desktopUpdateSource as updateSource,
  desktopUpdateCustomUrl as customUpdateUrl,
  desktopUpdateSnapshot as snapshot,
  desktopUpdateError as updateError,
  desktopUpdateAction as action,
  desktopUpdateChecking as checking,
  desktopUpdateChecked,
  desktopUpdateStarting,
  desktopUpdateDialogMode,
  desktopReleasePageUrl as releasePageUrl,
  desktopAutoUpdate,
  desktopAutoUpdateSaving,
  saveDesktopAutoUpdate,
  hasDesktopUpdate,
  runDesktopUpdate,
} from "@/stores/desktopUpdate";

const privacy = defineAsyncComponent(() => import("./privacy.vue"));
const repositoryUrl = "https://github.com/tangyin051212-droid/Super-Agent-TV";
const clientBuild = ref<{ version: string; channel: string }>();
const currentVersion = computed(() => actualPlatform.isDesktop && actualPlatform.isRemoteConnection
  ? clientBuild.value?.version || "" : snapshot.value?.version || import.meta.env.appVersion);
const sourceSaving = ref(false);
const working = computed(() => !!action.value);
const privacyVisible = ref(false);
const qrVisible = ref(false);
const controller = new AbortController();

const statusSummary = computed(() => {
  if (!actualPlatform.isLocalDesktop) return "";
  if (checking.value) return translate("正在检查新版本…");
  if (snapshot.value?.installFailure) return "";
  if (updateError.value) return updateError.value;
  if (snapshot.value?.updateReady) return translate("更新已准备完成");
  if (snapshot.value?.updateAvailable) return t`发现新版本 v${snapshot.value.latestVersion}`;
  if (desktopUpdateChecked.value && currentVersion.value) return t`当前已是最新版本 v${currentVersion.value}`;
  return "";
});
const statusTone = computed(() => {
  if (checking.value) return "muted";
  if (updateError.value) return "warning";
  if (hasDesktopUpdate.value) return "primary";
  return "success";
});

onMounted(async () => {
  if (!actualPlatform.isDesktop || publicWeb.value || desktopUpdateStarting.value) return;
  try {
    if (actualPlatform.isRemoteConnection) {
      const { data } = await axios.get<{ data: { version: string; channel: string } }>("/api/desktop/update", { signal: controller.signal, timeout: 10000 });
      clientBuild.value = data.data;
      return;
    }
    await runDesktopUpdate("read");
  } catch {
    // ACT: 本机版本读取失败不阻塞关于页展示。
  }
});
onBeforeUnmount(() => controller.abort());

function openUpdate() {
  if (sourceSaving.value || !actualPlatform.isLocalDesktop) return;
  desktopUpdateDialogMode.value = "manual";
  if (working.value || snapshot.value?.updateReady || snapshot.value?.installFailure) return;
  if (snapshot.value?.channel === "dev") {
    updateError.value = translate("开发版本不提供更新检查，请使用正式桌面客户端。");
    return;
  }
  void runDesktopUpdate("check").catch(() => { /* 错误与交接状态由全局 Store 保留。 */ });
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

        .updateReminder {
          display: flex;
          align-items: center;
          gap: 8px;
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
</style>
