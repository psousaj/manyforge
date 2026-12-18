<script setup lang="ts">
import { ChevronRightIcon } from "@lucide/vue";
import { computed } from "vue";
import CopyValue from "@/components/CopyValue.vue";
import { displayUrl, otherSiteUrls } from "@/lib/site-url";
import { cn } from "@/lib/utils";

/**
 * The site's canonical address as the main link (with copy) and, folded under "outros endereços", the other addresses the
 * site also answers at (short id, legacy `prj-`). A native `<details>`: keyboard and screen readers get it for free.
 */
const props = defineProps<{ siteUrl: string | null; siteUrls: readonly string[]; subject?: string; class?: string }>();
const others = computed(() => otherSiteUrls(props.siteUrl, props.siteUrls));
const what = computed(() => (props.subject ? ` de ${props.subject}` : ""));
</script>

<template>
  <div v-if="siteUrl" :class="cn('grid min-w-0 justify-items-start gap-0.5', props.class)">
    <CopyValue :value="siteUrl" :text="displayUrl(siteUrl)" :href="siteUrl" :label="`Copiar endereço do site${what}`" class="hover:text-foreground" />
    <details v-if="others.length" class="group/addr min-w-0 max-w-full">
      <summary
        class="text-muted-foreground hover:text-foreground inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-xs outline-none select-none focus-visible:ring-3 focus-visible:ring-ring/50 max-sm:min-h-11 [&::-webkit-details-marker]:hidden"
      >
        <ChevronRightIcon class="size-3.5 transition-transform group-open/addr:rotate-90" aria-hidden="true" />
        outros endereços ({{ others.length }})
      </summary>
      <ul class="grid min-w-0 gap-0.5 pl-4" :aria-label="`Outros endereços${what}`">
        <li v-for="url in others" :key="url" class="min-w-0">
          <CopyValue :value="url" :text="displayUrl(url)" :href="url" :label="`Copiar ${displayUrl(url)}`" class="text-muted-foreground hover:text-foreground" />
        </li>
      </ul>
    </details>
  </div>
</template>
