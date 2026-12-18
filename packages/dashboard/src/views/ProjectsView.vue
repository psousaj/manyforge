<script setup lang="ts">
import { PlusIcon, SearchIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, ref } from "vue";
import { useRouter } from "vue-router";
import { api } from "@/api";
import type { CreatedProject } from "@/api/schemas";
import CopyButton from "@/components/CopyButton.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { keys, useAction, useProjects } from "@/composables/queries";
import { createProjectSchema } from "@/forms/schemas";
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
  <div class="grid gap-5">
    <header class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="text-xl font-semibold tracking-tight">Projetos</h1>
        <p class="text-muted-foreground text-sm">Cada projeto é um site ou app com seus releases, previews e configurações.</p>
      </div>
      <Button size="sm" @click="openCreate"><PlusIcon aria-hidden="true" />Criar projeto</Button>
    </header>

    <div class="relative max-w-sm">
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
      <div class="bg-card overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Nome</TableHead>
              <TableHead>Id</TableHead>
              <TableHead>Grupo</TableHead>
              <TableHead>No ar</TableHead>
              <TableHead>Criado em</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="p in filtered" :key="p.id" class="group">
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
