import { defineStore } from "pinia";
import { shallowRef } from "vue";

export type ConfirmRequest = {
  title: string;
  description: string;
  confirmLabel: string;
  /** Red, for irreversible or access-breaking actions. */
  destructive?: boolean;
  /** When set, the operator must type this text exactly before confirming. */
  requireText?: string;
};

type Pending = ConfirmRequest & { resolve: (ok: boolean) => void };

/** One confirmation dialog for the whole app; `ask` resolves with the operator's answer. */
export const useConfirmStore = defineStore("confirm", () => {
  const pending = shallowRef<Pending | null>(null);

  function ask(request: ConfirmRequest): Promise<boolean> {
    pending.value?.resolve(false);
    return new Promise((resolve) => {
      pending.value = { ...request, resolve };
    });
  }

  function answer(ok: boolean): void {
    const current = pending.value;
    pending.value = null;
    current?.resolve(ok);
  }

  return { pending, ask, answer };
});
