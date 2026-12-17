/**
 * `Supervisor.retireProject` (project deletion): every instance of the project is destroyed and unrouted, nothing new starts for it,
 * a running rollout is waited for, other projects are untouched, and repeating it is a no-op.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { harness, type Harness } from "./testing/harness";
import { liveProduction, published, route, settle, startPreview } from "./test-helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const live = (projectId: string) => h.instances.list(projectId, { limit: 50 }).filter((i) => !["destroyed", "failed", "lost"].includes(i.status));

describe("retireProject", () => {
  test("destroys the production instance and every preview instance of the project and drops its routes; another project keeps running", async () => {
    h = await harness({ config: { maxInstances: 8, maxMemoryMiB: 2048 } });
    const mine = await liveProduction(h, "mine");
    const other = await liveProduction(h, "other");
    const preview = await startPreview(h, mine.projectId, mine.digest);
    expect(preview.outcome).toMatchObject({ ok: true });
    expect(live(mine.projectId).length).toBe(2);

    await h.clock.until(h.supervisor.retireProject(mine.projectId));

    expect(live(mine.projectId)).toEqual([]);
    expect(route(h, mine.projectId)).toMatchObject({ ok: false });
    expect(h.supervisor.routeFor({ kind: "preview", previewId: preview.previewId } as never)).toMatchObject({ ok: false });
    // history stays: the instances are recorded as destroyed, not deleted
    expect(h.instances.list(mine.projectId, { limit: 50 }).every((i) => i.status === "destroyed")).toBe(true);
    // the other project is untouched
    expect(live(other.projectId).length).toBe(1);
    const stillThere = route(h, other.projectId);
    expect(stillThere).toMatchObject({ ok: true, liveDigest: other.digest });
    if (stillThere.ok) stillThere.release();
  });

  test("afterwards nothing new starts for the project: publish is project_not_found, a preview is unknown", async () => {
    h = await harness();
    const { projectId, digest } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    await h.clock.until(h.supervisor.retireProject(projectId));
    const sandboxes = h.world.sandboxes.size;

    const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: digest }));
    expect(outcome).toMatchObject({ ok: false, reason: "release", error: { code: "project_not_found" } });
    const { previewId, expiresAt } = h.approve(projectId, v2);
    const preview = await h.supervisor.previewCreated({ previewId, projectId, digest: v2, expiresAt });
    expect(preview).toMatchObject({ ok: false });
    await settle(h);
    expect(h.world.sandboxes.size).toBe(sandboxes);
    expect(live(projectId)).toEqual([]);
  });

  test("it waits for the project's running rollout and then destroys the instance that rollout promoted", async () => {
    h = await harness();
    const { projectId, digest: v1 } = await liveProduction(h, "v1");
    const v2 = await published(h, projectId, "v2");
    const rollout = h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 });
    const retire = h.supervisor.retireProject(projectId);
    await h.clock.until(Promise.all([rollout, retire]));
    expect(live(projectId)).toEqual([]);
    expect(route(h, projectId)).toMatchObject({ ok: false });
  });

  test("repeating it, and retiring a project that has nothing running, are no-ops", async () => {
    h = await harness();
    const { projectId } = await liveProduction(h, "v1");
    await h.clock.until(h.supervisor.retireProject(projectId));
    await h.clock.until(h.supervisor.retireProject(projectId));
    await h.clock.until(h.supervisor.retireProject("prj_never_seen"));
    expect(live(projectId)).toEqual([]);
  });
});
