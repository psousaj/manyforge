/**
 * The files under deploy/ and docker-compose.coolify.yml describe one system in four places (networks, addresses, the PostgreSQL
 * digest, the connection budget). These tests keep them from drifting apart; they run no container (the smoke script does).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APP_DATABASE_ADDITIONAL_CONNECTIONS, MIN_AVAILABLE_CONNECTIONS } from "@manyforge/auth-service";
import { ConfigError, loadConfig } from "./config";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Service = {
  user?: string;
  read_only?: boolean;
  cap_drop?: string[];
  security_opt?: string[];
  mem_limit?: string;
  pids_limit?: number;
  environment?: Record<string, string>;
  volumes?: Array<string | {
    type: string;
    source: string;
    target: string;
    read_only?: boolean;
    volume?: { subpath?: string };
  }>;
  networks?: Record<string, { ipv4_address?: string } | null>;
  depends_on?: Record<string, { condition: string }>;
  build?: { context: string };
  ports?: string[];
  devices?: string[];
  command?: string[];
};
const compose = Bun.YAML.parse(read("docker-compose.coolify.yml")) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean; ipam: { config: { subnet: string }[] } }>;
  volumes: Record<string, unknown>;
};
const pgConf = read("deploy/postgres/postgresql.conf");
const pgHba = read("deploy/postgres/pg_hba.conf");
const haproxy = read("deploy/pg-gate/haproxy.cfg");

function setting(conf: string, name: string): string | undefined {
  const match = new RegExp(`^${name}\\s*=\\s*(.+?)\\s*(?:#.*)?$`, "m").exec(conf);
  return match?.[1]?.replace(/^'(.*)'$/, "$1");
}
const ip = (service: string, network: string) => compose.services[service]?.networks?.[network]?.ipv4_address;

describe("the PostgreSQL image", () => {
  test("is built on the digest the pg tests use", () => {
    const dockerfile = read("deploy/postgres/Dockerfile");
    const harness = read("packages/auth-service/src/pg/run-pg-tests.ts");
    const image = /^FROM (postgres@sha256:[0-9a-f]{64})$/m.exec(dockerfile)?.[1];
    expect(image).toBeDefined();
    expect(harness).toContain(`"17": "${image}"`);
  });

  test("runs as uid 999 and starts through an unconditional clean-environment wrapper", () => {
    const dockerfile = read("deploy/postgres/Dockerfile");
    expect(dockerfile).toContain("USER 999:999");
    expect(dockerfile).toContain("ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin");
    expect(dockerfile).toContain("PGDATA=/var/lib/postgresql/data");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/mf-entrypoint"]');
    const entry = read("deploy/postgres/mf-entrypoint.sh");
    expect(entry).toContain("exec /usr/bin/env -i");
    expect(entry).toContain("PGDATA=/var/lib/postgresql/data");
    expect(entry).not.toContain('PGDATA="${PGDATA:-');
    expect(entry).toContain("/usr/local/bin/mf-postgres-start");
    expect(entry).not.toContain("MF_ENTRYPOINT_CLEAN");
    const impl = read("deploy/postgres/mf-postgres-start.sh");
    expect(impl).toContain("unset MF_PG_ADMIN_PASSWORD");
    expect(impl).toContain("--locale-provider=builtin");
    expect(impl).toContain("--builtin-locale=C.UTF-8");
  });

  test("clears Coolify's environment before either HAProxy or PostgreSQL starts", () => {
    const dockerfile = read("deploy/pg-gate/Dockerfile");
    expect(dockerfile).toContain('ENTRYPOINT ["/usr/bin/env", "-i"');
    expect(dockerfile).toContain('"haproxy"');
    expect(dockerfile).toContain('HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \\\n  CMD ["/usr/bin/env", "-i"');
    expect(read("deploy/postgres/mf-entrypoint.sh")).toContain("exec /usr/bin/env -i");
    expect(read("deploy/postgres/mf-entrypoint.sh")).not.toContain("MF_ENTRYPOINT_CLEAN");
    expect(read("deploy/postgres/Dockerfile")).toContain('CMD ["/usr/bin/env", "-i", "PATH=');
  });

  test("init.sql creates the least-privilege admin the preflight accepts and removes every other way in", () => {
    const sql = read("deploy/postgres/init.sql");
    expect(sql).toContain("LOGIN NOSUPERUSER CREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS");
    expect(sql).toContain("REVOKE CONNECT, TEMPORARY ON DATABASE postgres FROM PUBLIC");
    expect(sql).toContain("REVOKE CONNECT, TEMPORARY ON DATABASE template1 FROM PUBLIC");
    expect(sql).toContain("GRANT CONNECT ON DATABASE postgres TO mf_admin");
    expect(sql).toContain("GRANT pg_signal_backend TO mf_admin");
    expect(sql).toContain("GRANT pg_read_all_stats TO mf_admin");
    expect(sql).toContain("GRANT SET ON PARAMETER temp_file_limit TO mf_admin");
    expect(sql).toContain("ALTER ROLE postgres PASSWORD NULL");
    expect(sql).toContain("PASSWORD :'admin_password'");
    expect(sql).toContain("\\getenv admin_password MF_PG_ADMIN_PASSWORD");
    expect(read("deploy/postgres/mf-postgres-start.sh")).not.toContain("admin_password=$MF_PG_ADMIN_PASSWORD");
    expect(sql).not.toMatch(/PASSWORD\s+'[^']/);
  });

  test("configuration: listens on its own network address, a 110 connection budget that covers the requirement", () => {
    expect(setting(pgConf, "listen_addresses")).toBe(ip("postgres", "mf-pg"));
    expect(setting(pgConf, "unix_socket_directories")).toBe("/run/manyforge-pg");
    expect(setting(pgConf, "unix_socket_permissions")).toBe("0777");
    expect(setting(pgConf, "superuser_reserved_connections")).toBe("3");
    expect(setting(pgConf, "authentication_timeout")).toBe("10s");
    expect(setting(pgConf, "wal_level")).toBe("minimal");
    expect(setting(pgConf, "shared_buffers")).toBe("32MB");
    const max = Number(setting(pgConf, "max_connections"));
    expect(max).toBe(110);
    expect(max - 3).toBeGreaterThanOrEqual(MIN_AVAILABLE_CONNECTIONS + APP_DATABASE_ADDITIONAL_CONNECTIONS);
    expect(setting(pgConf, "log_statement")).toBe("none");
    expect(setting(pgConf, "log_min_error_statement")).toBe("panic");
    expect(setting(pgConf, "ssl")).toBe("off");
  });

  test("pg_hba: tenants only from the gate, into their own database; everything else rejected last", () => {
    const rules = pgHba
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
      .map((line) => line.trim().split(/\s+/));
    const hostRules = rules.filter((rule) => rule[0] === "host");
    expect(hostRules).toHaveLength(2);
    const [tenant, rejectAll] = hostRules as [string[], string[]];
    expect(tenant.slice(0, 2)).toEqual(["host", "sameuser"]);
    expect(tenant[3]).toBe(`${ip("pg-gate", "mf-pg")}/32`);
    expect(tenant[4]).toBe("scram-sha-256");
    expect(tenant[2]).toBe("/^mfp_[0-9a-f]{32}(_pv)?$");
    expect(rejectAll).toEqual(["host", "all", "all", "all", "reject"]);
    expect(rules.at(-1)).toEqual(["host", "all", "all", "all", "reject"]);
    expect(rules.at(-2)).toEqual(["local", "all", "all", "reject"]);
    // No line admits "all" by password, and the admin is never admitted over the network.
    for (const rule of rules) {
      if (rule[4] === "reject" || rule[3] === "reject") continue;
      expect(rule[2]).not.toBe("all");
      if (rule[0] === "host") expect(rule[2]).not.toBe("mf_admin");
    }
    expect(rules.filter((rule) => rule[0] === "local" && rule[2] === "postgres" && rule[3] === "peer")).toHaveLength(1);
    // A regular expression in pg_hba.conf is everything after the leading slash: a closing slash would have to be matched literally,
    // so the rule would never match (found by the smoke test, kept as a regression). Each pattern must match what it is meant for.
    const patterns = rules.flatMap((rule) => rule.slice(1, 3)).filter((field) => field.startsWith("/"));
    expect(patterns.length).toBeGreaterThanOrEqual(6);
    for (const pattern of patterns) expect(pattern.endsWith("/")).toBe(false);
    const matches = (pattern: string, name: string) => new RegExp(pattern.slice(1)).test(name);
    const hex = "0123456789abcdef0123456789abcdef";
    expect(matches(tenant[2] as string, `mfp_${hex}`)).toBe(true);
    expect(matches(tenant[2] as string, `mfp_${hex}_pv`)).toBe(true);
    for (const name of [`mfa_${hex}`, `mfp_${hex}_rt`, `mfp_${hex.slice(1)}`, `mfp_${hex}x`, `xmfp_${hex}`, "postgres", "mf_admin", `mfp_${hex.toUpperCase()}`]) {
      expect(matches(tenant[2] as string, name)).toBe(false);
    }
    expect(matches("/^mf[adp]_[0-9a-f]{32}(_pv)?$", `mfd_${hex}`)).toBe(true);
    expect(rules.every((rule) => !["trust", "md5", "password"].includes(rule.at(-1) as string))).toBe(true);
  });
});

describe("the gate", () => {
  test("is pinned by digest, binds the tenant-side address and caps tenant connections at 16 with a 10 s queue", () => {
    expect(read("deploy/pg-gate/Dockerfile")).toMatch(/^FROM haproxy@sha256:[0-9a-f]{64}$/m);
    expect(haproxy).toContain(`bind ${ip("pg-gate", "mf-tenantdb")}:5432`);
    expect(haproxy).toMatch(/frontend tenants[\s\S]*maxconn 48/);
    expect(haproxy).toContain(`server pg ${ip("postgres", "mf-pg")}:5432 maxconn 16`);
    expect(haproxy).toContain("timeout queue 10s");
    expect(haproxy).toContain("mode tcp");
    // 16 is what the connection budget assumes.
    expect(APP_DATABASE_ADDITIONAL_CONNECTIONS).toBe(16 + 2);
    // No statistics page and no admin socket.
    expect(haproxy).not.toMatch(/\bstats\b/);
    expect(haproxy).not.toContain("expose-fd");
    expect(haproxy).not.toContain("admin");
  });
});

describe("docker-compose.coolify.yml", () => {
  const { manyforge, postgres, "pg-gate": gate } = compose.services as Record<string, Service>;

  test("two internal networks with the documented subnets and addresses", () => {
    expect(compose.networks["mf-tenantdb"]).toMatchObject({ internal: true, ipam: { config: [{ subnet: "10.250.47.0/29" }] } });
    expect(compose.networks["mf-pg"]).toMatchObject({ internal: true, ipam: { config: [{ subnet: "10.250.47.8/29" }] } });
    expect(ip("pg-gate", "mf-tenantdb")).toBe("10.250.47.2");
    expect(ip("manyforge", "mf-tenantdb")).toBe("10.250.47.3");
    expect(ip("pg-gate", "mf-pg")).toBe("10.250.47.10");
    expect(ip("postgres", "mf-pg")).toBe("10.250.47.11");
    // Postgres is not on the tenant-side network, ManyForge is not on the server-side one.
    expect(postgres?.networks).not.toHaveProperty("mf-tenantdb");
    expect(manyforge?.networks).not.toHaveProperty("mf-pg");
    expect(gate?.networks).toHaveProperty("mf-tenantdb");
    expect(gate?.networks).toHaveProperty("mf-pg");
  });

  test("hardening: postgres as 999 and the gate unprivileged, read-only roots, no capabilities, bounded", () => {
    expect(postgres?.user).toBe("999:999");
    for (const service of [postgres, gate]) {
      expect(service?.read_only).toBe(true);
      expect(service?.cap_drop).toEqual(["ALL"]);
      expect(service?.security_opt).toContain("no-new-privileges:true");
      expect(service?.pids_limit).toBeGreaterThan(0);
    }
    expect(postgres?.mem_limit).toBe("256m");
    expect(gate?.mem_limit).toBe("48m");
    expect(postgres?.build?.context).toBe("deploy/postgres");
    expect(gate?.build?.context).toBe("deploy/pg-gate");
    expect(postgres?.ports).toBeUndefined();
    expect(gate?.ports).toBeUndefined();
  });

  test("the socket volume is read-only in manyforge and read-write in postgres; the start order never waits for health", () => {
    expect(manyforge?.volumes).toContain("manyforge-pg-socket:/run/manyforge-pg:ro");
    expect(manyforge?.volumes).toContainEqual({
      type: "volume",
      source: "manyforge-pg",
      target: "/run/manyforge-pgdata",
      read_only: true,
      volume: { subpath: "statfs-probe" },
    });
    expect(postgres?.volumes).toContain("manyforge-pg-socket:/run/manyforge-pg");
    expect(postgres?.volumes).toContain("manyforge-pg:/var/lib/postgresql/data");
    expect(postgres?.depends_on).toEqual({ "postgres-volume-init": { condition: "service_completed_successfully" } });
    expect(manyforge?.depends_on).toEqual({ postgres: { condition: "service_started" } });
    expect(compose.services["postgres-volume-init"]?.command).toEqual([
      "mkdir -p /var/lib/postgresql/data/statfs-probe && chmod 0755 /var/lib/postgresql/data/statfs-probe",
    ]);
    expect(Object.keys(compose.volumes).sort()).toEqual(["manyforge-data", "manyforge-pg", "manyforge-pg-socket"]);
  });

  test("auth stays optional: the URL is built from the password and is empty without it", () => {
    const env = manyforge?.environment ?? {};
    expect(env.MANYFORGE_AUTH_DATABASE_URL).toBe("${MF_PG_ADMIN_PASSWORD:+postgres://mf_admin:${MF_PG_ADMIN_PASSWORD}@%2Frun%2Fmanyforge-pg/postgres}");
    expect(env.MANYFORGE_AUTH_KEY).toBe("${MANYFORGE_AUTH_KEY:-}");
    expect(env.MANYFORGE_APP_DATABASE_ADDRESS).toBe("${MANYFORGE_APP_DATABASE_ADDRESS:-}");
    // The password itself goes to postgres only, and no non-ManyForge variable carries the MANYFORGE_ prefix.
    expect(Object.keys(env)).not.toContain("MF_PG_ADMIN_PASSWORD");
    expect(Object.keys(postgres?.environment ?? {}).sort()).toEqual(["MF_PG_ADMIN_PASSWORD", "MF_SMOKE_CANARY"]);
    expect(postgres?.environment?.MF_PG_ADMIN_PASSWORD).toBe("${MF_PG_ADMIN_PASSWORD:-}");
    expect(postgres?.environment?.MF_SMOKE_CANARY).toBe("${MF_SMOKE_CANARY:-}");
    expect(compose.services["pg-gate"]?.environment?.MF_SMOKE_CANARY).toBe("${MF_SMOKE_CANARY:-}");
    for (const key of Object.keys(postgres?.environment ?? {})) expect(key.startsWith("MANYFORGE_")).toBe(false);
  });

  test("every variable the compose file passes is accepted by the server's configuration, also when left empty", () => {
    const env: Record<string, string> = {};
    for (const name of Object.keys(manyforge?.environment ?? {})) env[name] = "";
    // The values an operator must set for a start to be possible; everything else stays empty, as an unconfigured Coolify variable is.
    Object.assign(env, {
      MANYFORGE_MODE: "static-artifact-only",
      MANYFORGE_HOST_LAYOUT: "flat",
      MANYFORGE_BASE_DOMAIN: "forge.example",
      MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
      MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
      MANYFORGE_DATA_ROOT: "/data",
      MANYFORGE_LISTEN_PORT: "8080",
    });
    delete env.MANYFORGE_OPERATOR_PASSWORD_HASH; // an empty hash is refused by design (leave it unset)
    let problems: readonly string[] = [];
    try {
      loadConfig(env);
    } catch (error) {
      problems = (error as ConfigError).problems;
    }
    expect(problems.filter((problem) => problem.includes("is not a known setting"))).toEqual([]);
    expect(problems).toEqual([]);
  });
});
