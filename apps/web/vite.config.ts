import { fileURLToPath } from "node:url";
import { basename } from "node:path";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import components from "unplugin-vue-components/vite";
import { ElementPlusResolver } from "unplugin-vue-components/resolvers";
import desktopConfig from "../../electrobun.config.ts";
import postcssConfig from "../../postcss.config.ts";
import { i18nPlugin } from "@super-agent-tv/i18n/vite";

const serverOrigin = `http://127.0.0.1:${process.env.SUPER_AGENT_TV_SERVER_PORT || 3000}`;
const webPort = Number(process.env.SUPER_AGENT_TV_WEB_PORT || 5173);

if (!Number.isInteger(webPort) || webPort < 1 || webPort > 65535) {
  throw new Error("SUPER_AGENT_TV_WEB_PORT 必须是 1–65535 之间的整数");
}

export default defineConfig(({ command }) => ({
  css: { postcss: postcssConfig },
  define: {
    "import.meta.env.appVersion": JSON.stringify(desktopConfig.app.version),
  },
  server: {
    port: webPort,
    strictPort: true,
    proxy: {
      "/mcp": { target: serverOrigin, changeOrigin: false },
      "/a2a": { target: serverOrigin, changeOrigin: false },
      "/api": {
        target: serverOrigin,
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
        configure(proxy) {
          proxy.on("proxyReq", (request, incoming) => {
            // In split-port development the browser origin is :3000 while
            // the source server listens on :3001. Forward the local origin
            // to the target so the server's same-host desktop request guard
            // treats proxied account-management calls as local app calls.
            request.setHeader("origin", serverOrigin);
            request.setHeader("referer", `${serverOrigin}/`);
            request.setHeader("host", `127.0.0.1:${process.env.SUPER_AGENT_TV_SERVER_PORT || 3000}`);
            request.setHeader("x-super-agent-tv-local-client", ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(incoming.socket.remoteAddress ?? "") ? "1" : "0");
          });
        },
      },
    },
  },
  resolve: {
    alias: [
      { find: "@", replacement: fileURLToPath(new URL("./src", import.meta.url)) },
      { find: /^shiki$/, replacement: fileURLToPath(new URL("./src/lib/shiki.ts", import.meta.url)) },
    ],
  },
  build: {
    outDir: "../../build/web",
    emptyOutDir: true,
  },
  plugins: [
    {
      name: "externalDependencySourcemaps",
      apply: "serve",
      enforce: "post",
      transform(code, id) {
        if (this.environment.mode !== "dev" || this.environment.config.consumer !== "client"
          || !this.environment.depsOptimizer?.isOptimizedDepFile(id)) return;
        // ACT: Vite 8 的大型内联映射会卡死 Edge DevTools；复用现有 .map 路由，上游修复后移除。
        return { code: `${code}\n//# sourceMappingURL=${basename(id.split("?")[0])}.map`, map: { mappings: "" } };
      },
    },
    i18nPlugin(),
    vue(),
    components({
      globsExclude: ["src/components/settings/panels/**/*Dialog.vue"],
      // ACT: 声明由开发服务生成，避免 dev 与 build 并行抢写同一源码文件。
      dts: command === "serve" ? "src/types/components.d.ts" : false,
      resolvers: [
        ElementPlusResolver(),
        (name) => {
          if (name.startsWith("Icon")) return { name, from: "@tabler/icons-vue" };
        },
      ],
    }),
  ],
}));
