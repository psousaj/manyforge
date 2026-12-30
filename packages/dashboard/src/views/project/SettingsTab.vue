<script setup lang="ts">
import { TriangleAlertIcon } from "@lucide/vue";
import { useQueryClient } from "@tanstack/vue-query";
import { useForm } from "vee-validate";
import { computed, watch } from "vue";
import { useRouter } from "vue-router";
import { api, isApiError } from "@/api";
import FormField from "@/components/FormField.vue";
import SiteSlugField from "@/components/SiteSlugField.vue";
import SectionHeader from "@/components/SectionHeader.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { keys, useAction, useProject } from "@/composables/queries";
import { projectSettingsSchema } from "@/forms/schemas";
import { zodForm } from "@/forms/typed-schema";
import { describeError } from "@/lib/errors";
import { useConfirmStore } from "@/stores/confirm";
import EgressCard from "./EgressCard.vue";

const props = defineProps<{ id: string }>();
const router = useRouter();
const queryClient = useQueryClient();
const confirm = useConfirmStore();
const { project } = useProject(() => props.id);

const { defineField, handleSubmit, errors, resetForm, meta, setFieldError } = useForm({
  validationSchema: zodForm(projectSettingsSchema),
  initialValues: { name: "", group: "", slug: "" },
});
const [name, nameAttrs] = defineField("name");
const [group, groupAttrs] = defineField("group");
const [slug, slugAttrs] = defineField("slug");
watch(
  project,
  (p) => {
    if (p) resetForm({ values: { name: p.name ?? "", group: p.group ?? "", slug: p.siteSlug ?? "" } });
  },
  { immediate: true },
);
/** A server from before site slugs sends no short id; it would refuse the field, so it is not offered. */
const supportsSlug = computed(() => Boolean(project.value?.siteShortId));

type Patch = { name: string | null; group: string | null; slug?: string | null };
const save = useAction({
  run: (input: Patch) => api.updateProject(props.id, input),
  success: "Projeto atualizado",
  // A new address moves the site URL and the Auth callback URLs: refetch everything of the project.
  invalidate: (input) => [keys.projects, keys.serverRuntime, ...("slug" in input ? [keys.project(props.id)] : [keys.runtime(props.id)])],
});
const submit = handleSubmit(async (values) => {
  const patch: Patch = { name: values.name, group: values.group };
  // Only a changed address is sent: setting it again is harmless, but nothing else needs it.
  if (supportsSlug.value && values.slug !== (project.value?.siteSlug ?? null)) patch.slug = values.slug;
  try {
    await save.mutateAsync(patch);
  } catch (error) {
    if (isApiError(error) && error.code.startsWith("site_slug_")) setFieldError("slug", describeError(error).title.replace(/\.$/, ""));
  }
});

const remove = useAction({
  run: () => api.deleteProject(props.id, props.id),
  success: "Projeto apagado",
  onSuccess: () => {
    queryClient.removeQueries({ queryKey: keys.project(props.id) });
    void router.replace({ name: "projects" });
  },
  invalidate: () => [keys.projects, keys.serverRuntime],
});

async function askDelete(): Promise<void> {
  const ok = await confirm.ask({
    title: "Apagar o projeto inteiro?",
    description: [
      "Irreversível. Somem o site publicado, os previews, as instâncias, os domínios, o banco de dados, os usuários do Auth, as variáveis de ambiente, os tokens e os artefatos.",
      "O id e os endereços de preview ficam reservados para sempre e não podem ser reutilizados.",
      "Se a exclusão parar no meio, o projeto fica bloqueado: repita esta ação para concluir.",
    ].join("\n\n"),
    confirmLabel: "Apagar projeto",
    destructive: true,
    requireText: props.id,
  });
  if (ok) await remove.mutateAsync(undefined).catch(() => undefined);
}
</script>

<template>
  <div class="grid grid-cols-[minmax(0,1fr)] gap-6">
    <section class="bg-card grid gap-4 rounded-lg border p-4">
      <SectionHeader title="Identificação" description="O endereço do site é o que o cliente acessa. O grupo é só um rótulo para somar o uso de recursos; projetos do mesmo grupo não compartilham nada." />
      <form class="grid gap-4 sm:max-w-md" novalidate @submit="submit">
        <FormField id="settings-name" v-slot="{ describedby, invalid }" label="Nome" :error="errors.name" hint="Deixe vazio para remover.">
          <Input id="settings-name" v-model="name" v-bind="nameAttrs" autocomplete="off" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
        </FormField>
        <FormField id="settings-group" v-slot="{ describedby, invalid }" label="Grupo" :error="errors.group" hint="Letras minúsculas, dígitos e hífens. Vazio tira o projeto do grupo.">
          <Input id="settings-group" v-model="group" v-bind="groupAttrs" autocomplete="off" spellcheck="false" :aria-invalid="invalid || undefined" :aria-describedby="describedby" />
        </FormField>
        <SiteSlugField
          v-if="supportsSlug"
          id="settings-slug"
          v-model="slug"
          :field-attrs="slugAttrs"
          :error="errors.slug"
          :site-url="project?.siteUrl ?? null"
          :short-id="project?.siteShortId ?? null"
          warn-change
        />
        <div>
          <Button type="submit" size="sm" :disabled="!meta.dirty || save.isPending.value">Salvar alterações</Button>
        </div>
      </form>
    </section>

    <EgressCard :key="id" :project-id="id" />

    <section class="border-destructive/50 bg-destructive/5 grid gap-3 rounded-lg border p-4" aria-labelledby="danger-title">
      <div class="flex items-start gap-3">
        <TriangleAlertIcon class="text-destructive mt-0.5 size-5 shrink-0" aria-hidden="true" />
        <div class="grid gap-1">
          <h2 id="danger-title" class="text-destructive font-semibold">Apagar projeto</h2>
          <p class="text-sm">
            Apaga tudo o que o projeto tem, de forma irreversível. Para confirmar, será pedido o id
            <code class="bg-background rounded px-1 font-mono text-xs break-all">{{ id }}</code>.
          </p>
        </div>
      </div>
      <div>
        <Button variant="destructive" size="sm" :disabled="remove.isPending.value" @click="askDelete">
          {{ remove.isPending.value ? "Apagando…" : "Apagar projeto" }}
        </Button>
      </div>
    </section>
  </div>
</template>
