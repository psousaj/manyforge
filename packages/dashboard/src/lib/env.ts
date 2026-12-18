import type { EnvPatch, EnvSetValue } from "@/api";
import type { EnvScope } from "@/api/schemas";

/**
 * Environment variables with the secret flag. A server that predates the flag sends no `variables`:
 * then every variable is treated as secret and the UI offers no "not secret" path.
 */

export type EnvVariable = {
  name: string;
  /** Secret values are never returned; a non-secret one comes with its value. */
  secret: boolean;
  value: string | null;
  /** Provided by the platform (DATABASE_URL): shown, never editable or selectable. */
  managed: boolean;
};

export const supportsSecretFlag = (scopes: readonly EnvScope[]): boolean => scopes.length > 0 && scopes.every((s) => s.variables !== undefined);

/** The rows of one scope card: managed variables first, then the others in the server's order. */
export function scopeVariables(scope: EnvScope): EnvVariable[] {
  const managed = new Set(scope.managed);
  const byName = new Map((scope.variables ?? []).map((v) => [v.name, v]));
  const names = [...scope.managed, ...scope.names.filter((n) => !managed.has(n))];
  for (const v of scope.variables ?? []) if (!names.includes(v.name)) names.push(v.name);
  return names.map((name) => {
    const known = byName.get(name);
    const secret = known ? known.secret : true;
    return { name, secret, value: !secret && known?.value !== undefined ? known.value : null, managed: managed.has(name) };
  });
}

export type EditResult =
  | { ok: true; patch: Pick<EnvPatch, "set" | "secret">; summary: string }
  | { ok: false; reason: "unchanged" | "value_required" };

/**
 * What an inline edit sends. `value` is what the operator typed: for a secret variable the field
 * starts empty (an empty field means "keep the current value"); for a non-secret one it starts with
 * the current value. Turning a variable non-secret needs its value typed, because the server never
 * reveals an old secret value.
 */
export function editPatch(variable: EnvVariable, input: { value: string; secret: boolean }, supportsSecret: boolean): EditResult {
  const { name } = variable;
  if (!supportsSecret) {
    if (input.value === "") return { ok: false, reason: "unchanged" };
    return { ok: true, patch: { set: { [name]: input.value } }, summary: "valor substituído" };
  }
  if (variable.secret) {
    if (input.secret) {
      if (input.value === "") return { ok: false, reason: "unchanged" };
      return { ok: true, patch: { set: { [name]: { value: input.value, secret: true } } }, summary: "valor substituído" };
    }
    if (input.value === "") return { ok: false, reason: "value_required" };
    return { ok: true, patch: { set: { [name]: { value: input.value, secret: false } } }, summary: "valor visível" };
  }
  const changed = input.value !== (variable.value ?? "");
  if (!input.secret) {
    if (!changed) return { ok: false, reason: "unchanged" };
    return { ok: true, patch: { set: { [name]: { value: input.value, secret: false } } }, summary: "valor alterado" };
  }
  if (!changed) return { ok: true, patch: { secret: { [name]: true } }, summary: "marcada como secreta" };
  return { ok: true, patch: { set: { [name]: { value: input.value, secret: true } } }, summary: "valor alterado e marcado como secreto" };
}

/** The `set` map of the "Definir variáveis" form: the object form only where the server knows the flag. */
export function formSetEntries(rows: readonly { name: string; value: string; secret: boolean }[], supportsSecret: boolean): Record<string, EnvSetValue> {
  return Object.fromEntries(rows.map((r) => [r.name, supportsSecret ? { value: r.value, secret: r.secret } : r.value]));
}

/** Bulk "marcar como secretas": only the selected variables that are not secret yet. */
export function secretMap(variables: readonly EnvVariable[], selected: readonly string[]): Record<string, true> {
  const chosen = new Set(selected);
  return Object.fromEntries(variables.filter((v) => chosen.has(v.name) && !v.secret && !v.managed).map((v) => [v.name, true as const]));
}

/**
 * Whether a row field's validation error may be shown: only after the operator left the field or
 * tried to submit. VeeValidate keeps errors for field-array paths it does not track as fields, so
 * an untouched empty row would otherwise show "Letras maiúsculas..." before anything was typed.
 */
export function showFieldError(path: string, state: { touched: ReadonlySet<string>; submitted: boolean }): boolean {
  return state.submitted || state.touched.has(path);
}
