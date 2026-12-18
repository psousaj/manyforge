<script setup lang="ts">
import { DatabaseIcon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, watch } from "vue";
import { api } from "@/api";
import CopyButton from "@/components/CopyButton.vue";
import FormField from "@/components/FormField.vue";
import MeterBar from "@/components/MeterBar.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { keys, useAction, useDatabase } from "@/composables/queries";
import { databaseQuotaSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { formatBytes, percent } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";

const props = defineProps<{ id: string }>();
const database = useDatabase(() => props.id);
const confirm = useConfirmStore();
const db = computed(() => database.data.value?.production ?? null);
const usage = computed(() => (db.value && db.value.sizeBytes !== null ? percent(db.value.sizeBytes, db.value.quotaBytes) : null));
const invalidate = () => [keys.database(props.id), keys.env(props.id)] as const;

const create = useAction({ run: () => api.createDatabase(props.id), success: "Banco de dados pronto", invalidate });
async function askCreate(): Promise<void> {
  const ok = await confirm.ask({
    title: "Criar o banco de dados do projeto?",
    description: [
      "Um PostgreSQL só deste projeto, entregue ao app em DATABASE_URL. Previews e produção usam o mesmo banco.",
      "Na primeira publicação o banco é esvaziado uma única vez, antes de a produção começar: o app precisa criar o próprio esquema ao iniciar, e o que os previews gravaram se perde.",
    ].join("\n\n"),
    confirmLabel: "Criar banco",
  });
  if (ok) await create.mutateAsync(undefined).catch(() => undefined);
}

const { defineField, handleSubmit, errors, resetForm } = useForm({
  validationSchema: zodForm(databaseQuotaSchema),
  initialValues: { quotaMiB: 1024 as number | string },
});
const [quotaMiB, quotaAttrs] = defineField("quotaMiB");
watch(
  () => db.value?.quotaBytes,
  (bytes) => {
    if (bytes) resetForm({ values: { quotaMiB: Math.round(bytes / (1024 * 1024)) } });
  },
  { immediate: true },
);
const setQuota = useAction({
  run: (quotaBytes: number) => api.setDatabaseQuota(props.id, quotaBytes),
  success: "Cota alterada",
  invalidate,
});
const submitQuota = handleSubmit(async ({ quotaBytes }) => {
  const ok = await confirm.ask({
    title: `Mudar a cota para ${formatBytes(quotaBytes)}?`,
    description:
      db.value?.state === "suspended"
        ? "Acima do tamanho medido, a suspensão é retirada. Depois, publique de novo ou reinicie o app."
        : "Abaixo do tamanho atual, o banco é suspenso na próxima medição e o app perde o acesso.",
    confirmLabel: "Mudar cota",
  });
  if (ok) await setQuota.mutateAsync(quotaBytes).catch(() => undefined);
});
</script>

<template>
  <div class="grid gap-6">
    <SectionHeader title="Banco de dados" description="O PostgreSQL do projeto. A senha nunca aparece: o endereço mostrado é mascarado." />

    <QueryState :loading="database.isPending.value" :error="database.error.value" :rows="3" @retry="database.refetch()">
      <div v-if="!db" class="text-muted-foreground grid justify-items-center gap-3 rounded-lg border border-dashed px-4 py-8 text-center text-sm">
        <DatabaseIcon class="size-6" aria-hidden="true" />
        <div>
          <p class="text-foreground font-medium">Este projeto não tem banco</p>
          <p class="mx-auto mt-1 max-w-prose">Crie antes de implantar um app que precise de DATABASE_URL.</p>
        </div>
        <Button size="sm" :disabled="create.isPending.value" @click="askCreate">Criar banco</Button>
      </div>
      <div v-else class="grid gap-4">
        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <div class="flex flex-wrap items-center gap-3">
            <code class="font-mono text-sm font-medium">{{ db.name }}</code>
            <StateBadge :state="db.state" />
          </div>
          <p v-if="db.state === 'suspended'" class="border-warning/40 bg-warning/10 rounded-md border px-3 py-2 text-sm">
            Suspenso por passar da cota. Só aumentar a cota acima do tamanho medido libera o acesso.
          </p>
          <div class="grid gap-1.5">
            <div class="flex items-baseline justify-between text-sm">
              <span>Uso</span>
              <span class="tabular-nums">
                {{ formatBytes(db.sizeBytes) }} de {{ formatBytes(db.quotaBytes) }}
                <span v-if="usage !== null" class="text-muted-foreground">({{ usage }}%)</span>
              </span>
            </div>
            <MeterBar :value="usage" label="Uso da cota do banco" />
            <p v-if="db.measurementStale" class="text-muted-foreground text-xs">Medição ausente ou com mais de 10 minutos.</p>
            <p v-if="db.quotaWarning" class="text-warning text-xs">Acima de 80% da cota.</p>
          </div>
          <dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">Endereço</dt>
            <dd class="flex items-center gap-1"><code class="font-mono text-xs break-all">{{ db.url }}</code><CopyButton :value="db.url" label="Copiar endereço mascarado" /></dd>
            <dt class="text-muted-foreground">Variável</dt>
            <dd><code class="font-mono text-xs">{{ db.envName }}</code></dd>
            <dt class="text-muted-foreground">Conexões</dt>
            <dd class="tabular-nums">até {{ db.connectionLimit }}</dd>
          </dl>
        </section>

        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <SectionHeader title="Cota" description="Soma das cotas de todos os bancos: no máximo 10 GiB." />
          <form class="flex flex-wrap items-start gap-3" novalidate @submit="submitQuota">
            <FormField id="db-quota" v-slot="{ describedby, invalid }" label="Nova cota (MiB)" :error="errors.quotaMiB">
              <Input id="db-quota" v-model="quotaMiB" v-bind="quotaAttrs" type="number" min="1" inputmode="numeric" class="w-40" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
            </FormField>
            <Button type="submit" variant="outline" class="mt-5.5" :disabled="setQuota.isPending.value">Mudar cota</Button>
          </form>
        </section>
      </div>
    </QueryState>
  </div>
</template>
