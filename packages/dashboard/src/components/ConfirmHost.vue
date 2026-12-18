<script setup lang="ts">
import { computed, ref, watch } from "vue";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useConfirmStore } from "@/stores/confirm";

const store = useConfirmStore();
const typed = ref("");
const open = computed({
  get: () => store.pending !== null,
  set: (value: boolean) => {
    if (!value) store.answer(false);
  },
});
watch(
  () => store.pending,
  () => (typed.value = ""),
);
const canConfirm = computed(() => !store.pending?.requireText || typed.value === store.pending.requireText);

function confirm(): void {
  if (canConfirm.value) store.answer(true);
}
</script>

<template>
  <AlertDialog v-model:open="open">
    <AlertDialogContent v-if="store.pending" :class="store.pending.destructive ? 'border-destructive/50' : ''">
      <form class="grid gap-4" @submit.prevent="confirm">
        <AlertDialogHeader>
          <AlertDialogTitle :class="store.pending.destructive ? 'text-destructive' : ''">{{ store.pending.title }}</AlertDialogTitle>
          <AlertDialogDescription class="whitespace-pre-line">{{ store.pending.description }}</AlertDialogDescription>
        </AlertDialogHeader>
        <div v-if="store.pending.requireText" class="grid gap-2">
          <Label for="confirm-text" class="block leading-relaxed">
            Digite <code class="bg-muted rounded px-1 font-mono text-xs break-all">{{ store.pending.requireText }}</code> para confirmar
          </Label>
          <Input id="confirm-text" v-model="typed" autocomplete="off" spellcheck="false" class="font-mono text-sm" />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel type="button">Cancelar</AlertDialogCancel>
          <Button type="submit" :variant="store.pending.destructive ? 'destructive' : 'default'" :disabled="!canConfirm">
            {{ store.pending.confirmLabel }}
          </Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  </AlertDialog>
</template>
