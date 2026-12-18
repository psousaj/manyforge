<script setup lang="ts">
import { ExternalLinkIcon, Trash2Icon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed } from "vue";
import { api, isApiError } from "@/api";
import { type AuthProvider, authProviders } from "@/api/schemas";
import BulkBar from "@/components/BulkBar.vue";
import CopyValue from "@/components/CopyValue.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import SelectBox from "@/components/SelectBox.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { keys, useAction, useAuthConfig } from "@/composables/queries";
import { useBulkRun, useSelection } from "@/composables/selection";
import { authProviderSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { PROVIDER_SETUP } from "@/lib/auth-guide";
import { listForConfirm } from "@/lib/bulk";
import { useConfirmStore } from "@/stores/confirm";
import AuthGuide from "./AuthGuide.vue";

const props = defineProps<{ id: string }>();
const auth = useAuthConfig(() => props.id);
const confirm = useConfirmStore();
const config = computed(() => auth.data.value ?? null);
const invalidate = () => [keys.auth(props.id)] as const;
const NAMES: Record<string, string> = { google: "Google", github: "GitHub" };

const toggle = useAction({
  run: (enabled: boolean) => api.setAuthEnabled(props.id, enabled),
  success: (c) => (c.enabled ? "Auth ativado" : "Auth desativado"),
  invalidate,
});
async function setEnabled(enabled: boolean): Promise<void> {
  if (!enabled) {
    const ok = await confirm.ask({
      title: "Desativar o login do site?",
      description: "Ninguém consegue entrar nem manter sessão no site enquanto o Auth estiver desativado. Nada é apagado: ativar de novo restaura usuários e configurações.",
      confirmLabel: "Desativar login",
      destructive: true,
    });
    if (!ok) return;
  }
  await toggle.mutateAsync(enabled).catch(() => undefined);
}

const { defineField, handleSubmit, errors, resetField, values } = useForm({
  validationSchema: zodForm(authProviderSchema),
  initialValues: { provider: "google" as AuthProvider, clientId: "", clientSecret: "", enabled: true },
});
const [provider] = defineField("provider");
const [clientId, clientIdAttrs] = defineField("clientId");
const [clientSecret, clientSecretAttrs] = defineField("clientSecret");
const [providerEnabled] = defineField("enabled");
const existing = computed(() => config.value?.providers.find((p) => p.id === values.provider) ?? null);

const setProvider = useAction({
  run: (input: { provider: AuthProvider; clientId: string; clientSecret: string; enabled: boolean }) =>
    api.setAuthProvider(props.id, input.provider, { clientId: input.clientId, clientSecret: input.clientSecret, enabled: input.enabled }),
  success: (_c, input) => `${NAMES[input.provider]} configurado`,
  invalidate,
});
const submitProvider = handleSubmit(async (input) => {
  if (existing.value) {
    const ok = await confirm.ask({
      title: `Substituir as credenciais do ${NAMES[input.provider]}?`,
      description: "O segredo atual é sobrescrito e não pode ser recuperado.",
      confirmLabel: "Substituir credenciais",
      destructive: true,
    });
    if (!ok) return;
  }
  try {
    await setProvider.mutateAsync(input);
  } catch {
    // toasted
  } finally {
    resetField("clientSecret", { value: "" }); // write-only: never kept in the page
  }
});

const removeProvider = useAction({
  run: (p: AuthProvider) => api.removeAuthProvider(props.id, p),
  success: (_r, p) => `${NAMES[p]} removido`,
  invalidate,
});
async function askRemove(p: AuthProvider): Promise<void> {
  const ok = await confirm.ask({
    title: `Remover o login com ${NAMES[p]}?`,
    description: "Quem entra por esse provedor deixa de conseguir entrar. As credenciais guardadas são apagadas.",
    confirmLabel: "Remover provedor",
    destructive: true,
  });
  if (ok) await removeProvider.mutateAsync(p).catch(() => undefined);
}
const asProvider = (id: string) => id as AuthProvider;
const configured = (p: string) => config.value?.providers.find((x) => x.id === p) ?? null;
const unavailable = computed(() => isApiError(auth.error.value) && auth.error.value.code === "auth_unavailable");

// Bulk: remove the selected providers in one batch request.
const selection = useSelection(() => config.value?.providers.map((p) => p.id) ?? []);
const bulk = useBulkRun();
async function bulkRemove(): Promise<void> {
  const ids = selection.keys.value;
  const ok = await confirm.ask({
    title: ids.length === 1 ? "Remover 1 provedor?" : `Remover ${ids.length} provedores?`,
    description: `Quem entra por eles deixa de conseguir entrar. As credenciais guardadas são apagadas.\n\n${listForConfirm(ids.map((id) => NAMES[id] ?? id))}`,
    confirmLabel: "Remover provedores",
    destructive: true,
  });
  if (!ok) return;
  await bulk.run({
    verb: "Removidos",
    progress: "Removendo",
    ids,
    send: (batch) => api.batchAuthProviders(props.id, "remove", batch),
    label: (id) => NAMES[id] ?? id,
    invalidate: invalidate(),
    onSucceeded: (done) => selection.remove(done),
  });
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <SectionHeader
      title="ManyForge Auth"
      description="Login das pessoas que usam o site deste projeto, com e-mail e senha ou Google/GitHub. Não é o login deste painel. Os segredos dos provedores só entram, nunca saem."
    />

    <QueryState :loading="auth.isPending.value" :error="auth.error.value" :rows="3" @retry="auth.refetch()">
      <template v-if="config">
        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <div class="flex flex-wrap items-center gap-3">
            <label class="flex items-center gap-3 max-sm:min-h-11">
              <Switch id="auth-enabled" :model-value="config.enabled" :disabled="toggle.isPending.value" @update:model-value="setEnabled($event)" />
              <span class="text-sm font-medium">Login do site {{ config.enabled ? "ativado" : "desativado" }}</span>
            </label>
            <StateBadge :state="config.state" />
            <span v-if="toggle.isPending.value && !config.enabled" class="text-muted-foreground text-xs">Provisionando, pode levar alguns segundos…</span>
          </div>
          <p v-if="config.failureReason" class="text-destructive text-sm">Falha: <code class="font-mono text-xs">{{ config.failureReason }}</code></p>
          <dl class="grid grid-cols-[minmax(0,1fr)] gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt class="text-muted-foreground">Endereço</dt>
            <dd class="min-w-0"><CopyValue :value="config.authUrl" label="Copiar endereço do Auth" /></dd>
            <dt class="text-muted-foreground">E-mail e senha</dt>
            <dd>{{ config.emailPassword.enabled ? "ativado" : "desativado" }}</dd>
          </dl>
        </section>

        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <SectionHeader title="Provedores" description="Opcional. Crie o app OAuth no provedor, registre lá a URL de retorno e depois salve aqui o Client ID e o Client secret desse app." />
          <div v-if="config.providers.length > 0" class="px-1">
            <SelectBox :model-value="selection.allState.value" label="Selecionar todos os provedores configurados" text="Selecionar todos" @update:model-value="selection.toggleAll()" />
          </div>
          <ul class="divide-y rounded-md border">
            <li v-for="p in authProviders" :key="p" class="grid min-w-0 gap-2 px-3 py-3 text-sm">
              <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <SelectBox v-if="configured(p)" :model-value="selection.has(p)" :label="`Selecionar ${NAMES[p]}`" class="-my-2" @update:model-value="selection.set(p, $event)" />
                <span class="font-medium">{{ NAMES[p] }}</span>
                <template v-if="configured(p)">
                  <StateBadge :state="configured(p)!.enabled ? 'active' : 'disabled'" :label="configured(p)!.enabled ? 'ativo' : 'desligado'" />
                  <code class="text-muted-foreground min-w-0 flex-1 truncate font-mono text-xs" :title="configured(p)!.clientId">{{ configured(p)!.clientId }}</code>
                  <Button size="xs" variant="ghost" class="text-destructive hover:text-destructive ml-auto" @click="askRemove(asProvider(p))">
                    <Trash2Icon aria-hidden="true" />Remover
                  </Button>
                </template>
                <span v-else class="text-muted-foreground">não configurado</span>
              </div>
              <div v-if="config.callbackUrls[p]" class="grid min-w-0 gap-0.5 text-xs">
                <span class="text-muted-foreground">URL de retorno para registrar no {{ NAMES[p] }}</span>
                <CopyValue :value="config.callbackUrls[p]!" :label="`Copiar URL de retorno do ${NAMES[p]}`" />
              </div>
              <p class="text-muted-foreground text-xs">
                {{ PROVIDER_SETUP[p].steps }}
                <a :href="PROVIDER_SETUP[p].console" target="_blank" rel="noopener noreferrer" class="text-primary inline-flex items-center gap-0.5 underline-offset-4 hover:underline">
                  Abrir o console do {{ NAMES[p] }}<ExternalLinkIcon class="size-3" aria-hidden="true" />
                </a>
              </p>
            </li>
          </ul>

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
            <Button size="sm" variant="destructive" @click="bulkRemove"><Trash2Icon aria-hidden="true" />Remover</Button>
          </BulkBar>

          <form class="grid gap-4 border-t pt-4" novalidate autocomplete="off" @submit="submitProvider">
            <h3 class="text-sm font-medium">Configurar provedor</h3>
            <p v-if="!config.enabled" class="text-muted-foreground text-sm">Ative o login do site antes de configurar provedores.</p>
            <div class="grid gap-4 sm:grid-cols-[10rem_1fr_1fr]">
              <div class="grid content-start gap-1.5">
                <Label for="auth-provider">Provedor</Label>
                <Select v-model="provider">
                  <SelectTrigger id="auth-provider" class="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem v-for="p in authProviders" :key="p" :value="p">{{ NAMES[p] }}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <FormField id="auth-client-id" v-slot="{ describedby, invalid }" label="Client ID" :error="errors.clientId" hint="Do app OAuth criado no provedor.">
                <Input id="auth-client-id" v-model="clientId" v-bind="clientIdAttrs" class="font-mono text-xs" spellcheck="false" autocomplete="off" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
              <FormField id="auth-client-secret" v-slot="{ describedby, invalid }" label="Client secret" :error="errors.clientSecret" hint="Só escrita: nunca é exibido de volta.">
                <Input id="auth-client-secret" v-model="clientSecret" v-bind="clientSecretAttrs" type="password" class="font-mono text-xs" autocomplete="new-password" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <label class="flex items-center gap-2 text-sm max-sm:min-h-11">
                <Switch id="auth-provider-enabled" v-model="providerEnabled" />
                Permitir login com este provedor
              </label>
              <Button type="submit" size="sm" :disabled="!config.enabled || setProvider.isPending.value">
                {{ existing ? "Substituir credenciais" : "Salvar provedor" }}
              </Button>
            </div>
          </form>
        </section>
      </template>
    </QueryState>
    <p v-if="unavailable" class="text-muted-foreground -mt-3 text-sm">
      O operador do servidor ManyForge ainda não configurou o Auth (<code class="font-mono text-xs">MANYFORGE_AUTH_DATABASE_URL</code> e
      <code class="font-mono text-xs">MANYFORGE_AUTH_KEY</code>). O guia abaixo vale quando estiver disponível.
    </p>

    <AuthGuide :config="config" />
  </div>
</template>
