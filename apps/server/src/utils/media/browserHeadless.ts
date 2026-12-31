type CdpSender = (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;

/**
 * 无头 Chrome 下将 `HeadlessChrome/x.y.z` 统一改写为同版本 `Chrome/x.y.z`，
 * 同时保持与有头 Chrome 完全一致的 Client Hints（Sec-CH-UA / fullVersionList / platformVersion / bitness）。
 * 注意：不能硬编码错误的 GREASE 品牌（如把 Not/A)Brand 写成 Not_A Brand）或遗漏 bitness/wow64，
 * 否则 Google 等站点会因 sec-ch-ua 与真实浏览器指纹不符而触发风控甚至注销会话。
 * 不修改 navigator.webdriver 属性描述符（启动参数已含 --disable-blink-features=AutomationControlled）。
 */
export function buildHeadlessUserAgentOverride(version: { product?: string; userAgent?: string } | undefined) {
  const rawUa = String(version?.userAgent || "");
  if (!/HeadlessChrome/i.test(rawUa)) return undefined;
  const fullVersion = String(version?.product || "").split("/")[1]
    || rawUa.match(/Chrome\/([\d.]+)/)?.[1]
    || "159.0.0.0";
  const major = fullVersion.split(".")[0] || "159";
  const isMac = rawUa.includes("Macintosh");
  const isLinux = !isMac && rawUa.includes("Linux");
  const platform = isMac ? "macOS" : isLinux ? "Linux" : "Windows";
  return {
    userAgent: rawUa.replace(/HeadlessChrome/gi, "Chrome"),
    userAgentMetadata: {
      brands: [
        { brand: "Google Chrome", version: major },
        { brand: "Not/A)Brand", version: "8" },
        { brand: "Chromium", version: major },
      ],
      fullVersionList: [
        { brand: "Google Chrome", version: fullVersion },
        { brand: "Not/A)Brand", version: "8.0.0.0" },
        { brand: "Chromium", version: fullVersion },
      ],
      fullVersion,
      uaFullVersion: fullVersion,
      platform,
      platformVersion: isMac ? "14.0.0" : isLinux ? "" : "19.0.0",
      architecture: "x86",
      bitness: "64",
      wow64: false,
      model: "",
      mobile: false,
    },
  };
}

export async function applyConsistentHeadlessUserAgent(send: CdpSender): Promise<void> {
  try {
    const version = await send("Browser.getVersion", {}, 5000) as { product?: string; userAgent?: string } | undefined;
    const override = buildHeadlessUserAgentOverride(version);
    if (!override) return;
    await send("Network.setUserAgentOverride", override as unknown as Record<string, unknown>, 5000);
  } catch {
    // 非无头 UA 或浏览器不支持 Client Hints 元数据时静默忽略
  }
}
