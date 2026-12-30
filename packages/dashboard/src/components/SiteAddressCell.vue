<script setup lang="ts">
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from "reka-ui";
import { computed } from "vue";
import CopyValue from "@/components/CopyValue.vue";
import { displayUrl, otherSiteUrls } from "@/lib/site-url";

/**
 * A site's addresses in a table row: the canonical one, and a small button that opens the others over the page, so the row keeps
 * its height. Everywhere with room for them use `SiteAddresses`, which unfolds them in place.
 */
const props = defineProps<{ siteUrl: string; siteUrls: readonly string[]; subject: string }>();
const others = computed(() => otherSiteUrls(props.siteUrl, props.siteUrls));
</script>

<template>
  <div class="grid min-w-0 justify-items-start">
    <CopyValue :value="siteUrl" :text="displayUrl(siteUrl)" :href="siteUrl" :label="`Copiar endereço do site de ${subject}`" class="-my-0.5" />
    <PopoverRoot v-if="others.length">
      <PopoverTrigger
        class="text-muted-foreground hover:text-foreground data-[state=open]:text-foreground -mx-1 rounded-sm px-1 text-xs leading-5 underline-offset-4 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        :aria-label="`+${others.length} ${others.length === 1 ? 'endereço' : 'endereços'} de ${subject}`"
      >
        +{{ others.length }} {{ others.length === 1 ? "endereço" : "endereços" }}
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent
          align="start"
          :side-offset="4"
          :collision-padding="8"
          :aria-label="`Outros endereços de ${subject}`"
          class="bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 z-50 max-w-(--reka-popover-content-available-width) rounded-md border p-3 shadow-md outline-none"
        >
          <p class="text-muted-foreground mb-1 text-xs">O site também responde em</p>
          <ul class="grid gap-0.5" :aria-label="`Outros endereços de ${subject}`">
            <li v-for="url in others" :key="url" class="min-w-0">
              <CopyValue :value="url" :text="displayUrl(url)" :href="url" :label="`Copiar ${displayUrl(url)}`" />
            </li>
          </ul>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
  </div>
</template>
