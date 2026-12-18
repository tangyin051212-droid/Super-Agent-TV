import { onScopeDispose } from "vue";
import { createLocalModelClient } from "@super-agent-tv/plugin-server/localModelClient";

export * from "@super-agent-tv/plugin-server/localModelClient";

export function useNodeModel() {
  const lifetime = new AbortController();
  onScopeDispose(() => lifetime.abort());
  return createLocalModelClient(lifetime.signal);
}
