<script setup lang="ts">
import { TriangleAlertIcon, XIcon } from "@lucide/vue";
import { computed } from "vue";
import FormField from "@/components/FormField.vue";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SITE_SLUG } from "@/forms/schemas";
import { displayUrl, shortIdSiteUrl, slugSiteUrl } from "@/lib/site-url";

/**
 * "Endereço do site": the optional slug, a clear button, and the address it gives, previewed from the canonical URL the
 * server sent (`siteUrl`; without one the base is shown as a placeholder). `warnChange` adds what changing an existing
 * project's address breaks (docs/api.md "Site hosts", effects of changing it).
 */
const props = defineProps<{
  id: string;
  error?: string | undefined;
  /** vee-validate's field attributes (blur and change handlers). */
  fieldAttrs?: Record<string, unknown>;
  /** Any canonical site URL of this server, for the preview of the resulting address. */
  siteUrl: string | null;
  /** The address without a slug (the short id), when known. */
  shortId?: string | null;
  warnChange?: boolean;
}>();
const model = defineModel<string | undefined>({ required: true });

const normalized = computed(() => (model.value ?? "").trim().toLowerCase());
const valid = computed(() => SITE_SLUG.test(normalized.value) && !normalized.value.includes("--"));
const preview = computed(() => {
  if (!normalized.value) {
    const short = shortIdSiteUrl(props.siteUrl, props.shortId ?? null);
    return short ? { text: displayUrl(short), note: "sem endereço próprio: fica no endereço curto" } : null;
  }
  if (!valid.value) return null;
  const url = slugSiteUrl(props.siteUrl, normalized.value);
  return { text: url ? displayUrl(url) : `${normalized.value}.<domínio dos sites>`, note: "" };
});

function clear(): void {
  model.value = "";
}
</script>

<template>
  <div class="grid gap-1.5">
    <FormField
      :id="id"
      v-slot="{ describedby, invalid }"
      label="Endereço do site"
      :error="error"
      hint="Opcional. De 1 a 40 letras minúsculas, dígitos e hífens, sem hífen nas pontas."
    >
      <div class="flex gap-2">
        <Input
          :id="id"
          v-model="model"
          v-bind="fieldAttrs"
          class="font-mono"
          placeholder="meu-judoca"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          maxlength="64"
          :aria-invalid="invalid || undefined"
          :aria-describedby="[describedby, `${id}-preview`, warnChange ? `${id}-warning` : null].filter(Boolean).join(' ')"
        />
        <Button v-if="model" type="button" variant="outline" size="icon" class="shrink-0" aria-label="Limpar endereço do site" @click="clear">
          <XIcon aria-hidden="true" />
        </Button>
      </div>
    </FormField>
    <p :id="`${id}-preview`" class="text-muted-foreground min-w-0 text-xs" aria-live="polite">
      <template v-if="preview">
        Fica em <code class="text-foreground font-mono break-all">{{ preview.text }}</code><template v-if="preview.note"> ({{ preview.note }})</template>
      </template>
    </p>
    <p v-if="warnChange" :id="`${id}-warning`" class="bg-warning/10 text-foreground flex items-start gap-2 rounded-md border border-warning/40 p-2 text-xs">
      <TriangleAlertIcon class="text-warning mt-px size-4 shrink-0" aria-hidden="true" />
      <span>
        Mudar o endereço muda a URL de retorno do Auth: atualize-a no Google e no GitHub. Os links do endereço anterior param de
        apontar para cá (e ele fica livre para outro projeto).
      </span>
    </p>
  </div>
</template>
