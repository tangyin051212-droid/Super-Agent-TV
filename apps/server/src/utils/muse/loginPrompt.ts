import type { MuseCdpClient } from "./cdpClient";

export type LoginPromptInput = {
  id: string;
  kind: "text" | "email" | "tel" | "password" | "otp" | "checkbox";
  label: string;
  placeholder: string;
  value: string;
  checked?: boolean;
  required?: boolean;
  maxLength?: number;
};

export type LoginPromptAction = {
  id: string;
  label: string;
  disabled: boolean;
  primary: boolean;
};

export type LoginPromptSnapshot = {
  ready: boolean;
  pageUrl: string;
  heading: string;
  description: string;
  errorMessage: string;
  inputs: LoginPromptInput[];
  actions: LoginPromptAction[];
  qrCodeDataUrl?: string;
  hasCaptcha?: boolean;
  updatedAt: number;
};

export type LoginPromptStepPayload = {
  values?: Record<string, string>;
  checks?: Record<string, boolean>;
  clickActionId?: string;
  clickLabel?: string;
  pressEnter?: boolean;
};

export function pickActiveLoginPage<T extends { url: string; wsUrl: string }>(
  pages: T[],
  primaryDomainKeyword: string,
): T | null {
  if (!pages.length) return null;
  const authRegex = /auth\.meta\.com|facebook\.com|instagram\.com|accounts\.google\.com|passport\.doubao\.com|passport\.feishu\.cn|login\.|oauth|signin|sign-in/i;
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i]!;
    if (authRegex.test(page.url)) return page;
  }
  const kw = primaryDomainKeyword.toLowerCase();
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i]!;
    if (page.url.toLowerCase().includes(kw)) return page;
  }
  return pages.find(page => page.url && page.url !== "about:blank") ?? pages[0] ?? null;
}

export async function inspectLoginPrompt(
  page: MuseCdpClient,
  mode: "muse" | "doubao",
): Promise<LoginPromptSnapshot> {
  const modeLiteral = JSON.stringify(mode);
  const raw = await page
    .js<Omit<LoginPromptSnapshot, "updatedAt">>(
      `(() => {
        const mode = ${modeLiteral};
        const vis = el => {
          try {
            if (!el || !el.getBoundingClientRect) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity || "1") > 0.05;
          } catch {
            return false;
          }
        };

        const url = location.href || "";
        const hasCaptcha = Boolean(
          [...document.querySelectorAll('#captcha_container,.captcha_verify_container,.secsdk-captcha,iframe[src*="captcha"],iframe[src*="verify"],iframe[src*="turnstile"],iframe[src*="recaptcha"],iframe[src*="hcaptcha"]')].find(vis),
        );

        // 清理旧标记
        for (const old of document.querySelectorAll("[data-tf-login-id],[data-tf-otp-idx]")) {
          old.removeAttribute("data-tf-login-id");
          old.removeAttribute("data-tf-otp-idx");
        }

        const findContainer = () => {
          if (mode === "doubao") {
            const dialogs = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"],[class*="modal"],[class*="login"],[class*="passport"],[class*="auth"]')]
              .filter(el => {
                if (!vis(el)) return false;
                const r = el.getBoundingClientRect();
                if (r.width < 220 || r.height < 160 || r.width > window.innerWidth * 0.92) return false;
                const txt = el.innerText || "";
                return /登录以解锁|使用豆包|手机号登录|验证码|扫码登录|飞书一键|抖音一键|Sign in|Log in|Continue with/i.test(txt);
              })
              .sort((a, b) => (a.getBoundingClientRect().width * a.getBoundingClientRect().height) - (b.getBoundingClientRect().width * b.getBoundingClientRect().height));
            return dialogs[0] || null;
          }

          // Muse: 优先定位包含可见表单或输入框的登录区块/对话框
          const modal = [...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].find(el => vis(el) && el.querySelectorAll("input,button").length > 0);
          if (modal) return modal;
          const forms = [...document.querySelectorAll("form")].filter(f => vis(f) && [...f.querySelectorAll("input")].some(vis));
          if (forms[0]) {
            let box = forms[0];
            let cur = forms[0].parentElement;
            for (let depth = 0; depth < 3 && cur && cur !== document.body; depth++) {
              const r = cur.getBoundingClientRect();
              if (r.height > 120 && r.height < window.innerHeight * 0.85 && cur.querySelectorAll("h1,h2,h3").length > 0) {
                box = cur;
                break;
              }
              cur = cur.parentElement;
            }
            return box;
          }
          const main = document.querySelector("main");
          if (main && vis(main)) return main;
          return document.body;
        };

        const root = findContainer();
        if (!root) {
          return {
            ready: false,
            pageUrl: url,
            heading: "",
            description: "",
            errorMessage: "",
            inputs: [],
            actions: [],
            hasCaptcha,
          };
        }

        const headingEl = [...root.querySelectorAll("h1,h2,h3,[role='heading']")].find(el => vis(el) && (el.innerText || "").trim().length > 0);
        let heading = headingEl ? (headingEl.innerText || "").trim().slice(0, 100) : "";
        if (!heading && mode === "doubao") {
          const lines = (root.innerText || "").split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);
          heading = lines[0]?.slice(0, 80) || "登录豆包 / Dola";
        }

        const errorEls = [...root.querySelectorAll('[role="alert"],[aria-live="assertive"],[class*="error"],[class*="Error"],[class*="invalid"]')].filter(el => {
          if (!vis(el)) return false;
          const t = (el.innerText || "").trim();
          return t.length >= 2 && t.length <= 200;
        });
        const errorMessage = errorEls.map(el => (el.innerText || "").trim()).filter((v, idx, arr) => arr.indexOf(v) === idx).slice(0, 2).join("；");

        const descLines = [];
        for (const el of root.querySelectorAll("p,span,div")) {
          if (!vis(el) || el.children.length > 2) continue;
          if (el.closest("button,a,label")) continue;
          const t = (el.innerText || "").trim();
          if (!t || t === heading || t === errorMessage) continue;
          if (t.length < 4 || t.length > 180) continue;
          if (/^(必填|Required|详细了解|Learn more|©|隐私政策|条款|Cookie)/i.test(t)) continue;
          if (!descLines.includes(t)) descLines.push(t);
          if (descLines.length >= 3) break;
        }
        const description = descLines.join(" ");

        // 提取可见输入框（自动识别 OTP 多格验证码 + 隐藏原生 checkbox）
        const visibleInputs = [...root.querySelectorAll("input")].filter(inp => {
          const t = (inp.type || "text").toLowerCase();
          if (t === "hidden" || t === "submit" || t === "button" || t === "file") return false;
          if (t === "checkbox") {
            return vis(inp) || vis(inp.closest("label")) || vis(inp.parentElement);
          }
          return vis(inp);
        });

        const otpCandidates = visibleInputs.filter(inp => {
          const t = (inp.type || "text").toLowerCase();
          if (!["text", "tel", "number", "password"].includes(t)) return false;
          const r = inp.getBoundingClientRect();
          const ml = inp.maxLength;
          return ml === 1 || (r.width <= 68 && visibleInputs.length >= 4);
        });
        const useOtpGroup = otpCandidates.length >= 4 && otpCandidates.length <= 8;
        const otpSet = new Set(useOtpGroup ? otpCandidates : []);

        const inputs = [];
        if (useOtpGroup) {
          otpCandidates.forEach((inp, idx) => {
            inp.setAttribute("data-tf-otp-idx", String(idx));
          });
          inputs.push({
            id: "otp_group",
            kind: "otp",
            label: "验证码",
            placeholder: "请输入 " + otpCandidates.length + " 位验证码",
            value: otpCandidates.map(inp => inp.value || "").join(""),
            required: true,
            maxLength: otpCandidates.length,
          });
        }

        let inputSeq = 0;
        const seenCheckboxLabels = new Set();
        for (const inp of visibleInputs) {
          if (otpSet.has(inp)) continue;
          const id = "inp_" + (inputSeq++);
          inp.setAttribute("data-tf-login-id", id);
          const rawType = (inp.type || "text").toLowerCase();
          let label = "";
          if (inp.id) {
            const labelEl = root.querySelector('label[for="' + CSS.escape(inp.id) + '"]');
            if (labelEl) label = (labelEl.innerText || "").trim();
          }
          if (!label) {
            const parentLabel = inp.closest("label");
            if (parentLabel) label = (parentLabel.innerText || "").trim();
          }
          if (!label) {
            label = (inp.getAttribute("aria-label") || inp.placeholder || inp.name || "").trim();
          }
          const cleanedLabel = label.replace(/\\s*(必填|Required)\\s*$/i, "").trim().slice(0, 80);

          if (rawType === "checkbox") {
            const cbLabel = cleanedLabel || "我已阅读并同意相关协议";
            seenCheckboxLabels.add(cbLabel);
            inputs.push({
              id,
              kind: "checkbox",
              label: cbLabel,
              placeholder: "",
              value: "",
              checked: Boolean(inp.checked),
            });
            continue;
          }

          let kind = "text";
          const hint = [cleanedLabel, inp.placeholder, inp.autocomplete, inp.name].join(" ");
          if (rawType === "password" || /password|密码|密碼/i.test(hint)) kind = "password";
          else if (/one.time.code|otp|verification.code|passcode|验证码|驗證碼|校验码|短信码|^code\b/i.test(hint)) kind = "otp";
          else if (rawType === "email" || /e-?mail|邮箱|郵箱|邮件地址/i.test(hint)) kind = "email";
          else if (rawType === "tel" || /phone|mobile|\btel\b|手机|手機|电话|電話/i.test(hint)) kind = "tel";

          inputs.push({
            id,
            kind,
            label: cleanedLabel || (kind === "password" ? "密码" : kind === "otp" ? "验证码" : "账号"),
            placeholder: (inp.placeholder || cleanedLabel || "").trim().slice(0, 100),
            value: kind === "password" ? "" : String(inp.value || ""),
            required: Boolean(inp.required),
            ...(inp.maxLength > 0 && inp.maxLength < 128 ? { maxLength: inp.maxLength } : {}),
          });
        }

        // 兜底识别自定义 role="checkbox"（如 Semi/Arco 协议勾选框）
        for (const cb of root.querySelectorAll('[role="checkbox"]')) {
          if (!vis(cb) || cb.querySelector('input[type="checkbox"]')) continue;
          const cbLabel = (cb.getAttribute("aria-label") || cb.innerText || cb.parentElement?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 80);
          if (!cbLabel || seenCheckboxLabels.has(cbLabel)) continue;
          seenCheckboxLabels.add(cbLabel);
          const id = "inp_" + (inputSeq++);
          cb.setAttribute("data-tf-login-id", id);
          inputs.push({
            id,
            kind: "checkbox",
            label: cbLabel,
            placeholder: "",
            value: "",
            checked: cb.getAttribute("aria-checked") === "true",
          });
        }

        // 提取可点击动作按钮（过滤无关导航与页脚）
        const ignoreBtnRegex = /^(下载应用|下载电脑版|详细了解|Learn more|隐私政策|条款|Cookie|关闭|Close|×|✕|收起侧栏|新对话|新工作任务|关于豆包|更多)$/i;
        const primaryBtnRegex = /^(继续|登录|立即登录|下一步|确认|提交|验证|完成|Continue|Next|Sign in|Log in|Verify|Submit|Confirm)$/i;
        const actionCandidates = [...root.querySelectorAll('button,[role="button"],a[role="button"],input[type="submit"]')].filter(el => {
          if (!vis(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 28 || r.height < 20) return false;
          const txt = (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
          if (!txt || txt.length > 48 || ignoreBtnRegex.test(txt)) return false;
          return true;
        });

        // 豆包登录弹窗里的选项卡/切换方式（如「手机号登录」「打开 豆包/飞书 App 扫码登录」）有时是 div/span
        if (mode === "doubao") {
          const extra = [...root.querySelectorAll("div,span,a")].filter(el => {
            if (!vis(el) || el.children.length > 2) return false;
            if (el.closest("button,[role='button']")) return false;
            const txt = (el.innerText || "").replace(/\\s+/g, " ").trim();
            return /^(手机号登录|验证码登录|密码登录|扫码登录|获取验证码|发送验证码|重新发送|打开.*扫码登录|切换.*登录|邮箱登录|Email|Continue with Email)$/i.test(txt);
          });
          for (const el of extra) {
            if (!actionCandidates.includes(el)) actionCandidates.push(el);
          }
        }

        const seenLabels = new Set();
        const actions = [];
        let actSeq = 0;
        for (const el of actionCandidates) {
          const label = (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
          if (!label || seenLabels.has(label)) continue;
          seenLabels.add(label);
          const id = "act_" + (actSeq++);
          el.setAttribute("data-tf-login-id", id);
          const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
          const isSubmit = (el.getAttribute("type") || "").toLowerCase() === "submit";
          actions.push({
            id,
            label,
            disabled,
            primary: isSubmit || primaryBtnRegex.test(label),
          });
          if (actions.length >= 10) break;
        }
        actions.sort((a, b) => Number(b.primary) - Number(a.primary));

        // 若存在二维码（仅提取独立二维码，绝不截整页）
        let qrCodeDataUrl = "";
        for (const canvas of root.querySelectorAll("canvas")) {
          if (!vis(canvas)) continue;
          const r = canvas.getBoundingClientRect();
          if (r.width >= 100 && r.width <= 360 && Math.abs(r.width - r.height) <= 28) {
            try {
              const dataUrl = canvas.toDataURL("image/png");
              if (dataUrl && dataUrl.startsWith("data:image/png;base64,") && dataUrl.length > 200) {
                qrCodeDataUrl = dataUrl;
                break;
              }
            } catch {}
          }
        }
        if (!qrCodeDataUrl) {
          for (const img of root.querySelectorAll("img")) {
            if (!vis(img)) continue;
            const r = img.getBoundingClientRect();
            const src = img.src || "";
            const alt = img.alt || "";
            if (
              r.width >= 100
              && r.width <= 360
              && Math.abs(r.width - r.height) <= 28
              && (src.startsWith("data:image/") || /qr|qrcode|scan|code/i.test(src + " " + alt))
            ) {
              qrCodeDataUrl = src;
              break;
            }
          }
        }

        const ready = inputs.length > 0 || actions.length > 0 || Boolean(qrCodeDataUrl);
        return {
          ready,
          pageUrl: url,
          heading,
          description,
          errorMessage,
          inputs,
          actions,
          ...(qrCodeDataUrl ? { qrCodeDataUrl } : {}),
          hasCaptcha,
        };
      })()`,
      { timeoutMs: 5000 },
    )
    .catch(() => ({
      ready: false,
      pageUrl: "",
      heading: "",
      description: "",
      errorMessage: "",
      inputs: [],
      actions: [],
      hasCaptcha: false,
    }));

  return {
    ...raw,
    updatedAt: Date.now(),
  };
}

async function typeIntoElement(page: MuseCdpClient, selector: string, text: string): Promise<boolean> {
  const focusInfo = await page
    .js<{ ok: boolean; x: number; y: number }>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, x: 0, y: 0 };
        el.scrollIntoView({ block: "center", inline: "center" });
        el.focus();
        const r = el.getBoundingClientRect();
        return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`,
      { timeoutMs: 3000 },
    )
    .catch(() => ({ ok: false, x: 0, y: 0 }));

  if (!focusInfo.ok) return false;

  if (focusInfo.x > 0 && focusInfo.y > 0) {
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: focusInfo.x, y: focusInfo.y, button: "left", clickCount: 1 }).catch(() => {});
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: focusInfo.x, y: focusInfo.y, button: "left", clickCount: 1 }).catch(() => {});
  }

  // 全选清空旧文本
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => {});
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 2 }).catch(() => {});
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }).catch(() => {});
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }).catch(() => {});

  if (text) {
    await page.send("Input.insertText", { text }).catch(() => {});
  }

  // 校验并兜底 React 原生 setter
  await page
    .js<void>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return;
        const target = ${JSON.stringify(text)};
        if (el.value !== target) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          if (setter) setter.call(el, target);
          else el.value = target;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      })()`,
      { timeoutMs: 3000 },
    )
    .catch(() => {});

  return true;
}

export async function applyLoginPromptStep(
  page: MuseCdpClient,
  mode: "muse" | "doubao",
  step: LoginPromptStepPayload,
): Promise<{ ok: boolean; filled: number; clicked: string }> {
  // 先刷新一次 DOM 标记确保 data-tf-login-id 存在
  await inspectLoginPrompt(page, mode);

  let filled = 0;
  if (step.checks && typeof step.checks === "object") {
    for (const [id, desired] of Object.entries(step.checks)) {
      await page
        .js<void>(
          `(() => {
            const el = document.querySelector('[data-tf-login-id="' + ${JSON.stringify(id)} + '"]');
            if (!el) return;
            const want = ${JSON.stringify(Boolean(desired))};
            if (el.tagName === "INPUT" && el.type === "checkbox") {
              if (Boolean(el.checked) !== want) {
                const r = el.getBoundingClientRect();
                const clickTarget = r.width > 0 && r.height > 0 ? el : (el.closest("label") || el);
                clickTarget.click();
              }
              return;
            }
            if (el.getAttribute("role") === "checkbox") {
              const cur = el.getAttribute("aria-checked") === "true";
              if (cur !== want && typeof el.click === "function") el.click();
            }
          })()`,
          { timeoutMs: 3000 },
        )
        .catch(() => {});
    }
  }

  if (step.values && typeof step.values === "object") {
    for (const [id, rawVal] of Object.entries(step.values)) {
      const val = String(rawVal ?? "");
      if (id === "otp_group") {
        const chars = val.trim().split("");
        for (let i = 0; i < chars.length; i++) {
          const typed = await typeIntoElement(page, `[data-tf-otp-idx="${i}"]`, chars[i]!);
          if (typed) filled++;
        }
      } else {
        const typed = await typeIntoElement(page, `[data-tf-login-id="${id}"]`, val);
        if (typed) filled++;
      }
    }
  }

  // 等待前端受控表单状态更新并解锁提交按钮
  const readTargetInfo = async () =>
    page
      .js<{ found: boolean; label: string; x: number; y: number; disabled: boolean }>(
        `(() => {
          const byId = ${JSON.stringify(step.clickActionId ?? "")};
          const byLabel = ${JSON.stringify(step.clickLabel ?? "")};
          let el = byId ? document.querySelector('[data-tf-login-id="' + byId + '"]') : null;
          if (!el && byLabel) {
            const all = [...document.querySelectorAll('button,[role="button"],a,div,span')];
            el = all.find(node => {
              const r = node.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return false;
              const txt = (node.innerText || node.value || node.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
              return txt === byLabel;
            }) || null;
          }
          if (!el) return { found: false, label: "", x: 0, y: 0, disabled: false };
          el.scrollIntoView({ block: "center", inline: "center" });
          const r = el.getBoundingClientRect();
          const label = (el.innerText || el.value || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
          const disabled = Boolean(el.disabled || el.getAttribute("aria-disabled") === "true");
          return { found: true, label, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), disabled };
        })()`,
        { timeoutMs: 3000 },
      )
      .catch(() => ({ found: false, label: "", x: 0, y: 0, disabled: false }));

  let clicked = "";
  if (step.clickActionId || step.clickLabel) {
    let targetInfo = await readTargetInfo();
    if (filled > 0 && targetInfo.found && targetInfo.disabled) {
      for (let waitIdx = 0; waitIdx < 10; waitIdx++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        targetInfo = await readTargetInfo();
        if (!targetInfo.disabled) break;
      }
    }

    if (targetInfo.found && !targetInfo.disabled) {
      if (targetInfo.x > 0 && targetInfo.y > 0) {
        await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetInfo.x, y: targetInfo.y, button: "left", clickCount: 1 }).catch(() => {});
        await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetInfo.x, y: targetInfo.y, button: "left", clickCount: 1 }).catch(() => {});
      } else {
        await page
          .js<void>(
            `(() => {
              const byId = ${JSON.stringify(step.clickActionId ?? "")};
              const el = byId ? document.querySelector('[data-tf-login-id="' + byId + '"]') : null;
              if (el && typeof el.click === "function") el.click();
            })()`,
            { timeoutMs: 2000 },
          )
          .catch(() => {});
      }
      clicked = targetInfo.label;
    }
  } else if (step.pressEnter) {
    if (filled > 0) await new Promise(resolve => setTimeout(resolve, 250));
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }).catch(() => {});
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }).catch(() => {});
    clicked = "Enter";
  }

  return { ok: filled > 0 || Boolean(clicked), filled, clicked };
}
