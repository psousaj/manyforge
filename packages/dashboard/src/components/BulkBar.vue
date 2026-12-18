<script setup lang="ts">
import { CircleCheckIcon, CircleXIcon, LoaderCircleIcon, XIcon } from "@lucide/vue";
import { computed } from "vue";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import type { BulkSummary } from "@/lib/bulk";
import { describeError } from "@/lib/errors";
import { selectedLabel } from "@/lib/selection";
import { ApiError } from "@/api";

/**
 * The bar of a list's bulk actions: "N selecionados" and the actions (default slot), sticky at the
 * bottom of the viewport while the list is on screen; the progress of a running action; then the
 * per-item summary until dismissed.
 */
const props = defineProps<{ count: number; running: boolean; done: number; total: number; verb: string; summary: BulkSummary | null }>();
const emit = defineEmits<{ clear: []; dismiss: [] }>();

const percent = computed(() => (props.total > 0 ? Math.round((props.done / props.total) * 100) : 0));
/** The pt-BR explanation of a failure code, the same text a single action's toast would show. */
const explain = (code: string) => describeError(new ApiError({ status: 0, code, message: code })).title;
</script>

<template>
  <div class="contents">
    <div
      v-if="summary"
      role="status"
      class="bg-card grid gap-2 rounded-lg border p-3 text-sm"
      :class="summary.failed.length ? 'border-destructive/40' : 'border-success/40'"
    >
      <div class="flex items-start gap-2">
        <p class="min-w-0 flex-1 font-medium">
          {{ summary.verb }}: {{ summary.succeeded.length }} de {{ summary.succeeded.length + summary.failed.length }}
          <span v-if="summary.failed.length" class="text-destructive">({{ summary.failed.length }} {{ summary.failed.length === 1 ? "falhou" : "falharam" }})</span>
        </p>
        <Button size="icon-xs" variant="ghost" aria-label="Fechar resumo" @click="emit('dismiss')"><XIcon aria-hidden="true" /></Button>
      </div>
      <ul class="grid max-h-60 gap-1 overflow-y-auto">
        <li v-for="item in summary.failed" :key="`f-${item.label}`" class="flex min-w-0 items-start gap-1.5">
          <CircleXIcon class="text-destructive mt-0.5 size-4 shrink-0" aria-label="falhou" />
          <span class="min-w-0 break-all"><span class="font-mono text-xs">{{ item.label }}</span>: {{ explain(item.code) }} <code class="text-muted-foreground font-mono text-xs">{{ item.code }}</code></span>
        </li>
        <li v-for="label in summary.succeeded" :key="`s-${label}`" class="flex min-w-0 items-start gap-1.5">
          <CircleCheckIcon class="text-success mt-0.5 size-4 shrink-0" aria-label="concluído" />
          <span class="min-w-0 font-mono text-xs break-all">{{ label }}</span>
        </li>
      </ul>
    </div>

    <div
      v-if="count > 0 || running"
      class="bg-card/95 sticky bottom-0 z-30 -mx-4 grid gap-2 border-t px-4 py-2 shadow-[0_-4px_12px_-6px_rgb(0_0_0/0.15)] backdrop-blur pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:mx-0 sm:bottom-3 sm:rounded-lg sm:border"
      aria-label="Ações em lote"
      role="region"
      data-bulk-bar
    >
      <div v-if="running" class="grid gap-1.5" aria-live="polite">
        <div class="flex items-center justify-between text-sm">
          <span class="inline-flex items-center gap-2"><LoaderCircleIcon class="size-4 animate-spin" aria-hidden="true" />{{ verb }} {{ total }}…</span>
          <span class="text-muted-foreground tabular-nums">{{ done }} de {{ total }}</span>
        </div>
        <Progress :model-value="percent" :aria-label="`Progresso: ${verb}`" />
      </div>
      <div v-else class="flex flex-wrap items-center gap-2">
        <span class="text-sm font-medium tabular-nums" aria-live="polite">{{ selectedLabel(count) }}</span>
        <div class="flex flex-1 flex-wrap items-center justify-end gap-2"><slot /></div>
        <Button size="sm" variant="ghost" @click="emit('clear')">Limpar seleção</Button>
      </div>
    </div>
  </div>
</template>
