// 网页平台（ChatGPT / Gemini）生图结果的纯文字识别与分类（供模式 A 使用，纯函数无副作用，便于测试）。

export type PlatformTextCategory = "policy" | "quota" | "connection" | "transient" | "text";

/**
 * 内容政策 / 版权 / IP 相似性防护拒绝。
 * 覆盖今晚实测命不中的官方句式：
 *   - 「非常抱歉，该提示可能违反了关于与第三方内容相似性的防护限制。如果你认为此判断有误，请重试或修改提示语。」
 *   - 「非常抱歉，生成的图片可能违反了我们的内容政策。如果你认为此判断有误，请重试或修改提示语。」
 */
const policyRefusalPatterns: RegExp[] = [
  /防护限制|第三方内容相似性|内容相似性的防护|相似性防护/i,
  /如果(?:你|您)认为此判断有误|请重试或修改提示语/i,
  /违反(?:了)?[^。\n]{0,32}(?:内容政策|安全政策|使用政策|防护|政策|规定|准则|规范|条款)/i,
  /(?:无法|不能|没法|未能|不便)(?:直接|为你|为您|帮您|帮你|按照|根据)?(?:生成|创建|绘制|制作)(?:图片|图像|图像内容)?/i,
  /(?:暂时)?无法(?:为您|为你|帮您|帮你)?(?:创建|提供|制作)(?:这张|该|此|所要求的)?(?:图片|图像)/i,
  /抱歉[^。\n]{0,24}(?:无法|不能|没法|未能|不便)[^。\n]{0,16}(?:生成|创建|绘制|提供|满足)/i,
  /违反.{0,8}(?:政策|规定|准则)|违规|侵权|版权保护|著作权|商标权|内容政策|安全准则|审核未通过/i,
  /content\s+policy|usage\s+policies|safety\s+(?:guidelines|system|filters?)|violat(?:e|es|ed|ing)\s+(?:our|the)\s+[^.\n]{0,30}(?:polic|guideline|restriction|safeguard)/i,
  /guardrails?|copyright(?:ed)?|trademark|third-party\s+(?:content|material|rights)|similarity\s+(?:protection|restriction|guardrail)/i,
  /unable\s+to\s+(?:create|generate|make|produce)|cannot\s+(?:create|generate|make|produce)|can'?t\s+(?:create|generate|make|produce)|couldn'?t\s+(?:create|generate|make|produce)|not\s+able\s+to\s+(?:create|generate)/i,
  /if\s+you\s+(?:think|believe)\s+(?:this|that)\s+(?:was|is)\s+(?:a\s+mistake|an\s+error|in\s+error)/i,
];

export function isPolicyRefusalText(text: string | undefined | null): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 4000) return false;
  // 额度耗尽文字单独走额度分类，绝不误判为政策拒绝
  if (matchPlatformQuotaText(t)) return false;
  return policyRefusalPatterns.some(re => re.test(t));
}

const platformQuotaPatterns: RegExp[] = [
  /(?:额度|配额|次数|用量)(?:不足|不够|已不足|已满|已达|已耗尽|已用尽|已用完)/i,
  /(?:已达到|已达|达到|触及|超出)[^。\n]{0,24}(?:上限|限额)|(?:次数|配额)(?:已)?(?:用完|耗尽)|今日[^。\n]{0,18}(?:上限|限额)/i,
  /(?:图片|图像|生图|生成图片|视频|音乐)[^。\n]{0,20}(?:额度已|已达|上限|限额|次数已用完|次数已用完)/i,
  /you(?:'ve|’ve|\s+have)?\s+(?:reached|hit|exceeded)\b[^.\n]{0,60}\b(?:limit|quota|cap)\b/i,
  /(?:image|video|music)?\s*(?:generation\s+)?(?:limit|quota)\s+(?:reached|exceeded|exhausted)|rate\s+limit\s+(?:reached|exceeded)|too\s+many\s+requests/i,
  /(?:请求|操作)过于频繁|请求太频繁|请稍后再试.*(?:上限|限额|次数)/i,
];

export function matchPlatformQuotaText(text: string | undefined | null): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 3000) return false;
  return platformQuotaPatterns.some(re => re.test(t));
}

const connectionErrorPatterns: RegExp[] = [
  /couldn['’]?t\s+connect|could\s+not\s+connect|unable\s+to\s+connect|connection\s+(?:lost|closed|reset|failed|error)/i,
  /err_connection|err_internet|network\s+(?:error|changed|disconnected)/i,
  /无法连接|连接(?:已断开|失败|被关闭|中断|超时)|网络连接(?:异常|失败|中断)|网络(?:异常|断开)|请检查(?:你的|您的)?网络(?:连接)?/i,
];

export function matchConnectionErrorText(text: string | undefined | null): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 3000) return false;
  return connectionErrorPatterns.some(re => re.test(t));
}

const transientErrorPatterns: RegExp[] = [
  /i\s+seem\s+to\s+be\s+encountering\s+an\s+error|something\s+went\s+wrong|an\s+error\s+occurred|please\s+try\s+again/i,
  /抱歉[^。\n]{0,20}(?:出错|出现问题|异常|繁忙|需求激增)|需求激增|系统已达到容量上限|生成(?:图片|图像)?(?:失败|出错|异常)/i,
  /出了(?:点|些)?问题|发生了错误|服务器(?:繁忙|错误)|请稍后再试|你已停止此任务|stopped\s+this\s+task|generation\s+failed/i,
];

export function matchTransientErrorText(text: string | undefined | null): boolean {
  const t = (text ?? "").trim();
  if (!t || t.length > 3000) return false;
  if (isPolicyRefusalText(t) || matchPlatformQuotaText(t)) return false;
  return transientErrorPatterns.some(re => re.test(t));
}

/** 校验字节确实是常见位图格式（避免把占位符/SVG/错误页当图片返回）。 */
export function sniffRasterImage(bytes: Uint8Array): { ok: boolean; mimeType?: string } {
  if (!bytes || bytes.length < 16) return { ok: false };
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return { ok: true, mimeType: "image/png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ok: true, mimeType: "image/jpeg" };
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return { ok: true, mimeType: "image/gif" };
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return { ok: true, mimeType: "image/webp" };
  // AVIF (ftypavif / ftypavis)
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (/^(?:avif|avis|heic|heix|mif1)$/.test(brand)) return { ok: true, mimeType: "image/avif" };
  }
  return { ok: false };
}
