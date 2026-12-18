<script setup lang="ts">
import { ArrowLeftIcon, ExternalLinkIcon } from "@lucide/vue";
import { computed } from "vue";
import CopyButton from "@/components/CopyButton.vue";
import QueryState from "@/components/QueryState.vue";
import { useProject, useReleases } from "@/composables/queries";
import { cn } from "@/lib/utils";

const props = defineProps<{ id: string }>();
const { project, isPending, error, refetch, data } = useProject(() => props.id);
const releases = useReleases(() => props.id);
const siteUrl = computed(() => releases.data.value?.siteUrl ?? project.value?.siteUrl ?? null);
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
</script>

<template>
  <div class="grid gap-5">
    <RouterLink :to="{ name: 'projects' }" class="text-muted-foreground hover:text-foreground inline-flex w-fit items-center gap-1 text-sm">
      <ArrowLeftIcon class="size-4" aria-hidden="true" />Projetos
    </RouterLink>

    <QueryState :loading="isPending" :error="error" :rows="2" @retry="refetch()">
      <div v-if="missing" class="bg-card rounded-lg border p-6 text-center text-sm">
        <p class="font-medium">Projeto não encontrado</p>
        <p class="text-muted-foreground mt-1">Ele pode ter sido apagado. Confira o id na lista de projetos.</p>
      </div>
      <template v-else-if="project">
        <header class="grid gap-1">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 class="text-xl font-semibold tracking-tight break-all">{{ project.name || "Sem nome" }}</h1>
            <span v-if="project.group" class="bg-muted text-muted-foreground rounded-full px-2 py-0.5 text-xs">grupo {{ project.group }}</span>
          </div>
          <div class="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span class="inline-flex items-center gap-0.5"><code class="font-mono text-xs">{{ project.id }}</code><CopyButton :value="project.id" label="Copiar id do projeto" /></span>
            <a v-if="siteUrl" :href="siteUrl" target="_blank" rel="noopener noreferrer" class="hover:text-foreground inline-flex items-center gap-1 underline-offset-4 hover:underline">
              {{ siteUrl }}<ExternalLinkIcon class="size-3.5" aria-hidden="true" />
            </a>
          </div>
        </header>

        <nav aria-label="Seções do projeto" class="-mx-1 overflow-x-auto border-b">
          <ul class="flex min-w-max gap-1 px-1">
            <li v-for="tab in tabs" :key="tab.name">
              <RouterLink v-slot="{ href, navigate, isActive }" :to="{ name: tab.name, params: { id } }" custom>
                <a
                  :href="href"
                  :aria-current="isActive ? 'page' : undefined"
                  :class="cn(
                    '-mb-px inline-block border-b-2 px-3 py-2 text-sm font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 rounded-t-md',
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
