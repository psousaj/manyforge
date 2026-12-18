<script setup lang="ts">
import { Trash2Icon } from "@lucide/vue";
import { useForm } from "vee-validate";
import { computed } from "vue";
import { api } from "@/api";
import { type AuthProvider, authProviders } from "@/api/schemas";
import CopyButton from "@/components/CopyButton.vue";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import StateBadge from "@/components/StateBadge.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { keys, useAction, useAuthConfig } from "@/composables/queries";
import { authProviderSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { useConfirmStore } from "@/stores/confirm";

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
</script>

<template>
  <div class="grid gap-6">
    <SectionHeader title="ManyForge Auth" description="Login de usuários do site, com e-mail e senha ou provedores OAuth. Os segredos dos provedores só entram, nunca saem." />

    <QueryState :loading="auth.isPending.value" :error="auth.error.value" :rows="3" @retry="auth.refetch()">
      <template v-if="config">
        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <div class="flex flex-wrap items-center gap-3">
            <Switch id="auth-enabled" :model-value="config.enabled" :disabled="toggle.isPending.value" @update:model-value="setEnabled($event)" />
            <Label for="auth-enabled">Login do site {{ config.enabled ? "ativado" : "desativado" }}</Label>
            <StateBadge :state="config.state" />
            <span v-if="toggle.isPending.value && !config.enabled" class="text-muted-foreground text-xs">Provisionando, pode levar alguns segundos…</span>
          </div>
          <p v-if="config.failureReason" class="text-destructive text-sm">Falha: <code class="font-mono text-xs">{{ config.failureReason }}</code></p>
          <dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
            <dt class="text-muted-foreground">Endpoint</dt>
            <dd class="flex items-center gap-1"><code class="font-mono text-xs break-all">{{ config.authUrl }}</code><CopyButton :value="config.authUrl" label="Copiar endpoint do Auth" /></dd>
            <dt class="text-muted-foreground">E-mail e senha</dt>
            <dd>{{ config.emailPassword.enabled ? "ativado" : "desativado" }}</dd>
          </dl>
        </section>

        <section class="bg-card grid gap-3 rounded-lg border p-4">
          <SectionHeader title="Provedores" description="Registre a URL de retorno no provedor antes de salvar as credenciais aqui." />
          <ul class="divide-y rounded-md border">
            <li v-for="p in authProviders" :key="p" class="grid gap-1 px-3 py-2.5 text-sm">
              <div class="flex flex-wrap items-center gap-3">
                <span class="w-16 font-medium">{{ NAMES[p] }}</span>
                <template v-if="config.providers.find((x) => x.id === p)">
                  <StateBadge :state="config.providers.find((x) => x.id === p)!.enabled ? 'active' : 'disabled'" :label="config.providers.find((x) => x.id === p)!.enabled ? 'ativo' : 'desligado'" />
                  <code class="text-muted-foreground min-w-0 truncate font-mono text-xs">{{ config.providers.find((x) => x.id === p)!.clientId }}</code>
                  <Button size="xs" variant="ghost" class="text-destructive hover:text-destructive ml-auto" @click="askRemove(asProvider(p))">
                    <Trash2Icon aria-hidden="true" />Remover
                  </Button>
                </template>
                <span v-else class="text-muted-foreground">não configurado</span>
              </div>
              <div v-if="config.callbackUrls[p]" class="text-muted-foreground flex items-center gap-1 text-xs">
                URL de retorno <code class="font-mono break-all">{{ config.callbackUrls[p] }}</code><CopyButton :value="config.callbackUrls[p]!" :label="`Copiar URL de retorno do ${NAMES[p]}`" />
              </div>
            </li>
          </ul>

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
              <FormField id="auth-client-id" v-slot="{ describedby, invalid }" label="Client ID" :error="errors.clientId">
                <Input id="auth-client-id" v-model="clientId" v-bind="clientIdAttrs" class="font-mono text-xs" spellcheck="false" autocomplete="off" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
              <FormField id="auth-client-secret" v-slot="{ describedby, invalid }" label="Client secret" :error="errors.clientSecret" hint="Só escrita: nunca é exibido de volta.">
                <Input id="auth-client-secret" v-model="clientSecret" v-bind="clientSecretAttrs" type="password" class="font-mono text-xs" autocomplete="new-password" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
              </FormField>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-3">
              <div class="flex items-center gap-2">
                <Switch id="auth-provider-enabled" v-model="providerEnabled" />
                <Label for="auth-provider-enabled" class="font-normal">Permitir login com este provedor</Label>
              </div>
              <Button type="submit" size="sm" :disabled="!config.enabled || setProvider.isPending.value">
                {{ existing ? "Substituir credenciais" : "Salvar provedor" }}
              </Button>
            </div>
          </form>
        </section>
      </template>
    </QueryState>
  </div>
</template>
