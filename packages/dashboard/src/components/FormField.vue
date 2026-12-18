<script setup lang="ts">
import { Label } from "@/components/ui/label";

/** Label, control (default slot), hint and the field's validation error, wired for screen readers. */
defineProps<{ id: string; label: string; error?: string | undefined; hint?: string }>();
</script>

<template>
  <div class="grid content-start gap-1.5">
    <Label :for="id">{{ label }}</Label>
    <slot :describedby="error ? `${id}-error` : hint ? `${id}-hint` : undefined" :invalid="Boolean(error)" />
    <p v-if="error" :id="`${id}-error`" class="text-destructive text-xs" role="alert">{{ error }}</p>
    <p v-else-if="hint" :id="`${id}-hint`" class="text-muted-foreground text-xs">{{ hint }}</p>
  </div>
</template>
