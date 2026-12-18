import { defineStore } from "pinia";
import { ref, watchEffect } from "vue";

export type ThemeChoice = "system" | "light" | "dark";
const KEY = "manyforge.theme";

function readChoice(): ThemeChoice {
  const stored = globalThis.localStorage?.getItem(KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

export const useThemeStore = defineStore("theme", () => {
  const choice = ref<ThemeChoice>(readChoice());
  const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  const systemDark = ref(media?.matches ?? false);
  media?.addEventListener("change", (e) => (systemDark.value = e.matches));

  watchEffect(() => {
    const dark = choice.value === "dark" || (choice.value === "system" && systemDark.value);
    document.documentElement.classList.toggle("dark", dark);
    if (choice.value === "system") globalThis.localStorage?.removeItem(KEY);
    else globalThis.localStorage?.setItem(KEY, choice.value);
  });

  function cycle(): void {
    choice.value = choice.value === "system" ? "light" : choice.value === "light" ? "dark" : "system";
  }

  return { choice, cycle };
});
