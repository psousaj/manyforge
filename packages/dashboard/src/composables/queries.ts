import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { computed, type MaybeRefOrGetter, toValue } from "vue";
import { toast } from "vue-sonner";
import { api } from "@/api";
import { toastError } from "@/lib/errors";

/** Query keys: everything about one project lives under `["project", id]`. */
export const keys = {
  serverRuntime: ["runtime"] as const,
  projects: ["projects"] as const,
  project: (id: string) => ["project", id] as const,
  releases: (id: string) => ["project", id, "releases"] as const,
  runtime: (id: string) => ["project", id, "runtime"] as const,
  previews: (id: string) => ["project", id, "previews"] as const,
  logs: (id: string, target: string, tail: number) => ["project", id, "logs", target, tail] as const,
  env: (id: string) => ["project", id, "env"] as const,
  domains: (id: string) => ["project", id, "domains"] as const,
  database: (id: string) => ["project", id, "database"] as const,
  auth: (id: string) => ["project", id, "auth"] as const,
  rollout: (id: string, rolloutId: string) => ["project", id, "rollout", rolloutId] as const,
};

export const useServerRuntime = () =>
  useQuery({ queryKey: keys.serverRuntime, queryFn: () => api.getServerRuntime(), refetchInterval: 15_000 });

export const useProjects = () => useQuery({ queryKey: keys.projects, queryFn: () => api.listProjects() });

export function useProject(id: MaybeRefOrGetter<string>) {
  const projects = useProjects();
  const project = computed(() => projects.data.value?.find((p) => p.id === toValue(id)) ?? null);
  return { ...projects, project };
}

export const useReleases = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.releases(toValue(id))), queryFn: () => api.listReleases(toValue(id), { limit: 50 }) });

/** `refetchInterval`: for a screen that is following a change of the runtime; `false` otherwise. */
export const useProjectRuntime = (id: MaybeRefOrGetter<string>, refetchInterval: MaybeRefOrGetter<number | false> = false) =>
  useQuery({
    queryKey: computed(() => keys.runtime(toValue(id))),
    queryFn: () => api.getProjectRuntime(toValue(id)),
    refetchInterval: computed(() => toValue(refetchInterval)),
  });

export const usePreviews = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.previews(toValue(id))), queryFn: () => api.listPreviews(toValue(id)) });

export const useEnv = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.env(toValue(id))), queryFn: () => api.getEnv(toValue(id)) });

export const useDomains = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.domains(toValue(id))), queryFn: () => api.listDomains(toValue(id)) });

export const useDatabase = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.database(toValue(id))), queryFn: () => api.getDatabase(toValue(id)) });

export const useAuthConfig = (id: MaybeRefOrGetter<string>) =>
  useQuery({ queryKey: computed(() => keys.auth(toValue(id))), queryFn: () => api.getAuth(toValue(id)) });

const TERMINAL_ROLLOUT = new Set(["completed", "failed"]);

/** Polls a rollout every 2 s until it completes or fails. */
export function useRollout(id: MaybeRefOrGetter<string>, rolloutId: MaybeRefOrGetter<string | null>) {
  return useQuery({
    queryKey: computed(() => keys.rollout(toValue(id), toValue(rolloutId) ?? "")),
    queryFn: () => api.getRollout(toValue(id), toValue(rolloutId) as string),
    enabled: computed(() => Boolean(toValue(rolloutId))),
    refetchInterval: (query) => (query.state.data && TERMINAL_ROLLOUT.has(query.state.data.state) ? false : 2_000),
  });
}

/**
 * A mutation that toasts its failure (fixed API code and message) and its success, then
 * invalidates the project's queries (or the keys given).
 */
export function useAction<TVars, TResult>(options: {
  run: (vars: TVars) => Promise<TResult>;
  success?: string | ((result: TResult, vars: TVars) => string | null);
  invalidate?: (vars: TVars, result: TResult | undefined) => readonly (readonly unknown[])[];
  onSuccess?: (result: TResult, vars: TVars) => void;
  /** Failures the screen itself explains: no toast for them. */
  silent?: (error: unknown) => boolean;
}) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: options.run,
    onSuccess: (result, vars) => {
      const message = typeof options.success === "function" ? options.success(result, vars) : options.success;
      if (message) toast.success(message);
      options.onSuccess?.(result, vars);
    },
    onError: (error) => {
      if (!options.silent?.(error)) toastError(error);
    },
    onSettled: async (result, _error, vars) => {
      for (const key of options.invalidate?.(vars, result) ?? []) await client.invalidateQueries({ queryKey: key });
    },
  });
}
