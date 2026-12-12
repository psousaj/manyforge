export const DATA_ENV_NAMES = ["MANYFORGE_DATA_ENABLED"] as const;

/**
 * ManyForge Data is opt-in per server because it raises the PostgreSQL connection requirement.
 * `MANYFORGE_DATA_ENABLED` is `1` (on) or `0` (off); unset means off. Returns the problems found
 * (names only, never values); the caller adds the "requires auth" rule, which needs the auth config.
 */
export function readDataEnabled(env: Readonly<Record<string, string | undefined>>): {
  readonly enabled: boolean;
  readonly problems: readonly string[];
} {
  const value = env.MANYFORGE_DATA_ENABLED;
  if (value === undefined || value === "0") return { enabled: false, problems: [] };
  if (value === "1") return { enabled: true, problems: [] };
  return { enabled: false, problems: ['MANYFORGE_DATA_ENABLED must be "1" (on) or "0" (off)'] };
}
