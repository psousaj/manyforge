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

app.mount("#app");
