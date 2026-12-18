<script setup lang="ts">
import { CrownIcon, ExternalLinkIcon, PlusIcon, RefreshCwIcon, Trash2Icon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed, ref } from "vue";
import { api } from "@/api";
import type { Domain } from "@/api/schemas";
import BulkBar from "@/components/BulkBar.vue";
import CopyButton from "@/components/CopyButton.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import SelectBox from "@/components/SelectBox.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { keys, useAction, useDomains } from "@/composables/queries";
import { useBulkRun, useSelection } from "@/composables/selection";
import { addDomainSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { listForConfirm } from "@/lib/bulk";
import { formatDateTime } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";

const props = defineProps<{ id: string }>();
const domains = useDomains(() => props.id);
const confirm = useConfirmStore();
const invalidate = () => [keys.domains(props.id), keys.auth(props.id)] as const;
const list = computed(() => [...(domains.data.value?.domains ?? [])].sort((a, b) => Number(b.primary) - Number(a.primary)));
const hasPrimary = computed(() => list.value.some((d) => d.primary));
const verifying = ref<string | null>(null);

const FAILURES: Record<string, string> = {
  verification_expired: "o registro TXT não apareceu em 14 dias",
  activation_timeout: "o provedor não ativou em 7 dias",
  dns_moved: "o DNS deixou de apontar para cá",
  provider_blocked: "o provedor bloqueou o domínio",
  claimed_elsewhere: "outro projeto comprovou a posse antes",
};

const { defineField, handleSubmit, errors, resetForm } = useForm({
  validationSchema: zodForm(addDomainSchema),
  initialValues: { hostname: "", primary: false },
});
const [hostname, hostnameAttrs] = defineField("hostname");
const [primary] = defineField("primary");

const add = useAction({
  run: (input: { hostname: string; primary: boolean }) =>
    api.addDomain(props.id, { hostname: input.hostname, ...(input.primary ? { primary: true } : {}) }),
  success: (d) => `Domínio ${d.hostname} adicionado. Crie os registros DNS abaixo.`,
  invalidate,
  onSuccess: () => resetForm(),
});
const submit = handleSubmit((values) => add.mutateAsync(values).catch(() => undefined));

const verify = useAction({
  run: (host: string) => api.verifyDomain(props.id, host),
  success: (d) => (d.state === "active" ? `${d.hostname} está ativo` : `${d.hostname}: ainda ${d.state === "verifying" ? "ativando no provedor" : "aguardando o DNS"}`),
  invalidate,
});
async function runVerify(host: string): Promise<void> {
  verifying.value = host;
  await verify.mutateAsync(host).catch(() => undefined);
  verifying.value = null;
}

const promote = useAction({
  run: (host: string) => api.updateDomain(props.id, host, { primary: true }),
  success: (d) => `${d.hostname} agora é o domínio principal`,
  invalidate,
});
async function askPromote(d: Domain): Promise<void> {
  const ok = await confirm.ask({
    title: `Tornar ${d.hostname} o domínio principal?`,
    description: "O principal atual passa a redirecionar para ele, e os logins do Auth passam a usar este endereço.",
    confirmLabel: "Tornar principal",
  });
  if (ok) await promote.mutateAsync(d.hostname).catch(() => undefined);
}

const remove = useAction({
  run: (host: string) => api.removeDomain(props.id, host),
  success: "Domínio removido",
  invalidate,
});
async function askRemove(d: Domain): Promise<void> {
  const ok = await confirm.ask({
    title: `Remover ${d.hostname}?`,
    description: "O domínio para de servir o site na hora. Para voltar, será preciso adicionar e comprovar a posse de novo.",
    confirmLabel: "Remover domínio",
    destructive: true,
  });
  if (ok) await remove.mutateAsync(d.hostname).catch(() => undefined);
}

// Bulk -------------------------------------------------------------------------------------------------

const selection = useSelection(() => list.value.map((d) => d.hostname));
const bulk = useBulkRun();
/** The selected hosts in request order: the primary last, because the server refuses to remove it while others exist. */
const chosen = computed(() =>
  list.value
    .filter((d) => selection.has(d.hostname))
    .sort((a, b) => Number(a.primary) - Number(b.primary))
    .map((d) => d.hostname),
);
const verifiable = computed(() => chosen.value.filter((h) => list.value.find((d) => d.hostname === h)?.state !== "failed"));

async function bulkVerify(): Promise<void> {
  await bulk.run({
    verb: "Verificados",
    progress: "Verificando",
    ids: verifiable.value,
    send: (batch) => api.batchDomains(props.id, "verify", batch),
    invalidate: invalidate(),
  });
}

async function bulkRemove(): Promise<void> {
  const hosts = chosen.value;
  const ok = await confirm.ask({
    title: hosts.length === 1 ? "Remover 1 domínio?" : `Remover ${hosts.length} domínios?`,
    description: `Eles param de servir o site na hora. Para voltar, será preciso adicionar e comprovar a posse de novo.\n\n${listForConfirm(hosts)}`,
    confirmLabel: "Remover domínios",
    destructive: true,
  });
  if (!ok) return;
  await bulk.run({
    verb: "Removidos",
    progress: "Removendo",
    ids: hosts,
    send: (batch) => api.batchDomains(props.id, "remove", batch),
    invalidate: invalidate(),
    onSucceeded: (done) => selection.remove(done),
  });
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <SectionHeader
      title="Domínios"
      description="O domínio do cliente serve o site depois de comprovada a posse (TXT) e de apontado o CNAME. Só diga ao cliente que está no ar quando aparecer como ativo."
    />

    <section class="bg-card grid gap-3 rounded-lg border p-4">
      <h3 class="text-sm font-medium">Adicionar domínio</h3>
      <form class="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-start" novalidate @submit="submit">
        <FormField id="domain-hostname" v-slot="{ describedby, invalid }" label="Nome de host" :error="errors.hostname" hint="Ex.: www.lojadoze.com.br. Sem CNAME flattening no provedor, prefira o www como principal.">
          <Input id="domain-hostname" v-model="hostname" v-bind="hostnameAttrs" autocomplete="off" spellcheck="false" inputmode="url" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
        </FormField>
        <Button type="submit" class="sm:mt-5.5" :disabled="add.isPending.value"><PlusIcon aria-hidden="true" />Adicionar</Button>
        <div v-if="hasPrimary" class="flex items-center gap-2 sm:col-span-2">
          <Checkbox id="domain-primary" :model-value="primary" @update:model-value="primary = $event === true" />
          <Label for="domain-primary" class="font-normal">Pedir como principal (normalmente deixe desmarcado: o primeiro domínio já é o principal)</Label>
        </div>
      </form>
    </section>

    <QueryState
      :loading="domains.isPending.value"
      :error="domains.error.value"
      :empty="list.length === 0"
      empty-title="Nenhum domínio próprio"
      empty-text="O site continua disponível no endereço prj- da plataforma."
      @retry="domains.refetch()"
    >
      <div class="flex items-center gap-3 px-1">
        <SelectBox :model-value="selection.allState.value" label="Selecionar todos os domínios" text="Selecionar todos" @update:model-value="selection.toggleAll()" />
      </div>
      <ul class="grid gap-4">
        <li v-for="d in list" :key="d.hostname" class="bg-card grid gap-3 rounded-lg border p-4" :class="selection.has(d.hostname) ? 'border-primary ring-primary/30 ring-2' : ''">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <SelectBox :model-value="selection.has(d.hostname)" :label="`Selecionar ${d.hostname}`" class="-my-2" @update:model-value="selection.set(d.hostname, $event)" />
            <h3 class="min-w-0 font-medium break-all">{{ d.hostname }}</h3>
            <StateBadge :state="d.state" />
            <span v-if="d.primary" class="text-primary inline-flex items-center gap-1 text-xs font-medium"><CrownIcon class="size-3.5" aria-hidden="true" />principal</span>
            <span v-else-if="d.mode === 'redirect'" class="text-muted-foreground text-xs">redireciona{{ d.redirectsTo ? ` para ${d.redirectsTo}` : "" }}</span>
            <div class="flex flex-wrap gap-1 max-sm:w-full max-sm:border-t max-sm:pt-2 sm:ml-auto">
              <Button v-if="d.state !== 'failed'" size="xs" variant="outline" :disabled="verifying === d.hostname" @click="runVerify(d.hostname)">
                <RefreshCwIcon :class="verifying === d.hostname ? 'animate-spin' : ''" aria-hidden="true" />Verificar agora
              </Button>
              <Button v-if="!d.primary && d.state === 'active'" size="xs" variant="ghost" @click="askPromote(d)"><CrownIcon aria-hidden="true" />Tornar principal</Button>
              <Button size="xs" variant="ghost" class="text-destructive hover:text-destructive" @click="askRemove(d)"><Trash2Icon aria-hidden="true" />Remover</Button>
            </div>
          </div>

          <p v-if="d.url" class="text-sm">
            No ar em <a :href="d.url" target="_blank" rel="noopener noreferrer" class="text-primary inline-flex items-center gap-1 underline-offset-4 hover:underline">{{ d.url }}<ExternalLinkIcon class="size-3.5" aria-hidden="true" /></a>
          </p>
          <p v-if="d.state === 'failed'" class="text-destructive text-sm">
            Falhou: {{ FAILURES[d.failureReason ?? ""] ?? d.failureReason ?? "motivo desconhecido" }}. Remova e adicione de novo para recomeçar.
          </p>

          <div v-if="d.dnsInstructions.length" class="grid gap-2">
            <p class="text-sm font-medium">Registros DNS a criar, nesta ordem</p>
            <ol class="grid gap-2">
              <li v-for="(r, i) in d.dnsInstructions" :key="i" class="bg-muted/40 grid gap-1 rounded-md border p-2.5 text-sm">
                <div class="grid gap-x-4 gap-y-1 sm:grid-cols-[4rem_1fr]">
                  <span class="font-mono text-xs font-medium">{{ r.type }}</span>
                  <span class="text-muted-foreground text-xs">{{ r.purpose === "verification" ? "comprova a posse" : "aponta o tráfego" }}{{ r.required ? "" : " (opcional)" }}</span>
                  <span class="text-muted-foreground text-xs">Nome</span>
                  <span class="flex items-center gap-1"><code class="font-mono text-xs break-all">{{ r.name }}</code><CopyButton :value="r.name" label="Copiar nome do registro" /></span>
                  <span class="text-muted-foreground text-xs">Valor</span>
                  <span class="flex items-center gap-1"><code class="font-mono text-xs break-all">{{ r.value }}</code><CopyButton :value="r.value" label="Copiar valor do registro" /></span>
                </div>
                <p v-if="r.note" class="text-muted-foreground text-xs">{{ r.note }}</p>
              </li>
            </ol>
          </div>

          <dl class="text-muted-foreground grid gap-x-4 gap-y-0.5 text-xs sm:grid-cols-[auto_1fr]">
            <dt>Criado</dt><dd>{{ formatDateTime(d.createdAt) }}</dd>
            <dt>Última verificação</dt><dd>{{ formatDateTime(d.lastCheckedAt) }}</dd>
            <template v-if="d.sslStatus || d.providerStatus">
              <dt>Provedor</dt><dd><code class="font-mono">{{ d.providerStatus ?? "—" }}</code>, certificado <code class="font-mono">{{ d.sslStatus ?? "—" }}</code></dd>
            </template>
          </dl>
        </li>
      </ul>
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
      <Button size="sm" variant="outline" :disabled="verifiable.length === 0" @click="bulkVerify"><RefreshCwIcon aria-hidden="true" />Verificar</Button>
      <Button size="sm" variant="destructive" @click="bulkRemove"><Trash2Icon aria-hidden="true" />Remover</Button>
    </BulkBar>
  </div>
</template>
