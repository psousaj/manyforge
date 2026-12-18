import { defineStore } from "pinia";
import { ref } from "vue";
import { api, isApiError } from "@/api";

export type SessionStatus = "unknown" | "authenticated" | "anonymous";

/** Whether this browser holds an operator session. The session itself is an HttpOnly cookie. */
export const useSessionStore = defineStore("session", () => {
  const status = ref<SessionStatus>("unknown");
  const expiresAt = ref<string | null>(null);

  function clear(): void {
    status.value = "anonymous";
    expiresAt.value = null;
  }

  /** Asks the server; a 401 means anonymous, any other failure is rethrown. */
  async function refresh(): Promise<SessionStatus> {
    try {
      const session = await api.getSession();
      status.value = "authenticated";
      expiresAt.value = session.expiresAt ?? null;
    } catch (error) {
      if (isApiError(error) && error.status === 401) clear();
      else throw error;
    }
    return status.value;
  }

  async function login(password: string): Promise<void> {
    await api.login(password);
    await refresh();
  }

  async function logout(): Promise<void> {
    try {
      await api.logout();
    } finally {
      clear();
    }
  }

  return { status, expiresAt, clear, refresh, login, logout };
});
