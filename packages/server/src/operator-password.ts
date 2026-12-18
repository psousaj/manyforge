/**
 * The operator password of the remote MCP authorization server and the dashboard. Only an argon2id hash is
 * ever kept: configured directly (`MANYFORGE_OPERATOR_PASSWORD_HASH`, a PHC string, which `hash-password`
 * produces) or computed once at startup from `MANYFORGE_OPERATOR_PASSWORD`, whose plaintext is then dropped.
 * The password itself is never stored or logged.
 */

/** Weakest accepted argon2id cost (the OWASP minimum profile m=19 MiB, t=2). */
export const MIN_ARGON2_MEMORY_KIB = 19_456;
export const MIN_ARGON2_ITERATIONS = 2;
const MAX_ARGON2_MEMORY_KIB = 1_048_576;
const MAX_PHC_LENGTH = 512;
/** Passwords shorter than this are refused by `hash-password`. */
export const OPERATOR_PASSWORD_MIN_LENGTH = 12;
/** Longer attempts are rejected without hashing them (bounds the work an attacker can request). */
export const OPERATOR_PASSWORD_MAX_LENGTH = 256;

const PHC = /^\$argon2id\$v=19\$m=([0-9]{1,8}),t=([0-9]{1,4}),p=([0-9]{1,3})\$([A-Za-z0-9+/]{8,128})\$([A-Za-z0-9+/]{16,256})$/;

/** True only for `$argon2id$v=19$m=…,t=…,p=…$salt$hash` with m ≥ 19456 and t ≥ 2. */
export function isAcceptableOperatorPasswordHash(value: string): boolean {
  if (typeof value !== "string" || value.length > MAX_PHC_LENGTH) return false;
  const match = PHC.exec(value);
  if (match === null) return false;
  const memory = Number(match[1]);
  const iterations = Number(match[2]);
  const parallelism = Number(match[3]);
  return (
    memory >= MIN_ARGON2_MEMORY_KIB &&
    memory <= MAX_ARGON2_MEMORY_KIB &&
    iterations >= MIN_ARGON2_ITERATIONS &&
    parallelism >= 1
  );
}

const HASH_OPTIONS = { algorithm: "argon2id", memoryCost: 65_536, timeCost: 3 } as const;

function assertAcceptablePasswordLength(password: string): void {
  if (password.length < OPERATOR_PASSWORD_MIN_LENGTH) {
    throw new RangeError(`the password must be at least ${OPERATOR_PASSWORD_MIN_LENGTH} characters`);
  }
  if (password.length > OPERATOR_PASSWORD_MAX_LENGTH) {
    throw new RangeError(`the password must be at most ${OPERATOR_PASSWORD_MAX_LENGTH} characters`);
  }
}

/** Hashes a password with argon2id at m=64 MiB, t=3. Throws `RangeError` for a password that is too short or too long. */
export async function hashOperatorPassword(password: string): Promise<string> {
  assertAcceptablePasswordLength(password);
  return Bun.password.hash(password, HASH_OPTIONS);
}

/**
 * Same hash and parameters as `hashOperatorPassword`, synchronously: used once at startup, by the configuration
 * (`MANYFORGE_OPERATOR_PASSWORD`), which is read synchronously. Throws `RangeError` like the async form.
 */
export function hashOperatorPasswordSync(password: string): string {
  assertAcceptablePasswordLength(password);
  return Bun.password.hashSync(password, HASH_OPTIONS);
}
