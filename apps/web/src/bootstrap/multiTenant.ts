import type { App } from "vue";
import type { UserSession } from "@super-agent-tv/multi-tenant-user-web/types";
import { currentUser, publicWeb, hostWeb } from "@/stores/multiTenant";

export async function initializeMultiTenant(): Promise<{ session: UserSession; app: App<Element> | undefined }> {
  const hostWindow = window as Window & { superAgentTvHostReady?: Promise<void> };
  await hostWindow.superAgentTvHostReady;
  const session: UserSession = { user: null, publicWeb: false, enabled: false, host: false, registrationEnabled: false };
  currentUser.value = null;
  publicWeb.value = false;
  hostWeb.value = false;
  return { session, app: undefined };
}
