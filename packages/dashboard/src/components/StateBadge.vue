<script setup lang="ts">
import { computed } from "vue";
import { cn } from "@/lib/utils";

/** A lifecycle state with a colour by meaning: ok, in progress, attention, failure, idle. */
const props = defineProps<{ state: string; label?: string }>();

const TONES: Record<string, "ok" | "busy" | "warn" | "bad" | "idle"> = {
  ready: "ok", active: "ok", completed: "ok", static: "ok", serving: "ok", live: "ok",
  starting: "busy", restarting: "busy", provisioning: "busy", verifying: "busy", candidate_ready: "busy", switched: "busy", queued: "busy", draining: "busy", pending_verification: "busy", committing: "busy",
  paused: "warn", suspended: "warn", unknown: "warn", disabled: "idle", unavailable: "idle", destroyed: "idle", none: "idle", expired: "idle",
  failed: "bad",
};

const LABELS: Record<string, string> = {
  ready: "pronto", active: "ativo", completed: "concluído", static: "estático", starting: "iniciando", restarting: "reiniciando",
  provisioning: "provisionando", verifying: "verificando", candidate_ready: "candidato pronto", switched: "trocado", queued: "na fila",
  draining: "encerrando", pending_verification: "aguardando DNS", paused: "pausado", suspended: "suspenso", unknown: "desconhecido",
  disabled: "desativado", unavailable: "indisponível", destroyed: "destruído", failed: "falhou", expired: "expirado",
};

const tone = computed(() => TONES[props.state] ?? "idle");
const text = computed(() => props.label ?? LABELS[props.state] ?? props.state);
</script>

<template>
  <span
    :class="
      cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium whitespace-nowrap',
        tone === 'ok' && 'border-success/30 text-success bg-success/10',
        tone === 'busy' && 'border-primary/30 text-primary bg-primary/5',
        tone === 'warn' && 'border-warning/40 text-warning bg-warning/10',
        tone === 'bad' && 'border-destructive/40 text-destructive bg-destructive/10',
        tone === 'idle' && 'text-muted-foreground bg-muted',
      )
    "
    :title="state"
  >
    <span
      aria-hidden="true"
      :class="cn('size-1.5 rounded-full bg-current', tone === 'busy' && 'animate-pulse motion-reduce:animate-none')"
    />
    {{ text }}
  </span>
</template>
