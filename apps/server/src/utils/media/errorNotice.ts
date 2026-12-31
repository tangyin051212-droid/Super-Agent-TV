/**
 * 账号识别结果的统一分类与文案。
 *
 * 五个登录平台（豆包 / Dola / Muse / Gemini / ChatGPT）在读取头像、昵称、邮箱或手机号、
 * 订阅档位、额度时，都可能遇到完全不同的情况，必须区分展示：
 *
 * 1. ok          —— 页面正常打开，资料读到了（或部分读到），账号可用。
 * 2. unavailable —— 页面因网络 / 代理 / 打不开 / 结构未渲染而读不到，属于临时问题，
 *                   不能因此判定账号失效，也绝不能清空已识别的资料。
 * 3. reauth      —— Cookie 失效、被退出登录、官方封禁或需要人机验证，必须重新登录。
 * 4. empty       —— 页面能正常打开，但官方没有显示可识别的账号资料（少见，提示即可）。
 */

export type AccountReadStatus = "ok" | "unavailable" | "reauth" | "empty";

/** readAccountPanel 内部返回的阶段标记，映射到对外状态。 */
export type AccountReadStage =
  | ""
  | "account"
  | "settings"
  | "redirect"
  | "entryMissing"
  | "panelMissing"
  | "pageUnavailable";

export const ACCOUNT_READ_NOTICE: Record<AccountReadStatus, string> = {
  ok: "",
  unavailable: "页面暂时读不到，请检查网络连接或稍后重试。",
  reauth: "登录已过期，请重新登录后再识别。",
  empty: "账号页面已打开，但官方未显示可识别的账号资料。",
};

/** 前端状态条上的短标签，五个平台共用一套颜色语义。 */
export const ACCOUNT_READ_TONE: Record<AccountReadStatus, "ok" | "warn" | "error" | "muted"> = {
  ok: "ok",
  unavailable: "warn",
  reauth: "error",
  empty: "muted",
};

export function accountReadNotice(status: AccountReadStatus): string {
  return ACCOUNT_READ_NOTICE[status] ?? "";
}

/**
 * 把页面读取阶段转成对外状态。
 * `filled` 表示本次至少读到了某项资料（身份 / 昵称 / 头像 / 订阅 / 额度）。
 */
export function classifyAccountStage(
  stage: AccountReadStage | string | undefined,
  filled: boolean,
): AccountReadStatus {
  if (stage === "redirect") return "reauth";
  if (stage === "pageUnavailable") return filled ? "ok" : "unavailable";
  if (stage === "entryMissing" || stage === "panelMissing") return filled ? "ok" : "unavailable";
  if (stage === "account" || stage === "settings") return filled ? "ok" : "empty";
  return filled ? "ok" : "unavailable";
}

const networkPattern =
  /(ERR_[A-Z_]*(?:NAME_NOT_RESOLVED|CONNECTION|INTERNET|TIMED_OUT|SOCKET|CERT|NETWORK|ACCESS_DENIED)|timed? ?out|timeout|ECONN|EAI_|ENET|ESOCKET|socket hang|fetch failed|TLS|代理|网络|连接(?:中断|失败|超时)?|无法打开|导航.{0,8}失败|页面加载失败)/i;

const hardAuthPattern =
  /(未登录|尚未登录|登录已过期|登录已失效|登录失效|登录态(?:已)?失效|会话(?:已)?失效|已退出登录|已退出账号|跳转到登录页|跳转(?:至|到).{0,6}登录页|人机验证|安全验证|滑块|captcha|challenge|account.{0,12}(?:disabled|banned|suspended)|cookie.{0,12}(?:invalid|expired)|凭证(?:已)?过期)/i;

const softAuthPattern =
  /(请重新登录|需要重新登录|重新验证|登录失效|\bHTTP 40[13]\b)/i;

/** 错误对象 / 错误文本 → 网络问题还是登录问题。显式 HTTP 状态码优先于文案中的提示词。 */
export function classifyAccountError(error: unknown): AccountReadStatus {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const rawStatus = (error as { status?: unknown; statusCode?: unknown } | null)?.status
    ?? (error as { statusCode?: unknown } | null)?.statusCode;
  const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : undefined;
  if (status === 401 || status === 403) return "reauth";
  if (hardAuthPattern.test(message)) {
    // 5xx / 网关超时属于服务或网络异常，即使错误说明里夹带了重新登录提示也不能判为掉线。
    if (status !== undefined && status >= 500) return "unavailable";
    return "reauth";
  }
  if (softAuthPattern.test(message)) {
    if (status !== undefined && (status >= 500 || status === 408 || status === 429)) return "unavailable";
    if (networkPattern.test(message)) return "unavailable";
    return "reauth";
  }
  return "unavailable";
}

/** 读取失败的对外文案：带上平台名，便于普通用户分辨是哪一个账号出了问题。 */
export function accountErrorNotice(error: unknown, platformName: string): string {
  const notice = accountReadNotice(classifyAccountError(error));
  return platformName ? `${platformName}：${notice}` : notice;
}

/**
 * 合并新的识别结果：只覆盖本次真正读到的字段。
 *
 * 平台页面结构变化、面板未渲染、额度读不到时都会返回空串，
 * 若直接整份覆盖会把之前已经识别成功的头像、昵称、邮箱清空。
 */
export function mergeAccountProfile<Patch extends Record<string, unknown>>(
  previous: object | undefined,
  patch: Patch,
): { changed: boolean; value: Partial<Patch> } {
  const before = previous as Record<string, unknown> | undefined;
  const merged: Record<string, unknown> = {};
  let changed = false;
  for (const [key, next] of Object.entries(patch)) {
    const value = typeof next === "string" ? next.trim() : next;
    if (value === undefined || value === null || value === "") continue;
    if (before && before[key] === value) continue;
    merged[key] = value;
    changed = true;
  }
  return { changed, value: merged as Partial<Patch> };
}

/** 资料是否已识别（至少要有账号标识或昵称，否则卡片显示“未识别账号”）。 */
export function hasAccountProfile(
  profile: { identity?: string; nickname?: string; loginAccount?: string; name?: string } | undefined,
): boolean {
  if (!profile) return false;
  return Boolean((profile.identity || profile.loginAccount || profile.name || profile.nickname || "").trim());
}

/**
 * 账号卡片的状态行文案：正常可用 / 登录已过期 / 网络连接异常。
 * 额度或资料读取失败时保留上一次识别结果，只把状态换成临时提示。
 */
export function accountStateText(input: {
  status: AccountReadStatus;
  enabled?: boolean;
  hasProfile: boolean;
  detail?: string;
}): string {
  if (input.enabled === false) return "已停用";
  switch (input.status) {
    case "reauth":
      return "登录已过期";
    case "unavailable":
      return "网络连接异常";
    case "empty":
      return input.hasProfile ? "正常可用" : "未识别账号";
    default:
      return input.detail || "正常可用";
  }
}

/**
 * 汇总多页面 / 多次尝试的状态：只要有一次读到资料就算 ok，
 * 其次 reauth（需要用户动作），再次 unavailable，最后 empty。
 */
export function worstAccountStatus(list: AccountReadStatus[]): AccountReadStatus {
  if (list.includes("ok")) return "ok";
  if (list.includes("reauth")) return "reauth";
  if (list.includes("unavailable")) return "unavailable";
  if (list.includes("empty")) return "empty";
  return "unavailable";
}
