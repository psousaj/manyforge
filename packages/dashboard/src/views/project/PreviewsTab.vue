<script setup lang="ts">
import { EllipsisIcon, ExternalLinkIcon, LinkIcon, PlusIcon, RocketIcon, RotateCwIcon, ShieldOffIcon, Trash2Icon, UploadIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { toast } from "vue-sonner";
import { api } from "@/api";
import type { CreatedPreview, PreviewRow, UploadedArtifact } from "@/api/schemas";
import ArtifactUploader from "@/components/ArtifactUploader.vue";
import BulkBar from "@/components/BulkBar.vue";
import CopyButton from "@/components/CopyButton.vue";
import DigestText from "@/components/DigestText.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import SelectBox from "@/components/SelectBox.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { keys, useAction, usePreviews, useProjectRuntime } from "@/composables/queries";
import { useReleaseActions } from "@/composables/release-actions";
import { useBulkRun, useSelection } from "@/composables/selection";
import { MAX_PREVIEW_HOURS, createPreviewSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { outdatedPreviewDigests } from "@/lib/egress";
import { toastError } from "@/lib/errors";
import { listForConfirm } from "@/lib/bulk";
import { formatRelative, shortDigest } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";

const props = defineProps<{ id: string }>();
const route = useRoute();
const router = useRouter();
const confirm = useConfirmStore();
const previews = usePreviews(() => props.id);
const { publish, releases } = useReleaseActions(() => props.id);
const liveDigest = computed(() => releases.data.value?.current?.digest ?? null);
const invalidate = () => [keys.previews(props.id), keys.runtime(props.id), keys.serverRuntime] as const;

/** A preview the API can address (older rows may have no stored id). */
type Addressable = PreviewRow & { previewId: string };
const sorted = computed(() => previews.data.value ?? []);
const isExpired = (p: PreviewRow) => new Date(p.expiresAt).getTime() <= Date.now();
const addressable = (p: PreviewRow): p is Addressable => p.previewId !== null;

// Create (optionally after uploading: the MCP's deploy_preview) --------------------------------------

const createOpen = ref(false);
const withUpload = ref(false);
const created = ref<CreatedPreview | null>(null);
const { defineField, handleSubmit, errors, resetForm, setFieldValue } = useForm({
  validationSchema: zodForm(createPreviewSchema),
  initialValues: { digest: "", ttlHours: 24, slug: "" },
});
const [digest, digestAttrs] = defineField("digest");
const [ttlHours, ttlAttrs] = defineField("ttlHours");
const [slug, slugAttrs] = defineField("slug");

const create = useAction({
  run: (input: { digest: string; ttlSeconds: number; slug?: string }) => api.createPreview(props.id, input),
  success: "Preview criado",
  invalidate,
  onSuccess: (result) => (created.value = result),
});
const submit = handleSubmit((values) => create.mutateAsync(values).catch(() => undefined));

function openCreate(options: { digest?: string; upload?: boolean } = {}): void {
  resetForm({ values: { digest: options.digest ?? "", ttlHours: 24, slug: "" } });
  withUpload.value = options.upload === true;
  created.value = null;
  createOpen.value = true;
}

function onUploaded(result: UploadedArtifact): void {
  setFieldValue("digest", result.digest);
  withUpload.value = false;
}

onMounted(() => {
  const d = route.query.digest;
  if (typeof d === "string" && d) {
    openCreate({ digest: d });
    void router.replace({ query: {} });
  }
});

// Row actions ---------------------------------------------------------------------------------------

const restart = useAction({
  run: (previewId: string) => api.restartPreview(props.id, previewId),
  success: "Preview reiniciando",
  invalidate,
});
const revoke = useAction({
  run: (previewId: string) => api.revokePreviewAccess(props.id, previewId),
  success: "Links de acesso revogados",
  invalidate,
});
const remove = useAction({
  run: (previewId: string) => api.deletePreview(props.id, previewId),
  success: "Preview apagado",
  invalidate,
});

async function freshAccessUrl(previewId: string): Promise<string> {
  const preview = await api.getPreview(props.id, previewId);
  if (!preview.accessUrl) throw new Error("sem link de acesso");
  return preview.accessUrl;
}

/** The list does not carry access links; a fresh one is minted on demand (it is a credential). */
async function openPreview(p: Addressable): Promise<void> {
  try {
    window.open(await freshAccessUrl(p.previewId), "_blank", "noopener,noreferrer");
  } catch (error) {
    toastError(error);
  }
}

async function copyAccessLink(p: Addressable): Promise<void> {
  try {
    await navigator.clipboard.writeText(await freshAccessUrl(p.previewId));
    toast.success("Link de acesso copiado");
  } catch (error) {
    toastError(error);
  }
}

async function askRevoke(p: Addressable): Promise<void> {
  const ok = await confirm.ask({
    title: "Revogar os links de acesso?",
    description: `Todo link ?k= já enviado de ${p.previewId} para de funcionar. O preview continua existindo e aprovado; gere um novo link para quem ainda precisa ver.`,
    confirmLabel: "Revogar links",
    destructive: true,
  });
  if (ok) await revoke.mutateAsync(p.previewId).catch(() => undefined);
}

async function askDelete(p: Addressable): Promise<void> {
  const ok = await confirm.ask({
    title: "Apagar este preview?",
    description: `O endereço ${p.url ?? p.previewId} para de funcionar e a aprovação de ${shortDigest(p.digest)} é retirada. Não dá para desfazer.`,
    confirmLabel: "Apagar preview",
    destructive: true,
  });
  if (ok) await remove.mutateAsync(p.previewId).catch(() => undefined);
}

/** A running preview whose VM has the project's previous internet access: the server replaces it on restart. */
const runtime = useProjectRuntime(() => props.id);
const outdatedDigests = computed(() => outdatedPreviewDigests(runtime.data.value));
const canRestart = (p: PreviewRow) =>
  p.instance !== null && (["paused", "failed", "unavailable"].includes(p.instance.state) || (p.instance.state === "ready" && outdatedDigests.value.has(p.digest)));

// Bulk -------------------------------------------------------------------------------------------------

const selectable = computed(() => sorted.value.filter(addressable).map((p) => p.previewId));
const selection = useSelection(selectable);
const bulk = useBulkRun();
const chosen = computed(() => sorted.value.filter((p): p is Addressable => addressable(p) && selection.has(p.previewId)));
const restartable = computed(() => chosen.value.filter((p) => canRestart(p) && !isExpired(p)));

async function bulkAction(action: "delete" | "revoke_access" | "restart"): Promise<void> {
  const targets = action === "restart" ? restartable.value : chosen.value;
  const ids = targets.map((p) => p.previewId);
  if (ids.length === 0) return;
  if (action !== "restart") {
    const ok = await confirm.ask(
      action === "delete"
        ? {
            title: ids.length === 1 ? "Apagar 1 preview?" : `Apagar ${ids.length} previews?`,
            description: `Os endereços param de funcionar e as aprovações desses digests são retiradas. Não dá para desfazer.\n\n${listForConfirm(ids)}`,
            confirmLabel: "Apagar previews",
            destructive: true,
          }
        : {
            title: ids.length === 1 ? "Revogar os links de 1 preview?" : `Revogar os links de ${ids.length} previews?`,
            description: `Todo link ?k= já enviado desses previews para de funcionar. Eles continuam existindo e aprovados.\n\n${listForConfirm(ids)}`,
            confirmLabel: "Revogar links",
            destructive: true,
          },
    );
    if (!ok) return;
  }
  const words = { delete: ["Apagados", "Apagando"], revoke_access: ["Links revogados", "Revogando links de"], restart: ["Reiniciados", "Reiniciando"] } as const;
  await bulk.run({
    verb: words[action][0],
    progress: words[action][1],
    ids,
    send: (batch) => api.batchPreviews(props.id, action, batch),
    invalidate: invalidate(),
    onSucceeded: (done) => selection.remove(done),
  });
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-4">
    <SectionHeader title="Previews" description="Endereços temporários para o cliente aprovar uma versão antes da publicação.">
      <Button size="sm" variant="outline" @click="openCreate({ upload: true })"><UploadIcon aria-hidden="true" />Enviar e criar preview</Button>
      <Button size="sm" @click="openCreate()"><PlusIcon aria-hidden="true" />Criar preview</Button>
    </SectionHeader>

    <QueryState
      :loading="previews.isPending.value"
      :error="previews.error.value"
      :empty="sorted.length === 0"
      empty-title="Nenhum preview"
      empty-text="Crie um preview a partir de um digest enviado para o cliente aprovar."
      @retry="previews.refetch()"
    >
      <div class="grid gap-3">
        <div v-if="selectable.length > 0" class="flex items-center gap-3 px-1">
          <SelectBox :model-value="selection.allState.value" label="Selecionar todos os previews" text="Selecionar todos" @update:model-value="selection.toggleAll()" />
        </div>

        <!-- Phones and small tablets: one card per preview, its actions in the card. -->
        <ul class="grid gap-2 md:hidden" aria-label="Previews">
          <li
            v-for="(p, index) in sorted"
            :key="p.previewId ?? `legacy-${index}`"
            class="bg-card grid gap-2 rounded-lg border p-3 text-sm"
            :class="[isExpired(p) ? 'opacity-70' : '', addressable(p) && selection.has(p.previewId) ? 'border-primary ring-primary/30 ring-2' : '']"
          >
            <div class="flex min-w-0 items-start gap-2">
              <SelectBox v-if="addressable(p)" :model-value="selection.has(p.previewId)" :label="`Selecionar ${p.previewId}`" class="-my-2.5 -ml-1 shrink-0" @update:model-value="selection.set(p.previewId, $event)" />
              <div class="min-w-0 flex-1">
                <template v-if="addressable(p)">
                  <p class="truncate font-medium">{{ p.previewId }}</p>
                  <p class="text-muted-foreground truncate font-mono text-xs" :title="p.url ?? undefined">{{ p.url }}</p>
                </template>
                <p v-else class="text-muted-foreground">Preview antigo sem id (expira sozinho)</p>
              </div>
              <StateBadge :state="isExpired(p) ? 'expired' : (p.instance?.state ?? 'static')" />
            </div>
            <div class="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <DigestText :digest="p.digest" />
              <span v-if="p.digest === liveDigest" class="text-success font-medium">no ar</span>
              <span>expira {{ formatRelative(p.expiresAt) }}</span>
            </div>
            <div v-if="addressable(p)" class="flex flex-wrap items-center justify-end gap-2 border-t pt-2">
              <Button v-if="!isExpired(p)" size="sm" variant="outline" class="flex-1" @click="openPreview(p)">
                <ExternalLinkIcon aria-hidden="true" />Abrir
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger as-child>
                  <Button size="sm" variant="outline" :aria-label="`Mais ações de ${p.previewId}`"><EllipsisIcon aria-hidden="true" />Ações</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem v-if="p.digest !== liveDigest" @select="publish(p.digest)"><RocketIcon aria-hidden="true" />Publicar este digest</DropdownMenuItem>
                  <DropdownMenuItem v-if="!isExpired(p)" @select="copyAccessLink(p)"><LinkIcon aria-hidden="true" />Copiar link de acesso</DropdownMenuItem>
                  <DropdownMenuItem v-if="canRestart(p) && !isExpired(p)" @select="restart.mutate(p.previewId)"><RotateCwIcon aria-hidden="true" />Reiniciar instância</DropdownMenuItem>
                  <DropdownMenuItem v-if="!isExpired(p)" @select="askRevoke(p)"><ShieldOffIcon aria-hidden="true" />Revogar links de acesso</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" @select="askDelete(p)"><Trash2Icon aria-hidden="true" />Apagar preview</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </li>
        </ul>

        <div class="bg-card hidden overflow-x-auto rounded-lg border md:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead class="w-10"><span class="sr-only">Seleção</span></TableHead>
                <TableHead>Preview</TableHead>
                <TableHead>Digest</TableHead>
                <TableHead>Instância</TableHead>
                <TableHead>Expira</TableHead>
                <TableHead class="text-right"><span class="sr-only">Ações</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow
                v-for="(p, index) in sorted"
                :key="p.previewId ?? `legacy-${index}`"
                :class="isExpired(p) ? 'opacity-60' : ''"
                :data-state="addressable(p) && selection.has(p.previewId) ? 'selected' : undefined"
              >
                <TableCell>
                  <SelectBox v-if="addressable(p)" :model-value="selection.has(p.previewId)" :label="`Selecionar ${p.previewId}`" @update:model-value="selection.set(p.previewId, $event)" />
                </TableCell>
                <TableCell class="max-w-72">
                  <template v-if="addressable(p)">
                    <p class="truncate font-medium">{{ p.previewId }}</p>
                    <p class="text-muted-foreground truncate font-mono text-xs">{{ p.url }}</p>
                  </template>
                  <p v-else class="text-muted-foreground text-sm">Preview antigo sem id (expira sozinho)</p>
                </TableCell>
                <TableCell>
                  <DigestText :digest="p.digest" />
                  <span v-if="p.digest === liveDigest" class="text-success ml-1 text-xs font-medium">no ar</span>
                </TableCell>
                <TableCell><StateBadge :state="isExpired(p) ? 'expired' : (p.instance?.state ?? 'static')" /></TableCell>
                <TableCell class="text-muted-foreground whitespace-nowrap">{{ formatRelative(p.expiresAt) }}</TableCell>
                <TableCell class="text-right">
                  <div v-if="addressable(p)" class="flex items-center justify-end gap-1">
                    <Button v-if="!isExpired(p)" size="xs" variant="outline" @click="openPreview(p)">
                      <ExternalLinkIcon aria-hidden="true" />Abrir
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger as-child>
                        <Button size="icon-xs" variant="ghost" :aria-label="`Mais ações de ${p.previewId}`"><EllipsisIcon aria-hidden="true" /></Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem v-if="p.digest !== liveDigest" @select="publish(p.digest)">
                          <RocketIcon aria-hidden="true" />Publicar este digest
                        </DropdownMenuItem>
                        <DropdownMenuItem v-if="!isExpired(p)" @select="copyAccessLink(p)">
                          <LinkIcon aria-hidden="true" />Copiar link de acesso
                        </DropdownMenuItem>
                        <DropdownMenuItem v-if="canRestart(p) && !isExpired(p)" @select="restart.mutate(p.previewId)">
                          <RotateCwIcon aria-hidden="true" />Reiniciar instância
                        </DropdownMenuItem>
                        <DropdownMenuItem v-if="!isExpired(p)" @select="askRevoke(p)">
                          <ShieldOffIcon aria-hidden="true" />Revogar links de acesso
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" @select="askDelete(p)">
                          <Trash2Icon aria-hidden="true" />Apagar preview
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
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
      <Button size="sm" variant="outline" :disabled="restartable.length === 0" :title="restartable.length === 0 ? 'Nenhum selecionado está pausado, com falha ou indisponível' : undefined" @click="bulkAction('restart')">
        <RotateCwIcon aria-hidden="true" />Reiniciar{{ restartable.length ? ` (${restartable.length})` : "" }}
      </Button>
      <Button size="sm" variant="outline" @click="bulkAction('revoke_access')"><ShieldOffIcon aria-hidden="true" />Revogar acesso</Button>
      <Button size="sm" variant="destructive" @click="bulkAction('delete')"><Trash2Icon aria-hidden="true" />Apagar</Button>
    </BulkBar>

    <Dialog v-model:open="createOpen">
      <DialogContent class="sm:max-w-lg">
        <template v-if="!created">
          <DialogHeader>
            <DialogTitle>{{ withUpload ? "Enviar e criar preview" : "Criar preview" }}</DialogTitle>
            <DialogDescription>
              O link de acesso é uma credencial até expirar: envie só para quem vai aprovar.
            </DialogDescription>
          </DialogHeader>
          <div v-if="withUpload" class="grid gap-2 rounded-md border p-3">
            <p class="text-sm font-medium">1. Envie o artefato</p>
            <ArtifactUploader :project-id="id" @uploaded="onUploaded" />
          </div>
          <form id="create-preview" class="grid gap-4" novalidate @submit="submit">
            <FormField id="preview-digest" v-slot="{ describedby, invalid }" label="Digest" :error="errors.digest">
              <Input id="preview-digest" v-model="digest" v-bind="digestAttrs" class="font-mono text-xs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
            <div class="grid gap-4 sm:grid-cols-2">
              <FormField id="preview-ttl" v-slot="{ describedby, invalid }" label="Validade (horas)" :error="errors.ttlHours" :hint="`De 1 a ${MAX_PREVIEW_HOURS}`">
                <Input id="preview-ttl" v-model="ttlHours" v-bind="ttlAttrs" type="number" min="1" :max="MAX_PREVIEW_HOURS" inputmode="numeric" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
              <FormField id="preview-slug" v-slot="{ describedby, invalid }" label="Endereço" :error="errors.slug" hint="Opcional. Ex.: loja-do-ze">
                <Input id="preview-slug" v-model="slug" v-bind="slugAttrs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
            </div>
            <p class="text-muted-foreground text-xs">Um endereço fica reservado para sempre a este projeto.</p>
          </form>
          <DialogFooter>
            <Button variant="outline" @click="createOpen = false">Cancelar</Button>
            <Button type="submit" form="create-preview" :disabled="create.isPending.value || !digest">Criar preview</Button>
          </DialogFooter>
        </template>
        <template v-else>
          <DialogHeader>
            <DialogTitle>Preview criado</DialogTitle>
            <DialogDescription>Envie o link de acesso para quem vai aprovar. Ele vale até {{ formatRelative(created.expiresAt) }}.</DialogDescription>
          </DialogHeader>
          <div class="grid gap-2 text-sm">
            <div class="flex items-center gap-1">
              <code class="bg-muted min-w-0 flex-1 rounded px-2 py-1.5 font-mono text-xs break-all">{{ created.accessUrl }}</code>
              <CopyButton :value="created.accessUrl" label="Copiar link de acesso" />
            </div>
            <p v-if="created.instance" class="flex items-center gap-2">Instância <StateBadge :state="created.instance.state" /></p>
          </div>
          <DialogFooter>
            <Button as="a" :href="created.accessUrl" target="_blank" rel="noopener noreferrer" variant="outline">
              <ExternalLinkIcon aria-hidden="true" />Abrir
            </Button>
            <Button @click="createOpen = false">Concluir</Button>
          </DialogFooter>
        </template>
      </DialogContent>
    </Dialog>
  </div>
</template>
