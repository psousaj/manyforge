<script setup lang="ts">
import { FilesIcon, FolderUpIcon, LoaderCircleIcon, UploadIcon, XIcon } from "@lucide/vue";
import { useQueryClient } from "@tanstack/vue-query";
import { computed, onMounted, ref, shallowRef } from "vue";
import { toast } from "vue-sonner";
import { uploadArtifact } from "@/api";
import type { UploadedArtifact } from "@/api/schemas";
import { ArtifactPrepareError, type ArtifactInputFile, prepareArtifact, stripCommonRoot } from "@/api/upload";
import DigestText from "@/components/DigestText.vue";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { keys } from "@/composables/queries";
import { toastError } from "@/lib/errors";
import { formatBytes } from "@/lib/format";

const props = defineProps<{ projectId: string }>();
const emit = defineEmits<{ uploaded: [result: UploadedArtifact] }>();
const queryClient = useQueryClient();

const dirInput = ref<HTMLInputElement | null>(null);
const filesInput = ref<HTMLInputElement | null>(null);
const selected = shallowRef<ArtifactInputFile[]>([]);
const phase = ref<"idle" | "hashing" | "uploading">("idle");
const progress = ref(0);
const result = ref<UploadedArtifact | null>(null);
let controller: AbortController | null = null;

onMounted(() => {
  if (dirInput.value) dirInput.value.webkitdirectory = true;
});

const totalBytes = computed(() => selected.value.reduce((sum, f) => sum + f.blob.size, 0));
const busy = computed(() => phase.value !== "idle");

function pick(event: Event, fromDirectory: boolean): void {
  const input = event.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = "";
  if (files.length === 0) return;
  const rawPaths = files.map((f) => (fromDirectory && f.webkitRelativePath ? f.webkitRelativePath : f.name));
  const paths = fromDirectory ? stripCommonRoot(rawPaths) : rawPaths;
  selected.value = files.map((blob, i) => ({ path: (paths[i] as string).normalize("NFC"), blob }));
  result.value = null;
}

async function send(): Promise<void> {
  controller = new AbortController();
  result.value = null;
  progress.value = 0;
  try {
    phase.value = "hashing";
    const prepared = await prepareArtifact(selected.value, undefined, (done, total) => (progress.value = Math.round((done / total) * 100)));
    if (controller.signal.aborted) return;
    phase.value = "uploading";
    progress.value = 0;
    const uploaded = await uploadArtifact(props.projectId, prepared, {
      signal: controller.signal,
      onProgress: (loaded, total) => (progress.value = total > 0 ? Math.round((loaded / total) * 100) : 0),
    });
    result.value = uploaded;
    selected.value = [];
    toast.success(uploaded.created ? "Artefato enviado" : "Esse artefato já existia neste projeto");
    await queryClient.invalidateQueries({ queryKey: keys.project(props.projectId) });
    emit("uploaded", uploaded);
  } catch (error) {
    if (error instanceof ArtifactPrepareError) toast.error("Não foi possível preparar o envio", { description: error.message });
    else toastError(error);
  } finally {
    phase.value = "idle";
    controller = null;
  }
}

function cancel(): void {
  controller?.abort();
}
</script>

<template>
  <div class="grid gap-3">
    <div class="flex flex-wrap items-center gap-2">
      <input ref="dirInput" type="file" class="sr-only" tabindex="-1" aria-hidden="true" @change="pick($event, true)" />
      <input ref="filesInput" type="file" multiple class="sr-only" tabindex="-1" aria-hidden="true" @change="pick($event, false)" />
      <Button variant="outline" size="sm" :disabled="busy" @click="dirInput?.click()"><FolderUpIcon aria-hidden="true" />Escolher pasta (dist)</Button>
      <Button variant="ghost" size="sm" :disabled="busy" @click="filesInput?.click()"><FilesIcon aria-hidden="true" />Escolher arquivos</Button>
      <span v-if="selected.length > 0" class="text-muted-foreground text-sm tabular-nums">
        {{ selected.length }} {{ selected.length === 1 ? "arquivo" : "arquivos" }}, {{ formatBytes(totalBytes) }}
      </span>
    </div>

    <details v-if="selected.length > 0 && !busy" class="text-sm">
      <summary class="text-muted-foreground cursor-pointer select-none">Ver caminhos no artefato</summary>
      <ul class="bg-muted/50 mt-2 max-h-48 overflow-auto rounded-md border p-2 font-mono text-xs">
        <li v-for="f in selected.slice(0, 200)" :key="f.path" class="flex justify-between gap-4">
          <span class="truncate">{{ f.path }}</span><span class="text-muted-foreground shrink-0">{{ formatBytes(f.blob.size) }}</span>
        </li>
        <li v-if="selected.length > 200" class="text-muted-foreground">e mais {{ selected.length - 200 }}…</li>
      </ul>
    </details>

    <div v-if="busy" class="grid gap-1.5" aria-live="polite">
      <div class="flex items-center justify-between text-sm">
        <span class="inline-flex items-center gap-2">
          <LoaderCircleIcon class="size-4 animate-spin" aria-hidden="true" />
          {{ phase === "hashing" ? "Calculando hashes" : "Enviando" }}
        </span>
        <span class="text-muted-foreground tabular-nums">{{ progress }}%</span>
      </div>
      <Progress :model-value="progress" :aria-label="phase === 'hashing' ? 'Progresso do cálculo de hashes' : 'Progresso do envio'" />
    </div>

    <div class="flex gap-2">
      <Button v-if="!busy" size="sm" :disabled="selected.length === 0" @click="send"><UploadIcon aria-hidden="true" />Enviar artefato</Button>
      <Button v-else size="sm" variant="outline" @click="cancel"><XIcon aria-hidden="true" />Cancelar envio</Button>
    </div>

    <div v-if="result" class="bg-muted/40 grid gap-2 rounded-md border p-3 text-sm">
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span class="font-medium">{{ result.created ? "Artefato novo" : "Artefato já existente" }}</span>
        <span class="text-muted-foreground tabular-nums">{{ result.fileCount }} arquivos, {{ formatBytes(result.totalBytes) }}</span>
        <span v-if="result.runtime" class="text-muted-foreground">app dinâmico ({{ result.runtime.kind }})</span>
        <span v-else class="text-muted-foreground">site estático</span>
      </div>
      <DigestText :digest="result.digest" full />
      <p v-if="result.runtime && result.runtime.env.required.length" class="text-muted-foreground text-xs">
        Variáveis obrigatórias: <code class="font-mono">{{ result.runtime.env.required.join(", ") }}</code>
      </p>
      <div class="flex flex-wrap gap-2 empty:hidden"><slot name="actions" :result="result" /></div>
    </div>
  </div>
</template>
