// 仅用于登录账号列表的展示；不读取浏览器、Cookie 或表单快照中的值。
const maskedEmailPattern = /^[\p{L}\p{N}._+-]{0,32}[*•…·＊×#＃]{1,16}[\p{L}\p{N}._+-]{0,12}@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;
const emailPattern = /^([\p{L}\p{N}._+-]{1,64})@([\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)$/u;
const maskedPhonePattern = /^\+?\d{1,6}[*•…·＊×xX#＃]{1,16}\d{1,4}$/;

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
  const phone = text.replace(/[\s()-]/g, "");
  if (maskedPhonePattern.test(phone)) return phone;
  // 仅放宽打码手机号里的点分隔（如 138.****.5678），避免把未打码日期等误判成手机号。
  const dottedPhone = text.replace(/[\s().-]/g, "");
  if (maskedPhonePattern.test(dottedPhone)) return dottedPhone;
  if (!/^\+?\d{8,15}$/.test(phone)) return "";
  return `${phone.slice(0, 3)}…${phone.slice(-4)}`;
}
