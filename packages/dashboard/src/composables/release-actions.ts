import { ref, type MaybeRefOrGetter, toValue } from "vue";
import { api } from "@/api";
import type { ReleaseOutcome } from "@/api/schemas";
import { shortDigest } from "@/lib/format";
import { useConfirmStore } from "@/stores/confirm";
import { keys, useAction, useReleases } from "./queries";

function outcomeMessage(outcome: ReleaseOutcome, verb: "Publicado" | "Revertido"): string {
  if (outcome.pending) return "A implantação continua em andamento; acompanhe abaixo.";
  if (!outcome.changed) return "Essa versão já está no ar.";
  if (outcome.cleanupPending) return `${verb}. A máquina virtual anterior ainda está sendo encerrada.`;
  return `${verb}: ${shortDigest(outcome.digest)} está no ar.`;
}

/** Publish and rollback with confirmation, the optimistic `expectedCurrentDigest` and rollout tracking. */
export function useReleaseActions(projectId: MaybeRefOrGetter<string>) {
  const id = () => toValue(projectId);
  const releases = useReleases(projectId);
  const confirm = useConfirmStore();
  const trackedRollout = ref<string | null>(null);
  const invalidate = () => [keys.project(id()), keys.serverRuntime] as const;
  const track = (outcome: ReleaseOutcome) => {
    if (outcome.rolloutId) trackedRollout.value = outcome.rolloutId;
  };

  const publishMutation = useAction({
    run: (vars: { digest: string; expectedCurrentDigest: string | null; direct: boolean }) => api.publish(id(), vars),
    success: (outcome) => outcomeMessage(outcome, "Publicado"),
    invalidate,
    onSuccess: track,
  });

  const rollbackMutation = useAction({
    run: (vars: { toDigest: string; expectedCurrentDigest: string | null }) => api.rollback(id(), vars),
    success: (outcome) => outcomeMessage(outcome, "Revertido"),
    invalidate,
    onSuccess: track,
  });

  async function currentDigest(): Promise<string | null> {
    const fresh = await releases.refetch();
    return fresh.data?.current?.digest ?? null;
  }

  async function publish(digest: string, options: { direct?: boolean } = {}): Promise<void> {
    const current = await currentDigest();
    const direct = options.direct === true;
    const lines = [`O site passa a servir ${shortDigest(digest)}${current ? ` no lugar de ${shortDigest(current)}` : ""}.`];
    if (current === null) {
      lines.push("Primeira publicação: os previews do projeto param e, se houver banco de dados, ele é esvaziado uma única vez, de forma irreversível.");
    }
    if (direct) lines.push("Publicação direta: pula a exigência de preview aprovado. Use só a pedido do cliente ou para correção urgente.");
    const ok = await confirm.ask({
      title: direct ? "Publicar direto em produção?" : "Publicar esta versão?",
      description: lines.join("\n\n"),
      confirmLabel: "Publicar",
      destructive: current === null || direct,
    });
    if (!ok) return;
    await publishMutation.mutateAsync({ digest, expectedCurrentDigest: current, direct }).catch(() => undefined);
  }

  async function rollback(toDigest: string): Promise<void> {
    const current = await currentDigest();
    const ok = await confirm.ask({
      title: "Reverter o site?",
      description: `Os visitantes passam a ver ${shortDigest(toDigest)} imediatamente${current ? `, no lugar de ${shortDigest(current)}` : ""}.`,
      confirmLabel: "Reverter",
      destructive: true,
    });
    if (!ok) return;
    await rollbackMutation.mutateAsync({ toDigest, expectedCurrentDigest: current }).catch(() => undefined);
  }

  return { releases, publish, rollback, publishMutation, rollbackMutation, trackedRollout };
}
