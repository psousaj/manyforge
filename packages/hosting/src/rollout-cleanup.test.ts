/**
 * Anything that throws after a rollout began must end that rollout as failed, destroy the candidate, free its slot
 * and release its environment pin (audit M5). The release pointer never moves on that path.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { harness, type Harness } from "./testing/harness";
import { liveProduction, published } from "./test-helpers";

let h: Harness;
afterEach(async () => {
  await h?.cleanup();
});

async function setup() {
  h = await harness();
  const { projectId, digest: v1 } = await liveProduction(h, "v1");
  const v2 = await published(h, projectId, "v2");
  return { projectId, v1, v2 };
}
const rolloutsOf = (projectId: string) => h.rollouts.list(projectId, 20);
const nonTerminal = (projectId: string) => h.instances.list(projectId, { limit: 50 }).filter((i) => !["destroyed", "failed", "lost"].includes(i.status));

describe("a throw after the rollout began", () => {
  const cases: Array<[string, (v: { projectId: string }) => void]> = [
    ["reading the environment values", () => void (h.env.values = () => { throw new Error("unreadable"); })],
    ["recording the candidate", () => void (h.rollouts.attachCandidate = () => { throw new Error("db"); })],
    ["marking the candidate ready", () => void (h.rollouts.markCandidateReady = () => { throw new Error("db"); })],
  ];
  for (const [what, inject] of cases) {
    test(`${what}: the rollout ends failed, the candidate is gone, the old release is untouched`, async () => {
      const { projectId, v1, v2 } = await setup();
      if (what === "reading the environment values") h.env.update(projectId, { scopes: ["production"], set: { GREETING: "x-value" }, unset: [] }); // a revision to read
      const sandboxesBefore = h.world.sandboxes.size;
      inject({ projectId });
      const outcome = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
      expect(outcome).toMatchObject({ ok: false, reason: "provision_failed", rolloutId: expect.any(String) });
      expect(h.releases.current(projectId)?.digest).toBe(v1);
      const failed = rolloutsOf(projectId).find((r) => r.targetDigest === v2)!;
      expect(failed.status).toBe("failed");
      expect(h.rollouts.unfinishedFor(projectId)).toBeUndefined();
      // the slot is free and nothing is left running or half-created
      expect(h.world.sandboxes.size).toBe(sandboxesBefore);
      expect(nonTerminal(projectId).map((i) => i.digest)).toEqual([v1]);
      const old = h.supervisor.routeFor({ kind: "site", projectId });
      expect(old).toMatchObject({ ok: true, liveDigest: v1 });
      if (old.ok) old.release();
    });
  }

  test("the failure frees the slot: the next rollout is admitted and goes through", async () => {
    const { projectId, v1, v2 } = await setup();
    const original = h.rollouts.markCandidateReady.bind(h.rollouts);
    h.rollouts.markCandidateReady = () => {
      throw new Error("db");
    };
    expect(await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }))).toMatchObject({ ok: false });
    h.rollouts.markCandidateReady = original;
    const again = await h.clock.until(h.supervisor.publish({ projectId, digest: v2, expectedCurrentDigest: v1 }));
    expect(again).toMatchObject({ ok: true, changed: true });
    expect(h.releases.current(projectId)?.digest).toBe(v2);
  });
});
