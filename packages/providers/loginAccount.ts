// 仅用于登录账号列表的展示；不读取浏览器、Cookie 或表单快照中的值。
const maskedEmailPattern = /^[\p{L}\p{N}._+-]{0,32}[*•…·＊×#＃]{1,24}[\p{L}\p{N}._+-]{0,12}@[\p{L}\p{N}*•…·＊×#＃-]+(?:\.[\p{L}\p{N}*•…·＊×#＃-]+)+$/u;
const emailPattern = /^([\p{L}\p{N}._+-]{1,64})@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/u;
const maskedPhonePattern = /^\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4}$/;

function maskedMainlandMobile(local: string) {
  return `+86 ${local.slice(0, 3)}******${local.slice(-2)}`;
}

function maskPhoneNumber(value: string) {
  const compact = value.replace(/[\s().-]/g, "");
  if (!compact) return "";
  // 真页手机号（含已打码的 +86 1xx******xx）统一保留区号与前三位、末两位。
  const mainlandFull = /^(?:\+?86)?(1[3-9]\d{9})$/.exec(compact);
  if (mainlandFull) return maskedMainlandMobile(mainlandFull[1]!);
  const prefixedMasked = /^(?:\+86|86)(\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4})$/.exec(compact);
  if (prefixedMasked) return `+86 ${prefixedMasked[1]!}`;
  const localMasked = /^(1[3-9]\d[*•…·＊×xX#＃]{1,16}\d{1,4})$/.exec(compact);
  if (localMasked) return `+86 ${localMasked[1]!}`;
  if (maskedPhonePattern.test(compact)) return compact;
  if (value.includes(".") || !/^\+?\d{8,15}$/.test(compact)) return "";
  const hasPlus = compact.startsWith("+");
  const digits = hasPlus ? compact.slice(1) : compact;
  return `${hasPlus ? "+" : ""}${digits.slice(0, 3)}…${digits.slice(-4)}`;
}

export function maskedLogin(value: string) {
  const text = value.trim();
  // 平台和旧记录可能已打码（含全角星号、x 等占位）；保留可辨认部分，不再重复截断。
  if (maskedEmailPattern.test(text)) return text;
  const email = text.match(emailPattern);
  if (email) {
    const name = Array.from(email[1]);
    const prefix = name.slice(0, Math.min(3, Math.ceil(name.length / 3))).join("");
    return `${prefix}…${name.length > 4 ? name.at(-1) : ""}@${email[2]}`;
  }
  return maskPhoneNumber(text);
}
