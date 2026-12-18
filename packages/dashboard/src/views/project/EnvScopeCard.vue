<script setup lang="ts">
import { LockIcon, Trash2Icon } from "@lucide/vue";
import { computed, ref } from "vue";
import { type EnvPatch, api } from "@/api";
import type { EnvScope, EnvUpdated } from "@/api/schemas";
import BulkBar from "@/components/BulkBar.vue";
import SelectBox from "@/components/SelectBox.vue";
import { Button } from "@/components/ui/button";
import { keys, useAction } from "@/composables/queries";
import { useSelection } from "@/composables/selection";
import { listForConfirm } from "@/lib/bulk";
import { type EditResult, type EnvVariable, scopeVariables, secretMap } from "@/lib/env";
import { formatDateTime } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";
import EnvVariableRow from "./EnvVariableRow.vue";

/**
 * One scope (Produção or Preview): its variables, inline editing and bulk actions. Every change is
 * ONE `PATCH .../env` with the scope's revision, so a bulk removal is atomic.
 */
const props = defineProps<{ projectId: string; scope: EnvScope; label: string; supportsSecret: boolean }>();
const emit = defineEmits<{ rollout: [rolloutId: string | null] }>();
const confirm = useConfirmStore();

const variables = computed(() => scopeVariables(props.scope));
const editable = computed(() => variables.value.filter((v) => !v.managed));
const editing = ref<string | null>(null);
const selection = useSelection(() => editable.value.map((v) => v.name));
const markable = computed(() => secretMap(variables.value, selection.keys.value));
const production = computed(() => props.scope.scope === "production");

const update = useAction({
  run: (patch: Omit<EnvPatch, "scope" | "expectedRevision">) => api.updateEnv(props.projectId, { scope: props.scope.scope, expectedRevision: props.scope.revision, ...patch }),
  success: (result: EnvUpdated) =>
    result.rollout?.state && result.rollout.state !== "completed" ? "Variáveis salvas; aplicação em andamento" : `Variáveis salvas (${props.label.toLowerCase()})`,
  invalidate: () => [keys.env(props.projectId), keys.runtime(props.projectId)],
  onSuccess: (result) => emit("rollout", result.rollout?.rolloutId ?? null),
});
const busy = computed(() => update.isPending.value);
const redeploy = "Num app dinâmico, a produção é reimplantada com a mudança (com verificação de saúde).";

async function save(variable: EnvVariable, result: Extract<EditResult, { ok: true }>): Promise<void> {
  if (production.value) {
    const ok = await confirm.ask({
      title: `Gravar ${variable.name} em produção?`,
      description: `${variable.name}: ${result.summary}.\n\n${redeploy}`,
      confirmLabel: "Gravar",
    });
    if (!ok) return;
  }
  try {
    await update.mutateAsync(result.patch);
    editing.value = null;
  } catch {
    // toasted; the editor stays open with what was typed
  }
}

async function removeOne(variable: EnvVariable): Promise<void> {
  const ok = await confirm.ask({
    title: `Remover ${variable.name}?`,
    description: [`A variável deixa de existir em ${props.label.toLowerCase()}. O valor não pode ser recuperado.`, production.value ? "Num app dinâmico, a produção é reimplantada sem ela." : ""]
      .filter(Boolean)
      .join("\n\n"),
    confirmLabel: "Remover variável",
    destructive: true,
  });
  if (ok) await update.mutateAsync({ unset: [variable.name] }).catch(() => undefined);
}

async function removeSelected(): Promise<void> {
  const names = selection.keys.value;
  const ok = await confirm.ask({
    title: names.length === 1 ? `Remover 1 variável de ${props.label.toLowerCase()}?` : `Remover ${names.length} variáveis de ${props.label.toLowerCase()}?`,
    description: [
      "Todas saem de uma vez (ou nenhuma, se a lista mudou). Os valores não podem ser recuperados.",
      production.value ? "Num app dinâmico, a produção é reimplantada sem elas." : "",
      listForConfirm(names),
    ]
      .filter(Boolean)
      .join("\n\n"),
    confirmLabel: "Remover variáveis",
    destructive: true,
  });
  if (!ok) return;
  try {
    await update.mutateAsync({ unset: names });
    selection.clear();
    if (editing.value && names.includes(editing.value)) editing.value = null;
  } catch {
    // toasted
  }
}

async function markSecret(): Promise<void> {
  const names = Object.keys(markable.value);
  const ok = await confirm.ask({
    title: names.length === 1 ? "Marcar 1 variável como secreta?" : `Marcar ${names.length} variáveis como secretas?`,
    description: ["Os valores continuam os mesmos, mas deixam de aparecer aqui e na API, para sempre.", listForConfirm(names)].join("\n\n"),
    confirmLabel: "Marcar como secretas",
  });
  if (!ok) return;
  try {
    await update.mutateAsync({ secret: markable.value });
    selection.clear();
  } catch {
    // toasted
  }
}
</script>

<template>
  <section class="bg-card grid min-w-0 content-start gap-3 rounded-lg border p-4" :aria-label="label">
    <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
      <h3 class="font-medium">{{ label }}</h3>
      <span class="text-muted-foreground text-xs tabular-nums">revisão {{ scope.revision }}, {{ formatDateTime(scope.updatedAt) }}</span>
    </div>
    <p v-if="variables.length === 0" class="text-muted-foreground text-sm">Nenhuma variável.</p>
    <template v-else>
      <div v-if="editable.length > 1" class="px-1">
        <SelectBox :model-value="selection.allState.value" :label="`Selecionar todas as variáveis de ${label}`" text="Selecionar todas" @update:model-value="selection.toggleAll()" />
      </div>
      <ul class="divide-y text-sm">
        <EnvVariableRow
          v-for="v in variables"
          :key="v.name"
          :variable="v"
          :scope-label="label"
          :supports-secret="supportsSecret"
          :editing="editing === v.name"
          :selected="selection.has(v.name)"
          :busy="busy"
          @edit="editing = v.name"
          @cancel="editing = null"
          @save="save(v, $event)"
          @remove="removeOne(v)"
          @select="selection.set(v.name, $event)"
        />
      </ul>
    </template>

    <BulkBar :count="selection.count.value" :running="false" :done="0" :total="0" verb="" :summary="null" @clear="selection.clear()" @dismiss="() => undefined">
      <Button
        v-if="supportsSecret"
        size="sm"
        variant="outline"
        :disabled="busy || Object.keys(markable).length === 0"
        :title="Object.keys(markable).length === 0 ? 'As selecionadas já são secretas' : undefined"
        @click="markSecret"
      >
        <LockIcon aria-hidden="true" />Marcar como secretas
      </Button>
      <Button size="sm" variant="destructive" :disabled="busy" @click="removeSelected"><Trash2Icon aria-hidden="true" />Remover selecionadas</Button>
    </BulkBar>
  </section>
</template>
