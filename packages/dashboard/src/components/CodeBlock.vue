<script setup lang="ts">
import CopyButton from "@/components/CopyButton.vue";

/**
 * A short snippet to copy into the customer's app: a header with the language and the copy button,
 * then the code. On phones long lines wrap (the copied text is unchanged); from `sm` up they scroll
 * sideways inside the block. `contain: inline-size` keeps a long line from widening the page.
 */
defineProps<{ code: string; label: string; language?: string }>();
</script>

<template>
  <figure class="bg-muted/50 min-w-0 rounded-md border [contain:inline-size]">
    <figcaption class="text-muted-foreground flex items-center justify-between gap-2 border-b py-0.5 pr-0.5 pl-3 font-mono text-[0.7rem]">
      <span>{{ language ?? "código" }}</span>
      <CopyButton :value="code" :label="`Copiar: ${label}`" />
    </figcaption>
    <pre
      class="overflow-x-auto p-3 font-mono text-xs leading-relaxed max-sm:whitespace-pre-wrap max-sm:[overflow-wrap:anywhere]"
      tabindex="0"
      :aria-label="label"
    ><code>{{ code }}</code></pre>
  </figure>
</template>
