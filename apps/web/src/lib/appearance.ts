import { computed, ref, watchEffect } from "vue";
import logoUrl from "@toonflow/assets/logo.svg";
import logoRaw from "@toonflow/assets/logo.svg?raw";
import logoWarmUrl from "@toonflow/assets/logoWarm.svg";
import logoWarmRaw from "@toonflow/assets/logoWarm.svg?raw";
import { warmThemeConfig } from "@/lib/warmTheme";
import { uiSettings } from "@/stores/settings";

export const isWarmTheme = computed(() => uiSettings.value.theme === "warm");
export const brandLogoUrl = computed(() => isWarmTheme.value ? logoWarmUrl : logoUrl);
export const brandLogoRaw = computed(() => isWarmTheme.value ? logoWarmRaw : logoRaw);

function syncDocumentFavicon(href: string) {
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.type = "image/svg+xml";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) link.href = href;
}

export function registerAppearance() {
  const hostWindow = window as Window & {
    __electrobunSendToHost?: (message: { type: "appearance"; dark: boolean; opaque?: boolean; backgroundColor: string; textColor: string }) => void;
  };
  const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
  const systemDark = ref(systemTheme.matches);
  const updateSystemTheme = (event: MediaQueryListEvent) => { systemDark.value = event.matches; };
  systemTheme.addEventListener("change", updateSystemTheme);
  const stop = watchEffect(() => {
    const { theme, primaryColor, fontScale, radius } = uiSettings.value;
    const warm = theme === "warm";
    const dark = theme === "system" ? systemDark.value : theme === "dark";
    const root = document.documentElement;
    root.classList.toggle("dark", dark);
    root.classList.toggle("warm", warm);
    root.setAttribute("theme-mode", dark ? "dark" : "light");
    root.setAttribute("data-theme", warm ? "warm" : dark ? "dark" : "light");
    if (warm) root.setAttribute("data-code-theme", warmThemeConfig.codeThemeId);
    else root.removeAttribute("data-code-theme");
    root.style.colorScheme = dark ? "dark" : "light";
    root.style.fontSize = `${(16 * fontScale) / 100}px`;
    root.style.setProperty("--ui-radius", `${radius}px`);
    root.style.setProperty("--el-color-primary", primaryColor);
    const lightMixBase = warm ? warmThemeConfig.theme.surface : dark ? "#141414" : "#fff";
    const darkMixBase = warm ? warmThemeConfig.theme.ink : dark ? "#fff" : "#000";
    for (let level = 1; level <= 9; level++) {
      root.style.setProperty(`--el-color-primary-light-${level}`,
        `color-mix(in srgb, ${primaryColor} ${100 - level * 10}%, ${lightMixBase})`);
    }
    root.style.setProperty("--el-color-primary-dark-2", `color-mix(in srgb, ${primaryColor} 80%, ${darkMixBase})`);
    syncDocumentFavicon(warm ? logoWarmUrl : logoUrl);
    if (window === window.top && hostWindow.__electrobunSendToHost) {
      const style = getComputedStyle(root);
      hostWindow.__electrobunSendToHost({
        type: "appearance",
        dark,
        opaque: warm && warmThemeConfig.theme.opaqueWindows,
        backgroundColor: style.getPropertyValue("--el-bg-color").trim(),
        textColor: style.getPropertyValue("--el-text-color-primary").trim(),
      });
    }
  });
  return () => {
    stop();
    systemTheme.removeEventListener("change", updateSystemTheme);
  };
}
