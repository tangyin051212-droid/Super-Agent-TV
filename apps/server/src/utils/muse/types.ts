import type { ProviderProgress } from "@super-agent-tv/providers";
import type { LoginPromptSnapshot } from "./loginPrompt";

export type MuseProxyConfig = {
  server: string;
  username?: string;
  password?: string;
};

export type MusePublicProxyConfig = {
  server: string;
  username: string;
  hasPassword: boolean;
};

export type MuseQuotaInfo = {
  tokenRemaining?: number;
  tokenTotal?: number;
  plan: string;
  weeklyReset: string;
  weeklyUsedPct: number | null;
  extraUsedPct: number | null;
  extraLeft: number | null;
  extraExpires: string;
  checkedAt: number;
};

export type MuseAccountStatus = "unknown" | "ok" | "error";

export type MuseAccountRecord = {
  id: string;
  label: string;
  loginAccount?: string;
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  expiryAnchor: number;
  enabled: boolean;
  status: MuseAccountStatus;
  lastError: string;
  lastUsedAt: number;
  lastCheckedAt: number;
  createdAt: number;
  failCount: number;
  totalCalls: number;
  notes: string;
  proxy: MuseProxyConfig | null;
  quota: MuseQuotaInfo | null;
};

export type MuseExpirySource = "real" | "estimated" | "none";

export type MusePublicAccount = {
  id: string;
  label: string;
  loginAccount?: string;
  tokenRemaining?: number;
  tokenTotal?: number;
  enabled: boolean;
  status: MuseAccountStatus;
  lastError: string;
  lastUsedAt: number;
  lastCheckedAt: number;
  createdAt: number;
  failCount: number;
  totalCalls: number;
  notes: string;
  cookieCount: number;
  cookieKeys: string[];
  hasEssential: boolean;
  cookiesPreview: string;
  expiresAt: number | null;
  expiresSource: MuseExpirySource;
  proxy: MusePublicProxyConfig | null;
  quota: MuseQuotaInfo | null;
  busy: boolean;
  activeTasks: number;
  taskLimit: number;
};

export type MuseConfig = {
  chromiumPath: string;
  concurrency: number;
  perAccount: number;
};

export type MusePoolStats = {
  total: number;
  enabled: number;
  ok: number;
  error: number;
  unknown: number;
  expiringSoon: number;
  expired: number;
  busy: number;
};

export type MuseInteractiveLoginState = {
  active: boolean;
  sessionId: string;
  status: "idle" | "waiting" | "capturing" | "success" | "cancelled" | "error";
  mode: "add" | "relogin" | "session";
  targetAccountId: string | null;
  label: string;
  message: string;
  accountId: string | null;
  startedAt: number;
  updatedAt: number;
  loginUrl?: string;
  currentUrl?: string;
  prompt?: LoginPromptSnapshot | null;
};

export type MuseMediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

export type MuseGenerateImageParams = {
  prompt: string;
  aspectRatio?: string;
  images?: MuseMediaInput[];
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
  saveReceipt?: (data: import("@super-agent-tv/providers").ProviderTaskData) => Promise<void>;
};

export type MuseGenerateVideoParams = {
  prompt: string;
  duration?: number;
  aspectRatio?: string;
  resolution?: string;
  extra?: string;
  images?: MuseMediaInput[];
  videos?: MuseMediaInput[];
  audios?: MuseMediaInput[];
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
  saveReceipt?: (data: import("@super-agent-tv/providers").ProviderTaskData) => Promise<void>;
};

export type MuseGeneratedAsset = {
  mediaType: "image" | "video";
  type: "binary";
  data: Uint8Array;
  mimeType: string;
};
