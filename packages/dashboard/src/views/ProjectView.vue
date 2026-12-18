<script setup lang="ts">
import { ArrowLeftIcon } from "@lucide/vue";
import { computed, nextTick, ref, watch } from "vue";
import { useRoute } from "vue-router";
import CopyValue from "@/components/CopyValue.vue";
import QueryState from "@/components/QueryState.vue";
import SiteAddresses from "@/components/SiteAddresses.vue";
import { useProject, useReleases } from "@/composables/queries";
import { cn } from "@/lib/utils";

const props = defineProps<{ id: string }>();
const { project, isPending, error, refetch, data } = useProject(() => props.id);
const releases = useReleases(() => props.id);
/** The project list is refetched after a slug change; the releases answer carries the same canonical URL for older servers. */
const siteUrl = computed(() => project.value?.siteUrl ?? releases.data.value?.siteUrl ?? null);
const missing = computed(() => Boolean(data.value) && project.value === null);

const tabs = [
  { name: "project-releases", label: "Releases" },
  { name: "project-previews", label: "Previews" },
  { name: "project-logs", label: "Logs" },
  { name: "project-env", label: "Env" },
  { name: "project-domains", label: "Domínios" },
  { name: "project-database", label: "Banco" },
  { name: "project-auth", label: "Auth" },
  { name: "project-settings", label: "Configurações" },
] as const;

/** On a phone the tab strip scrolls sideways: keep the current tab in view (on arrival and after every switch). */
const route = useRoute();
const tabStrip = ref<HTMLElement | null>(null);
watch(
  [() => route.name, tabStrip],
  async () => {
    await nextTick();
    const active = tabStrip.value?.querySelector<HTMLElement>('[aria-current="page"]');
    const strip = tabStrip.value;
    if (!active || !strip) return;
    const left = active.offsetLeft - strip.clientWidth / 2 + active.offsetWidth / 2;
    strip.scrollTo({ left: Math.max(0, left) });
  },
  { immediate: true },
);
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-5">
    <RouterLink :to="{ name: 'projects' }" class="text-muted-foreground hover:text-foreground inline-flex w-fit items-center gap-1 text-sm max-sm:min-h-11">
      <ArrowLeftIcon class="size-4" aria-hidden="true" />Projetos
    </RouterLink>

    <QueryState :loading="isPending" :error="error" :rows="2" @retry="refetch()">
      <div v-if="missing" class="bg-card rounded-lg border p-6 text-center text-sm">
        <p class="font-medium">Projeto não encontrado</p>
        <p class="text-muted-foreground mt-1">Ele pode ter sido apagado. Confira o id na lista de projetos.</p>
      </div>
      <template v-else-if="project">
        <header class="grid grid-cols-[minmax(0,1fr)] gap-1">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 class="text-xl font-semibold tracking-tight break-all">{{ project.name || "Sem nome" }}</h1>
            <span v-if="project.group" class="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs">grupo {{ project.group }}</span>
          </div>
          <div class="text-muted-foreground flex min-w-0 flex-wrap items-start gap-x-4 gap-y-0 text-sm">
            <CopyValue :value="project.id" label="Copiar id do projeto" />
            <SiteAddresses :site-url="siteUrl" :site-urls="project.siteUrls" />
          </div>
        </header>

        <nav ref="tabStrip" aria-label="Seções do projeto" class="-mx-4 overflow-x-auto overscroll-x-contain border-b [scrollbar-width:thin] sm:-mx-1">
          <ul class="flex min-w-max gap-1 px-3 sm:px-1">
            <li v-for="tab in tabs" :key="tab.name">
              <RouterLink v-slot="{ href, navigate, isActive }" :to="{ name: tab.name, params: { id } }" custom>
                <a
                  :href="href"
                  :aria-current="isActive ? 'page' : undefined"
                  :class="cn(
                    '-mb-px inline-flex items-center border-b-2 px-3 py-2 text-sm font-medium max-sm:min-h-11 outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 rounded-t-md',
                    isActive ? 'border-primary text-foreground' : 'text-muted-foreground hover:text-foreground border-transparent',
                  )"
                  @click="navigate"
                >{{ tab.label }}</a>
              </RouterLink>
            </li>
          </ul>
        </nav>

        <RouterView v-slot="{ Component }">
          <component :is="Component" :id="id" />
        </RouterView>
      </template>
    </QueryState>
  </div>
</template>
