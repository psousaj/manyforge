<script setup lang="ts">
import { LockIcon, PlusIcon, Trash2Icon, XIcon } from "@lucide/vue";
import { useFieldArray, useForm } from "vee-validate";
import { computed, ref, watch } from "vue";
import { type EnvPatch, api } from "@/api";
import type { EnvScope, EnvUpdated } from "@/api/schemas";
import FormField from "@/components/FormField.vue";
import QueryState from "@/components/QueryState.vue";
import RolloutPanel from "@/components/RolloutPanel.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { keys, useAction, useEnv } from "@/composables/queries";
import { envSetSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { formatDateTime } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";

const props = defineProps<{ id: string }>();
const env = useEnv(() => props.id);
const confirm = useConfirmStore();
const rolloutId = ref<string | null>(null);

const SCOPE_LABEL = { preview: "Preview", production: "Produção", both: "Preview e produção" } as const;
const scopes = computed(() => {
  const list = env.data.value?.scopes ?? [];
  return (["production", "preview"] as const).map((scope) => list.find((s) => s.scope === scope) ?? null).filter((s): s is EnvScope => s !== null);
});
const revisionOf = (scope: "preview" | "production") => env.data.value?.scopes.find((s) => s.scope === scope)?.revision ?? 0;

const update = useAction({
  run: (patch: EnvPatch) => api.updateEnv(props.id, patch),
  success: (result: EnvUpdated) =>
    result.rollout?.state && result.rollout.state !== "completed"
      ? "Variáveis salvas; aplicação em andamento"
      : `Variáveis salvas (${result.updated.map((s) => SCOPE_LABEL[s as "preview" | "production"] ?? s).join(", ")})`,
  invalidate: () => [keys.env(props.id), keys.runtime(props.id)],
  onSuccess: (result) => (rolloutId.value = result.rollout?.rolloutId ?? null),
});

// Set -----------------------------------------------------------------------------------------------

const { defineField, handleSubmit, errors, resetForm, values } = useForm({
  validationSchema: zodForm(envSetSchema),
  initialValues: { scope: "preview" as "preview" | "production" | "both", rows: [{ name: "", value: "" }], apply: true },
});
const [scope] = defineField("scope");
const [apply] = defineField("apply");
const { fields, push, remove } = useFieldArray<{ name: string; value: string }>("rows");
const touchesProduction = computed(() => values.scope !== "preview");
watch(touchesProduction, (yes) => (apply.value = yes));

const submit = handleSubmit(async (form) => {
  const names = form.rows.map((r) => r.name);
  const ok = await confirm.ask({
    title: `Gravar ${names.length === 1 ? "1 variável" : `${names.length} variáveis`} em ${SCOPE_LABEL[form.scope].toLowerCase()}?`,
    description: [
      `Nomes: ${names.join(", ")}.`,
      "Os valores substituem os atuais e não podem ser lidos de volta, nem aqui nem pela API.",
      form.scope !== "preview" && form.apply ? "Num app dinâmico, a produção é reimplantada com os novos valores (com verificação de saúde)." : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    confirmLabel: "Gravar variáveis",
    destructive: true,
  });
  if (!ok) return;
  const expectedRevision =
    form.scope === "both" ? { preview: revisionOf("preview"), production: revisionOf("production") } : revisionOf(form.scope);
  const patch: EnvPatch = {
    scope: form.scope,
    set: Object.fromEntries(form.rows.map((r) => [r.name, r.value])),
    expectedRevision,
    ...(form.scope !== "preview" ? { apply: form.apply } : {}),
  };
  try {
    await update.mutateAsync(patch);
    resetForm({ values: { scope: form.scope, rows: [{ name: "", value: "" }], apply: form.scope !== "preview" } });
  } catch {
    // toasted; the values stay in the form so nothing typed is lost
  }
});

// Unset ---------------------------------------------------------------------------------------------

async function unset(target: EnvScope, name: string): Promise<void> {
  const ok = await confirm.ask({
    title: `Remover ${name}?`,
    description: [
      `A variável deixa de existir em ${SCOPE_LABEL[target.scope].toLowerCase()}. O valor não pode ser recuperado.`,
      target.scope === "production" ? "Num app dinâmico, a produção é reimplantada sem ela." : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    confirmLabel: "Remover variável",
    destructive: true,
  });
  if (!ok) return;
  await update.mutateAsync({ scope: target.scope, unset: [name], expectedRevision: target.revision }).catch(() => undefined);
}
</script>

<template>
  <div class="grid gap-6">
    <SectionHeader
      title="Variáveis de ambiente"
      description="Segredos por escopo: previews nunca recebem os valores de produção. Só os nomes aparecem aqui; os valores não voltam nunca."
    />

    <QueryState :loading="env.isPending.value" :error="env.error.value" :rows="2" @retry="env.refetch()">
      <div class="grid gap-4 md:grid-cols-2">
        <section v-for="s in scopes" :key="s.scope" class="bg-card grid content-start gap-3 rounded-lg border p-4" :aria-label="SCOPE_LABEL[s.scope]">
          <div class="flex items-baseline justify-between gap-2">
            <h3 class="font-medium">{{ SCOPE_LABEL[s.scope] }}</h3>
            <span class="text-muted-foreground text-xs tabular-nums">revisão {{ s.revision }}, {{ formatDateTime(s.updatedAt) }}</span>
          </div>
          <p v-if="s.names.length === 0 && s.managed.length === 0" class="text-muted-foreground text-sm">Nenhuma variável.</p>
          <ul v-else class="divide-y text-sm">
            <li v-for="name in s.managed" :key="`m-${name}`" class="flex items-center justify-between gap-2 py-1.5">
              <code class="font-mono text-xs">{{ name }}</code>
              <span class="text-muted-foreground inline-flex items-center gap-1 text-xs"><LockIcon class="size-3" aria-hidden="true" />gerenciada</span>
            </li>
            <li v-for="name in s.names.filter((n) => !s.managed.includes(n))" :key="name" class="flex items-center justify-between gap-2 py-1">
              <code class="font-mono text-xs break-all">{{ name }}</code>
              <Button size="icon-xs" variant="ghost" :aria-label="`Remover ${name} de ${SCOPE_LABEL[s.scope]}`" :disabled="update.isPending.value" @click="unset(s, name)">
                <Trash2Icon aria-hidden="true" />
              </Button>
            </li>
          </ul>
        </section>
      </div>
    </QueryState>

    <div v-if="rolloutId" class="bg-card rounded-lg border p-4">
      <h3 class="mb-2 text-sm font-medium">Aplicação em produção</h3>
      <RolloutPanel :project-id="id" :rollout-id="rolloutId" />
    </div>

    <section class="bg-card grid gap-4 rounded-lg border p-4">
      <SectionHeader title="Definir variáveis" description="Use credenciais de teste nos previews." />
      <form class="grid gap-4" novalidate autocomplete="off" @submit="submit">
        <div class="flex flex-wrap items-end gap-4">
          <div class="grid gap-1.5">
            <Label for="env-scope">Escopo</Label>
            <Select v-model="scope">
              <SelectTrigger id="env-scope" class="w-52"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="preview">Preview</SelectItem>
                <SelectItem value="production">Produção</SelectItem>
                <SelectItem value="both">Preview e produção</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div v-if="touchesProduction" class="flex items-center gap-2 pb-2">
            <Switch id="env-apply" v-model="apply" />
            <Label for="env-apply" class="font-normal">Aplicar em produção agora</Label>
          </div>
        </div>

        <fieldset class="grid gap-3">
          <legend class="sr-only">Variáveis</legend>
          <div v-for="(field, index) in fields" :key="field.key" class="grid items-start gap-2 sm:grid-cols-[14rem_1fr_auto]">
            <FormField :id="`env-name-${index}`" v-slot="{ describedby, invalid }" label="Nome" :error="(errors as Record<string, string | undefined>)[`rows[${index}].name`]">
              <Input
                :id="`env-name-${index}`"
                :model-value="field.value.name"
                class="font-mono text-xs"
                spellcheck="false"
                placeholder="API_KEY"
                @update:model-value="field.value.name = String($event).toUpperCase()"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedby"
              />
            </FormField>
            <FormField :id="`env-value-${index}`" v-slot="{ describedby, invalid }" label="Valor" :error="(errors as Record<string, string | undefined>)[`rows[${index}].value`]">
              <Textarea
                :id="`env-value-${index}`"
                v-model="field.value.value"
                rows="1"
                class="min-h-9 font-mono text-xs [-webkit-text-security:disc] focus:[-webkit-text-security:none]"
                spellcheck="false"
                autocomplete="off"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedby"
              />
            </FormField>
            <Button type="button" size="icon-sm" variant="ghost" class="sm:mt-5.5" :aria-label="`Tirar a linha ${index + 1}`" :disabled="fields.length === 1" @click="remove(index)">
              <XIcon aria-hidden="true" />
            </Button>
          </div>
          <p v-if="errors.rows" class="text-destructive text-xs" role="alert">{{ errors.rows }}</p>
        </fieldset>

        <div class="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" :disabled="fields.length >= 64" @click="push({ name: '', value: '' })">
            <PlusIcon aria-hidden="true" />Outra variável
          </Button>
          <Button type="submit" size="sm" :disabled="update.isPending.value">Gravar variáveis</Button>
        </div>
      </form>
    </section>
  </div>
</template>
