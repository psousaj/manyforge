import { afterEach, describe, expect, test } from "bun:test";
import type { ManagedEnvSource } from "./managed-env";
import { liveProduction, settle, startPreview } from "./test-helpers";
import { harness, type Harness } from "./testing/harness";
import { Redactor } from "./logs";

const GATE = "10.250.47.2";
const PASSWORD = "managed-password-9f3a1b2c";

let h: Harness;
afterEach(() => h.cleanup());

/** A mutable managed source, like the provisioner-backed one: `ready` gates the whole scope. */
function managedSource(ready: { value: boolean }, url: { value: string }, resets?: string[], resetResult: { value: boolean } = { value: true }): ManagedEnvSource {
  return {
    ...(resets !== undefined
      ? {
          async resetForGoLive(projectId: string) {
            resets.push(projectId);
            return resetResult.value;
          },
        }
      : {}),
    forScope(_projectId, _scope) {
      if (!ready.value) return undefined;
      return {
        values: Object.freeze({ DATABASE_URL: url.value }),
        extraSecrets: Object.freeze({ DATABASE_PASSWORD: PASSWORD }),
        privateAddresses: Object.freeze([GATE]),
      };
    },
  };
}

describe("managed environment (the app database's DATABASE_URL)", () => {
  test("a ready database counts as present, adds its gate address and is injected", async () => {
    const ready = { value: true };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { previewId, outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: true, state: "starting" });
    const instanceId = (outcome as { instanceId: string }).instanceId;

    // The gate address is in the network intent, and only the gate address.
    expect(h.world.created[0]?.network).toEqual({ mode: "none", privateAddresses: [GATE] });
    // The managed URL is injected (and wins over nothing): the app reads DATABASE_URL.
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(url.value);
    expect(h.world.serveCalls[0]?.request.env).toMatchObject({ PORT: "3000", HOST: "0.0.0.0", NODE_ENV: "production" });
    expect(h.instances.get(instanceId)).toMatchObject({ status: "ready" });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
  });

  test("a slug preview injects the project's one database URL, the same one production gets", async () => {
    const scopes: string[] = [];
    const url = `postgres://mfp_project:the-secret@${GATE}:5432/mfp_project?sslmode=disable`;
    h = await harness({ managed: {
      forScope(_projectId, scope) {
        scopes.push(scope);
        return {
          values: Object.freeze({ DATABASE_URL: url }),
          extraSecrets: Object.freeze({ DATABASE_PASSWORD: "the-secret" }),
          privateAddresses: Object.freeze([GATE]),
        };
      },
    } });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "slug-preview", { kind: "astro-ssr", env: { required: ["DATABASE_URL"] } });
    const { previewId, outcome } = await startPreview(h, project, digest, undefined, "appdb-review");

    expect(previewId).toBe("appdb-review");
    expect(scopes).toContain("preview");
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(url);
    expect(outcome).toMatchObject({ ok: true });
    expect(h.supervisor.routeFor({ kind: "preview", previewId })).toMatchObject({ ok: true });
  });

  test("a database that is not ready is not counted and adds no address (env_incomplete)", async () => {
    const ready = { value: false };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { outcome } = await startPreview(h, project, digest);
    expect(outcome).toMatchObject({ ok: false, reason: "env_incomplete", missing: ["DATABASE_URL"] });
    expect(h.world.created).toHaveLength(0);
  });

  test("the managed value wins over an agent-set value of the same name", async () => {
    const ready = { value: true };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    // An agent value the same name (the API refuses it, but the supervisor must not let it win either).
    h.env.update(project, { scopes: ["preview"], set: { DATABASE_URL: "postgres://agent-value" }, unset: [] });
    await startPreview(h, project, digest);
    expect(h.world.serveCalls[0]?.request.env?.DATABASE_URL).toBe(url.value);
  });

  test("log redaction covers the whole URL and the bare password", async () => {
    const ready = { value: true };
    const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
    h = await harness({ managed: managedSource(ready, url) });
    const project = h.project();
    const digest = await h.dynamicArtifact(project, "v1", { env: { required: ["DATABASE_URL"] } });
    const { previewId } = await startPreview(h, project, digest);
    const sandboxId = h.world.serveCalls[0]?.id as string;
    h.world.emit(sandboxId, "stdout", `connecting to ${url.value} with password ${PASSWORD}\n`);
    const logs = await h.supervisor.logs({ kind: "preview", previewId }, { tail: 10 });
    const text = logs.lines.map((line) => line.text).join("\n");
    expect(text).toContain("[REDACTED:DATABASE_URL]");
    expect(text).toContain("[REDACTED:DATABASE_PASSWORD]");
    expect(text).not.toContain(PASSWORD);
  });

  test("redacts tenant and managed passwords with the same label", () => {
    const tenantPassword = "tenant-pass-9d4a";
    const managedPassword = "managed-pass-7c2b";
    const redactor = new Redactor([
      { name: "DATABASE_PASSWORD", value: tenantPassword },
      { name: "DATABASE_PASSWORD", value: managedPassword },
    ]);

    const text = redactor.push(`${tenantPassword} ${managedPassword}`) + redactor.flush();
    expect(text).not.toContain(tenantPassword);
    expect(text).not.toContain(managedPassword);
    expect(text).toContain("[REDACTED:DATABASE_PASSWORD]");
  });
});

describe("the project's first release empties its database (resetForGoLive)", () => {
  const url = { value: `postgres://mfp_x:${PASSWORD}@${GATE}:5432/mfp_x?sslmode=disable` };
  const setup = async (resetResult = { value: true }, config: Parameters<typeof harness>[0] = {}) => {
    const resets: string[] = [];
    h = await harness({ ...config, managed: managedSource({ value: true }, url, resets, resetResult) });
    return resets;
  };
  const publish = (projectId: string, digest: string, expectedCurrentDigest: string | null) =>
    h.clock.until(h.supervisor.publish({ projectId, digest, expectedCurrentDigest }));

  test("the first publish stops the previews and empties the database once, before the production instance starts", async () => {
    const resets = await setup();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["DATABASE_URL"] } });
    const preview = await startPreview(h, projectId, digest);
    expect(preview.outcome).toMatchObject({ ok: true });
    expect(h.supervisor.status().instances.filter((i) => i.kind === "preview" && i.status === "ready")).toHaveLength(1);
    expect(resets).toEqual([]); // previews never wipe: they share the database

    const servesBefore = h.world.serveCalls.length;
    expect(await publish(projectId, digest, null)).toMatchObject({ ok: true });
    await settle(h);

    expect(resets).toEqual([projectId]);
    expect(h.supervisor.status().instances.filter((i) => i.kind === "preview" && i.status === "ready")).toHaveLength(0);
    expect(h.supervisor.status().instances.filter((i) => i.kind === "production" && i.status === "ready")).toHaveLength(1);
    // The production instance was served after the wipe, with the same credentials the preview had.
    expect(h.world.serveCalls.length).toBe(servesBefore + 1);
    expect(h.world.serveCalls.at(-1)?.request.env?.DATABASE_URL).toBe(url.value);
  });

  test("a later publish, a rollback, an environment apply, a recycle and a restart never empty it", async () => {
    const resets = await setup();
    const projectId = h.project();
    const first = await h.dynamicArtifact(projectId, "v1", { env: { required: ["DATABASE_URL"] } });
    const second = await h.dynamicArtifact(projectId, "v2", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, first);
    h.approve(projectId, second);
    expect(await publish(projectId, first, null)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId]);

    expect(await publish(projectId, second, first)).toMatchObject({ ok: true });
    expect(await h.clock.until(h.supervisor.rollback({ projectId, toDigest: first, expectedCurrentDigest: second }))).toMatchObject({ ok: true });
    h.env.update(projectId, { scopes: ["production"], set: { OTHER: "x" }, unset: [] });
    expect(await h.clock.until(h.supervisor.applyEnv({ projectId }))).toMatchObject({ ok: true });
    // Publishing the digest that is already live again (a recycle).
    expect(await publish(projectId, first, first)).toMatchObject({ ok: true });
    await settle(h);

    h.supervisor = h.restart();
    await h.clock.until(h.supervisor.reconcile());
    await settle(h);

    expect(resets).toEqual([projectId]);
  });

  test("a first publish whose candidate never becomes healthy changes nothing, and the retry empties the database again", async () => {
    const resets = await setup();
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);
    h.world.serveScript.push("exit:1");

    expect(await publish(projectId, digest, null)).toMatchObject({ ok: false });
    expect(h.releases.current(projectId)).toBeUndefined();
    expect(resets).toEqual([projectId]);

    // Nothing went live, so the next publish is still the first one.
    expect(await publish(projectId, digest, null)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId, projectId]);

    // And now it is live: no further publish wipes.
    expect(await publish(projectId, digest, digest)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId, projectId]);
  });

  test("a failed wipe fails the publish before anything starts or goes live, and publishing again retries it", async () => {
    const result = { value: false };
    const resets = await setup(result);
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);

    const failed = await publish(projectId, digest, null);

    expect(failed).toMatchObject({ ok: false, reason: "database_reset_failed" });
    expect(resets).toEqual([projectId]);
    expect(h.world.created).toHaveLength(0);
    expect(h.releases.current(projectId)).toBeUndefined();

    result.value = true;
    expect(await publish(projectId, digest, null)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId, projectId]);
    expect(h.releases.current(projectId)?.digest).toBe(digest);
  });

  test("a crash between the wipe and the pointer move wipes again on the retry; a crash after the move never does", async () => {
    const resets: string[] = [];
    let crashAfterWipe = true;
    h = await harness({
      managed: {
        ...managedSource({ value: true }, url),
        async resetForGoLive(projectId: string) {
          resets.push(projectId);
          // The controller dies right after the wipe: the release pointer has not moved.
          if (crashAfterWipe) void h.supervisor.close();
          return true;
        },
      },
    });
    const projectId = h.project();
    const digest = await h.dynamicArtifact(projectId, "v1", { env: { required: ["DATABASE_URL"] } });
    h.approve(projectId, digest);

    expect(await publish(projectId, digest, null)).toMatchObject({ ok: false });
    expect(resets).toEqual([projectId]);
    expect(h.releases.current(projectId)).toBeUndefined();
    expect(h.world.serveCalls).toHaveLength(0); // the production instance never started on that database

    crashAfterWipe = false;
    h.world.sandboxes.clear();
    h.supervisor = h.restart();
    await h.clock.until(h.supervisor.reconcile());
    await settle(h);
    expect(h.releases.current(projectId)).toBeUndefined();
    expect(resets).toEqual([projectId]); // reconcile does not wipe

    expect(await publish(projectId, digest, null)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId, projectId]); // the retry is still the first release

    // After go-live a crash and restart leave the data alone.
    h.supervisor = h.restart();
    await h.clock.until(h.supervisor.reconcile());
    await settle(h);
    expect(await publish(projectId, digest, digest)).toMatchObject({ ok: true });
    expect(resets).toEqual([projectId, projectId]);
  });

  test("a source without a wipe hook (no app database) publishes as before", async () => {
    h = await harness({ managed: managedSource({ value: true }, url) });
    const { projectId } = await liveProduction(h, "v1", { env: { required: ["DATABASE_URL"] } });
    expect(h.releases.current(projectId)).toBeDefined();
  });
});
