// First: it must run before any module that builds a schema (see zod-config.ts).
import "./zod-config";
import "./style.css";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { createPinia } from "pinia";
import { createApp } from "vue";
import { isApiError, setUnauthorizedHandler } from "@/api";
import App from "./App.vue";
import { loginLocation, router } from "./router";
import { useSessionStore } from "./stores/session";
import { useThemeStore } from "./stores/theme";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      // Client errors (4xx) are answers, not glitches: do not retry them.
      retry: (count, error) => !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 2,
    },
    mutations: { retry: false },
  },
});

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
app.use(router);
app.use(VueQueryPlugin, { queryClient });

useThemeStore(pinia);

setUnauthorizedHandler(() => {
  const session = useSessionStore(pinia);
  if (session.status === "anonymous") return;
  session.clear();
  queryClient.clear();
  const current = router.currentRoute.value;
  void router.replace(loginLocation(current));
});

// A tab opened before a deploy still points at the previous build's hashed chunks, which no longer exist: reload once to
// pick up the new build. The guard stops a reload loop if the chunk is missing for another reason.
const RELOAD_KEY = "mf-dashboard-chunk-reload";
function reloadForNewBuild(href?: string): boolean {
  const last = Number(sessionStorage.getItem(RELOAD_KEY) ?? "0");
  if (Date.now() - last < 10_000) return false;
  sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  if (href === undefined) window.location.reload();
  else window.location.assign(href);
  return true;
}
router.onError((error: unknown, to) => {
  const message = error instanceof Error ? error.message : "";
  // Load the page the operator was going to, not the one the failed navigation left them on.
  if (/dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload/i.test(message)) reloadForNewBuild(router.resolve(to).href);
});

app.mount("#app");
