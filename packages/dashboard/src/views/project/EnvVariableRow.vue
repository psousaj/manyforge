<script setup lang="ts">
import { LockIcon, PencilIcon, Trash2Icon } from "@lucide/vue";
import { computed, nextTick, ref, useId, watch } from "vue";
import CopyButton from "@/components/CopyButton.vue";
import SelectBox from "@/components/SelectBox.vue";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { type EditResult, type EnvVariable, editPatch } from "@/lib/env";

/**
 * One variable of a scope card. The row is a button that opens the inline editor below it (value,
 * "Secreta" switch, Salvar/Cancelar); the parent owns which row is open and sends the change.
 * Managed variables (DATABASE_URL) are shown locked and are not editable or selectable.
 */
const props = defineProps<{
  variable: EnvVariable;
  scopeLabel: string;
  supportsSecret: boolean;
  editing: boolean;
  selected: boolean;
  busy: boolean;
}>();
const emit = defineEmits<{
  edit: [];
  cancel: [];
  save: [result: Extract<EditResult, { ok: true }>];
  remove: [];
  select: [on: boolean];
}>();

const editorId = useId();
const value = ref("");
const secret = ref(true);
const attempted = ref(false);
const field = ref<InstanceType<typeof Textarea> | null>(null);

watch(
  () => props.editing,
  async (open) => {
    if (!open) return;
    value.value = props.variable.secret ? "" : (props.variable.value ?? "");
    secret.value = props.variable.secret;
    attempted.value = false;
    await nextTick();
    (field.value?.$el as HTMLTextAreaElement | undefined)?.focus();
  },
  { immediate: true },
);

const result = computed(() => editPatch(props.variable, { value: value.value, secret: secret.value }, props.supportsSecret));
const needsValue = computed(() => !result.value.ok && result.value.reason === "value_required");

function save(): void {
  attempted.value = true;
  if (result.value.ok) emit("save", result.value);
}
</script>

<template>
  <li class="py-1">
    <div v-if="variable.managed" class="flex min-h-9 items-center justify-between gap-2 px-2 max-sm:min-h-11">
      <code class="min-w-0 truncate font-mono text-xs">{{ variable.name }}</code>
      <span class="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-xs"><LockIcon class="size-3" aria-hidden="true" />gerenciada</span>
    </div>

    <template v-else>
      <div class="flex min-w-0 items-center gap-1">
        <SelectBox :model-value="selected" :label="`Selecionar ${variable.name}`" class="shrink-0 px-1" @update:model-value="emit('select', $event)" />
        <button
          type="button"
          class="hover:bg-accent focus-visible:ring-ring/50 aria-expanded:bg-accent flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left outline-none focus-visible:ring-3 max-sm:min-h-11"
          :aria-expanded="editing"
          :aria-controls="editing ? editorId : undefined"
          :title="`Editar ${variable.name}`"
          @click="editing ? emit('cancel') : emit('edit')"
        >
          <span class="sr-only">Editar</span>
          <code class="shrink-0 font-mono text-xs font-medium">{{ variable.name }}</code>
          <span v-if="variable.secret" class="bg-muted text-muted-foreground inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[0.7rem] font-medium">
            <LockIcon class="size-3" aria-hidden="true" />secreta
          </span>
          <code v-else class="text-muted-foreground min-w-0 truncate font-mono text-xs" :title="variable.value ?? ''">{{ variable.value === "" ? '""' : variable.value }}</code>
          <PencilIcon class="text-muted-foreground ml-auto size-3.5 shrink-0" aria-hidden="true" />
        </button>
        <CopyButton v-if="!variable.secret && variable.value !== null" :value="variable.value" :label="`Copiar valor de ${variable.name}`" class="shrink-0" />
        <Button size="icon-xs" variant="ghost" class="shrink-0" :aria-label="`Remover ${variable.name} de ${scopeLabel}`" :disabled="busy" @click="emit('remove')">
          <Trash2Icon aria-hidden="true" />
        </Button>
      </div>

      <form
        v-if="editing"
        :id="editorId"
        class="bg-muted/40 mt-1 mb-2 grid gap-3 rounded-md border p-3"
        :aria-label="`Editar ${variable.name} em ${scopeLabel}`"
        novalidate
        @submit.prevent="save"
        @keydown.esc.prevent="emit('cancel')"
      >
        <div class="grid gap-1.5">
          <Label :for="`${editorId}-value`">{{ variable.secret ? "Novo valor" : "Valor" }}</Label>
          <Textarea
            :id="`${editorId}-value`"
            ref="field"
            v-model="value"
            rows="1"
            class="min-h-9 font-mono text-xs max-sm:min-h-11"
            :class="secret ? '[-webkit-text-security:disc] focus:[-webkit-text-security:none]' : ''"
            :placeholder="variable.secret ? '•••••• (digite para substituir)' : ''"
            spellcheck="false"
            autocomplete="off"
            :aria-invalid="(attempted && needsValue) || undefined"
            :aria-describedby="`${editorId}-hint`"
          />
          <p :id="`${editorId}-hint`" class="text-xs" :class="attempted && needsValue ? 'text-destructive' : 'text-muted-foreground'" :role="attempted && needsValue ? 'alert' : undefined">
            <template v-if="needsValue">Para deixar a variável visível, digite o valor: o valor secreto atual não pode ser lido.</template>
            <template v-else-if="variable.secret">Vazio mantém o valor atual.</template>
            <template v-else>O valor não é secreto: aparece aqui e na API.</template>
          </p>
        </div>
        <label v-if="supportsSecret" class="flex w-fit items-center gap-2 text-sm max-sm:min-h-11">
          <Switch v-model="secret" />
          Secreta
          <span class="text-muted-foreground text-xs">(o valor nunca volta a aparecer)</span>
        </label>
        <div class="flex flex-wrap justify-end gap-2">
          <Button type="button" size="sm" variant="outline" @click="emit('cancel')">Cancelar</Button>
          <Button type="submit" size="sm" :disabled="busy || (!result.ok && !needsValue)">Salvar</Button>
        </div>
      </form>
    </template>
  </li>
</template>
