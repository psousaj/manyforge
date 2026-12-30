<script setup lang="ts">
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon, PlusIcon, SearchIcon, TagIcon, XIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, ref, useTemplateRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { api, isApiError } from "@/api";
import type { CreatedProject } from "@/api/schemas";
import BulkBar from "@/components/BulkBar.vue";
import CopyButton from "@/components/CopyButton.vue";
import CopyValue from "@/components/CopyValue.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SelectBox from "@/components/SelectBox.vue";
import SiteAddressCell from "@/components/SiteAddressCell.vue";
import SiteAddresses from "@/components/SiteAddresses.vue";
import SiteSlugField from "@/components/SiteSlugField.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { keys, useAction, useProjects } from "@/composables/queries";
import { useBulkRun, useSelection } from "@/composables/selection";
import { bulkGroupSchema, createProjectSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { describeError } from "@/lib/errors";
import { formatDate, formatDateTime, formatHourMinute, shortDigest } from "@/lib/format";
import {
  ALL_GROUPS,
  defaultView,
  effectiveGroup,
  filterProjects,
  groupsOf,
  NO_GROUP,
  nextSort,
  parseSort,
  type ProjectListView,
  type ProjectSortKey,
  type ProjectStatus,
  sortParam,
  sortProjects,
  viewFromQuery,
  viewToQuery,
} from "@/lib/project-list";

const router = useRouter();
const projects = useProjects();
const total = computed(() => projects.data.value?.length ?? 0);

// Search, filters and sorting: kept in the URL, so a reload, a shared link and the browser's back button restore them.
const route = useRoute();
const view = ref<ProjectListView>(viewFromQuery(route.query));
const sameQuery = (a: Record<string, string>, b: Record<string, string>) => new URLSearchParams(a).toString() === new URLSearchParams(b).toString();
watch(
  view,
  (next) => {
    const query = viewToQuery(next);
    if (route.name === "projects" && !sameQuery(query, viewToQuery(viewFromQuery(route.query)))) void router.replace({ query });
  },
  { deep: true },
);
watch(
  () => route.query,
  (query) => {
    // Leaving for another screen also changes the query; that is not a new view of this list.
    if (route.name !== "projects") return;
    const next = viewFromQuery(query);
    if (!sameQuery(viewToQuery(next), viewToQuery(view.value))) view.value = next;
  },
);

const visible = computed(() => sortProjects(filterProjects(projects.data.value ?? [], view.value), view.value.sort));
const groups = computed(() => groupsOf(projects.data.value ?? []));
const groupFilter = computed({
  get: () => effectiveGroup(view.value.group, groups.value),
  set: (value: string) => (view.value.group = value),
});
const isFiltered = computed(() => view.value.search.trim() !== "" || view.value.status !== "all" || groupFilter.value !== ALL_GROUPS);
const STATUS_LABEL: Record<ProjectStatus, string> = { all: "Todos", live: "No ar", unpublished: "Nada publicado" };
const countLabel = computed(() => {
  const all = `${total.value} ${total.value === 1 ? "projeto" : "projetos"}`;
  return isFiltered.value ? `${visible.value.length} de ${all}` : all;
});

const countLine = useTemplateRef("count-line");
/** The button that was clicked goes away with the filters: the focus moves to the count, which says what is listed now. */
function clearFilters(): void {
  view.value = { ...defaultView(), sort: view.value.sort };
  countLine.value?.focus();
}

const COLUMNS: { key: ProjectSortKey; label: string; class: string }[] = [
  { key: "group", label: "Grupo", class: "w-20 @4xl:w-32" },
  { key: "live", label: "No ar", class: "w-[4.625rem] @4xl:w-32" },
  { key: "created", label: "Criado em", class: "w-25 @4xl:w-32" },
];
const sortBy = (key: ProjectSortKey) => (view.value.sort = nextSort(view.value.sort, key));
const ariaSort = (key: ProjectSortKey) => (view.value.sort.key !== key ? undefined : view.value.sort.dir === "asc" ? "ascending" : "descending");
const sortIcon = (key: ProjectSortKey) => (view.value.sort.key !== key ? ArrowUpDownIcon : view.value.sort.dir === "asc" ? ArrowUpIcon : ArrowDownIcon);
const sortButton = "-mx-1 inline-flex h-8 cursor-pointer items-center gap-1 rounded-sm px-1 outline-none focus-visible:ring-3 focus-visible:ring-ring/50";
const sortIconClass = (key: ProjectSortKey) => ["size-3.5 shrink-0", view.value.sort.key === key ? "text-primary" : "text-muted-foreground/60"];

/** The same sorting as one control, for the card list, which has no column headers. */
const SORT_OPTIONS = [
  { value: "-criacao", label: "Mais novos" },
  { value: "criacao", label: "Mais antigos" },
  { value: "nome", label: "Nome A–Z" },
  { value: "-nome", label: "Nome Z–A" },
  { value: "grupo", label: "Grupo A–Z" },
  { value: "-grupo", label: "Grupo Z–A" },
  { value: "no-ar", label: "No ar primeiro" },
  { value: "-no-ar", label: "Nada publicado primeiro" },
];
const sortChoice = computed({
  get: () => sortParam(view.value.sort),
  set: (value: string) => (view.value.sort = parseSort(value) ?? view.value.sort),
});

const createOpen = ref(false);
const created = ref<CreatedProject | null>(null);
const showToken = ref(false);

const { defineField, handleSubmit, errors, resetForm, setFieldError } = useForm({
  validationSchema: zodForm(createProjectSchema),
  initialValues: { name: "", group: "", slug: "" },
});
const [name, nameAttrs] = defineField("name");
const [group, groupAttrs] = defineField("group");
const [slug, slugAttrs] = defineField("slug");
/** Any project's canonical URL gives the site base for the address preview. */
const anySiteUrl = computed(() => projects.data.value?.find((p) => p.siteUrl)?.siteUrl ?? null);
/** Offered unless every listed project comes from a server without site slugs (no short ids). */
const supportsSlug = computed(() => {
  const list = projects.data.value ?? [];
  return list.length === 0 || list.some((p) => p.siteShortId);
});

const create = useAction({
  run: (input: { name?: string; group?: string; slug?: string }) => api.createProject(input),
  success: "Projeto criado",
  invalidate: () => [keys.projects],
  onSuccess: (result) => {
    created.value = result;
    showToken.value = false;
  },
});

const submit = handleSubmit(async (values) => {
  try {
    await create.mutateAsync(values);
  } catch (error) {
    if (isApiError(error) && error.code.startsWith("site_slug_")) setFieldError("slug", describeError(error).title.replace(/\.$/, ""));
  }
});

function openCreate(): void {
  resetForm();
  created.value = null;
  createOpen.value = true;
}

// Bulk: only "definir grupo". Deleting stays one project at a time, behind its typed-id confirmation.
const selection = useSelection(() => visible.value.map((p) => p.id));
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

    <!-- The list follows its own width, not the window's: cards when narrow, the table when every column fits. -->
    <div class="@container grid gap-3">
      <div v-if="projects.isPending.value || total > 0" class="grid grid-cols-2 gap-2 @xl:flex @xl:items-center">
        <div class="relative col-span-2 min-w-0 @xl:max-w-sm @xl:flex-1">
          <SearchIcon class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" aria-hidden="true" />
          <Input v-model="view.search" type="search" placeholder="Nome, id, grupo ou endereço" aria-label="Buscar projetos" class="pl-8" />
        </div>
        <Select v-model="view.status">
          <SelectTrigger aria-label="Situação" class="w-full min-w-0 @xl:w-auto" :class="view.status !== 'all' ? 'border-primary' : ''">
            <SelectValue class="min-w-0"><span class="truncate">{{ view.status === "all" ? "Situação" : STATUS_LABEL[view.status] }}</span></SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem v-for="(label, value) in STATUS_LABEL" :key="value" :value="value">{{ label }}</SelectItem>
          </SelectContent>
        </Select>
        <Select v-model="groupFilter">
          <SelectTrigger aria-label="Grupo" class="w-full min-w-0 @xl:w-auto @xl:max-w-44" :class="groupFilter !== ALL_GROUPS ? 'border-primary' : ''">
            <SelectValue class="min-w-0"><span class="truncate">{{ groupFilter === ALL_GROUPS ? "Grupo" : groupFilter === NO_GROUP ? "Sem grupo" : groupFilter }}</span></SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem :value="ALL_GROUPS">Todos</SelectItem>
            <SelectItem :value="NO_GROUP">Sem grupo</SelectItem>
            <SelectItem v-for="g in groups" :key="g" :value="g">{{ g }}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div v-if="total > 0" class="flex min-h-6 items-center gap-2 px-1 text-sm">
        <p ref="count-line" tabindex="-1" class="text-muted-foreground tabular-nums outline-none" aria-live="polite">{{ countLabel }}</p>
        <Button v-if="isFiltered && visible.length > 0" size="xs" variant="ghost" @click="clearFilters"><XIcon aria-hidden="true" />Limpar filtros</Button>
      </div>

      <QueryState
        :loading="projects.isPending.value"
        :error="projects.error.value"
        :empty="visible.length === 0"
        :empty-title="total > 0 ? 'Nenhum projeto encontrado' : 'Nenhum projeto ainda'"
        :empty-text="total > 0 ? 'Nenhum projeto corresponde à busca e aos filtros.' : 'Crie o primeiro projeto para enviar um artefato e gerar um preview.'"
        :rows="5"
        @retry="projects.refetch()"
      >
        <template #empty-action>
          <Button v-if="total > 0" size="sm" variant="outline" @click="clearFilters"><XIcon aria-hidden="true" />Limpar filtros</Button>
          <Button v-else size="sm" variant="outline" @click="openCreate"><PlusIcon aria-hidden="true" />Criar projeto</Button>
        </template>
        <!-- Narrow: one card per project. -->
        <div class="grid gap-2 @xl:hidden">
          <div class="flex items-center justify-between gap-2 pl-1">
            <SelectBox class="shrink-0" :model-value="selection.allState.value" label="Selecionar todos os projetos visíveis" text="Selecionar todos" @update:model-value="selection.toggleAll()" />
            <Select v-model="sortChoice">
              <SelectTrigger aria-label="Ordenar projetos" class="min-w-0 max-sm:gap-1.5 max-sm:px-2"><ArrowUpDownIcon aria-hidden="true" /><SelectValue class="min-w-0"><span class="truncate">{{ SORT_OPTIONS.find((o) => o.value === sortChoice)?.label }}</span></SelectValue></SelectTrigger>
              <SelectContent align="end">
                <SelectItem v-for="option in SORT_OPTIONS" :key="option.value" :value="option.value">{{ option.label }}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <ul class="grid gap-2" aria-label="Projetos">
            <li v-for="p in visible" :key="p.id" class="bg-card relative grid gap-1.5 rounded-lg border p-3 text-sm has-[a:focus-visible]:ring-3 has-[a:focus-visible]:ring-ring/50" :class="selection.has(p.id) ? 'border-primary' : ''">
              <div class="flex min-w-0 items-center gap-2">
                <SelectBox :model-value="selection.has(p.id)" :label="`Selecionar ${p.name || p.id}`" class="relative z-10 -my-2.5 shrink-0" @update:model-value="selection.set(p.id, $event)" />
                <RouterLink :to="{ name: 'project-releases', params: { id: p.id } }" class="min-w-0 flex-1 truncate font-medium outline-none after:absolute after:inset-0 after:content-['']">
                  {{ p.name || "Sem nome" }}
                </RouterLink>
                <span v-if="p.group" class="bg-muted text-muted-foreground max-w-2/5 shrink-0 truncate rounded-full px-2 py-0.5 text-xs">{{ p.group }}</span>
              </div>
              <!-- Only the copy button is above the card's stretched link; a tap on the id itself still opens the project. -->
              <CopyValue :value="p.id" :label="`Copiar id de ${p.name || p.id}`" class="text-muted-foreground max-sm:-my-1.5 [&_button]:relative [&_button]:z-10" />
              <!-- Above the card's stretched link, so the address opens, copies and unfolds on its own. -->
              <SiteAddresses :site-url="p.siteUrl" :site-urls="p.siteUrls" :subject="p.name || p.id" class="relative z-10" />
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
        </div>
        <div class="bg-card hidden overflow-hidden rounded-lg border @xl:block">
          <!-- Fixed columns: name and address share what the short ones leave, and truncate instead of widening the table. -->
          <Table class="table-fixed">
            <TableHeader>
              <TableRow class="hover:bg-transparent">
                <TableHead class="w-9 pl-3"><SelectBox class="align-middle" :model-value="selection.allState.value" label="Selecionar todos os projetos visíveis" @update:model-value="selection.toggleAll()" /></TableHead>
                <TableHead :aria-sort="ariaSort('name')"><button type="button" :class="sortButton" @click="sortBy('name')">Nome<component :is="sortIcon('name')" :class="sortIconClass('name')" aria-hidden="true" /></button></TableHead>
                <TableHead class="w-38 @2xl:w-[30%] @4xl:w-auto">Site</TableHead>
                <TableHead v-for="column in COLUMNS" :key="column.key" :aria-sort="ariaSort(column.key)" :class="column.class">
                  <button type="button" :class="sortButton" @click="sortBy(column.key)">{{ column.label }}<component :is="sortIcon(column.key)" :class="sortIconClass(column.key)" aria-hidden="true" /></button>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="p in visible" :key="p.id" :data-state="selection.has(p.id) ? 'selected' : undefined">
                <TableCell class="py-1.5 pl-3"><SelectBox class="align-middle" :model-value="selection.has(p.id)" :label="`Selecionar ${p.name || p.id}`" @update:model-value="selection.set(p.id, $event)" /></TableCell>
                <TableCell class="py-1.5">
                  <RouterLink :to="{ name: 'project-releases', params: { id: p.id } }" :title="p.name ?? undefined" class="hover:text-primary block truncate font-medium underline-offset-4 hover:underline">
                    {{ p.name || "Sem nome" }}
                  </RouterLink>
                  <CopyValue :value="p.id" :label="`Copiar id de ${p.name || p.id}`" class="text-muted-foreground -my-0.5 flex" />
                </TableCell>
                <TableCell class="py-1.5">
                  <SiteAddressCell v-if="p.siteUrl" :site-url="p.siteUrl" :site-urls="p.siteUrls" :subject="p.name || p.id" />
                  <span v-else class="text-muted-foreground">—</span>
                </TableCell>
                <TableCell class="truncate py-1.5" :title="p.group ?? undefined">{{ p.group ?? "—" }}</TableCell>
                <TableCell class="py-1.5 whitespace-normal">
                  <template v-if="p.live">
                    <span class="flex items-center gap-1.5" :title="p.live.digest"><span class="bg-success size-1.5 rounded-full" aria-hidden="true" />#{{ p.live.seq }}</span>
                    <code class="text-muted-foreground hidden font-mono text-xs @4xl:block" :title="p.live.digest">{{ shortDigest(p.live.digest) }}</code>
                  </template>
                  <span v-else class="text-muted-foreground block text-xs">nada publicado</span>
                </TableCell>
                <TableCell class="py-1.5" :title="formatDateTime(p.createdAt)">
                  {{ formatDate(p.createdAt) }}
                  <span class="text-muted-foreground block text-xs">{{ formatHourMinute(p.createdAt) }}</span>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </QueryState>
    </div>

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
            <DialogDescription>O nome é só para você se orientar. O grupo soma o uso de recursos de projetos relacionados. O endereço pode ser definido depois.</DialogDescription>
          </DialogHeader>
          <form id="create-project" class="grid gap-4" novalidate @submit="submit">
            <FormField id="project-name" v-slot="{ describedby, invalid }" label="Nome" :error="errors.name" hint="Opcional, até 64 caracteres. Ex.: Loja do Zé">
              <Input id="project-name" v-model="name" v-bind="nameAttrs" autocomplete="off" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
            <FormField id="project-group" v-slot="{ describedby, invalid }" label="Grupo" :error="errors.group" hint="Opcional. Letras minúsculas, dígitos e hífens. Ex.: clinicare">
              <Input id="project-group" v-model="group" v-bind="groupAttrs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
            <SiteSlugField v-if="supportsSlug" id="project-slug" v-model="slug" :field-attrs="slugAttrs" :error="errors.slug" :site-url="anySiteUrl" />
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
              <dd class="min-w-0"><SiteAddresses :site-url="created.siteUrl" :site-urls="created.siteUrls" /></dd>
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
