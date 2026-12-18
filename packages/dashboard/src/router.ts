import { createRouter, createWebHistory, type RouteLocationNormalized } from "vue-router";
import { safeRedirect } from "@/lib/redirect";
import { useSessionStore } from "@/stores/session";

export const router = createRouter({
  history: createWebHistory("/dashboard/"),
  routes: [
    { path: "/login", name: "login", component: () => import("@/views/LoginView.vue"), meta: { public: true } },
    {
      path: "/",
      component: () => import("@/components/AppShell.vue"),
      children: [
        { path: "", name: "overview", component: () => import("@/views/OverviewView.vue") },
        { path: "projetos", name: "projects", component: () => import("@/views/ProjectsView.vue") },
        {
          path: "projetos/:id",
          component: () => import("@/views/ProjectView.vue"),
          props: true,
          children: [
            { path: "", name: "project", redirect: (to) => ({ name: "project-releases", params: to.params }) },
            { path: "releases", name: "project-releases", component: () => import("@/views/project/ReleasesTab.vue") },
            { path: "previews", name: "project-previews", component: () => import("@/views/project/PreviewsTab.vue") },
            { path: "logs", name: "project-logs", component: () => import("@/views/project/LogsTab.vue") },
            { path: "env", name: "project-env", component: () => import("@/views/project/EnvTab.vue") },
            { path: "dominios", name: "project-domains", component: () => import("@/views/project/DomainsTab.vue") },
            { path: "banco", name: "project-database", component: () => import("@/views/project/DatabaseTab.vue") },
            { path: "auth", name: "project-auth", component: () => import("@/views/project/AuthTab.vue") },
            { path: "configuracoes", name: "project-settings", component: () => import("@/views/project/SettingsTab.vue") },
          ],
        },
      ],
    },
    { path: "/:pathMatch(.*)*", name: "not-found", component: () => import("@/views/NotFoundView.vue") },
  ],
});

export function loginLocation(route: Pick<RouteLocationNormalized, "fullPath" | "name">) {
  return route.name === "login" ? { name: "login" } : { name: "login", query: { redirect: route.fullPath } };
}

router.beforeEach(async (to) => {
  const session = useSessionStore();
  if (session.status === "unknown") {
    try {
      await session.refresh();
    } catch {
      // The server could not be asked (network, 5xx): treat as signed out; the login shows the error.
      session.clear();
    }
  }
  if (to.meta.public) {
    if (to.name === "login" && session.status === "authenticated") return safeRedirect(to.query.redirect);
    return true;
  }
  if (session.status !== "authenticated") return loginLocation(to);
  return true;
});
