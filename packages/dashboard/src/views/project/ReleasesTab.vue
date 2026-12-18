<script setup lang="ts">
import { EyeIcon, RocketIcon, Undo2Icon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed } from "vue";
import { useRouter } from "vue-router";
import { isApiError } from "@/api";
import ArtifactUploader from "@/components/ArtifactUploader.vue";
import DigestText from "@/components/DigestText.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import RolloutPanel from "@/components/RolloutPanel.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useProjectRuntime } from "@/composables/queries";
import { useReleaseActions } from "@/composables/release-actions";
import { publishSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { formatDateTime } from "@/lib/format";

const props = defineProps<{ id: string }>();
const router = useRouter();
const { releases, publish, rollback, publishMutation, rollbackMutation, trackedRollout } = useReleaseActions(() => props.id);
const runtime = useProjectRuntime(() => props.id);
const runtimeAvailable = computed(() => !(isApiError(runtime.error.value) && runtime.error.value.code === "runtime_unavailable"));
const rolloutId = computed(() => trackedRollout.value ?? runtime.data.value?.lastRollout?.rolloutId ?? null);
const current = computed(() => releases.data.value?.current ?? null);
const busy = computed(() => publishMutation.isPending.value || rollbackMutation.isPending.value);

const { defineField, handleSubmit, errors, resetForm } = useForm({
  validationSchema: zodForm(publishSchema),
  initialValues: { digest: "", direct: false },
});
const [digest, digestAttrs] = defineField("digest");
const [direct] = defineField("direct");
const submitPublish = handleSubmit(async (values) => {
  await publish(values.digest, { direct: values.direct });
  resetForm();
});

const ACTIONS: Record<string, string> = { publish: "publicação", rollback: "reversão" };
/** Seqs of the newest history entry of each digest: one rollback button per version. */
const newestOfDigest = computed(() => {
  const seen = new Set<string>();
  const seqs = new Set<number>();
  for (const h of releases.data.value?.history ?? []) {
    if (!seen.has(h.digest)) seqs.add(h.seq);
    seen.add(h.digest);
  }
  return seqs;
});
const SOURCES: Record<string, string> = { preview: "via preview", direct: "direta" };

function previewOf(d: string): void {
  void router.push({ name: "project-previews", params: { id: props.id }, query: { digest: d } });
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <section class="bg-card grid gap-3 rounded-lg border p-4">
      <SectionHeader title="Em produção" />
      <QueryState :loading="releases.isPending.value" :error="releases.error.value" :rows="1" @retry="releases.refetch()">
        <div v-if="!current" class="text-muted-foreground text-sm">Nada publicado ainda. Envie um artefato, gere um preview e publique depois da aprovação.</div>
        <dl v-else class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
          <dt class="text-muted-foreground">Digest</dt>
          <dd><DigestText :digest="current.digest" full /></dd>
          <dt class="text-muted-foreground">Release</dt>
          <dd class="tabular-nums">#{{ current.seq }}, desde {{ formatDateTime(current.at) }}</dd>
          <template v-if="runtimeAvailable && runtime.data.value?.production">
            <dt class="text-muted-foreground">Instância</dt>
            <dd class="flex items-center gap-2">
              <StateBadge :state="runtime.data.value.production.state" />
              <span class="text-muted-foreground">{{ runtime.data.value.production.dynamic ? "app dinâmico" : "site estático" }}</span>
            </dd>
          </template>
        </dl>
      </QueryState>
      <div v-if="rolloutId" class="border-t pt-3">
        <h3 class="mb-2 text-sm font-medium">{{ trackedRollout ? "Implantação" : "Última implantação" }}</h3>
        <RolloutPanel :project-id="id" :rollout-id="rolloutId" />
      </div>
    </section>

    <section class="bg-card grid gap-3 rounded-lg border p-4">
      <SectionHeader
        title="Enviar artefato"
        description="Escolha a pasta compilada (por exemplo dist/). Nada fica público até você criar um preview ou publicar."
      />
      <ArtifactUploader :project-id="id">
        <template #actions="{ result }">
          <Button size="sm" @click="previewOf(result.digest)"><EyeIcon aria-hidden="true" />Criar preview</Button>
          <Button size="sm" variant="outline" :disabled="busy" @click="publish(result.digest, { direct: true })">
            <RocketIcon aria-hidden="true" />Publicar direto
          </Button>
        </template>
      </ArtifactUploader>
    </section>

    <section class="bg-card grid gap-3 rounded-lg border p-4">
      <SectionHeader title="Publicar um digest" description="Publica exatamente o artefato desse digest; nada é recompilado." />
      <form class="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-start" novalidate @submit="submitPublish">
        <FormField id="publish-digest" v-slot="{ describedby, invalid }" label="Digest" :error="errors.digest">
          <Input id="publish-digest" v-model="digest" v-bind="digestAttrs" class="font-mono text-xs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
        </FormField>
        <Button type="submit" class="sm:mt-5.5" :disabled="busy"><RocketIcon aria-hidden="true" />Publicar</Button>
        <div class="flex items-center gap-2 sm:col-span-2">
          <Checkbox id="publish-direct" :model-value="direct" @update:model-value="direct = $event === true" />
          <Label for="publish-direct" class="font-normal">Publicação direta, sem preview (só a pedido do cliente ou para correção urgente)</Label>
        </div>
      </form>
    </section>

    <section class="grid gap-3">
      <SectionHeader title="Histórico" description="As 50 mudanças mais recentes. Reverter só vale para versões que já estiveram no ar." />
      <QueryState
        :loading="releases.isPending.value"
        :error="releases.error.value"
        :empty="(releases.data.value?.history.length ?? 0) === 0"
        empty-title="Sem histórico"
        empty-text="A primeira publicação aparece aqui."
        @retry="releases.refetch()"
      >
        <!-- Phones: one card per change, its action in the card. -->
        <ol class="grid gap-2 md:hidden" aria-label="Histórico de releases">
          <li v-for="h in releases.data.value?.history ?? []" :key="h.seq" class="bg-card grid gap-2 rounded-lg border p-3 text-sm">
            <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <p>
                <span class="font-medium tabular-nums">#{{ h.seq }}</span>
                {{ ACTIONS[h.action] ?? h.action }}
                <span v-if="h.action === 'publish'" class="text-muted-foreground text-xs">{{ SOURCES[h.source] ?? h.source }}</span>
              </p>
              <span class="text-muted-foreground text-xs">{{ formatDateTime(h.at) }}</span>
            </div>
            <DigestText :digest="h.digest" />
            <p v-if="h.seq === current?.seq" class="text-success text-xs font-medium">no ar</p>
            <Button v-else-if="h.digest !== current?.digest && newestOfDigest.has(h.seq)" size="sm" variant="outline" class="w-full" :disabled="busy" @click="rollback(h.digest)">
              <Undo2Icon aria-hidden="true" />Reverter para esta
            </Button>
          </li>
        </ol>
        <div class="bg-card hidden overflow-x-auto rounded-lg border md:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead class="w-16">#</TableHead>
                <TableHead>Ação</TableHead>
                <TableHead>Digest</TableHead>
                <TableHead>Quando</TableHead>
                <TableHead class="text-right"><span class="sr-only">Ações</span></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow v-for="h in releases.data.value?.history ?? []" :key="h.seq">
                <TableCell class="tabular-nums">{{ h.seq }}</TableCell>
                <TableCell>
                  {{ ACTIONS[h.action] ?? h.action }}
                  <span v-if="h.action === 'publish'" class="text-muted-foreground text-xs">{{ SOURCES[h.source] ?? h.source }}</span>
                </TableCell>
                <TableCell><DigestText :digest="h.digest" /></TableCell>
                <TableCell class="text-muted-foreground whitespace-nowrap">{{ formatDateTime(h.at) }}</TableCell>
                <TableCell class="text-right">
                  <span v-if="h.seq === current?.seq" class="text-success text-xs font-medium">no ar</span>
                  <Button v-else-if="h.digest !== current?.digest && newestOfDigest.has(h.seq)" size="xs" variant="outline" :disabled="busy" @click="rollback(h.digest)">
                    <Undo2Icon aria-hidden="true" />Reverter para esta
                  </Button>
                </TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </QueryState>
    </section>
  </div>
</template>
