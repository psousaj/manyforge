<script setup lang="ts">
import { RefreshCwIcon } from "@lucide/vue";
import { computed } from "vue";
import { isApiError } from "@/api";
import DigestText from "@/components/DigestText.vue";
import MeterBar from "@/components/MeterBar.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useProjects, useServerRuntime } from "@/composables/queries";
import { formatBytes, formatMiB, formatRelative, percent } from "@/lib/format";
import { ROLLOUT_KINDS } from "@/lib/labels";

const runtime = useServerRuntime();
const projects = useProjects();

/** A static-only server has no runtime: that is a normal answer, not an error. */
const staticOnly = computed(() => isApiError(runtime.error.value) && runtime.error.value.code === "runtime_unavailable");
const data = computed(() => runtime.data.value);
const projectName = (id: string) => projects.data.value?.find((p) => p.id === id)?.name ?? null;
const memoryPct = computed(() => (data.value ? percent(data.value.capacity.memoryMiB.used, data.value.capacity.memoryMiB.max) : null));
const instancesPct = computed(() =>
  data.value ? percent(data.value.capacity.instances.used, data.value.capacity.instances.max) : null,
);
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight">Visão geral</h1>
        <p class="text-muted-foreground text-sm">O que roda neste servidor agora: máquinas virtuais, memória e grupos de projetos.</p>
      </div>
      <Button variant="outline" size="sm" :disabled="runtime.isFetching.value" @click="runtime.refetch()">
        <RefreshCwIcon :class="runtime.isFetching.value ? 'animate-spin' : ''" aria-hidden="true" />Atualizar
      </Button>
    </header>

    <div v-if="staticOnly" class="bg-card rounded-lg border p-4 text-sm">
      <p class="font-medium">Este servidor hospeda só sites estáticos.</p>
      <p class="text-muted-foreground mt-1">
        Não há máquinas virtuais nem memória a acompanhar. Projetos, releases e previews continuam disponíveis em
        <RouterLink :to="{ name: 'projects' }" class="text-primary underline-offset-4 hover:underline">Projetos</RouterLink>.
      </p>
    </div>

    <QueryState v-else :loading="runtime.isPending.value" :error="runtime.error.value" :rows="4" @retry="runtime.refetch()">
      <template v-if="data">
        <section aria-label="Capacidade" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div class="bg-card grid gap-2 rounded-lg border p-4">
            <p class="text-muted-foreground text-sm">Máquinas virtuais</p>
            <p class="text-2xl font-semibold tabular-nums">
              {{ data.capacity.instances.used }}
              <span class="text-muted-foreground text-base font-normal">/ {{ data.capacity.instances.max ?? "sem limite" }}</span>
            </p>
            <MeterBar v-if="instancesPct !== null" :value="instancesPct" label="Instâncias em uso" />
          </div>
          <div class="bg-card grid gap-2 rounded-lg border p-4">
            <p class="text-muted-foreground text-sm">Memória das VMs</p>
            <p class="text-2xl font-semibold tabular-nums">
              {{ formatMiB(data.capacity.memoryMiB.used) }}
              <span class="text-muted-foreground text-base font-normal">/ {{ formatMiB(data.capacity.memoryMiB.max) }}</span>
            </p>
            <MeterBar :value="memoryPct" label="Memória em uso" />
          </div>
          <div class="bg-card grid gap-1 rounded-lg border p-4">
            <p class="text-muted-foreground text-sm">Memória livre do host</p>
            <p class="text-2xl font-semibold tabular-nums">{{ formatMiB(data.host.memAvailableMiB) }}</p>
            <p class="text-muted-foreground text-xs">
              Folga do cgroup: {{ data.host.cgroupHeadroomMiB === null ? "—" : formatMiB(data.host.cgroupHeadroomMiB) }}
            </p>
          </div>
          <div class="bg-card grid gap-1 rounded-lg border p-4">
            <p class="text-muted-foreground text-sm">Disco livre</p>
            <p class="text-2xl font-semibold tabular-nums">{{ formatBytes(data.host.freeDiskBytes) }}</p>
            <p class="text-xs" :class="data.reconciled ? 'text-muted-foreground' : 'text-warning'">
              {{ data.reconciled ? "Estado reconciliado" : "Reconciliação em andamento" }}
            </p>
          </div>
        </section>

        <section class="grid gap-3">
          <SectionHeader title="Grupos" description="Soma de instâncias e memória dos projetos que compartilham um rótulo de grupo." />
          <div v-if="data.groups.length === 0" class="text-muted-foreground rounded-md border border-dashed px-4 py-6 text-center text-sm">
            Nenhum projeto tem grupo. Defina um em Projeto → Configurações.
          </div>
          <ul v-else class="grid gap-2 md:hidden" aria-label="Grupos">
            <li v-for="g in data.groups" :key="g.group" class="bg-card grid gap-1 rounded-lg border p-3 text-sm">
              <p class="font-medium break-all">{{ g.group }}</p>
              <dl class="text-muted-foreground grid grid-cols-3 gap-2 text-xs">
                <div><dt>Projetos</dt><dd class="text-foreground text-sm tabular-nums">{{ g.projectIds.length }}</dd></div>
                <div><dt>Instâncias</dt><dd class="text-foreground text-sm tabular-nums">{{ g.instances }}</dd></div>
                <div><dt>Memória</dt><dd class="text-foreground text-sm tabular-nums">{{ formatMiB(g.memoryMiB) }}</dd></div>
              </dl>
            </li>
          </ul>
          <div v-if="data.groups.length > 0" class="bg-card hidden rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Grupo</TableHead>
                  <TableHead class="text-right">Projetos</TableHead>
                  <TableHead class="text-right">Instâncias</TableHead>
                  <TableHead class="text-right">Memória</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow v-for="g in data.groups" :key="g.group">
                  <TableCell class="font-medium">{{ g.group }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ g.projectIds.length }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ g.instances }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ formatMiB(g.memoryMiB) }}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </section>

        <section class="grid gap-3">
          <SectionHeader title="Instâncias" description="Cada app dinâmico em produção ou preview roda na sua própria máquina virtual." />
          <div v-if="data.instances.length === 0" class="text-muted-foreground rounded-md border border-dashed px-4 py-6 text-center text-sm">
            Nenhuma instância rodando.
          </div>
          <ul v-else class="grid gap-2 md:hidden" aria-label="Instâncias">
            <li v-for="i in data.instances" :key="i.id" class="bg-card grid gap-1.5 rounded-lg border p-3 text-sm">
              <div class="flex min-w-0 items-center justify-between gap-2">
                <RouterLink :to="{ name: 'project-releases', params: { id: i.projectId } }" class="flex min-h-11 min-w-0 items-center truncate font-medium underline-offset-4 hover:underline">
                  {{ projectName(i.projectId) ?? i.projectId }}
                </RouterLink>
                <StateBadge :state="i.state" />
              </div>
              <div class="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                <span>{{ i.kind === "production" ? "produção" : "preview" }}</span>
                <span v-if="i.group">{{ i.group }}</span>
                <span>usado {{ formatRelative(i.lastUsedAt) }}</span>
              </div>
              <DigestText :digest="i.digest" />
            </li>
          </ul>
          <div v-if="data.instances.length > 0" class="bg-card hidden overflow-x-auto rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Projeto</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead>Digest</TableHead>
                  <TableHead>Estado</TableHead>
                  <TableHead>Último uso</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow v-for="i in data.instances" :key="i.id">
                  <TableCell>
                    <RouterLink :to="{ name: 'project-releases', params: { id: i.projectId } }" class="hover:text-primary font-medium underline-offset-4 hover:underline">
                      {{ projectName(i.projectId) ?? i.projectId }}
                    </RouterLink>
                    <span v-if="i.group" class="text-muted-foreground ml-1.5 text-xs">{{ i.group }}</span>
                  </TableCell>
                  <TableCell>{{ i.kind === "production" ? "produção" : "preview" }}</TableCell>
                  <TableCell><DigestText :digest="i.digest" /></TableCell>
                  <TableCell><StateBadge :state="i.state" /></TableCell>
                  <TableCell class="text-muted-foreground">{{ formatRelative(i.lastUsedAt) }}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </section>

        <section v-if="data.unfinishedRollouts.length > 0" class="grid gap-3">
          <SectionHeader title="Implantações em andamento" />
          <ul class="bg-card divide-y rounded-lg border text-sm">
            <li v-for="r in data.unfinishedRollouts" :key="r.rolloutId" class="flex flex-wrap items-center gap-3 px-4 py-2">
              <RouterLink :to="{ name: 'project-releases', params: { id: r.projectId } }" class="min-w-0 font-medium break-all underline-offset-4 hover:underline max-sm:flex max-sm:min-h-11 max-sm:items-center">
                {{ projectName(r.projectId) ?? r.projectId }}
              </RouterLink>
              <span class="text-muted-foreground">{{ ROLLOUT_KINDS[r.kind] ?? r.kind }}</span>
              <StateBadge :state="r.state" />
            </li>
          </ul>
        </section>
      </template>
    </QueryState>
  </div>
</template>
