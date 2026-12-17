/**
 * Project deletion at the storage layer (migration 0025): the two one-way marks, the "live" checks every store makes, the store methods
 * a deletion calls, and the append-only triggers it relaxes (only for a project that is being deleted) or leaves alone.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, test } from "bun:test";
import { createSecretBox } from "@manyforge/secrets";
import { openStorage, type Storage } from "./database";
import { DeploymentStore } from "./deployment-store";
import { OAuthStore } from "./oauth-store";
import { PreviewStore } from "./preview-store";
import { ProjectAuthStore } from "./project-auth-store";
import { ENV_HKDF_INFO, ProjectEnvStore } from "./project-env-store";
import { ReleaseStore } from "./release-store";
import { TokenStore } from "./token-store";

const open: Storage[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

const A = "a".repeat(64);
const AT = "2026-01-01T00:00:00.000Z";

function setup() {
  const storage = openStorage(":memory:");
  open.push(storage);
  let now = 10_000;
  const clock = () => now;
  const deployments = new DeploymentStore(storage.db, { clock });
  const releases = new ReleaseStore(storage.db, { clock });
  const previews = new PreviewStore(storage.db, { clock });
  const tokens = new TokenStore(storage.db, { clock });
  const oauth = new OAuthStore(storage.db, { clock });
  const env = new ProjectEnvStore(storage.db, createSecretBox({ masterKey: randomBytes(32), info: ENV_HKDF_INFO }), { clock });
  const auth = new ProjectAuthStore(storage.db, { clock });
  const project = deployments.createProject({ at: AT }).id;
  const other = deployments.createProject({ at: AT }).id;
  return { storage, deployments, releases, previews, tokens, oauth, env, auth, project, other, tick: (ms = 1) => void (now += ms) };
}

const exec = (s: Storage, sql: string) => s.sqlite.exec(sql);
const num = (s: Storage, sql: string, ...args: string[]) => s.sqlite.query<{ n: number }, string[]>(sql).get(...args)?.n;
const throws = (fn: () => unknown) => {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeDefined();
};

describe("lifecycle marks", () => {
  test("live -> deleting -> deleted, one way, idempotent; unknown and malformed ids are undefined", () => {
    const { deployments, project, other, tick } = setup();
    expect(deployments.projectLifecycle(project)).toBe("live");
    expect(deployments.projectLifecycle("prj_unknown")).toBeUndefined();
    expect(deployments.projectLifecycle("")).toBeUndefined();
    expect(deployments.beginProjectDeletion("prj_unknown")).toBeUndefined();
    expect(deployments.completeProjectDeletion(project)).toBe(false); // a live project cannot be completed

    expect(deployments.beginProjectDeletion(project)).toBe("deleting");
    expect(deployments.projectLifecycle(project)).toBe("deleting");
    tick(5);
    expect(deployments.beginProjectDeletion(project)).toBe("deleting"); // idempotent, keeps its first mark
    expect(deployments.projectExists(project)).toBe(false);
    expect(deployments.projectExists(other)).toBe(true);

    expect(deployments.completeProjectDeletion(project)).toBe(true);
    expect(deployments.projectLifecycle(project)).toBe("deleted");
    expect(deployments.beginProjectDeletion(project)).toBe("deleted");
    expect(deployments.completeProjectDeletion(project)).toBe(true);
    expect(deployments.projectLifecycle(other)).toBe("live");
  });

  test("the marks cannot be cleared, rewritten or set out of order", () => {
    const { storage, deployments, project } = setup();
    deployments.beginProjectDeletion(project);
    throws(() => exec(storage, `UPDATE projects SET deleting_at = NULL WHERE id = '${project}'`));
    throws(() => exec(storage, `UPDATE projects SET deleting_at = deleting_at + 1 WHERE id = '${project}'`));
    throws(() => exec(storage, `UPDATE projects SET id = 'prj_renamed' WHERE id = '${project}'`));
    deployments.completeProjectDeletion(project);
    throws(() => exec(storage, `UPDATE projects SET deleted_at = NULL WHERE id = '${project}'`));
    throws(() => exec(storage, `UPDATE projects SET deleted_at = deleted_at + 1 WHERE id = '${project}'`));
    expect(deployments.projectLifecycle(project)).toBe("deleted");
    // `deleted_at` needs `deleting_at` first
    const fresh = deployments.createProject({ at: AT }).id;
    throws(() => exec(storage, `UPDATE projects SET deleted_at = 5 WHERE id = '${fresh}'`));
  });
});

describe("a project that is being deleted is not live", () => {
  test("releases: the pointer reads as no release, it is not reconciled, nothing new is accepted, the history stays", () => {
    const { releases, previews, deployments, project, other } = setup();
    for (const id of [project, other]) {
      expect(previews.create({ projectId: id, digest: A, ttlMs: 60_000 }).ok).toBe(true);
      expect(releases.publish({ projectId: id, digest: A, expectedCurrentDigest: null }).ok).toBe(true);
    }
    expect(releases.projectsWithRelease()).toEqual([project, other].sort());
    deployments.beginProjectDeletion(project);
    expect(releases.current(project)).toBeUndefined();
    expect(releases.projectsWithRelease()).toEqual([other]);
    expect(releases.current(other)).toMatchObject({ digest: A });
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null })).toMatchObject({ ok: false, error: { code: "project_not_found" } });
    expect(previews.create({ projectId: project, digest: A, ttlMs: 60_000 })).toMatchObject({ ok: false });
    expect(releases.history(project).length).toBeGreaterThan(0); // history is data, not a release
  });

  test("tokens: no new token, the project's tokens are revoked (once), other projects' tokens keep working", () => {
    const { tokens, deployments, project, other } = setup();
    const mine = tokens.issueProjectToken(project);
    const theirs = tokens.issueProjectToken(other);
    if (!mine.ok || !theirs.ok) throw new Error("issue failed");
    expect(tokens.authenticate(mine.secret)).toMatchObject({ kind: "project", projectId: project });
    deployments.beginProjectDeletion(project);
    expect(tokens.issueProjectToken(project)).toMatchObject({ ok: false });
    expect(tokens.revokeForProject(project)).toBe(1);
    expect(tokens.revokeForProject(project)).toBe(0);
    expect(tokens.authenticate(mine.secret)).toBeUndefined();
    expect(tokens.authenticate(theirs.secret)).toMatchObject({ kind: "project", projectId: other });
  });

  test("previews: each preview is retired once, access codes are revoked, the slug stays reserved, other projects are untouched", () => {
    const { storage, previews, deployments, project, other } = setup();
    const a = previews.create({ projectId: project, digest: A, ttlMs: 60_000, slug: "review-mine" });
    const b = previews.create({ projectId: other, digest: A, ttlMs: 60_000, slug: "review-theirs" });
    if (!a.ok || !b.ok) throw new Error("create failed");
    deployments.beginProjectDeletion(project);
    expect(previews.retireAllForProject(project)).toBe(1);
    expect(previews.retireAllForProject(project)).toBe(0);
    const live = (id: string) => num(storage, "SELECT count(*) AS n FROM previews WHERE project_id = ? AND deleted_at IS NULL", id);
    expect([live(project), live(other)]).toEqual([0, 1]);
    expect(num(storage, "SELECT count(*) AS n FROM preview_slug_reservations")).toBe(2);
    expect(previews.retireAllForProject("not a project")).toBe(0);
  });

  test("OAuth: the project's grants are revoked once; an admin grant and another project's grant stay", () => {
    const { oauth, deployments, project, other } = setup();
    const registered = oauth.registerClient({ authMethod: "none", clientName: "Claude", redirectUris: ["http://127.0.0.1:8123/cb"] });
    expect(oauth.approveClient(registered.clientId)).toEqual({ ok: true, firstApproval: true });
    const make = (scope: { kind: "admin" } | { kind: "project"; projectId: string }) => {
      const created = oauth.createGrant({ clientId: registered.clientId, scope, resource: "https://forge.example/mcp" });
      if (!created.ok) throw new Error(`grant failed: ${created.error}`);
      return created.grantId;
    };
    const mine = make({ kind: "project", projectId: project });
    const theirs = make({ kind: "project", projectId: other });
    const admin = make({ kind: "admin" });
    deployments.beginProjectDeletion(project);
    expect(oauth.revokeGrantsForProject(project)).toBe(1);
    expect(oauth.revokeGrantsForProject(project)).toBe(0);
    expect(oauth.getGrant(mine)?.revokedAt).not.toBeNull();
    expect(oauth.getGrant(theirs)?.revokedAt).toBeNull();
    expect(oauth.getGrant(admin)?.revokedAt).toBeNull();
  });
});

describe("deleting the data a deletion removes", () => {
  test("environment: refused for a live project; allowed for one being deleted, and only for it; a deleting project gets no new values", () => {
    const { storage, env, deployments, project, other } = setup();
    for (const id of [project, other]) env.update(id, { scopes: ["production", "preview"], set: { GREETING: "hello" }, unset: [] });
    env.update(project, { scopes: ["production"], set: { GREETING: "again" }, unset: [] });
    throws(() => env.deleteAllForProject(project)); // live: the newest revision is protected by a trigger
    const count = (table: string, id: string) => num(storage, `SELECT count(*) AS n FROM ${table} WHERE project_id = ?`, id);
    expect(count("project_env_revisions", project)).toBe(3);

    deployments.beginProjectDeletion(project);
    expect(env.deleteAllForProject(project)).toBe(3);
    expect([count("project_env_revisions", project), count("project_env_values", project)]).toEqual([0, 0]);
    expect(env.deleteAllForProject(project)).toBe(0);
    expect(() => env.update(project, { scopes: ["production"], set: { GREETING: "x" }, unset: [] })).toThrow();
    // the other project is untouched and is still protected
    expect(count("project_env_revisions", other)).toBe(2);
    throws(() => env.deleteAllForProject(other));
    throws(() => exec(storage, `DELETE FROM project_env_revisions WHERE project_id = '${other}'`));
    expect(count("project_env_revisions", other)).toBe(2);
  });

  test("Auth: the configuration row is protected while the project is live and goes only with a deleting project", () => {
    const { storage, auth, deployments, project, other } = setup();
    const h = (id: string) => id.slice(4).replaceAll("-", "");
    for (const id of [project, other]) {
      const result = auth.ensureIntent(id, () => ({
        dbName: `mfa_${h(id)}`,
        ownerRole: `mfa_${h(id)}_own`,
        runtimeRole: `mfa_${h(id)}_rt`,
        rolePasswordEnc: "mfe1.1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        secretEnc: "mfe1.1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
        keyVersion: 1,
      }));
      expect(result.ok).toBe(true);
    }
    throws(() => exec(storage, `DELETE FROM project_auth WHERE project_id = '${project}'`));
    throws(() => auth.deleteForProject(project));
    deployments.beginProjectDeletion(project);
    expect(auth.deleteForProject(project)).toBe(true);
    expect(auth.deleteForProject(project)).toBe(false);
    expect(auth.get(project)).toBeUndefined();
    expect(auth.get(other)).toBeDefined();
    throws(() => auth.deleteForProject(other));
  });

  test("every other append-only guard is unchanged: the history of a deleting project cannot be deleted", () => {
    const { storage, releases, previews, tokens, deployments, project } = setup();
    expect(previews.create({ projectId: project, digest: A, ttlMs: 60_000, slug: "review-kept" }).ok).toBe(true);
    expect(releases.publish({ projectId: project, digest: A, expectedCurrentDigest: null }).ok).toBe(true);
    expect(tokens.issueProjectToken(project).ok).toBe(true);
    deployments.beginProjectDeletion(project);
    for (const sql of [
      `DELETE FROM release_history WHERE project_id = '${project}'`,
      `DELETE FROM production_pointers WHERE project_id = '${project}'`,
      `DELETE FROM api_tokens WHERE project_id = '${project}'`,
      `DELETE FROM previews WHERE project_id = '${project}'`,
      `DELETE FROM preview_slug_reservations WHERE project_id = '${project}'`,
      `DELETE FROM projects WHERE id = '${project}'`,
    ]) {
      throws(() => exec(storage, sql));
    }
    expect(num(storage, "SELECT count(*) AS n FROM release_history WHERE project_id = ?", project)).toBeGreaterThan(0);
  });
});
