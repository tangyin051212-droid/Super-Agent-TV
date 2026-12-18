import { maskedLogin } from "@super-agent-tv/providers/loginAccount";
export { maskedLogin };

// 只保留用户在邮箱/手机输入框亲自输入的截断显示值。多步登录时按本轮编号关联，成功后消费一次。
export function useLoginDisplay() {
  let pending: { session: string; display: string } | undefined;
  return {
    change(session: string | undefined, value: string) {
      pending = session ? { session, display: maskedLogin(value) } : undefined;
    },
    take(session: string) {
      if (pending?.session !== session) return "";
      const display = pending.display;
      pending = undefined;
      return display;
    },
  };
}
