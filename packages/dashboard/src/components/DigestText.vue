<script setup lang="ts">
import CopyButton from "@/components/CopyButton.vue";
import { shortDigest } from "@/lib/format";

defineProps<{ digest: string | null | undefined; full?: boolean }>();
</script>

<template>
  <span v-if="digest" class="inline-flex items-center gap-0.5">
    <code class="font-mono text-xs" :class="full ? 'break-all' : ''" :title="digest">{{ full ? digest : shortDigest(digest) }}</code>
    <CopyButton :value="digest" label="Copiar digest" />
  </span>
  <span v-else class="text-muted-foreground">—</span>
</template>
