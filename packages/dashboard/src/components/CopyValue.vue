<script setup lang="ts">
import CopyButton from "@/components/CopyButton.vue";
import { cn } from "@/lib/utils";

/**
 * A long machine value (id, digest, URL, secret-free config) on one line: truncated with an ellipsis
 * so it never widens the page, the whole value in the tooltip, and a copy button for the exact text.
 * `wrap` breaks it over lines instead (for values that must be read, not only copied).
 */
const props = defineProps<{ value: string; label: string; wrap?: boolean; href?: string; class?: string }>();
</script>

<template>
  <span :class="cn('inline-flex max-w-full min-w-0 items-center gap-0.5 align-middle', props.class)">
    <a
      v-if="href"
      :href="href"
      target="_blank"
      rel="noopener noreferrer"
      :title="value"
      :class="cn('min-w-0 font-mono text-xs underline-offset-4 hover:underline', wrap ? 'break-all' : 'truncate')"
    >{{ value }}</a>
    <code v-else :title="value" :class="cn('min-w-0 font-mono text-xs', wrap ? 'break-all' : 'truncate')">{{ value }}</code>
    <CopyButton :value="value" :label="label" class="shrink-0" />
  </span>
</template>
