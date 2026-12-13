import { defineConfig } from "astro/config";
import node from "@astrojs/node";

// RECIPE=bundled bakes the dependencies into dist/server (vite.ssr.noExternal); RECIPE=closure leaves them external
// and the artifact carries a pruned production node_modules.
const bundled = process.env.RECIPE === "bundled";
export default defineConfig({
  output: "server",
  adapter: node({ mode: "standalone" }),
  ...(bundled ? { vite: { ssr: { noExternal: true } } } : {}),
});
