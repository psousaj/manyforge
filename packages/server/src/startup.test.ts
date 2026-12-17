import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage, TokenStore } from "@manyforge/storage";
import { ConfigError, assertHostingRuntimeAvailable, loadConfig, startServer, type ServerConfig } from "./index";
import { createServer } from "./server";
import { setup, MGMT, PREVIEW_BASE, SECRET, SITE_BASE, testMcpConfig } from "./test-support";
import { ARTIFACT_UPLOAD_CONTENT_TYPE, encodeArtifactUpload } from "./upload-format";

const GOOD_ENV = {
  MANYFORGE_MODE: "static-artifact-only",
  MANYFORGE_DATA_ROOT: "/var/lib/manyforge",
  MANYFORGE_MANAGEMENT_HOST: "manage.forge.example",
  MANYFORGE_PREVIEW_BASE_DOMAIN: "forge-previews.example",
  MANYFORGE_SITE_BASE_DOMAIN: "forge-sites.example",
  MANYFORGE_PREVIEW_SECRET: "ab".repeat(32),
  MANYFORGE_LISTEN_PORT: "8080",
};

const RUNTIME_ENV = { MANYFORGE_RUNTIME_JAILER: "off", MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: "15.235.63.92" };
const HOSTING_ENV = { ...GOOD_ENV, MANYFORGE_MODE: "artifact-hosting", ...RUNTIME_ENV };

function problems(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig", () => {
  test("accepts a complete configuration and defaults only the bind address to loopback", () => {
    const config = loadConfig(GOOD_ENV);
    expect(config).toMatchObject({
      mode: "static-artifact-only",
      dataRoot: "/var/lib/manyforge",
      managementHost: "manage.forge.example",
      previewBaseDomain: "forge-previews.example",
      siteBaseDomain: "forge-sites.example",
      listenAddress: "127.0.0.1",
      listenPort: 8080,
    });
    expect(config.previewSecret).toHaveLength(32);
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_LISTEN_ADDRESS: "::1" }).listenAddress).toBe("::1");
  });

  test("accepts the artifact-hosting mode (ADR 0012) for parsing, and still rejects any other value", () => {
    expect(loadConfig({ ...HOSTING_ENV, MANYFORGE_SECRETS_KEY: "ab".repeat(32) }).mode).toBe("artifact-hosting");
    const found = problems({ ...GOOD_ENV, MANYFORGE_MODE: "dynamic" });
    expect(found.join("\n")).toContain('"artifact-hosting"');
    expect(found.join("\n")).not.toContain("dynamic\n"); // the offending value is not echoed
  });

  test("MANYFORGE_SECRETS_KEY: required with artifact-hosting, refused in every other mode, hex of at least 32 bytes", () => {
    const hosting = HOSTING_ENV;
    const key = "ab".repeat(32);
    expect(problems(hosting)).toContain("MANYFORGE_SECRETS_KEY is required with MANYFORGE_MODE=artifact-hosting");
    expect(problems({ ...hosting, MANYFORGE_SECRETS_KEY: "" })).toContain("MANYFORGE_SECRETS_KEY is required with MANYFORGE_MODE=artifact-hosting");
    const ok = loadConfig({ ...hosting, MANYFORGE_SECRETS_KEY: key });
    expect(Buffer.from(ok.secretsKey?.masterKey ?? []).toString("hex")).toBe(key);
    expect(loadConfig({ ...hosting, MANYFORGE_SECRETS_KEY: "AB".repeat(48) }).secretsKey?.masterKey.byteLength).toBe(48);
    for (const mode of ["static-artifact-only", "disabled"]) {
      expect(problems({ ...GOOD_ENV, MANYFORGE_MODE: mode, MANYFORGE_SECRETS_KEY: key })).toContain(
        "MANYFORGE_SECRETS_KEY is only used with MANYFORGE_MODE=artifact-hosting; remove it",
      );
      expect(loadConfig({ ...GOOD_ENV, MANYFORGE_MODE: mode }).secretsKey).toBeUndefined();
    }
  });

  test("MANYFORGE_SECRETS_KEY errors never echo the value, and the key is invisible in the config", () => {
    const hosting = HOSTING_ENV;
    for (const bad of ["not-hex-value-that-must-not-leak", "ab".repeat(31), `${"ab".repeat(32)}a`, "zz".repeat(32)]) {
      const found = problems({ ...hosting, MANYFORGE_SECRETS_KEY: bad });
      expect(found.join("\n")).toContain("MANYFORGE_SECRETS_KEY must be hex-encoded, at least 32 bytes");
      expect(found.join("\n")).not.toContain(bad);
    }
    const wrongMode = problems({ ...GOOD_ENV, MANYFORGE_SECRETS_KEY: "leak-me-not-leak-me-not-leak-me-not-1234" });
    expect(wrongMode.join("\n")).not.toContain("leak-me-not");
    const key = "cd".repeat(32);
    const config = loadConfig({ ...hosting, MANYFORGE_SECRETS_KEY: key });
    expect(JSON.stringify(config)).not.toContain(key);
    expect(Object.keys(config)).not.toContain("secretsKey_value");
    expect(JSON.stringify(config.secretsKey)).toBe("{}");
    expect(Bun.inspect(config)).not.toContain(key);
    expect(Bun.inspect(config)).not.toContain(Buffer.from(key, "hex").toString("base64"));
    expect({ ...config.secretsKey }).toEqual({});
  });

  describe("the hosting runtime settings (ADR 0012, block 7)", () => {
    const KEY = { MANYFORGE_SECRETS_KEY: "ab".repeat(32) };
    const hosting = { ...HOSTING_ENV, ...KEY };

    test("defaults: 2 instances, 512 MiB, 600 MiB and 3072 MiB floors, 10 MiB bodies, state under the data root", () => {
      const { runtime } = loadConfig(hosting);
      expect(runtime).toMatchObject({
        jailer: "off",
        excludeAddresses: ["15.235.63.92"],
        maxRequestBytes: 10 * 1024 * 1024,
        boxliteHome: "/var/lib/manyforge/boxlite",
        sandboxStateDir: "/var/lib/manyforge/sandbox-state",
        hosting: { maxInstances: 2, maxMemoryMiB: 512, minAvailableMemoryMiB: 600, minFreeDiskBytes: 3072 * 1024 * 1024, logDir: "/var/lib/manyforge/runtime/logs" },
      });
    });

    test("every variable can be set; an empty one means unset", () => {
      const { runtime } = loadConfig({
        ...hosting,
        MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: "15.235.63.92, 51.1.2.3,15.235.63.92",
        MANYFORGE_RUNTIME_MAX_INSTANCES: "3",
        MANYFORGE_RUNTIME_MAX_MEMORY_MIB: "768",
        MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB: "800",
        MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "4096",
        MANYFORGE_RUNTIME_MAX_REQUEST_BYTES: "1048576",
      });
      expect(runtime?.excludeAddresses).toEqual(["15.235.63.92", "51.1.2.3"]);
      expect([runtime?.hosting.maxInstances, runtime?.hosting.maxMemoryMiB, runtime?.hosting.minAvailableMemoryMiB, runtime?.hosting.minFreeDiskBytes, runtime?.maxRequestBytes]).toEqual([3, 768, 800, 4096 * 1024 * 1024, 1048576]);
      const empty = loadConfig({ ...hosting, MANYFORGE_RUNTIME_MAX_INSTANCES: "", MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB: "", MANYFORGE_RUNTIME_MAX_REQUEST_BYTES: "" });
      expect([empty.runtime?.hosting.maxInstances, empty.runtime?.maxRequestBytes]).toEqual([2, 10 * 1024 * 1024]);
    });

    test("the jailer must be stated and must be off; the exclude addresses are required IPv4 literals", () => {
      const { MANYFORGE_RUNTIME_JAILER: _j, ...noJailer } = hosting;
      expect(problems(noJailer).join("\n")).toContain("MANYFORGE_RUNTIME_JAILER is required");
      expect(problems({ ...hosting, MANYFORGE_RUNTIME_JAILER: "" }).join("\n")).toContain("MANYFORGE_RUNTIME_JAILER is required");
      for (const bad of ["on", "OFF", "true", "0"]) expect(problems({ ...hosting, MANYFORGE_RUNTIME_JAILER: bad }).join("\n")).toContain('MANYFORGE_RUNTIME_JAILER must be exactly "off"');
      const { MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: _e, ...noAddresses } = hosting;
      expect(problems(noAddresses).join("\n")).toContain("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES is required");
      for (const bad of ["not-an-ip", "::1", "1.2.3", "1.2.3.4,", "1.2.3.4,,5.6.7.8", "999.1.1.1", "1.2.3.4 5.6.7.8"]) {
        expect(problems({ ...hosting, MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: bad }).join("\n")).toContain("MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES must be 1 to 16 IPv4");
      }
    });

    test("bad numbers are refused by name and never echoed", () => {
      for (const [name, value] of [
        ["MANYFORGE_RUNTIME_MAX_INSTANCES", "0"],
        ["MANYFORGE_RUNTIME_MAX_INSTANCES", "many-secret-x"],
        ["MANYFORGE_RUNTIME_MAX_MEMORY_MIB", "100"],
        ["MANYFORGE_RUNTIME_MIN_FREE_MEMORY_MIB", "10"],
        ["MANYFORGE_RUNTIME_MIN_FREE_DISK_MIB", "10"],
        ["MANYFORGE_RUNTIME_MAX_REQUEST_BYTES", "1"],
        ["MANYFORGE_RUNTIME_MAX_REQUEST_BYTES", "999999999999"],
        ["MANYFORGE_RUNTIME_MAX_REQUEST_BYTES", "10MiB-secret"],
      ] as const) {
        const found = problems({ ...hosting, [name]: value }).join("\n");
        expect(found).toContain(name);
        if (value.length > 3) expect(found).not.toContain(value);
      }
    });

    test("unknown MANYFORGE_RUNTIME_ names are still rejected, and the variables are refused outside artifact-hosting mode", () => {
      expect(problems({ ...hosting, MANYFORGE_RUNTIME_JAILER_MODE: "off" }).join("\n")).toContain("MANYFORGE_RUNTIME_JAILER_MODE is not a known setting");
      for (const mode of ["static-artifact-only", "disabled"]) {
        const found = problems({ ...GOOD_ENV, MANYFORGE_MODE: mode, ...RUNTIME_ENV, MANYFORGE_RUNTIME_MAX_INSTANCES: "3" }).join("\n");
        for (const name of ["MANYFORGE_RUNTIME_JAILER", "MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES", "MANYFORGE_RUNTIME_MAX_INSTANCES"]) {
          expect(found).toContain(`${name} is only used with MANYFORGE_MODE=artifact-hosting; remove it`);
        }
        // empty values (the compose defaults) mean unset
        expect(loadConfig({ ...GOOD_ENV, MANYFORGE_MODE: mode, MANYFORGE_RUNTIME_JAILER: "", MANYFORGE_RUNTIME_EXCLUDE_ADDRESSES: "", MANYFORGE_RUNTIME_MAX_INSTANCES: "" }).runtime).toBeUndefined();
      }
    });
  });

  test("every required setting has no default", () => {
    for (const name of Object.keys(GOOD_ENV)) {
      const env: Record<string, string | undefined> = { ...GOOD_ENV };
      delete env[name];
      expect(problems(env)).toContain(`${name} is required`);
      expect(problems({ ...env, [name]: "" })).toContain(`${name} is required`);
    }
    expect(problems({}).length).toBeGreaterThanOrEqual(Object.keys(GOOD_ENV).length);
  });

  test("rejects bad values without echoing them", () => {
    const secret = "short-secret-value-that-must-not-leak";
    const found = problems({
      ...GOOD_ENV,
      MANYFORGE_MODE: "source-builds",
      MANYFORGE_DATA_ROOT: "relative/dir",
      MANYFORGE_MANAGEMENT_HOST: "10.0.0.1",
      MANYFORGE_PREVIEW_BASE_DOMAIN: "https://x.example",
      MANYFORGE_SITE_BASE_DOMAIN: "Bad_Domain",
      MANYFORGE_PREVIEW_SECRET: secret,
      MANYFORGE_LISTEN_ADDRESS: "0.0.0.0.0",
      MANYFORGE_LISTEN_PORT: "0",
      MANYFORGE_TYPO: "1",
    });
    expect(found.length).toBeGreaterThanOrEqual(9);
    expect(found.join("\n")).not.toContain(secret);
    expect(found).toContain("MANYFORGE_TYPO is not a known setting");
    for (const port of ["65536", "80x", "-1", " 80", "1e3"]) {
      expect(problems({ ...GOOD_ENV, MANYFORGE_LISTEN_PORT: port })).toContain(
        "MANYFORGE_LISTEN_PORT must be an integer from 1 to 65535",
      );
    }
    for (const bad of ["ab".repeat(31), `${"ab".repeat(32)}a`, "zz".repeat(32)]) {
      expect(problems({ ...GOOD_ENV, MANYFORGE_PREVIEW_SECRET: bad }).some((p) => p.includes("PREVIEW_SECRET"))).toBe(true);
    }
    expect(problems({ ...GOOD_ENV, MANYFORGE_DATA_ROOT: "/var/../lib/x" }).some((p) => p.includes("DATA_ROOT"))).toBe(true);
  });

  test("rejects overlapping domains using the gateway guards", () => {
    const overlaps: Record<string, string>[] = [
      { MANYFORGE_MANAGEMENT_HOST: "api.forge-previews.example" },
      { MANYFORGE_MANAGEMENT_HOST: "forge-previews.example" },
      { MANYFORGE_SITE_BASE_DOMAIN: "sites.forge-previews.example" },
      { MANYFORGE_SITE_BASE_DOMAIN: "forge-previews.example" },
      { MANYFORGE_SITE_BASE_DOMAIN: "forge.example" },
      { MANYFORGE_SITE_BASE_DOMAIN: "x.manage.forge.example" },
      { MANYFORGE_MANAGEMENT_HOST: "a.forge-sites.example" },
    ];
    for (const override of overlaps) {
      const found = problems({ ...GOOD_ENV, ...override });
      expect(found.some((p) => p.includes("overlap"))).toBe(true);
    }
  });
});

describe("loadConfig: ManyForge Auth", () => {
  const AUTH_ENV = {
    MANYFORGE_AUTH_DATABASE_URL: "postgres://admin:pw-that-must-not-leak@localhost:5432/postgres",
    MANYFORGE_AUTH_KEY: "cd".repeat(32),
    MANYFORGE_TRUSTED_PROXIES: "10.0.0.1, ::1",
  };

  test("auth stays off without its settings", () => {
    expect(loadConfig(GOOD_ENV).auth).toBeUndefined();
  });

  test("the auth settings are known to the server config and produce an auth config", () => {
    const auth = loadConfig({ ...GOOD_ENV, ...AUTH_ENV }).auth;
    expect(auth?.trustedProxies).toEqual(["10.0.0.1", "::1"]);
    expect(auth?.databaseUrl).toContain("localhost");
    expect(JSON.stringify(auth)).not.toContain("pw-that-must-not-leak"); // non-enumerable
    // Trusted proxies alone do not turn auth on.
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_TRUSTED_PROXIES: "10.0.0.1" }).auth).toBeUndefined();
  });

  test("invalid auth settings fail startup without echoing values, next to the server's own problems", () => {
    const found = problems({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_AUTH_KEY: "short", MANYFORGE_TRUSTED_PROXIES: "not-an-ip", MANYFORGE_AUTH_TYPO: "1", MANYFORGE_LISTEN_PORT: "0" });
    expect(found.join("\n")).toContain("MANYFORGE_AUTH_KEY");
    expect(found.join("\n")).toContain("MANYFORGE_TRUSTED_PROXIES");
    expect(found).toContain("MANYFORGE_AUTH_TYPO is not a known setting");
    expect(found).toContain("MANYFORGE_LISTEN_PORT must be an integer from 1 to 65535");
    expect(found.join("\n")).not.toContain("pw-that-must-not-leak");
    expect(found.join("\n")).not.toContain("not-an-ip");
  });
});

describe("loadConfig: ManyForge Data", () => {
  const AUTH_ENV = {
    MANYFORGE_AUTH_DATABASE_URL: "postgres://admin:pw-that-must-not-leak@localhost:5432/postgres",
    MANYFORGE_AUTH_KEY: "cd".repeat(32),
  };

  test("data stays off unless MANYFORGE_DATA_ENABLED=1, and 0 is an explicit off", () => {
    expect(loadConfig({ ...GOOD_ENV, ...AUTH_ENV }).dataEnabled).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_DATA_ENABLED: "0" }).dataEnabled).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV }).dataEnabled).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_DATA_ENABLED: "0" }).dataEnabled).toBeUndefined();
    expect(loadConfig({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_DATA_ENABLED: "1" }).dataEnabled).toBe(true);
  });

  test("data requires the auth configuration", () => {
    const found = problems({ ...GOOD_ENV, MANYFORGE_DATA_ENABLED: "1" });
    expect(found.some((p) => p.startsWith("MANYFORGE_DATA_ENABLED requires ManyForge Auth"))).toBe(true);
    // Half an auth configuration is still an auth error, and data adds its own.
    const half = problems({ ...GOOD_ENV, MANYFORGE_AUTH_KEY: "cd".repeat(32), MANYFORGE_DATA_ENABLED: "1" });
    expect(half).toContain("MANYFORGE_AUTH_DATABASE_URL is required");
  });

  test("only 1 and 0 are accepted, and unknown MANYFORGE_DATA_* names are rejected without echoing values", () => {
    for (const bad of ["true", "yes", "", " 1", "2"]) {
      const found = problems({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_DATA_ENABLED: bad });
      expect(found.some((p) => p.startsWith("MANYFORGE_DATA_ENABLED must be"))).toBe(true);
      if (bad !== "") expect(found.join("\n")).not.toContain(`"${bad}"`);
    }
    expect(problems({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_DATA_ENABLE: "1" })).toContain(
      "MANYFORGE_DATA_ENABLE is not a known setting",
    );
    expect(problems({ ...GOOD_ENV, ...AUTH_ENV, MANYFORGE_DATA_DATABASE_URL: "postgres://x" })).toContain(
      "MANYFORGE_DATA_DATABASE_URL is not a known setting",
    );
  });
});

describe("createServer", () => {
  test("fails to construct when domains overlap, even without loadConfig", async () => {
    const env = await setup();
    try {
      const base = { storage: env.storage, artifacts: undefined as never };
      const config = { mode: "static-artifact-only" as const, managementHost: MGMT, previewBaseDomain: PREVIEW_BASE, siteBaseDomain: SITE_BASE, previewSecret: SECRET };
      expect(() => createServer({ ...base, config: { ...config, managementHost: `api.${PREVIEW_BASE}` } })).toThrow(TypeError);
      expect(() => createServer({ ...base, config: { ...config, siteBaseDomain: `sites.${PREVIEW_BASE}` } })).toThrow(TypeError);
      expect(() => createServer({ ...base, config: { ...config, siteBaseDomain: MGMT } })).toThrow(TypeError);
      expect(() => createServer({ ...base, config: { ...config, previewSecret: new Uint8Array(8) } })).toThrow(TypeError);
    } finally {
      await env.cleanup();
    }
  });
});

describe("startServer", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });
  async function root(mode = 0o700): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "manyforge-start-")));
    await chmod(dir, mode);
    dirs.push(dir);
    return dir;
  }
  const configFor = (dataRoot: string): ServerConfig => ({
    ...loadConfig(GOOD_ENV),
    dataRoot,
    previewSecret: SECRET,
    listenPort: 0,
  });

  test("artifact-hosting without its runtime settings or secrets key refuses to start before anything is created", async () => {
    const dataRoot = await root();
    const config = { ...configFor(dataRoot), mode: "artifact-hosting" as const };
    await expect(startServer(config)).rejects.toThrow(/needs the hosting runtime settings/);
    await expect(startServer(config)).rejects.toThrow(/never served as static files/);
    expect(() => assertHostingRuntimeAvailable(config)).toThrow(/MANYFORGE_MODE=artifact-hosting/);
    expect(() => assertHostingRuntimeAvailable({ mode: "static-artifact-only" })).not.toThrow();
    expect(() => assertHostingRuntimeAvailable({ mode: "disabled" })).not.toThrow();
    const complete = loadConfig({ ...HOSTING_ENV, MANYFORGE_SECRETS_KEY: "ab".repeat(32) });
    expect(() => assertHostingRuntimeAvailable(complete)).not.toThrow();
    expect(await readdir(dataRoot)).toEqual([]); // not even the database or the store was created
  });

  test("artifact-hosting on a host that cannot run it names every failed check and creates no database", async () => {
    const dataRoot = await root();
    const loaded = loadConfig({ ...HOSTING_ENV, MANYFORGE_SECRETS_KEY: "ab".repeat(32), MANYFORGE_DATA_ROOT: dataRoot });
    // an impossible floor: whatever this machine has, it is below it
    const config: ServerConfig = {
      ...loaded,
      dataRoot,
      listenPort: 0,
      runtime: { ...(loaded.runtime as NonNullable<ServerConfig["runtime"]>), hosting: { ...(loaded.runtime as NonNullable<ServerConfig["runtime"]>).hosting, minAvailableMemoryMiB: 10 ** 9 } },
    };
    const error = (await startServer(config).catch((e: unknown) => e)) as Error;
    expect(error.name).toBe("PreflightError");
    expect(error.message).toContain("refusing to serve without one");
    expect(error.message).toContain("below the floor");
    expect(await readdir(dataRoot)).not.toContain("manyforge.db");
  });

  test("static mode starts with no BoxLite state at all", async () => {
    const dataRoot = await root();
    const running = await startServer(configFor(dataRoot), { print: () => undefined });
    try {
      expect(await readdir(dataRoot)).toContain("store");
      for (const name of await readdir(dataRoot)) expect(["boxlite", "sandbox-state", "home", "runtime"]).not.toContain(name);
    } finally {
      await running.stop();
    }
  });

  test("startServer binds the app-database runtime to the hosting supervisor", async () => {
    const dataRoot = await root();
    const config = {
      ...loadConfig({
        ...HOSTING_ENV,
        MANYFORGE_DATA_ROOT: dataRoot,
        MANYFORGE_SECRETS_KEY: "ab".repeat(32),
        MANYFORGE_AUTH_DATABASE_URL: "postgres://manyforge:password@127.0.0.1:1/postgres",
        MANYFORGE_AUTH_KEY: "cd".repeat(32),
        MANYFORGE_TRUSTED_PROXIES: "127.0.0.1",
        MANYFORGE_APP_DATABASE_ADDRESS: "10.250.47.2",
      }),
      dataRoot,
      listenPort: 0,
      previewSecret: SECRET,
    };
    let installedMaintenance:
      | (<T>(projectId: string, scope: "production" | "preview", operation: () => Promise<T>) => Promise<T>)
      | undefined;
    let passedPumpRetry = false;
    const fakeSupervisor = {
      withCredentialMaintenance: async <T>(_projectId: string, _scope: "production" | "preview", operation: () => Promise<T>) => operation(),
      close: async () => undefined,
    };
    const running = await startServer(config, {
      print: () => undefined,
      skipRuntimePreflightForTest: true,
      appDatabaseRuntimeForTest(runtime) {
        const original = runtime.setCredentialMaintenance.bind(runtime);
        Object.defineProperty(runtime, "setCredentialMaintenance", {
          configurable: true,
          value: (maintenance: typeof installedMaintenance & {}) => {
            installedMaintenance = maintenance;
            original(maintenance);
          },
        });
      },
      async startHostingRuntimeForTest(input) {
        passedPumpRetry = input.afterCleanupPump !== undefined;
        const supervisor = fakeSupervisor as never;
        return {
          supervisor,
          backend: { supervisor },
          reconcile: async () => undefined,
          close: async () => undefined,
        } as never;
      },
    });
    try {
      expect(installedMaintenance).toBeFunction();
      expect(passedPumpRetry).toBe(true);
    } finally {
      await running.stop();
    }
  });

  test("refuses a data root that is missing or open to group/others", async () => {
    await expect(startServer(configFor(join(await root(), "missing")))).rejects.toThrow(/existing directory/);
    await expect(startServer(configFor(await root(0o750)))).rejects.toThrow(/0700/);
    await expect(startServer(configFor(await root(0o707)))).rejects.toThrow(/0700/);
  });

  test("with the remote MCP endpoint: staged uploads of a previous run are purged, the staging root is 0700, and it is removed on stop", async () => {
    const dataRoot = await root();
    await mkdir(join(dataRoot, "mcp-staging", "mfu_stale"), { recursive: true });
    await writeFile(join(dataRoot, "mcp-staging", "mfu_stale", "0"), "left over from a crash");
    const running = await startServer({ ...configFor(dataRoot), mcp: await testMcpConfig(), trustedProxies: [] }, { print: () => undefined });
    try {
      expect(await readdir(join(dataRoot, "mcp-staging"))).toEqual([]);
      expect((await stat(join(dataRoot, "mcp-staging"))).mode & 0o777).toBe(0o700);
      const origin = `http://127.0.0.1:${running.port}`;
      const via = (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host: MGMT } });
      expect((await via("/.well-known/oauth-authorization-server")).status).toBe(200);
      const unauthenticated = await via("/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(unauthenticated.status).toBe(401);
      expect(unauthenticated.headers.get("www-authenticate")).toContain("resource_metadata=");
    } finally {
      await running.stop();
    }
    expect(await readdir(dataRoot)).not.toContain("mcp-staging");
  });

  test("without the operator password there is no staging directory and no OAuth surface", async () => {
    const dataRoot = await root();
    const running = await startServer(configFor(dataRoot), { print: () => undefined });
    try {
      expect(await readdir(dataRoot)).not.toContain("mcp-staging");
      const res = await fetch(`http://127.0.0.1:${running.port}/.well-known/oauth-authorization-server`, { headers: { host: MGMT } });
      expect(res.status).toBe(404);
    } finally {
      await running.stop();
    }
  });

  test("real Bun.serve smoke: bootstrap token once, full journey over HTTP on loopback", async () => {
    const dataRoot = await root();
    const printed: string[] = [];
    const running = await startServer(configFor(dataRoot), { print: (text) => printed.push(text) });
    try {
      expect(running.hostname).toBe("127.0.0.1");
      expect(running.port).toBeGreaterThan(0);
      const origin = `http://127.0.0.1:${running.port}`;
      const via = (host: string, path: string, init: RequestInit = {}) =>
        fetch(`${origin}${path}`, { ...init, redirect: "manual", headers: { ...(init.headers as object), host } });

      // The admin token is printed exactly once, and only its hash is on disk.
      expect(printed).toHaveLength(1);
      const adminToken = /mfk_[A-Za-z0-9_-]{43}/.exec(printed[0] as string)?.[0] as string;
      expect(adminToken).toBeDefined();
      expect((await readdir(dataRoot)).sort()).toContain("manyforge.db");
      expect((await readdir(join(dataRoot, "store"))).sort()).toEqual([".staging", "artifacts"]);

      // Routing by Host over a real socket.
      expect((await via("unknown.example", "/")).status).toBe(404);
      expect((await via(MGMT, "/v1/projects", { method: "POST" })).status).toBe(401);
      const created = await via(MGMT, "/v1/projects", { method: "POST", headers: { authorization: `Bearer ${adminToken}` } });
      expect(created.status).toBe(201);
      const project = (await created.json()) as { id: string; token: string; siteUrl: string };

      // Streamed upload through the real HTTP server, including a ~3 MB file in chunks.
      const big = new Uint8Array(3_000_000).map((_, i) => i % 251);
      const encoded = encodeArtifactUpload({ "index.html": "<h1>over http</h1>", "big.bin": big });
      const up = await via(MGMT, `/v1/projects/${project.id}/artifacts`, {
        method: "POST",
        body: encoded.body,
        headers: {
          authorization: `Bearer ${project.token}`,
          "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE,
        },
      });
      expect(up.status).toBe(201);
      expect(((await up.json()) as { digest: string }).digest).toBe(encoded.digest);

      const auth = { authorization: `Bearer ${project.token}`, "content-type": "application/json" };
      const pv = await via(MGMT, `/v1/projects/${project.id}/previews`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ digest: encoded.digest, ttlSeconds: 60 }),
      });
      expect(pv.status).toBe(201);
      const previewBody = (await pv.json()) as { accessUrl: string };
      const access = new URL(previewBody.accessUrl);
      const exchange = await via(access.host, `${access.pathname}${access.search}`);
      expect(exchange.status).toBe(303);
      const cookie = (exchange.headers.get("set-cookie") as string).split(";")[0] as string;
      const page = await via(access.host, "/", { headers: { cookie } });
      expect(await page.text()).toBe("<h1>over http</h1>");

      const pub = await via(MGMT, `/v1/projects/${project.id}/publish`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ digest: encoded.digest, expectedCurrentDigest: null }),
      });
      expect(pub.status).toBe(200);
      const siteHost = new URL(project.siteUrl).host;
      const live = await via(siteHost, "/big.bin");
      expect(new Uint8Array(await live.arrayBuffer())).toEqual(big);
    } finally {
      await running.stop();
    }

    // A restart keeps state and does not print a second admin token.
    const reprinted: string[] = [];
    const again = await startServer(configFor(dataRoot), { print: (text) => reprinted.push(text) });
    await again.stop();
    expect(reprinted).toEqual([]);
  });

  test("the transport cap refuses an oversize declared body over real HTTP", async () => {
    const limits = { maxEntries: 10, maxTotalBytes: 1_000_000, maxFileBytes: 1_000_000, maxPathBytes: 100 };
    const running = await startServer(configFor(await root()), { limits, print: () => undefined });
    try {
      // The listener answers 413 and may close the socket while the client is still writing, so a
      // reset is the same refusal seen from the other side; neither is an accepted upload.
      const outcome = await fetch(`http://127.0.0.1:${running.port}/v1/projects/prj_x/artifacts`, {
        method: "POST",
        body: new Uint8Array(2_000_000),
        headers: { host: MGMT, "content-type": ARTIFACT_UPLOAD_CONTENT_TYPE, authorization: "Bearer nope" },
      }).then(
        (response) => response.status,
        (error: { code?: string }) => error.code,
      );
      expect(outcome === 413 || outcome === "ECONNRESET").toBe(true);
    } finally {
      await running.stop();
    }
  });

  test("a failed token print revokes the token it just created, then rethrows", async () => {
    const dataRoot = await root();
    const failure = new Error("stdout is closed");
    await expect(
      startServer(configFor(dataRoot), {
        print: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);

    // The token exists but is revoked, so it cannot authenticate and does not block bootstrap.
    const storage = openStorage(join(dataRoot, "manyforge.db"));
    try {
      const rows = storage.sqlite
        .query<{ scope: string; revoked: number }, []>("SELECT scope, revoked_at IS NOT NULL AS revoked FROM api_tokens")
        .all();
      expect(rows).toEqual([{ scope: "admin", revoked: 1 }]);
      expect(new TokenStore(storage.db).hasAdmin()).toBe(false);
    } finally {
      storage.close();
    }
    const printed: string[] = [];
    const retry = await startServer(configFor(dataRoot), { print: (text) => printed.push(text) });
    try {
      expect(printed).toHaveLength(1);
      // The listener from the failed start was released: this one could bind and answers.
      const response = await fetch(`http://127.0.0.1:${retry.port}/`, { headers: { host: "unknown.example" } });
      expect(response.status).toBe(404);
    } finally {
      await retry.stop();
    }
  });

  test("disabled mode starts, serves nothing new and is a valid explicit mode", async () => {
    expect(loadConfig({ ...GOOD_ENV, MANYFORGE_MODE: "disabled" }).mode).toBe("disabled");
    expect(problems({ ...GOOD_ENV, MANYFORGE_MODE: "off" }).some((p) => p.includes("MANYFORGE_MODE"))).toBe(true);
    const running = await startServer(
      { ...configFor(await root()), mode: "disabled" },
      { print: () => undefined },
    );
    try {
      const reply = await fetch(`http://127.0.0.1:${running.port}/v1/projects`, {
        method: "POST",
        headers: { host: MGMT },
      });
      expect(reply.status).toBe(401);
    } finally {
      await running.stop();
    }
  });

  test("a failed bind creates no admin token", async () => {
    const first = await startServer(configFor(await root()), { print: () => undefined });
    try {
      const printed: string[] = [];
      const dataRoot = await root();
      await expect(
        startServer({ ...configFor(dataRoot), listenPort: first.port }, { print: (text) => printed.push(text) }),
      ).rejects.toThrow();
      expect(printed).toEqual([]);
      // The database was opened but holds no credential.
      const retry = await startServer(configFor(dataRoot), { print: (text) => printed.push(text) });
      await retry.stop();
      expect(printed).toHaveLength(1);
    } finally {
      await first.stop();
    }
  });
});
