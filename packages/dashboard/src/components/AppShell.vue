<script setup lang="ts">
import { FolderKanbanIcon, GaugeIcon, LogOutIcon, MonitorIcon, MoonIcon, SunIcon } from "@lucide/vue";
import { useQueryClient } from "@tanstack/vue-query";
import { computed } from "vue";
import { useRouter } from "vue-router";
import BrandMark from "@/components/BrandMark.vue";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useSessionStore } from "@/stores/session";
import { useThemeStore } from "@/stores/theme";

const session = useSessionStore();
const theme = useThemeStore();
const router = useRouter();
const queryClient = useQueryClient();

const nav = [
  { to: { name: "overview" }, label: "Visão geral", icon: GaugeIcon, exact: true },
  { to: { name: "projects" }, label: "Projetos", icon: FolderKanbanIcon, exact: false },
] as const;

const themeLabel = computed(() => ({ system: "Tema do sistema", light: "Tema claro", dark: "Tema escuro" })[theme.choice]);
const ThemeIcon = computed(() => ({ system: MonitorIcon, light: SunIcon, dark: MoonIcon })[theme.choice]);

async function logout(): Promise<void> {
  try {
    await session.logout();
  } catch (error) {
    toastError(error);
  }
  queryClient.clear();
  await router.replace({ name: "login" });
}

const linkClass = (active: boolean) =>
  cn(
    "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
    active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground hover:bg-background/60",
  );
</script>

<template>
  <div class="min-h-dvh md:grid md:grid-cols-[13rem_1fr]">
    <a href="#main" class="bg-primary text-primary-foreground sr-only z-50 rounded px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
      Pular para o conteúdo
    </a>
    <aside class="bg-sidebar flex items-center gap-2 border-b px-3 py-2 md:sticky md:top-0 md:h-dvh md:flex-col md:items-stretch md:gap-4 md:border-r md:border-b-0 md:px-3 md:py-4">
      <RouterLink :to="{ name: 'overview' }" class="flex items-center gap-2 rounded-md px-1.5 font-semibold tracking-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <BrandMark />
        <span class="hidden sm:inline">ManyForge</span>
      </RouterLink>
      <nav aria-label="Principal" class="flex flex-1 gap-1 md:flex-col">
        <RouterLink v-for="item in nav" :key="item.label" v-slot="{ href, navigate, isActive, isExactActive }" :to="item.to" custom>
          <a :href="href" :class="linkClass(item.exact ? isExactActive : isActive)" :aria-current="(item.exact ? isExactActive : isActive) ? 'page' : undefined" @click="navigate">
            <component :is="item.icon" class="size-4" aria-hidden="true" />
            <span>{{ item.label }}</span>
          </a>
        </RouterLink>
      </nav>
      <div class="flex items-center gap-1 md:flex-col md:items-stretch">
        <Button variant="ghost" size="sm" class="justify-start" :aria-label="themeLabel" :title="themeLabel" @click="theme.cycle()">
          <component :is="ThemeIcon" aria-hidden="true" />
          <span class="hidden md:inline">{{ themeLabel }}</span>
        </Button>
        <Button variant="ghost" size="sm" class="justify-start" aria-label="Sair" title="Sair" @click="logout">
          <LogOutIcon aria-hidden="true" />
          <span class="hidden md:inline">Sair</span>
        </Button>
      </div>
    </aside>
    <main id="main" class="min-w-0 px-4 py-5 md:px-8 md:py-7">
      <div class="mx-auto max-w-6xl">
        <RouterView />
      </div>
    </main>
  </div>
</template>
