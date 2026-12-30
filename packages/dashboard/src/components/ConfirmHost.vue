<script setup lang="ts">
import { CheckIcon, CopyIcon } from "@lucide/vue";
import { computed, ref, watch } from "vue";
import { toast } from "vue-sonner";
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
import { useConfirmStore } from "@/stores/confirm";

const store = useConfirmStore();
const typed = ref("");
const copied = ref(false);
const open = computed({
  get: () => store.pending !== null,
  set: (value: boolean) => {
    if (!value) store.answer(false);
  },
});
watch(
  () => store.pending,
  () => {
    typed.value = "";
    copied.value = false;
  },
);
const canConfirm = computed(() => !store.pending?.requireText || typed.value.trim() === store.pending.requireText);

function confirm(): void {
  if (canConfirm.value) store.answer(true);
}

/** Copies the required text and moves to the field, so the next key press can be paste. */
async function copyRequired(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = true;
  } catch {
    toast.error("Não foi possível copiar");
  }
  document.getElementById("confirm-text")?.focus();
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
          <p id="confirm-text-label" class="text-sm font-medium">Clique para copiar e cole abaixo para confirmar</p>
          <button
            type="button"
            :title="copied ? 'Copiado' : 'Copiar'"
            class="bg-muted hover:bg-accent focus-visible:ring-ring/50 flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-left outline-none focus-visible:ring-[3px]"
            @click="copyRequired(store.pending.requireText)"
          >
            <code id="confirm-text-value" class="min-w-0 font-mono text-xs break-all">{{ store.pending.requireText }}</code>
            <span class="flex shrink-0 items-center gap-1 text-xs" aria-live="polite">
              <CheckIcon v-if="copied" class="text-success size-4" aria-hidden="true" />
              <CopyIcon v-else class="size-4" aria-hidden="true" />
              {{ copied ? "Copiado" : "Copiar" }}
            </span>
          </button>
          <Input id="confirm-text" v-model="typed" aria-labelledby="confirm-text-label confirm-text-value" autocomplete="off" spellcheck="false" class="font-mono text-sm" />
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
