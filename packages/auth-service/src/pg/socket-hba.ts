/**
 * The pg_hba.conf the socket-mode pg tests (`bun run test:pg:socket`) run the real `deploy/postgres` image with: the production file,
 * with exactly two changes the tests cannot do without, and nothing else touched.
 *
 * 1. The gate's address (`10.250.47.10/32`, the one address tenant roles are admitted from) becomes the docker network the test client
 *    connects from, because there is no gate in a test: tenant connections come straight from the host.
 * 2. Test-only lines are added just before the final rejects: a superuser the harness creates to plant hostile state (the real image has
 *    none that can log in over the network), and the throwaway admin-like roles the provisioner tests create to prove its preflight.
 *
 * Every production rule keeps its place, so what the tests prove about `mf_admin`, `mfa_*` and `mfp_*` is proven against the real file.
 */
export const PRODUCTION_GATE_ADDRESS = "10.250.47.10/32";
/** Throwaway roles of the provisioner and trusted-session tests (`mf_adm_<hex>`, ...): local, password-authenticated. */
export const TEST_ADMIN_ROLE_PATTERN = "/^mf_(bypass|nocr|adm|aadm|tadm)_[0-9a-f]{8}$";
export const TEST_SUPERUSER = "mf_test_super";

export function overlayHba(production: string, options: { readonly clientSubnet: string }): string {
  if (!/^[0-9]{1,3}(?:\.[0-9]{1,3}){3}\/[0-9]{1,2}$/.test(options.clientSubnet)) throw new RangeError("clientSubnet must be an IPv4 CIDR");
  const occurrences = production.split(PRODUCTION_GATE_ADDRESS).length - 1;
  if (occurrences !== 1) throw new Error(`expected the gate address exactly once in pg_hba.conf, found ${occurrences}`);
  const lines = production.replace(PRODUCTION_GATE_ADDRESS, options.clientSubnet).split("\n");
  const rejectLocal = lines.findIndex((line) => /^local\s+all\s+all\s+reject\b/.test(line));
  if (rejectLocal < 0) throw new Error("pg_hba.conf has no final `local all all reject` line to insert before");
  const extra = [
    "# --- test-only (socket-hba.ts) ---",
    `local   all   ${TEST_ADMIN_ROLE_PATTERN}   scram-sha-256`,
    `host    all   ${TEST_SUPERUSER}   ${options.clientSubnet}   scram-sha-256`,
    "# --- end test-only ---",
    "",
  ];
  return [...lines.slice(0, rejectLocal), ...extra, ...lines.slice(rejectLocal)].join("\n");
}
