<script setup lang="ts">
import "vue-sonner/style.css";
import ConfirmHost from "@/components/ConfirmHost.vue";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useThemeStore } from "@/stores/theme";

const theme = useThemeStore();
</script>

<template>
  <TooltipProvider :delay-duration="300">
    <RouterView />
    <ConfirmHost />
    <Toaster :theme="theme.choice" rich-colors close-button position="bottom-right" />
  </TooltipProvider>
</template>
