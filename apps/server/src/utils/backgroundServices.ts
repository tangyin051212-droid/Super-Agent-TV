import { closeBrowsers } from "@/utils/browser";
import * as chatGpt from "@/utils/chatgpt";
import * as gemini from "@/utils/gemini";
import { closeBrowsers as closeGeminiBrowsers } from "@/utils/gemini/browser";
import { shutdownMuseRuntime, stopMuseQuotaTimer } from "@/utils/muse";
import { shutdownDoubaoRuntime, stopDoubaoEntitlementRefresh } from "@/utils/doubao";
import { suspendMediaTasks } from "@/utils/media/tasks";

let stopping: Promise<void> | undefined;

export function stopBackgroundServices() {
  if (stopping) return stopping;
  stopMuseQuotaTimer();
  stopDoubaoEntitlementRefresh();
  gemini.stopGeminiQuotaTimer();
  chatGpt.stopChatGptQuotaTimer();
  stopping = Promise.allSettled([
    suspendMediaTasks(), closeBrowsers(), shutdownMuseRuntime(), shutdownDoubaoRuntime(),
    gemini.closeLogin(), closeGeminiBrowsers(), chatGpt.closeLogin(),
  ]).then(results => {
    for (const result of results) if (result.status === "rejected") console.error("后台服务关闭失败", result.reason);
  });
  return stopping;
}
