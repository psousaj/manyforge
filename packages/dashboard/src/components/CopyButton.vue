<script setup lang="ts">
import { CheckIcon, CopyIcon } from "@lucide/vue";
import { ref } from "vue";
import { toast } from "vue-sonner";
import { Button } from "@/components/ui/button";

const props = defineProps<{ value: string | (() => Promise<string>); label?: string }>();
const copied = ref(false);

async function copy(): Promise<void> {
  try {
    const text = typeof props.value === "string" ? props.value : await props.value();
    await navigator.clipboard.writeText(text);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1500);
  } catch {
    toast.error("Não foi possível copiar");
  }
}
</script>

<template>
  <Button type="button" variant="ghost" size="icon-xs" :aria-label="label ?? 'Copiar'" :title="label ?? 'Copiar'" @click="copy">
    <CheckIcon v-if="copied" class="text-success" aria-hidden="true" />
    <CopyIcon v-else aria-hidden="true" />
  </Button>
</template>
