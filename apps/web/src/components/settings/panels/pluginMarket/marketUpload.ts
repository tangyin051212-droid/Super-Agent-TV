import { provide, shallowRef, type InjectionKey } from "vue";
import { translate } from "@super-agent-tv/i18n/vue";
import type { PluginExistence, PluginIdentity } from "@super-agent-tv/server/channel";
import type { PluginUploadDraft } from "@super-agent-tv/server/pluginDevelopment";
import http from "@/lib/http";
import type { Plugin } from "./types";

export function getPluginExistence(plugins: PluginIdentity[], token: string, signal: AbortSignal) {
  return http<PluginExistence[]>({
    method: "POST", url: "/api/channel/plugin/getPluginExistence", data: { plugins },
    signal, headers: { Authorization: `Bearer ${token}` },
  });
}

type OpenPluginUpload = (load: () => Promise<PluginUploadDraft>, signal: AbortSignal) => Promise<unknown>;
export const openPluginUploadKey: InjectionKey<OpenPluginUpload> = Symbol("openPluginUpload");

// 官方账号已移除：上传到插件市场依赖官方账号鉴权，这里只保留本地安装与导出。
export function providePluginUpload() {
  const pending = shallowRef<{ plugin: Plugin; file: File }>();
  provide(openPluginUploadKey, async () => {
    throw new Error(translate("上传到插件市场需要登录官方账号，当前版本已移除该功能，请使用导出分享"));
  });
  return pending;
}
