<script setup lang="ts">
import { MinusIcon } from "@lucide/vue";
import { Checkbox } from "@/components/ui/checkbox";
import type { SelectAllState } from "@/lib/selection";

/**
 * A row's (or "select all") checkbox for bulk actions. The box stays small, but its hit area is
 * 44 px on phones (an invisible inset around it) and the optional visible text is its label.
 */
const props = defineProps<{ modelValue: SelectAllState; label: string; text?: string; disabled?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();
</script>

<template>
  <label class="inline-flex cursor-pointer items-center gap-2 text-sm select-none has-disabled:cursor-not-allowed max-md:min-h-11">
    <Checkbox
      :model-value="props.modelValue"
      :aria-label="text ? undefined : label"
      :disabled="disabled"
      class="relative after:absolute after:-inset-3.5 after:content-['']"
      @update:model-value="emit('update:modelValue', $event === true)"
    >
      <!-- Some rows only: a dash, so it does not read as "all selected". -->
      <template v-if="props.modelValue === 'indeterminate'" #default><MinusIcon class="size-3.5" aria-hidden="true" /></template>
    </Checkbox>
    <span v-if="text">{{ text }}</span>
  </label>
</template>
