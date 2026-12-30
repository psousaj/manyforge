<script setup lang="ts">
defineProps<{ title: string; description?: string; /** For `aria-labelledby` of the section it heads. */ titleId?: string }>();
</script>

<template>
  <div class="flex flex-wrap items-end justify-between gap-3">
    <div class="min-w-0">
      <h2 :id="titleId" class="text-base font-semibold">{{ title }}</h2>
      <p v-if="description" class="text-muted-foreground max-w-prose text-sm">{{ description }}</p>
    </div>
    <div class="flex flex-wrap items-center gap-2 empty:hidden"><slot /></div>
  </div>
</template>
