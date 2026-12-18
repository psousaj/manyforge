<script setup lang="ts">
import { toRef } from "vue";
import QueryState from "@/components/QueryState.vue";
import DigestText from "@/components/DigestText.vue";
import StateBadge from "@/components/StateBadge.vue";
import { useRollout } from "@/composables/queries";
import { formatDateTime, formatTime } from "@/lib/format";
import { ROLLOUT_KINDS } from "@/lib/labels";

const props = defineProps<{ projectId: string; rolloutId: string }>();
const rollout = useRollout(toRef(props, "projectId"), toRef(props, "rolloutId"));

</script>

<template>
  <div class="grid gap-2">
    <QueryState :loading="rollout.isPending.value" :error="rollout.error.value" :rows="1" @retry="rollout.refetch()">
      <template v-if="rollout.data.value">
        <div class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <span class="font-medium">{{ ROLLOUT_KINDS[rollout.data.value.kind] ?? rollout.data.value.kind }}</span>
          <StateBadge :state="rollout.data.value.state" />
          <span class="text-muted-foreground">para <DigestText :digest="rollout.data.value.targetDigest" /></span>
          <span class="text-muted-foreground">atualizado {{ formatDateTime(rollout.data.value.updatedAt) }}</span>
        </div>
        <p v-if="rollout.data.value.failureReason" class="text-destructive text-sm">
          Motivo: <code class="font-mono text-xs">{{ rollout.data.value.failureReason }}</code>
        </p>
        <ol v-if="rollout.data.value.events.length" class="bg-muted/40 max-h-48 overflow-auto rounded-md border p-2 font-mono text-xs">
          <li v-for="(e, i) in rollout.data.value.events" :key="i" class="flex gap-3">
            <span class="text-muted-foreground shrink-0">{{ formatTime(e.at) }}</span>
            <span>{{ e.event }}<span v-if="e.detail" class="text-muted-foreground"> ({{ e.detail }})</span></span>
          </li>
        </ol>
      </template>
    </QueryState>
  </div>
</template>
