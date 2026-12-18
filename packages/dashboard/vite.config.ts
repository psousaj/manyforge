import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { loadEnv, type ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";

/**
 * Production: served by the forge at https://<managementHost>/dashboard, same origin as the API.
 *
 * Development: the Vite server proxies `/v1` and `/dashboard/api` to VITE_FORGE_TARGET. The forge
 * routes by host and accepts the dashboard cookie only with `Origin: https://<managementHost>`,
 * so set VITE_FORGE_HOST to the management host name when the target is an address
 * (for example VITE_FORGE_TARGET=http://127.0.0.1:8080 VITE_FORGE_HOST=manage.example.test).
 */
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  const target = env.VITE_FORGE_TARGET || "http://127.0.0.1:8080";
  const host = env.VITE_FORGE_HOST || new URL(target).host;
  const proxy: ProxyOptions = {
    target,
    changeOrigin: false,
    secure: true,
    configure: (server) => {
      server.on("proxyReq", (req) => {
        req.setHeader("Host", host);
        if (req.getHeader("origin")) req.setHeader("Origin", `https://${host}`);
      });
    },
  };
  return {
    base: "/dashboard/",
    plugins: [vue(), tailwindcss()],
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
    server: { proxy: { "/v1": proxy, "/dashboard/api": proxy } },
    test: { environment: "happy-dom", include: ["src/**/*.test.ts"] },
  };
});
