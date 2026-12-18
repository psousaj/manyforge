<script setup lang="ts">
import { RefreshCwIcon, TriangleAlertIcon } from "@lucide/vue";
import { computed } from "vue";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { describeError } from "@/lib/errors";

/** Loading, error and empty states of one query; the default slot renders the data. */
const props = defineProps<{
  loading: boolean;
  error: unknown;
  empty?: boolean;
  emptyTitle?: string;
  emptyText?: string;
  rows?: number;
}>();
const emit = defineEmits<{ retry: [] }>();
const err = computed(() => (props.error ? describeError(props.error) : null));
</script>

<template>
  <div v-if="loading" class="grid gap-2" aria-busy="true" aria-live="polite">
    <span class="sr-only">Carregando…</span>
    <Skeleton v-for="n in rows ?? 3" :key="n" class="h-9 w-full" />
  </div>
  <div v-else-if="err" role="alert" class="border-destructive/40 bg-destructive/5 flex flex-wrap items-start gap-3 rounded-md border p-3 text-sm">
    <TriangleAlertIcon class="text-destructive mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      <p class="font-medium">{{ err.title }}</p>
      <p v-if="err.description" class="text-muted-foreground font-mono text-xs break-all">{{ err.description }}</p>
    </div>
    <Button size="sm" variant="outline" @click="emit('retry')"><RefreshCwIcon aria-hidden="true" />Tentar de novo</Button>
  </div>
  <div v-else-if="empty" class="text-muted-foreground rounded-md border border-dashed px-4 py-8 text-center text-sm">
    <p class="text-foreground font-medium">{{ emptyTitle ?? "Nada por aqui" }}</p>
    <p v-if="emptyText" class="mx-auto mt-1 max-w-prose">{{ emptyText }}</p>
    <div class="mt-3 flex justify-center empty:hidden"><slot name="empty-action" /></div>
  </div>
  <slot v-else />
</template>
