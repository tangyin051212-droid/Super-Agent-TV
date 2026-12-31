/**
 * 五个登录平台（豆包 / Dola / Muse / Gemini / ChatGPT）共用的账号状态口径。
 *
 * 文案与服务端 `apps/server/src/utils/media/errorNotice.ts` 保持一致，前端只做展示：
 * 正常可用 / 登录已过期 / 网络连接异常 / 未识别账号 / 已停用。
 *
 * 关键约束：
 * 1. 网络打不开页面 ≠ 登录过期，必须分开表述，也不得因为读不到页面就判账号失效；
 * 2. 识别失败时后端会保留上一次成功的头像、名称与邮箱/手机号，这里不能因为
 *    一次读取失败就回退成“未识别账号”；
 * 3. 后端的 A/B/C 调度分级、冷却倒计时属于内部状态，不直接展示给用户，
 *    这里只输出用户能理解的结论，细节放进 tooltip；
 * 4. 最近一次整套识别的结论（profileStatus）优先于历史会话状态（health / status），
 *    避免旧的“已过期”覆盖掉刚刚读取成功的事实。
 */

/** 一次账号资料读取的结果，与服务端 AccountReadStatus 同名同义。 */
export type AccountReadStatus = "ok" | "unavailable" | "reauth" | "empty";

/** Element Plus 标签色，统一五个平台的颜色语义。 */
export type AccountStateTone = "success" | "warning" | "danger" | "info";

export type AccountStateKey =
  | "ok"
  | "reauth"
  | "network"
  | "unidentified"
  | "disabled"
  | "waiting"
  | "exhausted"
  | "failed";

/** 读取结论对应的详细说明（tooltip / 消息提示用），与服务端同文案。 */
export const ACCOUNT_READ_NOTICE: Record<AccountReadStatus, string> = {
  ok: "",
  unavailable: "页面暂时读不到，请检查网络连接或稍后重试。",
  reauth: "登录已过期，请重新登录后再识别。",
  empty: "账号页面已打开，但官方未显示可识别的账号资料。",
};

/** 卡片上的一句话状态。 */
export const ACCOUNT_STATE_TEXT: Record<AccountStateKey, string> = {
  ok: "正常可用",
  reauth: "登录已过期",
  network: "网络连接异常",
  unidentified: "未识别账号",
  disabled: "已停用",
  waiting: "等待登录",
  exhausted: "额度已用完",
  failed: "最近异常",
};

const ACCOUNT_STATE_TONE: Record<AccountStateKey, AccountStateTone> = {
  ok: "success",
  reauth: "danger",
  network: "warning",
  unidentified: "info",
  disabled: "info",
  waiting: "warning",
  exhausted: "warning",
  failed: "warning",
};

/** 各平台的会话态（health / status）折算到这个集合，避免每个面板各写一套判断。 */
export type AccountSessionState =
  | "ready"
  | "expired"
  | "waiting"
  | "exhausted"
  | "failed"
  | "unknown";

export type AccountStateInput = {
  enabled: boolean;
  session: AccountSessionState;
  /** 是否已经拿到头像 / 名称 / 邮箱手机号中的任意一项。 */
  hasProfile: boolean;
  /** 最近一次整套识别的结论，缺省表示本轮没有结论（还没识别过）。 */
  profileStatus?: AccountReadStatus;
  /** 最近一次整套识别给出的说明文案。 */
  profileNotice?: string;
  /** 后端记录的最近一次错误，用于补充提示与兜底分类。 */
  lastError?: string;
};

export type AccountState = {
  key: AccountStateKey;
  text: string;
  tone: AccountStateTone;
  detail: string;
};

/** 与服务端 authPattern 同口径的轻量判断：错误文本更像登录问题还是网络问题。 */
const looksLikeAuthError =
  /(未登录|登录|重新登录|已过期|过期|封禁|禁用|验证|cookie|凭证|reauth|unauthor|forbidden|captcha|challenge|log ?out)/i;
const looksLikeNetworkError =
  /(ERR_[A-Z_]+|超时|timeout|ECONN|ENET|EAI_|socket|fetch failed|网络|连接|代理|无法打开|加载失败|导航)/i;

/**
 * 输出统一的账号状态。
 *
 * 优先级：停用 > 本轮识别结论 > 历史会话状态 > 是否已识别到资料。
 */
export function accountStateOf(input: AccountStateInput): AccountState {
  const notice = input.profileNotice?.trim() || "";
  const error = input.lastError?.trim() || "";

  const build = (key: AccountStateKey, detail: string): AccountState => ({
    key,
    text: ACCOUNT_STATE_TEXT[key],
    tone: ACCOUNT_STATE_TONE[key],
    detail: detail.trim(),
  });

  if (!input.enabled) return build("disabled", "账号已停用，启用后才会参与生成。");

  // 1. 本轮整套识别的结论优先：网络问题不能被说成登录过期，
  //    登录过期也不能被一次网络抖动掩盖。
  if (input.profileStatus === "reauth") return build("reauth", notice || ACCOUNT_READ_NOTICE.reauth);
  if (input.profileStatus === "unavailable") {
    const extra =
      input.session === "expired"
        ? "另外，上一次检查时该账号已退出登录，建议重新登录。"
        : error
          ? `上次报错：${error}。`
          : "";
    return build("network", `${ACCOUNT_READ_NOTICE.unavailable}${notice ? ` ${notice}` : ""}${extra}`);
  }
  if (input.profileStatus === "empty") {
    if (input.session === "expired") return build("reauth", notice || ACCOUNT_READ_NOTICE.reauth);
    return build("unidentified", `${ACCOUNT_READ_NOTICE.empty}${error ? `上次报错：${error}。` : ""}`);
  }

  // 2. 本轮读到了资料：账号可用，只允许“登录已过期 / 点数耗尽”这类硬限制盖过正常可用。
  if (input.profileStatus === "ok") {
    if (input.session === "expired") {
      return build("reauth", notice || ACCOUNT_READ_NOTICE.reauth);
    }
    if (input.session === "exhausted") {
      return build("exhausted", notice || "账号额度已用完，充值或切换账号后可继续生成。");
    }
    return build("ok", notice || "账号页面可正常打开，资料与额度读取正常。");
  }

  // 3. 本轮没有结论（尚未识别或识别未回传状态），退回账号自身的会话状态。
  if (input.session === "expired") return build("reauth", notice || error || ACCOUNT_READ_NOTICE.reauth);
  if (input.session === "exhausted") {
    return build("exhausted", notice || error || "账号额度已用完，充值或切换账号后可继续生成。");
  }
  if (input.session === "waiting") {
    return build("waiting", notice || error || "请在打开的窗口完成登录，登录后会自动识别资料。");
  }
  if (input.session === "failed") {
    // 后端只说“最近异常”，这里按错误文本分辨是网络还是登录，避免误导。
    if (error && looksLikeNetworkError.test(error) && !looksLikeAuthError.test(error)) {
      return build("network", `${ACCOUNT_READ_NOTICE.unavailable}上次报错：${error}。`);
    }
    if (error && looksLikeAuthError.test(error)) return build("reauth", notice || error);
    return build("failed", notice || error || "最近一次生成或检查失败，可点击重新识别再试。");
  }
  if (input.session === "ready") {
    return input.hasProfile
      ? build("ok", notice || "账号页面可正常打开，资料与额度读取正常。")
      : build("unidentified", ACCOUNT_READ_NOTICE.empty);
  }

  // 4. 会话状态未知：有资料就按可用展示，没有资料提示去识别。
  return input.hasProfile
    ? build("ok", notice || "已识别到账号资料，点击重新识别可刷新额度。")
    : build("unidentified", notice || error || "还没有识别到账号资料，请点击重新识别。");
}

/**
 * “重新识别”失败时的一句话提示：把后端原始报错折算成用户能看懂的结论。
 *
 * 硬门：登录特征优先于网络特征，但网络报错绝不能被写成登录过期；
 * 认不出来的错误一律按“暂时失败”表述，不暗示账号失效。
 */
export function accountFailureNotice(error: unknown): {
  key: "reauth" | "network" | "failed";
  title: string;
  detail: string;
} {
  const message = (error instanceof Error ? error.message : String(error ?? "")).replace(/\s+/g, " ").trim();
  if (!message) return { key: "failed", title: "识别失败", detail: "账号资料暂未读取到，请稍后重试。" };
  if (looksLikeAuthError.test(message) && !looksLikeNetworkError.test(message)) {
    return { key: "reauth", title: ACCOUNT_STATE_TEXT.reauth, detail: "请重新登录后再识别账号资料。" };
  }
  if (looksLikeNetworkError.test(message)) {
    return { key: "network", title: ACCOUNT_STATE_TEXT.network, detail: "页面暂时打不开，请检查网络或代理后重试。" };
  }
  if (/(未识别|没有账号|读不到|未渲染|面板|结构)/.test(message)) {
    return { key: "failed", title: "暂未识别到账号资料", detail: "页面已打开但官方内容未显示，可稍后再点一次重新识别。" };
  }
  return { key: "failed", title: "识别失败", detail: message.slice(0, 60) };
}

/** 只取短标签，供已有内联判断的面板复用。 */
export function accountStateText(input: AccountStateInput) {
  return accountStateOf(input).text;
}

/** 只取标签色，供 el-tag 的 type 复用。 */
export function accountStateType(input: AccountStateInput): AccountStateTone {
  return accountStateOf(input).tone;
}

/**
 * 各平台“额度已读到”的字段口径：豆包 officialQuotaRemaining（点数）、
 * Muse tokenRemaining（词元）、Gemini / ChatGPT 的 fiveHours / week 百分比。
 * 任一字段拿到有效数值（含 0），就算读到；0 表示用完，不是未识别。
 */
export type AccountQuotaSignal = {
  officialQuotaRemaining?: number | null;
  remaining?: number | null;
  tokenRemaining?: number | null;
  usedPercent?: number | null;
  imageCredits?: number | null;
  imageRemaining?: number | null;
  fiveHours?: { usedPercent?: number; remainingPercent?: number } | null;
  week?: { usedPercent?: number; remainingPercent?: number } | null;
  freeDaily?: { remaining?: number } | null;
};

function isFiniteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value);
}

/** 额度是否已成功读到。 */
export function hasAccountQuota(quota?: AccountQuotaSignal | null) {
  if (!quota) return false;
  return Boolean(
    isFiniteNumber(quota.officialQuotaRemaining) ||
      isFiniteNumber(quota.remaining) ||
      isFiniteNumber(quota.tokenRemaining) ||
      isFiniteNumber(quota.usedPercent) ||
      isFiniteNumber(quota.imageCredits) ||
      isFiniteNumber(quota.imageRemaining) ||
      isFiniteNumber(quota.fiveHours?.usedPercent) ||
      isFiniteNumber(quota.fiveHours?.remainingPercent) ||
      isFiniteNumber(quota.week?.usedPercent) ||
      isFiniteNumber(quota.week?.remainingPercent) ||
      isFiniteNumber(quota.freeDaily?.remaining),
  );
}

/**
 * 资料是否已识别，用于隐藏“未识别”占位文案。
 *
 * 统一点数余额也是官方账号页读回来的结果：套餐与点数拿到了却读不到昵称时，
 * 说明页面是通的、账号是在线的，不能继续挂“未识别账号”误导用户。
 * 因此把有效余额（含 0）一并算作“已识别到资料”。
 */
export function hasAccountProfile(
  profile: {
    avatar?: string | null;
    nickname?: string | null;
    name?: string | null;
    loginAccount?: string | null;
    email?: string | null;
    phone?: string | null;
    subscriptionLabel?: string | null;
    subscription?: string | null;
    plan?: string | null;
  },
  quota?: AccountQuotaSignal | null,
) {
  return Boolean(
    profile.avatar ||
      profile.nickname ||
      profile.name ||
      profile.loginAccount ||
      profile.email ||
      profile.phone ||
      profile.subscriptionLabel ||
      profile.plan ||
      hasAccountQuota(quota),
  );
}

/**
 * 各平台的会话态字段名不一样（豆包 health / Muse state / ChatGPT status / Gemini health），
 * 折算到同一套 AccountSessionState，避免五个面板各写一份映射表。
 */
export const ACCOUNT_SESSION_BY_HEALTH: Record<string, AccountSessionState> = {
  ok: "ready",
  healthy: "ready",
  ready: "ready",
  active: "ready",
  no_cookie: "waiting",
  need_login: "waiting",
  not_logged_in: "waiting",
  waiting: "waiting",
  expired: "expired",
  reauth: "expired",
  logged_out: "expired",
  banned: "expired",
  blocked: "expired",
  network: "failed",
  offline: "failed",
  error: "failed",
  failed: "failed",
  exhausted: "exhausted",
  challenge: "failed",
  needs_verification: "failed",
  unlinked: "unknown",
  empty: "unknown",
  unknown: "unknown",
};

export function sessionFromHealth(
  health?: string | null,
  fallback: AccountSessionState = "unknown",
): AccountSessionState {
  const key = health?.trim().toLowerCase();
  if (!key) return fallback;
  return ACCOUNT_SESSION_BY_HEALTH[key] ?? fallback;
}

/** tooltip 之外的一句话原因，超长时截断，保持卡片简洁。 */
export function shortenStateDetail(detail: string, maxLength = 46) {
  const text = detail.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}
