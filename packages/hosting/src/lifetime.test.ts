/**
 * The adapter stops every VM at its lifetime (7 days for production) and then refuses `start` and `serve` for good.
 * Production must survive that with the default budget of two instances, including when every slot is a production.
 * (Audit H1: the recycle could not get a slot, the VM halted, and the fresh-VM path reused the old deadline, so the
 * replacement got a one-second lifetime.)
 */
import { afterEach, describe, expect, test } from "bun:test";
import { PRODUCTION_LIFETIME_MS, RESTART_BACKOFF_SECONDS } from "./supervisor";
import { harness, type Harness } from "./testing/harness";
import { liveProduction, route, settle } from "./test-helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

/** Advances time in steps, sampling routes: how many samples found the project unreachable (503), and whether it ever failed for good. */
async function runFor(h: Harness, projects: string[], totalMs: number, stepMs = HOUR) {
  let unavailable = 0;
  for (let at = 0; at < totalMs; at += stepMs) {
    await h.clock.advance(Math.min(stepMs, totalMs - at));
    for (const projectId of projects) {
      const r = route(h, projectId);
      if (r.ok) r.release();
      else if (r.reason === "failed") throw new Error(`production of ${projectId} failed for good after ${(at + stepMs) / HOUR} hours`);
      else unavailable += 1;
    }
  }
  return unavailable;
}

describe("production lifetime", () => {
  test("two productions with the default budget of two instances survive past 7 days: the recycle has no slot, so each is replaced in place", async () => {
    h = await harness();
    expect(h.config.maxInstances).toBe(2);
    const a = await liveProduction(h, "a");
    const b = await liveProduction(h, "b");
    const firstSandboxes = new Set(h.world.sandboxes.keys());
    const unavailable = await runFor(h, [a.projectId, b.projectId], 7 * DAY + 3 * HOUR);
    await settle(h);

    for (const { projectId, digest } of [a, b]) {
      const r = route(h, projectId);
      expect(r).toMatchObject({ ok: true, liveDigest: digest });
      if (r.ok) r.release();
    }
    // new VMs, none of them halted, and each with a fresh lifetime of its own
    const alive = [...h.world.sandboxes.values()];
    expect(alive).toHaveLength(2);
    for (const sandbox of alive) {
      expect(firstSandboxes.has(sandbox.id)).toBe(false);
      expect(sandbox.expired).toBe(false);
      expect(sandbox.spec.resources.maxLifetimeSeconds * 1000).toBeGreaterThan(PRODUCTION_LIFETIME_MS - HOUR);
    }
    // the replacement was planned (in place), not the consequence of a crash loop
    for (const { projectId } of [a, b]) {
      const instances = h.instances.list(projectId, { limit: 50 });
      const events = instances.flatMap((i) => h.instances.events(i.id));
      expect(events.filter((e) => e.event === "fresh_vm").map((e) => e.detail)).toEqual(["in_place"]);
      expect(events.map((e) => e.event)).not.toContain("crashloop");
      expect(instances.filter((i) => i.status === "failed")).toEqual([]);
    }
    // a planned replacement is a short 503, not an outage: at most a couple of hourly samples can have landed in one
    expect(unavailable).toBeLessThanOrEqual(2);
  }, 120_000);

  test("with a free slot the recycle is still a rolling replacement (no 503 at all)", async () => {
    h = await harness();
    const a = await liveProduction(h, "a");
    const unavailable = await runFor(h, [a.projectId], 7 * DAY + 3 * HOUR, 10 * 60 * 1000);
    await settle(h);
    expect(unavailable).toBe(0);
    const events = h.instances.list(a.projectId, { limit: 50 }).flatMap((i) => h.instances.events(i.id).map((e) => e.event));
    expect(events).not.toContain("fresh_vm");
    expect(h.world.sandboxes.size).toBe(1);
  }, 120_000);

  test("a fresh VM after a crash loop gets a fresh lifetime, not what was left of the old one", async () => {
    h = await harness({ config: { maxInstances: 1 } }); // no slot for a rolling recycle either
    const a = await liveProduction(h, "a");
    await h.clock.advance(PRODUCTION_LIFETIME_MS - 2 * 60 * 1000); // 2 minutes of this VM's lifetime left
    const first = [...h.world.sandboxes.values()][0]!;
    const before = h.world.created.length;
    // five exits within 15 minutes: the crash-loop path replaces the VM
    for (let i = 0; i < 12 && h.world.created.length === before; i++) {
      const live = [...h.world.sandboxes.values()].find((sandbox) => sandbox.served?.alive === true);
      if (live !== undefined) h.world.crash(live.id, 1);
      await h.clock.advance(61_000);
    }
    await settle(h);
    expect(h.world.created.length).toBeGreaterThan(before);
    const fresh = h.world.created.at(-1)!;
    expect(fresh.resources.maxLifetimeSeconds * 1000).toBeGreaterThan(PRODUCTION_LIFETIME_MS - 60_000);
    expect(h.world.sandboxes.has(first.id)).toBe(false);
    const r = route(h, a.projectId);
    expect(r.ok).toBe(true);
    if (r.ok) r.release();
  }, 120_000);

  test("the fresh-VM path is admitted like any other: a host floor that dropped fails the instance instead of overshooting it", async () => {
    h = await harness({ config: { maxInstances: 1 } });
    const a = await liveProduction(h, "a");
    h.world.hostMemAvailableMiB = 100; // under the 600 MiB floor
    const before = h.world.created.length;
    for (let i = 0; i < 12 && h.instances.list(a.projectId, { limit: 5 }).every((x) => x.status !== "failed"); i++) {
      const live = [...h.world.sandboxes.values()].find((sandbox) => sandbox.served?.alive === true);
      if (live !== undefined) h.world.crash(live.id, 1);
      await h.clock.advance(61_000);
    }
    await settle(h);
    expect(h.world.created.length).toBe(before); // no VM was created below the floor
    expect(h.instances.list(a.projectId, { limit: 5 }).map((x) => x.status)).toContain("failed");
  }, 120_000);
});
