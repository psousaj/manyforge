<script setup lang="ts">
import { FolderKanbanIcon, GaugeIcon, LogOutIcon, MenuIcon, MonitorIcon, MoonIcon, SunIcon, XIcon } from "@lucide/vue";
import { useQueryClient } from "@tanstack/vue-query";
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger } from "reka-ui";
import { computed, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import BrandMark from "@/components/BrandMark.vue";
import { Button } from "@/components/ui/button";
import { toastError } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { useSessionStore } from "@/stores/session";
import { useThemeStore } from "@/stores/theme";

const session = useSessionStore();
const theme = useThemeStore();
const router = useRouter();
const route = useRoute();
const queryClient = useQueryClient();

const nav = [
  { to: { name: "overview" }, label: "Visão geral", icon: GaugeIcon, exact: true },
  { to: { name: "projects" }, label: "Projetos", icon: FolderKanbanIcon, exact: false },
] as const;

const themeLabel = computed(() => ({ system: "Tema do sistema", light: "Tema claro", dark: "Tema escuro" })[theme.choice]);
const ThemeIcon = computed(() => ({ system: MonitorIcon, light: SunIcon, dark: MoonIcon })[theme.choice]);

/** The phone menu (a drawer): closed on every navigation, so a tapped link never leaves it covering the page. */
const menuOpen = ref(false);
watch(
  () => route.fullPath,
  () => (menuOpen.value = false),
);

async function logout(): Promise<void> {
  menuOpen.value = false;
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
    "flex items-center gap-2 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11 max-md:px-3 max-md:text-base",
    active ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground hover:bg-background/60",
  );
</script>

<template>
  <div class="min-h-dvh md:grid md:grid-cols-[13rem_1fr]">
    <a href="#main" class="bg-primary text-primary-foreground sr-only z-50 rounded px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2">
      Pular para o conteúdo
    </a>

    <!-- Phones and small tablets: a top bar with the menu button; the navigation lives in a drawer. -->
    <header class="bg-sidebar/95 sticky top-0 z-40 flex items-center gap-1 border-b px-2 py-1 backdrop-blur md:hidden">
      <DialogRoot v-model:open="menuOpen">
        <DialogTrigger as-child>
          <Button variant="ghost" size="icon" class="size-11" aria-label="Abrir menu"><MenuIcon class="size-5" aria-hidden="true" /></Button>
        </DialogTrigger>
        <DialogPortal>
          <DialogOverlay class="data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/60" />
          <DialogContent
            class="bg-sidebar data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col gap-4 border-r p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-lg duration-200 outline-none"
          >
            <div class="flex items-center justify-between gap-2">
              <DialogTitle class="flex items-center gap-2 px-1.5 font-semibold tracking-tight"><BrandMark />ManyForge</DialogTitle>
              <DialogClose as-child>
                <Button variant="ghost" size="icon" class="size-11" aria-label="Fechar menu"><XIcon class="size-5" aria-hidden="true" /></Button>
              </DialogClose>
            </div>
            <DialogDescription class="sr-only">Navegação do painel</DialogDescription>
            <nav aria-label="Principal" class="grid gap-1">
              <RouterLink v-for="item in nav" :key="item.label" v-slot="{ href, navigate, isActive, isExactActive }" :to="item.to" custom>
                <a :href="href" :class="linkClass(item.exact ? isExactActive : isActive)" :aria-current="(item.exact ? isExactActive : isActive) ? 'page' : undefined" @click="navigate">
                  <component :is="item.icon" class="size-5" aria-hidden="true" />
                  <span>{{ item.label }}</span>
                </a>
              </RouterLink>
            </nav>
            <div class="mt-auto grid gap-1 border-t pt-3">
              <Button variant="ghost" class="h-11 justify-start" @click="theme.cycle()">
                <component :is="ThemeIcon" aria-hidden="true" />{{ themeLabel }}
              </Button>
              <Button variant="ghost" class="h-11 justify-start" @click="logout"><LogOutIcon aria-hidden="true" />Sair</Button>
            </div>
          </DialogContent>
        </DialogPortal>
      </DialogRoot>
      <RouterLink :to="{ name: 'overview' }" class="flex min-h-11 items-center gap-2 rounded-md px-1.5 font-semibold tracking-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <BrandMark />
        <span>ManyForge</span>
      </RouterLink>
      <Button variant="ghost" size="icon" class="ml-auto size-11" :aria-label="themeLabel" :title="themeLabel" @click="theme.cycle()">
        <component :is="ThemeIcon" aria-hidden="true" />
      </Button>
    </header>

    <!-- From md up: the sidebar. -->
    <aside class="bg-sidebar sticky top-0 hidden h-dvh flex-col items-stretch gap-4 border-r px-3 py-4 md:flex">
      <RouterLink :to="{ name: 'overview' }" class="flex items-center gap-2 rounded-md px-1.5 font-semibold tracking-tight outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <BrandMark />
        <span>ManyForge</span>
      </RouterLink>
      <nav aria-label="Principal" class="flex flex-1 flex-col gap-1">
        <RouterLink v-for="item in nav" :key="item.label" v-slot="{ href, navigate, isActive, isExactActive }" :to="item.to" custom>
          <a :href="href" :class="linkClass(item.exact ? isExactActive : isActive)" :aria-current="(item.exact ? isExactActive : isActive) ? 'page' : undefined" @click="navigate">
            <component :is="item.icon" class="size-4" aria-hidden="true" />
            <span>{{ item.label }}</span>
          </a>
        </RouterLink>
      </nav>
      <div class="flex flex-col items-stretch gap-1">
        <Button variant="ghost" size="sm" class="justify-start" :aria-label="themeLabel" :title="themeLabel" @click="theme.cycle()">
          <component :is="ThemeIcon" aria-hidden="true" />
          <span>{{ themeLabel }}</span>
        </Button>
        <Button variant="ghost" size="sm" class="justify-start" aria-label="Sair" title="Sair" @click="logout">
          <LogOutIcon aria-hidden="true" />
          <span>Sair</span>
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
