import conf from "@/utils/conf";
import { resolveLiveProxy } from "@/utils/chatgpt/apiClient";

const chinesePattern = /[㐀-鿿]/;
const cache = new Map<string, string>();
let preferredProxy: string | null | undefined;

export function isPromptEnglishTranslationEnabled(): boolean {
  const settings = conf.get("settings", {}) as Record<string, unknown>;
  const general = settings.general && typeof settings.general === "object" ? (settings.general as Record<string, unknown>) : {};
  if (typeof general.translatePromptToEnglish === "boolean") return general.translatePromptToEnglish;
  if (typeof settings.translatePromptToEnglish === "boolean") return settings.translatePromptToEnglish;
  return true;
}

type ProtectedToken = { token: string; value: string };

function protectTokens(text: string): { text: string; tokens: ProtectedToken[] } {
  const tokens: ProtectedToken[] = [];
  const patterns = [
    /\{\{\s*ref\s+\d+\s*\}\}/gi,
    /\[(?:Image|Video|Audio)\s+\d+\]/gi,
    /\bhttps?:\/\/[^\s"'<>]+/gi,
    /\b\d{1,2}:\d{1,2}\b/g,
    /\b(?:Seedream|Seedance|Dreamina|Muse|SeedMusic)\s+[A-Za-z0-9.]+\s*(?:Pro|Flash|Fast|Mini)?/gi,
    /[A-Za-z]+_WM_[A-Za-z]+/g,
  ];
  let result = text;
  for (const pattern of patterns) {
    result = result.replace(pattern, match => {
      const index = tokens.length;
      const token = `zxqref${index}qxz`;
      tokens.push({ token, value: match });
      return token;
    });
  }
  return { text: result, tokens };
}

function restoreTokens(text: string, tokens: ProtectedToken[]): string {
  let result = text;
  for (const { token, value } of tokens) {
    const regex = new RegExp(token.replace(/[a-z]/g, ch => `${ch}[ _-]?`), "gi");
    result = result.replace(regex, value);
  }
  return result;
}

function chunkText(text: string, maxLen = 1400): string[] {
  if (text.length <= maxLen) return [text];
  const paragraphs = text.split(/(\n{2,}|\n)/);
  const chunks: string[] = [];
  let current = "";
  const flush = () => { if (current.trim()) chunks.push(current); current = ""; };
  for (const part of paragraphs) {
    if (!part) continue;
    if ((current + part).length > maxLen && current) flush();
    if (part.length > maxLen) {
      const sentences = part.split(/([。！？；!?;]\s*)/);
      for (const sentence of sentences) {
        if (!sentence) continue;
        if ((current + sentence).length > maxLen && current) flush();
        if (sentence.length > maxLen) {
          for (let i = 0; i < sentence.length; i += maxLen) chunks.push(sentence.slice(i, i + maxLen));
        } else {
          current += sentence;
        }
      }
    } else {
      current += part;
    }
  }
  flush();
  return chunks.length ? chunks : [text];
}

async function translateViaGoogle(text: string, proxy: string | undefined, signal: AbortSignal): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(text)}`;
  const timeoutSignal = AbortSignal.timeout(8000);
  const combined = signal.aborted ? signal : AbortSignal.any([signal, timeoutSignal]);
  const response = await fetch(url, {
    ...(proxy ? { proxy } : {}),
    signal: combined,
    headers: { "User-Agent": "Mozilla/5.0" },
  } as RequestInit);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = (await response.json()) as unknown;
  if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error("Invalid translation response");
  return (data[0] as unknown[])
    .map(item => (Array.isArray(item) && typeof item[0] === "string" ? item[0] : ""))
    .join("");
}

async function translateChunk(text: string, signal: AbortSignal): Promise<string> {
  // 已实测：代理可达时优先直接走代理（直连在中国网络环境下几乎必然 ECONNRESET，避免 Promise.any 并行干扰导致竞态握手异常）。
  if (preferredProxy !== undefined) {
    try {
      return await translateViaGoogle(text, preferredProxy ?? undefined, signal);
    } catch {
      preferredProxy = undefined;
    }
  }
  let liveProxy = "";
  try { liveProxy = await resolveLiveProxy(); } catch { liveProxy = ""; }

  if (liveProxy) {
    try {
      const out = await translateViaGoogle(text, liveProxy, signal);
      if (out.trim()) {
        preferredProxy = liveProxy;
        return out;
      }
    } catch {
      // 代理翻译失败再尝试直连兜底
    }
  }
  try {
    const out = await translateViaGoogle(text, undefined, signal);
    if (out.trim()) {
      preferredProxy = null;
      return out;
    }
  } catch {
    // 最后尝试其它候选代理（如 Dola 账号代理 65532）
  }
  for (const fallbackProxy of ["http://127.0.0.1:65532", "http://127.0.0.1:7890"]) {
    if (fallbackProxy === liveProxy) continue;
    try {
      const timeout = AbortSignal.timeout(6000);
      const out = await translateViaGoogle(text, fallbackProxy, signal.aborted ? signal : timeout);
      if (out.trim()) {
        preferredProxy = fallbackProxy;
        return out;
      }
    } catch {}
  }
  return text;
}

function fallbackRuleTranslate(text: string): string {
  return text
    .replace(/，/g, ", ")
    .replace(/。/g, ". ")
    .replace(/：/g, ": ")
    .replace(/；/g, "; ")
    .replace(/（/g, " (")
    .replace(/）/g, ") ")
    .replace(/[“”]/g, '"');
}

/**
 * 将发送给内置网页平台（Gemini / ChatGPT / Muse / 豆包 / Dola）的中文提示词转换为英文。
 * 不含中文或关闭开关时原样返回；翻译超时/失败时优雅回退，绝不中断生成。
 */
export async function ensureEnglishPrompt(prompt: string, signal?: AbortSignal): Promise<string> {
  const trimmed = prompt.trim();
  if (!trimmed || !chinesePattern.test(trimmed) || !isPromptEnglishTranslationEnabled()) return prompt;
  const cached = cache.get(trimmed);
  if (cached !== undefined) return cached;

  const { text: protectedText, tokens } = protectTokens(prompt);
  const chunks = chunkText(protectedText);
  // 注意：分块后每块只能用自己命中的局部 token 还原；若用全量 tokens 映射，跨块下标会错位。
  try {
    const parts = await Promise.all(
      chunks.map(async chunk => {
        const usedIndices: number[] = [];
        for (let i = 0; i < tokens.length; i++) {
          if (chunk.includes(tokens[i]!.token)) usedIndices.push(i);
        }
        const cacheKey = JSON.stringify([chunk, usedIndices.map(i => tokens[i]!.value)]);
        const c = cache.get(cacheKey);
        if (c !== undefined) return c;
        try {
          let translated = await translateChunk(chunk, signal ?? new AbortController().signal);
          for (const idx of usedIndices) {
            const { token, value } = tokens[idx]!;
            const regex = new RegExp(token.replace(/[a-z]/g, ch => `${ch}[ _-]?`), "gi");
            translated = translated.replace(regex, value);
          }
          translated = translated.replace(/zxqref\s*\d+\s*qxz/gi, "");
          const out = /[a-zA-Z]/.test(translated) ? translated : fallbackRuleTranslate(restoreTokens(chunk, tokens));
          cache.set(cacheKey, out);
          if (cache.size > 500) cache.delete(cache.keys().next().value!);
          return out;
        } catch {
          return fallbackRuleTranslate(restoreTokens(chunk, tokens));
        }
      }),
    );
    // join with newline only where original had chunk boundaries; simple space-join for non-newline chunks
    let out = "";
    for (let i = 0; i < parts.length; i++) {
      out += parts[i]!;
      if (i < parts.length - 1 && !chunks[i]!.endsWith("\n") && !chunks[i + 1]!.startsWith("\n")) out += " ";
    }
    const finalResult = out;
    console.log(`[PromptEN] 中文->英文已就绪 (${trimmed.length}->${finalResult.length} chars): ${finalResult.slice(0, 140).replace(/\s+/g, " ")}`);
    cache.set(trimmed, finalResult);
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return finalResult;
  } catch {
    return fallbackRuleTranslate(prompt);
  }
}
