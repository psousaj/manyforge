<script setup lang="ts">
import { PlusIcon, SearchIcon, TagIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "@/api";
import type { CreatedProject } from "@/api/schemas";
import BulkBar from "@/components/BulkBar.vue";
import CopyButton from "@/components/CopyButton.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SelectBox from "@/components/SelectBox.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { keys, useAction, useProjects } from "@/composables/queries";
import { useBulkRun, useSelection } from "@/composables/selection";
import { bulkGroupSchema, createProjectSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { formatDateTime, shortDigest } from "@/lib/format";

const router = useRouter();
const projects = useProjects();
const search = ref("");

const filtered = computed(() => {
  const term = search.value.trim().toLowerCase();
  const list = [...(projects.data.value ?? [])].sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  if (!term) return list;
  return list.filter((p) => [p.id, p.name ?? "", p.group ?? ""].some((v) => v.toLowerCase().includes(term)));
});

const createOpen = ref(false);
const created = ref<CreatedProject | null>(null);
const showToken = ref(false);

const { defineField, handleSubmit, errors, resetForm } = useForm({
  validationSchema: zodForm(createProjectSchema),
  initialValues: { name: "", group: "" },
});
const [name, nameAttrs] = defineField("name");
const [group, groupAttrs] = defineField("group");

const create = useAction({
  run: (input: { name?: string; group?: string }) => api.createProject(input),
  success: "Projeto criado",
  invalidate: () => [keys.projects],
  onSuccess: (result) => {
    created.value = result;
    showToken.value = false;
  },
});

const submit = handleSubmit((values) => create.mutateAsync(values).catch(() => undefined));

function openCreate(): void {
  resetForm();
  created.value = null;
  createOpen.value = true;
}

// Bulk: only "definir grupo". Deleting stays one project at a time, behind its typed-id confirmation.
const selection = useSelection(() => filtered.value.map((p) => p.id));
const bulk = useBulkRun();
const groupOpen = ref(false);
const nameOf = (id: string) => projects.data.value?.find((p) => p.id === id)?.name || id;
const groupForm = useForm({ validationSchema: zodForm(bulkGroupSchema), initialValues: { group: "" } });
const [bulkGroup, bulkGroupAttrs] = groupForm.defineField("group");
function openGroup(): void {
  groupForm.resetForm({ values: { group: "" } });
  groupOpen.value = true;
}
const submitGroup = groupForm.handleSubmit(async ({ group }) => {
  groupOpen.value = false;
  await bulk.run({
    verb: group ? `Grupo "${group}" definido` : "Grupo removido",
    progress: "Atualizando",
    ids: selection.keys.value,
    send: (batch) => api.batchSetGroup(batch, group),
    label: nameOf,
    invalidate: [keys.projects, keys.serverRuntime],
    onSucceeded: (done) => selection.remove(done),
  });
});

function closeCreated(open: boolean): void {
  createOpen.value = open;
  if (!open && created.value) {
    const id = created.value.id;
    created.value = null;
    void router.push({ name: "project-releases", params: { id } });
  }
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-5">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight">Projetos</h1>
        <p class="text-muted-foreground text-sm">Cada projeto é um site ou app com seus releases, previews e configurações.</p>
      </div>
      <Button size="sm" @click="openCreate"><PlusIcon aria-hidden="true" />Criar projeto</Button>
    </header>

    <div class="relative w-full max-w-sm">
      <SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" aria-hidden="true" />
      <Input v-model="search" type="search" placeholder="Buscar por nome, id ou grupo" aria-label="Buscar projetos" class="pl-8" />
    </div>

    <QueryState
      :loading="projects.isPending.value"
      :error="projects.error.value"
      :empty="filtered.length === 0"
      :empty-title="search ? 'Nenhum projeto encontrado' : 'Nenhum projeto ainda'"
      :empty-text="search ? 'Nada corresponde à busca.' : 'Crie o primeiro projeto para enviar um artefato e gerar um preview.'"
      :rows="5"
      @retry="projects.refetch()"
    >
      <template #empty-action>
        <Button v-if="!search" size="sm" variant="outline" @click="openCreate"><PlusIcon aria-hidden="true" />Criar projeto</Button>
      </template>
      <div class="mb-3 flex items-center gap-3 px-1">
        <SelectBox :model-value="selection.allState.value" label="Selecionar todos os projetos visíveis" text="Selecionar todos" @update:model-value="selection.toggleAll()" />
      </div>
      <!-- Phones: one card per project. -->
      <ul class="grid gap-2 md:hidden" aria-label="Projetos">
        <li v-for="p in filtered" :key="p.id" class="bg-card relative grid gap-1.5 rounded-lg border p-3 text-sm has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/50" :class="selection.has(p.id) ? 'border-primary' : ''">
          <div class="flex min-w-0 items-center gap-2">
            <SelectBox :model-value="selection.has(p.id)" :label="`Selecionar ${p.name || p.id}`" class="relative z-10 -my-2.5 shrink-0" @update:model-value="selection.set(p.id, $event)" />
            <RouterLink :to="{ name: 'project-releases', params: { id: p.id } }" class="min-w-0 flex-1 truncate font-medium outline-none after:absolute after:inset-0 after:content-['']">
              {{ p.name || "Sem nome" }}
            </RouterLink>
            <span v-if="p.group" class="bg-muted text-muted-foreground shrink-0 rounded-full px-2 py-0.5 text-xs">{{ p.group }}</span>
          </div>
          <code class="text-muted-foreground truncate font-mono text-xs">{{ p.id }}</code>
          <div class="text-muted-foreground flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs">
            <span v-if="p.live" class="inline-flex items-center gap-1.5">
              <span class="bg-success size-1.5 rounded-full" aria-hidden="true" />
              no ar <code class="text-foreground font-mono" :title="p.live.digest">{{ shortDigest(p.live.digest) }}</code> #{{ p.live.seq }}
            </span>
            <span v-else>nada publicado</span>
            <span>{{ formatDateTime(p.createdAt) }}</span>
          </div>
        </li>
      </ul>
      <div class="bg-card hidden overflow-x-auto rounded-lg border md:block">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead class="w-10"><span class="sr-only">Seleção</span></TableHead>
              <TableHead>Nome</TableHead>
              <TableHead>Id</TableHead>
              <TableHead>Grupo</TableHead>
              <TableHead>No ar</TableHead>
              <TableHead>Criado em</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="p in filtered" :key="p.id" class="group" :data-state="selection.has(p.id) ? 'selected' : undefined">
              <TableCell><SelectBox :model-value="selection.has(p.id)" :label="`Selecionar ${p.name || p.id}`" @update:model-value="selection.set(p.id, $event)" /></TableCell>
              <TableCell class="max-w-64">
                <RouterLink :to="{ name: 'project-releases', params: { id: p.id } }" class="hover:text-primary block truncate font-medium underline-offset-4 hover:underline">
                  {{ p.name || "Sem nome" }}
                </RouterLink>
              </TableCell>
              <TableCell><code class="text-muted-foreground font-mono text-xs">{{ p.id }}</code></TableCell>
              <TableCell>{{ p.group ?? "—" }}</TableCell>
              <TableCell>
                <span v-if="p.live" class="inline-flex items-center gap-1.5 text-sm">
                  <span class="bg-success size-1.5 rounded-full" aria-hidden="true" />
                  <code class="font-mono text-xs" :title="p.live.digest">{{ shortDigest(p.live.digest) }}</code>
                  <span class="text-muted-foreground text-xs">#{{ p.live.seq }}</span>
                </span>
                <span v-else class="text-muted-foreground text-sm">nada publicado</span>
              </TableCell>
              <TableCell class="text-muted-foreground whitespace-nowrap">{{ formatDateTime(p.createdAt) }}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </QueryState>

    <BulkBar
      :count="selection.count.value"
      :running="bulk.running.value"
      :done="bulk.done.value"
      :total="bulk.total.value"
      :verb="bulk.verb.value"
      :summary="bulk.summary.value"
      @clear="selection.clear()"
      @dismiss="bulk.dismiss()"
    >
      <Button size="sm" variant="outline" @click="openGroup"><TagIcon aria-hidden="true" />Definir grupo</Button>
    </BulkBar>

    <Dialog v-model:open="groupOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Definir grupo de {{ selection.count.value === 1 ? "1 projeto" : `${selection.count.value} projetos` }}</DialogTitle>
          <DialogDescription>O grupo só soma o uso de recursos. Deixe vazio para tirar os projetos dos grupos.</DialogDescription>
        </DialogHeader>
        <form id="bulk-group" class="grid gap-4" novalidate @submit="submitGroup">
          <FormField id="bulk-group-name" v-slot="{ describedby, invalid }" label="Grupo" :error="groupForm.errors.value.group" hint="Letras minúsculas, dígitos e hífens. Ex.: clinicare">
            <Input id="bulk-group-name" v-model="bulkGroup" v-bind="bulkGroupAttrs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
          </FormField>
        </form>
        <DialogFooter>
          <Button variant="outline" @click="groupOpen = false">Cancelar</Button>
          <Button type="submit" form="bulk-group">Definir grupo</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog :open="createOpen" @update:open="closeCreated">
      <DialogContent class="sm:max-w-md">
        <template v-if="!created">
          <DialogHeader>
            <DialogTitle>Criar projeto</DialogTitle>
            <DialogDescription>O nome é só para você se orientar. O grupo soma o uso de recursos de projetos relacionados.</DialogDescription>
          </DialogHeader>
          <form id="create-project" class="grid gap-4" novalidate @submit="submit">
            <FormField id="project-name" v-slot="{ describedby, invalid }" label="Nome" :error="errors.name" hint="Opcional, até 64 caracteres. Ex.: Loja do Zé">
              <Input id="project-name" v-model="name" v-bind="nameAttrs" autocomplete="off" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
            <FormField id="project-group" v-slot="{ describedby, invalid }" label="Grupo" :error="errors.group" hint="Opcional. Letras minúsculas, dígitos e hífens. Ex.: clinicare">
              <Input id="project-group" v-model="group" v-bind="groupAttrs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
          </form>
          <DialogFooter>
            <Button variant="outline" @click="createOpen = false">Cancelar</Button>
            <Button type="submit" form="create-project" :disabled="create.isPending.value">Criar projeto</Button>
          </DialogFooter>
        </template>
        <template v-else>
          <DialogHeader>
            <DialogTitle>Projeto criado</DialogTitle>
            <DialogDescription>
              O token do projeto aparece só agora. Ele dá acesso total a este projeto: entregue-o apenas a quem vai publicar por ele.
            </DialogDescription>
          </DialogHeader>
          <dl class="grid gap-3 text-sm">
            <div>
              <dt class="text-muted-foreground">Id</dt>
              <dd class="flex items-center gap-1"><code class="font-mono text-xs break-all">{{ created.id }}</code><CopyButton :value="created.id" label="Copiar id" /></dd>
            </div>
            <div v-if="created.siteUrl">
              <dt class="text-muted-foreground">Endereço do site</dt>
              <dd class="font-mono text-xs break-all">{{ created.siteUrl }}</dd>
            </div>
            <div>
              <dt class="text-muted-foreground">Token do projeto</dt>
              <dd class="flex items-center gap-2">
                <code v-if="showToken" class="bg-muted rounded px-1.5 py-1 font-mono text-xs break-all">{{ created.token }}</code>
                <Button v-else size="xs" variant="outline" @click="showToken = true">Mostrar token</Button>
                <CopyButton :value="created.token" label="Copiar token" />
              </dd>
            </div>
          </dl>
          <DialogFooter>
            <Button @click="closeCreated(false)">Abrir projeto</Button>
          </DialogFooter>
        </template>
      </DialogContent>
    </Dialog>
  </div>
</template>
