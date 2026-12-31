import { translateMessage } from "./i18n";
import { errorHints, errorKind } from "@super-agent-tv/i18n/errors";
import type { MessageDescriptor } from "@super-agent-tv/i18n";
import { z } from "zod";
export interface ApiResponse<T = unknown> {
  code: number;
  data: T | null;
  message: string;
}

// 成功回调
export function success<T = unknown>(data: T | null = null, message: string | MessageDescriptor = "成功"): ApiResponse<T> {
  return {
    code: 200,
    data,
    message: translateMessage(message),
  };
}

// 错误响应，默认客户端错误
export function error<T = unknown>(message: string | MessageDescriptor = "", data: T | null = null, code: number = 400): ApiResponse<T> {
  return {
    code,
    data,
    message: translateMessage(message),
  };
}

export function errorFromCause(cause: unknown): ApiResponse {
  if (cause instanceof z.ZodError) {
    return error("参数错误", cause.issues.map(({ code }) => ({ code })), 400);
  }
  const failure = cause as { status?: number; code?: string } | null;
  const code = typeof failure?.code === "string" && /^[A-Z][A-Z0-9_]{1,48}$/.test(failure.code) ? failure.code : undefined;
  const status = failure?.status && failure.status >= 400 && failure.status <= 599 ? failure.status : ({ ENOENT: 404, ENOTDIR: 404, EEXIST: 409, ENOTEMPTY: 409, EACCES: 403, EPERM: 403 }[code ?? ""] ?? 500);
  // ChatGPT 网页账号的限额/拒绝文案需原样透传到节点展示；只放行受控前缀并剥离链接、换行与超长内容。
  if ((code === "CHATGPT_REFUSAL" || code === "CHATGPT_ALL_LIMIT" || code === "CHATGPT_QUOTA_LIMIT") && cause instanceof Error) {
    const raw = cause.message.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim().slice(0, 340);
    if (/^ChatGPT (?:额度已达上限|拒绝生成)：\S/.test(raw)) {
      return error(raw, code ? { code } : null, status);
    }
  }
  const kind = errorKind(`${code ?? ""} ${cause instanceof Error ? cause.message : ""}`);
  let message =
    {
      ENOENT: "找不到这个文件或文件夹，可能已被移动、删除，或者位置选错了。",
      ENOTDIR: "你选中的是文件，但这里需要选择文件夹。请重新选择。",
      EEXIST: "这个名称已经被占用了，请换一个名称。原来的内容不会被覆盖。",
      ENOTEMPTY: "这个文件夹里还有内容，不能直接删除。请先清空或移走里面的文件。",
      EACCES: "没有权限访问这个文件或文件夹。请检查权限，或换一个位置重试。",
      EPERM: "系统不允许这次操作。文件可能正在被其他程序使用，请关闭后重试。",
      EISDIR: "你选中的是文件夹，但这里需要的是文件。请重新选择具体文件。",
      ESTALE: "内容发生变化，请重新加载或另存副本。",
      FFMPEG_REQUIRED: errorHints.ffmpeg,
      PROVIDER_TERMINAL_CONFIRM: "此供应商包含调用本机命令行的代码。",
    }[code ?? ""] ?? errorHints[kind === "unknown" ? errorKind(String(status)) : kind];
  // 内置本地引擎的具体失败原因（如账号占用、参数上限、页面拒绝原因）对排查至关重要，附加在通用提示后展示。
  if (cause instanceof Error && kind === "generate" && cause.message && cause.message.trim() !== message) {
    const detail = cause.message.replace(/https?:\/\/\S+/gi, "").replace(/(Bearer\s+)[^\s"']+/gi, "$1***").replace(/\s+/g, " ").trim().slice(0, 280);
    if (detail) message = `${message}（${detail}）`;
  }
  if (code === "AUTH_EXPIRED" || code === "MEDIA_TASK_FAILED" || (cause as { status?: number } | null)?.status === 401) {
    if (cause instanceof Error) {
      const raw = cause.message.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").trim().slice(0, 320);
      if (raw) return error(raw, code ? { code } : null, status);
    }
  }
  return error(message, code ? { code } : null, status);
}
