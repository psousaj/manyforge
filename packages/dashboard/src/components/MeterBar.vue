<script setup lang="ts">
import { computed } from "vue";
import { cn } from "@/lib/utils";

const props = defineProps<{ value: number | null; label: string; warnAt?: number }>();
const pct = computed(() => (props.value === null ? 0 : Math.max(0, Math.min(100, props.value))));
const warn = computed(() => props.value !== null && pct.value >= (props.warnAt ?? 80));
</script>

<template>
  <div
    class="bg-muted h-1.5 w-full overflow-hidden rounded-full"
    role="meter"
    :aria-label="label"
    aria-valuemin="0"
    aria-valuemax="100"
    :aria-valuenow="value ?? undefined"
  >
    <div :class="cn('h-full rounded-full transition-[width]', warn ? 'bg-warning' : 'bg-primary')" :style="{ width: `${pct}%` }" />
  </div>
</template>
