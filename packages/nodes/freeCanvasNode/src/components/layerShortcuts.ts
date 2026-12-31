const isMac = /Mac|iPhone|iPad|iPod/.test(typeof navigator !== "undefined" ? navigator.platform || navigator.userAgent : "");
const modifiers = ["Ctrl", "Alt", "Shift", "Meta"];

export type FreeCanvasShortcutAction = "group" | "ungroup" | "mergeDown" | "mergeSelected" | "mergeVisible";
export type FreeCanvasShortcuts = Record<FreeCanvasShortcutAction, string>;

export const defaultLayerShortcuts: FreeCanvasShortcuts = {
  group: isMac ? "Meta+KeyG" : "Ctrl+KeyG",
  ungroup: isMac ? "Shift+Meta+KeyG" : "Ctrl+Shift+KeyG",
  mergeDown: isMac ? "Meta+KeyE" : "Ctrl+KeyE",
  mergeSelected: isMac ? "Alt+Meta+KeyE" : "Ctrl+Alt+KeyE",
  mergeVisible: isMac ? "Shift+Meta+KeyE" : "Ctrl+Shift+KeyE",
};

export const layerShortcutActions: FreeCanvasShortcutAction[] = ["group", "ungroup", "mergeDown", "mergeSelected", "mergeVisible"];

function normalizeBinding(value: string): string | undefined {
  const parts = value.split("+").map(part => part.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  if (new Set(parts).size !== parts.length) return undefined;
  const keys = parts.filter(part => !modifiers.includes(part));
  if (keys.length !== 1) return undefined;
  return [...modifiers.filter(modifier => parts.includes(modifier)), ...keys].join("+");
}

export function normalizeLayerShortcuts(raw: unknown): FreeCanvasShortcuts {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const result: FreeCanvasShortcuts = { ...defaultLayerShortcuts };
  const accepted: string[] = [];
  const explicit = new Map<FreeCanvasShortcutAction, string>();
  for (const action of layerShortcutActions) {
    const rawValue = source[action];
    if (typeof rawValue !== "string") continue;
    if (!rawValue.trim()) { explicit.set(action, ""); continue; }
    const normalized = rawValue.split("/").map(normalizeBinding);
    if (normalized.some(item => item === undefined)) continue;
    const bindings = [...new Set(normalized as string[])];
    if (bindings.some(item => accepted.includes(item))) continue;
    const joined = bindings.join(" / ");
    explicit.set(action, joined);
    accepted.push(...bindings);
  }
  for (const action of layerShortcutActions) {
    if (explicit.has(action)) {
      result[action] = explicit.get(action)!;
      continue;
    }
    const def = defaultLayerShortcuts[action];
    result[action] = accepted.includes(def) ? "" : def;
    if (result[action]) accepted.push(def);
  }
  return result;
}

export function shortcutFromKeyboardEvent(event: KeyboardEvent): string {
  const isModifier = ["Control", "Alt", "Shift", "Meta"].includes(event.key);
  return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", !isModifier && event.code]
    .filter(Boolean).join("+");
}

export function matchesLayerShortcut(event: KeyboardEvent, binding: string): boolean {
  if (!binding || event.type !== "keydown") return false;
  const code = shortcutFromKeyboardEvent(event);
  if (!code) return false;
  return binding.split("/").map(item => item.trim()).filter(Boolean).includes(code);
}

const keyLabelMap: Record<string, string> = {
  Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift", Meta: isMac ? "⌘" : "Win",
  Space: "Space", Enter: "Enter", Backspace: "Backspace", Delete: "Delete",
  BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=",
};

export function layerShortcutLabel(binding: string): string {
  if (!binding) return "";
  return binding.split("/").map(item => item.trim()).filter(Boolean).map(item => item.split("+").map(part =>
    keyLabelMap[part] ?? part.replace(/^(?:Key|Digit)/, "")).join("+")).join(" / ");
}
