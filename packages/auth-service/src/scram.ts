import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

export const SCRAM_ITERATIONS = 4096;

/**
 * PostgreSQL's stored SCRAM-SHA-256 verifier:
 * `SCRAM-SHA-256$<iterations>:<salt b64>$<StoredKey b64>:<ServerKey b64>`.
 * PostgreSQL stores a pre-computed verifier as given, so the plaintext password never has to
 * travel to the server or appear in its logs. Only printable ASCII passwords are accepted, which
 * keeps SASLprep an identity operation (the generated role passwords are base64url).
 */
export function scramSha256Verifier(password: string, options: { readonly salt?: Uint8Array } = {}): string {
  if (!/^[\x21-\x7e]{16,256}$/.test(password)) {
    throw new RangeError("password must be 16-256 printable ASCII characters without spaces");
  }
  const salt = Buffer.from(options.salt ?? randomBytes(16));
  if (salt.byteLength < 8) throw new RangeError("salt must be at least 8 bytes");
  const salted = pbkdf2Sync(Buffer.from(password, "utf8"), salt, SCRAM_ITERATIONS, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

export const SCRAM_VERIFIER_SHAPE = /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/;
