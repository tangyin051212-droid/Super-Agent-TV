import { IntlMessageFormat } from "intl-messageformat";
import type { MessageDescriptor } from "./index";

// 只从异常中识别类别；不回显供应商响应、路径、提示词或动态拼接的参数。
export const errorHints = {
  timeout: "请求超时，请稍后重试。",
  offline: "无法连接服务，请检查网络和服务状态。",
  quota: "可用额度不足，请检查账号额度。",
  busy: "请求较多，请稍后重试。",
  doubaoRestricted: "豆包生成受限（710022004），请检查官网验证提示或稍后再试。",
  auth: "验证失败，请检查登录状态或密钥配置。",
  permission: "没有操作权限，请检查授权。",
  missing: "找不到所需资源，请检查后重试。",
  conflict: "内容已存在或发生变化，请刷新后重试。",
  storage: "存储空间不足，请清理空间后重试。",
  memory: "可用内存不足，请减少任务后重试。",
  size: "文件或请求过大，请减小后重试。",
  format: "不支持此格式，请更换文件。",
  model: "请先配置并选择可用模型。",
  input: "输入有误，请检查必填项和格式。",
  ffmpeg: "媒体处理组件不可用，请检查 FFmpeg。",
  blocked: "内容未通过审核，请调整后重试。",
  save: "保存失败，请检查写入权限后重试。",
  load: "加载失败，请刷新后重试。",
  upload: "上传失败，请检查文件后重试。",
  download: "下载失败，请稍后重试。",
  generate: "生成失败，请检查模型设置后重试。",
  update: "更新失败，请稍后重试。",
  server: "服务暂时不可用，请稍后重试。",
  account: "暂无可用账号，请在设置中检查账号状态。",
  copy: "复制失败，请检查目标位置。",
  login: "登录未完成，请检查登录信息后重试。",
  unknown: "操作失败，请稍后重试。",
};
export type ErrorKind = keyof typeof errorHints;

const errorRules: [RegExp, ErrorKind][] = [
  [/\b710022004\b/, "doubaoRestricted"],
  [/暂无可用账号|没有可用.*账号/, "account"],
  [/登录未完成|登录失败|无法开始登录/, "login"],
  [/账号.*失败|无法打开账号|额度查询失败/, "account"],
  [/导入失败|导入格式|填写登录/, "input"],
  [/复制失败|复制未完成/, "copy"],
  [/超时|timed?\s*out|etimedout|\b(408|504)\b/i, "timeout"],
  [/余额不足|额度(不足|已?耗尽|用尽|已用完)|点数不足|insufficient|quota exceeded|\b402\b/i, "quota"],
  [/频繁|限流|请求较多|rate.limit|too many requests|\b429\b/i, "busy"],
  [/未登录|登录(失效|已?过期|失败)|验证失败|鉴权|密钥|unauthorized|api.?key|\b401\b/i, "auth"],
  [/权限|禁止访问|拒绝访问|eacces|eperm|forbidden|\b403\b/i, "permission"],
  [/空间不足|enospc/i, "storage"], [/内存不足|显存不足|out of memory/i, "memory"],
  [/找不到|不存在|enoent|not found|\b404\b/i, "missing"],
  [/已存在|占用|发生变化|冲突|eexist|\b409\b/i, "conflict"],
  [/网络|连接失败|连接服务|断开|network|failed to fetch|fetch failed|econn|enotfound|\b502\b/i, "offline"],
  [/过大|不能超过|too large|\b413\b/i, "size"], [/不支持.*格式|格式不支持|\b415\b/i, "format"],
  [/未通过审核|违规|敏感内容|content.policy/i, "blocked"], [/ffmpeg/i, "ffmpeg"],
  [/请选择.*模型|未配置.*模型|模型未配置|可用模型|没有可用的.*模型/i, "model"],
  [/参数|必填|不能为空|输入有误|格式错误|无效|请先?选择|\b(400|422)\b/i, "input"],
  [/服务暂时不可用|服务器内部|\b(500|503)\b/i, "server"],
  [/保存|写入/, "save"], [/上传/, "upload"], [/下载/, "download"], [/更新/, "update"],
  [/生成/, "generate"], [/加载|读取|获取/, "load"],
];

export function errorKind(cause: unknown): ErrorKind {
  const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  const text = message.slice(0, 2048);
  const exact = (Object.keys(errorHints) as ErrorKind[]).find(key => errorHints[key] === text);
  return exact ?? errorRules.find(([pattern]) => pattern.test(text))?.[1] ?? "unknown";
}

export function messageError(message: MessageDescriptor, options?: ErrorOptions): Error & { i18nMessage: MessageDescriptor } {
  const text = message.values
    ? String(new IntlMessageFormat(message.id, "zh-CN", undefined, { ignoreTag: true }).format(Object.fromEntries(
      Object.entries(message.values).map(([key, value]) => [key, typeof value === "number" || value instanceof Date ? value : String(value)]),
    )))
    : message.id;
  return Object.assign(new Error(text, options), { i18nMessage: message });
}
