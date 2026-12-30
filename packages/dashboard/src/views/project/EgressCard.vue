<script setup lang="ts">
import { TriangleAlertIcon } from "@lucide/vue";
import { computed, nextTick, ref, watch } from "vue";
import { toast } from "vue-sonner";
import { api, isApiError } from "@/api";
import type { EgressPolicy } from "@/api/schemas";
import QueryState from "@/components/QueryState.vue";
import RolloutPanel from "@/components/RolloutPanel.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { keys, useAction, useProjectRuntime } from "@/composables/queries";
import { egressMessage, egressRouteMissing, egressView, egressWasSaved } from "@/lib/egress";
import { describeError, toastError } from "@/lib/errors";
import { useConfirmStore } from "@/stores/confirm";

/**
 * The project's internet access. The switch always shows the setting the server saved; what the running app really has is
 * shown next to it whenever the two differ (a failed or unfinished replacement of its VM).
 */
const props = defineProps<{ projectId: string }>();
const confirm = useConfirmStore();

/** The server answered that the replacement goes on after the request: read the runtime until the VMs match the setting. */
const following = ref(false);
const refetchEvery = ref<number | false>(false);
const runtime = useProjectRuntime(() => props.projectId, refetchEvery);
const view = computed(() => (runtime.data.value ? egressView(runtime.data.value) : null));
const routeMissing = ref(false);
const supported = computed(() => {
  if (routeMissing.value) return false;
  if (runtime.data.value) return view.value !== null;
  // `failureReason`, not `error`: the first such answer is final, whatever retries the query still makes.
  const failure = runtime.failureReason.value;
  return !(isApiError(failure) && (failure.code === "runtime_unavailable" || egressRouteMissing(failure)));
});

const apply = useAction({
  run: (egress: EgressPolicy) => api.setEgress(props.projectId, egress),
  success: egressMessage,
  silent: egressWasSaved, // the notice in the card says it, with the reason and the retry
  invalidate: () => [keys.runtime(props.projectId), keys.serverRuntime],
  onSuccess: (result) => {
    idleReads = 0;
    following.value = result.rollout !== null && result.rollout.state !== "completed";
  },
});

const on = computed(() => view.value?.saved === "public_internet");
const applying = computed(() => following.value || (view.value !== null && view.value.productionOutdated && view.value.rolloutRunning));
const busy = computed(() => apply.isPending.value || applying.value);
const runningRollout = computed(() => (applying.value && view.value?.rolloutRunning ? (runtime.data.value?.lastRollout?.rolloutId ?? null) : null));
/** Never claims for the running app what is only saved. */
const state = computed(() => {
  if (view.value?.productionOutdated) return on.value ? "Ligado, mas ainda não aplicado ao app no ar." : "Desligado, mas ainda não aplicado ao app no ar.";
  return on.value ? "Ligado: o app alcança qualquer endereço público." : "Desligado: o app só alcança o próprio banco de dados no ManyForge.";
});
const reason = computed(() => (egressWasSaved(apply.error.value) ? describeError(apply.error.value).description : null));

/** The server retries a pending cleanup by itself, up to a minute apart: a slow refresh lets the notice go away on its own. */
watch([applying, () => view.value?.cleanupPending === true], ([now, cleanup]) => (refetchEvery.value = now ? 2_000 : cleanup ? 15_000 : false), { immediate: true });
/** Our rollout may still be queued behind another one: a few reads without any rollout running mean that it will not come. */
const MAX_IDLE_READS = 5;
let idleReads = 0;
watch(runtime.dataUpdatedAt, () => {
  if (!following.value || !view.value) return;
  const last = runtime.data.value?.lastRollout;
  if (!view.value.productionOutdated) {
    following.value = false;
    toast.success(on.value ? "O app no ar agora tem acesso à internet" : "O app no ar não tem mais acesso à internet");
  } else if (view.value.rolloutRunning) idleReads = 0;
  else if ((last?.kind === "recycle" && last.state === "failed") || ++idleReads >= MAX_IDLE_READS) following.value = false;
});

async function send(egress: EgressPolicy): Promise<void> {
  try {
    await apply.mutateAsync(egress);
  } catch (error) {
    if (egressRouteMissing(error)) routeMissing.value = true;
    // Saved, but the runtime could not be read back (or already moved on): there is no notice to say it.
    if (egressWasSaved(error) && !view.value?.productionOutdated) toastError(error);
  }
  // The retry button disappears once it worked: the keyboard goes on from the switch instead of the top of the page.
  await nextTick();
  if (document.activeElement === null || document.activeElement === document.body) document.getElementById("egress")?.focus();
}

async function toggle(next: boolean): Promise<void> {
  if (busy.value || !view.value) return;
  const swap = view.value.live ? "O app no ar é trocado por uma nova máquina virtual, sem sair do ar." : "";
  const ok = await confirm.ask(
    next
      ? {
          title: "Permitir acesso à internet?",
          description: ["O código do app poderá enviar dados para qualquer endereço público.", swap].filter(Boolean).join("\n\n"),
          confirmLabel: "Permitir acesso",
        }
      : {
          title: "Desligar o acesso à internet?",
          description: ["Os serviços externos que o app usa, como pagamentos, e-mail e APIs, param de funcionar.", swap].filter(Boolean).join("\n\n"),
          confirmLabel: "Desligar acesso",
        },
  );
  if (ok) await send(next ? "public_internet" : "none");
}

function retry(): void {
  if (!busy.value && view.value) void send(view.value.saved);
}
</script>

<template>
  <section v-if="supported" class="bg-card grid gap-4 rounded-lg border p-4" aria-labelledby="egress-title">
    <SectionHeader
      title="Acesso à internet"
      title-id="egress-title"
      description="A rede do servidor, outros contêineres e outros projetos ficam sempre bloqueados."
    />
    <QueryState :loading="runtime.isPending.value" :error="view ? null : runtime.error.value" :rows="1" @retry="runtime.refetch()">
      <div v-if="view" class="grid gap-3">
        <div class="flex items-start gap-3">
          <!-- aria-disabled instead of disabled: a disabled button would lose the keyboard focus while the change is applied. -->
          <Switch
            id="egress"
            class="relative mt-px after:absolute after:-inset-3 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            :model-value="on"
            :aria-disabled="busy || undefined"
            aria-describedby="egress-state egress-note"
            @update:model-value="toggle"
          />
          <div class="grid min-w-0 gap-1">
            <Label for="egress" class="leading-5">Permitir que o app acesse a internet</Label>
            <p id="egress-state" class="text-muted-foreground text-sm">{{ state }}</p>
            <p v-if="view.production !== 'app'" id="egress-note" class="text-muted-foreground text-sm">
              {{
                view.production === "none"
                  ? "Nada publicado ainda: vale quando o app iniciar pela primeira vez."
                  : "Este projeto é um site estático: só terá efeito quando houver um app com servidor."
              }}
            </p>
          </div>
        </div>

        <!-- Always in the page, so that what appears in it is announced. -->
        <div role="status" class="grid gap-3 empty:hidden">
          <p v-if="apply.isPending.value" class="text-muted-foreground text-sm">
            {{ view.live ? "Aplicando ao app no ar, pode levar alguns segundos…" : "Salvando…" }}
          </p>
          <div v-else-if="applying" class="grid gap-2">
            <p class="text-muted-foreground text-sm">
              {{ on ? "Aplicando. Até terminar, o app no ar continua sem internet." : "Aplicando. Até terminar, o app no ar continua com internet." }}
            </p>
            <RolloutPanel v-if="runningRollout" :project-id="projectId" :rollout-id="runningRollout" />
          </div>
          <div
            v-else-if="view.productionOutdated"
            class="border-warning/40 bg-warning/10 flex flex-wrap items-start gap-3 rounded-md border p-3 text-sm"
          >
            <TriangleAlertIcon class="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div class="min-w-0 flex-1 basis-56">
              <p class="font-medium">{{ on ? "O app no ar ainda está sem internet" : "O app no ar ainda tem acesso à internet" }}</p>
              <p>A escolha foi salva, mas a versão em execução continua com o acesso anterior até ser aplicada.</p>
              <p v-if="reason" class="text-muted-foreground mt-1 text-xs break-words">{{ reason }}</p>
            </div>
            <Button size="sm" variant="outline" class="max-sm:w-full" @click="retry">Aplicar de novo</Button>
          </div>

          <div v-if="view.cleanupPending" class="border-warning/40 bg-warning/10 flex flex-wrap items-start gap-3 rounded-md border p-3 text-sm">
            <TriangleAlertIcon class="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div class="min-w-0 flex-1 basis-56">
              <p class="font-medium">Uma versão anterior ainda está sendo encerrada</p>
              <p>{{ on ? "Ela pode continuar sem internet." : "Ela pode ainda ter acesso à internet." }} O servidor tenta de novo sozinho.</p>
            </div>
            <!-- "Aplicar de novo" sends the same request: one button is enough. -->
            <Button
              v-if="!view.productionOutdated"
              size="sm"
              variant="outline"
              class="aria-disabled:cursor-not-allowed aria-disabled:opacity-50 max-sm:w-full"
              :aria-disabled="busy || undefined"
              @click="retry"
            >
              Tentar de novo
            </Button>
          </div>
        </div>

        <p v-if="view.previewOutdated" class="text-sm">
          Há preview em execução com o acesso anterior: reinicie-o em
          <RouterLink :to="{ name: 'project-previews', params: { id: projectId } }" class="text-primary underline-offset-4 hover:underline">Previews</RouterLink>.
        </p>
      </div>
    </QueryState>
  </section>
</template>
