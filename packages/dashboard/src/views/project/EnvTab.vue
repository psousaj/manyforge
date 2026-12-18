<script setup lang="ts">
import { PlusIcon, XIcon } from "@lucide/vue";
import { useFieldArray, useForm } from "vee-validate";
import { computed, ref, watch } from "vue";
import { type EnvPatch, api } from "@/api";
import type { EnvUpdated } from "@/api/schemas";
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
import { formSetEntries, showFieldError, supportsSecretFlag } from "@/lib/env";
import { useConfirmStore } from "@/stores/confirm";
import EnvScopeCard from "./EnvScopeCard.vue";

const props = defineProps<{ id: string }>();
const env = useEnv(() => props.id);
const confirm = useConfirmStore();
const rolloutId = ref<string | null>(null);

const SCOPE_LABEL = { preview: "Preview", production: "Produção", both: "Preview e produção" } as const;
const scopes = computed(() => {
  const list = env.data.value?.scopes ?? [];
  return (["production", "preview"] as const).flatMap((scope) => list.filter((s) => s.scope === scope));
});
/** Older servers send no `variables`: every variable is then secret and no "not secret" option is offered. */
const supportsSecret = computed(() => supportsSecretFlag(env.data.value?.scopes ?? []));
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

type FormRow = { name: string; value: string; secret: boolean };
const blankRow = (): FormRow => ({ name: "", value: "", secret: true });
const { defineField, handleSubmit, errors, resetForm, values, submitCount } = useForm({
  validationSchema: zodForm(envSetSchema),
  initialValues: { scope: "preview" as "preview" | "production" | "both", rows: [blankRow()], apply: true },
});
const [scope] = defineField("scope");
const [apply] = defineField("apply");
const { fields, push, remove } = useFieldArray<FormRow>("rows");

/** Row fields the operator has left; an error shows only for those, or after a submit attempt. */
const touched = ref<Set<string>>(new Set());
const touch = (path: string) => (touched.value = new Set(touched.value).add(path));
const rowError = (path: string) =>
  showFieldError(path, { touched: touched.value, submitted: submitCount.value > 0 }) ? (errors.value as Record<string, string | undefined>)[path] : undefined;
const touchesProduction = computed(() => values.scope !== "preview");
watch(touchesProduction, (yes) => (apply.value = yes));

const submit = handleSubmit(async (form) => {
  const names = form.rows.map((r) => r.name);
  const ok = await confirm.ask({
    title: `Gravar ${names.length === 1 ? "1 variável" : `${names.length} variáveis`} em ${SCOPE_LABEL[form.scope].toLowerCase()}?`,
    description: [
      `Nomes: ${names.join(", ")}.`,
      supportsSecret.value && form.rows.some((r) => !r.secret) ? `Visíveis (não secretas): ${form.rows.filter((r) => !r.secret).map((r) => r.name).join(", ")}.` : "",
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
    set: formSetEntries(form.rows, supportsSecret.value),
    expectedRevision,
    ...(form.scope !== "preview" ? { apply: form.apply } : {}),
  };
  try {
    await update.mutateAsync(patch);
    resetForm({ values: { scope: form.scope, rows: [blankRow()], apply: form.scope !== "preview" } });
    touched.value = new Set();
  } catch {
    // toasted; the values stay in the form so nothing typed is lost
  }
});

</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <SectionHeader
      title="Variáveis de ambiente"
      description="Segredos por escopo: previews nunca recebem os valores de produção. Só os nomes aparecem aqui; os valores não voltam nunca."
    />

    <QueryState :loading="env.isPending.value" :error="env.error.value" :rows="2" @retry="env.refetch()">
      <div class="grid gap-4 md:grid-cols-2">
        <EnvScopeCard
          v-for="s in scopes"
          :key="s.scope"
          :project-id="id"
          :scope="s"
          :label="SCOPE_LABEL[s.scope]"
          :supports-secret="supportsSecret"
          @rollout="rolloutId = $event"
        />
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
          <div class="grid gap-1.5 max-sm:w-full">
            <Label for="env-scope">Escopo</Label>
            <Select v-model="scope">
              <SelectTrigger id="env-scope" class="w-52 max-sm:w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="preview">Preview</SelectItem>
                <SelectItem value="production">Produção</SelectItem>
                <SelectItem value="both">Preview e produção</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <label v-if="touchesProduction" class="flex items-center gap-2 pb-2 text-sm max-sm:min-h-11 max-sm:pb-0">
            <Switch id="env-apply" v-model="apply" />
            Aplicar em produção agora
          </label>
        </div>

        <fieldset class="grid gap-3">
          <legend class="sr-only">Variáveis</legend>
          <div
            v-for="(field, index) in fields"
            :key="field.key"
            class="grid items-start gap-2 max-sm:rounded-md max-sm:border max-sm:p-3"
            :class="supportsSecret ? 'sm:grid-cols-[14rem_1fr_auto_auto]' : 'sm:grid-cols-[14rem_1fr_auto]'"
          >
            <FormField :id="`env-name-${index}`" v-slot="{ describedby, invalid }" label="Nome" :error="rowError(`rows[${index}].name`)">
              <Input
                :id="`env-name-${index}`"
                :model-value="field.value.name"
                class="font-mono text-xs"
                spellcheck="false"
                autocapitalize="characters"
                placeholder="API_KEY"
                @update:model-value="field.value.name = String($event).toUpperCase()"
                @blur="field.value.name !== '' && touch(`rows[${index}].name`)"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedby"
              />
            </FormField>
            <FormField :id="`env-value-${index}`" v-slot="{ describedby, invalid }" label="Valor" :error="rowError(`rows[${index}].value`)">
              <Textarea
                :id="`env-value-${index}`"
                v-model="field.value.value"
                rows="1"
                class="min-h-9 font-mono text-xs max-sm:min-h-11"
                :class="field.value.secret ? '[-webkit-text-security:disc] focus:[-webkit-text-security:none]' : ''"
                spellcheck="false"
                autocomplete="off"
                @blur="touch(`rows[${index}].value`)"
                :aria-invalid="invalid || undefined"
                :aria-describedby="describedby"
              />
            </FormField>
            <label v-if="supportsSecret" class="flex items-center gap-2 text-sm sm:mt-5.5 sm:h-9 max-sm:min-h-11">
              <Switch :model-value="field.value.secret" :aria-label="`Variável ${index + 1} secreta`" @update:model-value="field.value.secret = $event" />
              Secreta
            </label>
            <Button type="button" size="icon-sm" variant="ghost" class="sm:mt-5.5 max-sm:justify-self-end" :aria-label="`Tirar a linha ${index + 1}`" :disabled="fields.length === 1" @click="remove(index)">
              <XIcon aria-hidden="true" />
            </Button>
          </div>
          <p v-if="errors.rows" class="text-destructive text-xs" role="alert">{{ errors.rows }}</p>
        </fieldset>

        <div class="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" :disabled="fields.length >= 64" @click="push(blankRow())">
            <PlusIcon aria-hidden="true" />Outra variável
          </Button>
          <Button type="submit" size="sm" :disabled="update.isPending.value">Gravar variáveis</Button>
        </div>
      </form>
    </section>
  </div>
</template>
