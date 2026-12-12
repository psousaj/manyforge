import { describe, expect, test } from "bun:test";
import { DATA_MIGRATION_CONNECTIONS } from "./capacity";
import { InvalidProjectIdError } from "./names";
import { MigrationAdmission, processMigrationAdmission, type MigrationAdmit } from "./migration-admission";

const project = (n: number): string => `prj_${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function admitted(result: MigrationAdmit): () => void {
  if (!result.ok) throw new Error(`expected admission, got ${result.code}`);
  return result.release;
}

describe("migration admission", () => {
  test("defaults to the migration role's connection budget", () => {
    expect(new MigrationAdmission().limit).toBe(DATA_MIGRATION_CONNECTIONS);
    expect(DATA_MIGRATION_CONNECTIONS).toBe(2);
  });

  test("admits at most one migration per project, with a project-specific busy code", () => {
    const admission = new MigrationAdmission({ limit: 5 });
    const release = admitted(admission.tryAdmit(project(1)));
    expect(admission.tryAdmit(project(1))).toEqual({ ok: false, code: "migration_project_busy" });
    expect(admission.active).toBe(1);
    release();
    expect(admission.active).toBe(0);
    admitted(admission.tryAdmit(project(1)))();
  });

  test("admits at most `limit` migrations across projects, with a distinct capacity busy code", () => {
    const admission = new MigrationAdmission({ limit: 2 });
    const first = admitted(admission.tryAdmit(project(1)));
    const second = admitted(admission.tryAdmit(project(2)));
    expect(admission.tryAdmit(project(3))).toEqual({ ok: false, code: "migration_capacity_busy" });
    first();
    const third = admitted(admission.tryAdmit(project(3)));
    expect(admission.tryAdmit(project(4))).toEqual({ ok: false, code: "migration_capacity_busy" });
    second();
    third();
    expect(admission.active).toBe(0);
  });

  test("reports the project code before the capacity code when both apply", () => {
    const admission = new MigrationAdmission({ limit: 1 });
    const release = admitted(admission.tryAdmit(project(1)));
    expect(admission.tryAdmit(project(1))).toEqual({ ok: false, code: "migration_project_busy" });
    release();
  });

  test("a rejected attempt neither takes a slot nor disturbs the holder", () => {
    const admission = new MigrationAdmission({ limit: 1 });
    const release = admitted(admission.tryAdmit(project(1)));
    for (let i = 0; i < 5; i++) {
      expect(admission.tryAdmit(project(1)).ok).toBe(false);
      expect(admission.tryAdmit(project(2)).ok).toBe(false);
    }
    expect(admission.active).toBe(1);
    release();
    expect(admission.active).toBe(0);
    admitted(admission.tryAdmit(project(2)))();
  });

  test("release is idempotent and a stale release cannot free a later holder's slot", () => {
    const admission = new MigrationAdmission({ limit: 2 });
    const stale = admitted(admission.tryAdmit(project(1)));
    stale();
    const current = admitted(admission.tryAdmit(project(1)));
    stale(); // must not release `current`
    expect(admission.tryAdmit(project(1))).toEqual({ ok: false, code: "migration_project_busy" });
    expect(admission.active).toBe(1);
    current();
    current();
    expect(admission.active).toBe(0);
  });

  test("rejects an id that is not canonical before touching any state, without echoing it", () => {
    const admission = new MigrationAdmission();
    expect(() => admission.tryAdmit("not-a-project")).toThrow(InvalidProjectIdError);
    try {
      admission.tryAdmit("not-a-project");
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("not-a-project");
    }
    expect(admission.active).toBe(0);
  });

  test("rejects a limit that is not a positive integer", () => {
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new MigrationAdmission({ limit })).toThrow(RangeError);
    }
  });

  test("run holds the slot for the whole operation and releases on completion", async () => {
    const admission = new MigrationAdmission({ limit: 1 });
    const gate = deferred();
    const started = deferred();
    const first = admission.run(project(1), async () => {
      started.resolve();
      await gate.promise;
      return "done";
    });
    await started.promise;
    expect(await admission.run(project(1), async () => "never")).toEqual({ ok: false, code: "migration_project_busy" });
    expect(await admission.run(project(2), async () => "never")).toEqual({ ok: false, code: "migration_capacity_busy" });
    expect(admission.active).toBe(1);
    gate.resolve();
    expect(await first).toEqual({ ok: true, value: "done" });
    expect(admission.active).toBe(0);
    expect(await admission.run(project(2), async () => "next")).toEqual({ ok: true, value: "next" });
  });

  test("run releases when the operation rejects and rethrows the original error", async () => {
    const admission = new MigrationAdmission({ limit: 1 });
    const boom = new Error("boom");
    await expect(
      admission.run(project(1), async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(admission.active).toBe(0);
    admitted(admission.tryAdmit(project(1)))();
  });

  test("run releases when the operation throws synchronously", async () => {
    const admission = new MigrationAdmission({ limit: 1 });
    await expect(
      admission.run(project(1), () => {
        throw new Error("sync");
      }),
    ).rejects.toThrow("sync");
    expect(admission.active).toBe(0);
  });

  test("run does not invoke the operation when it is refused", async () => {
    const admission = new MigrationAdmission({ limit: 1 });
    const release = admitted(admission.tryAdmit(project(1)));
    let calls = 0;
    await admission.run(project(2), async () => void calls++);
    await admission.run(project(1), async () => void calls++);
    expect(calls).toBe(0);
    release();
  });

  test("consumers handed the same instance share one budget; separate instances do not", () => {
    const shared = new MigrationAdmission({ limit: 1 });
    const consumerA = { admit: (id: string) => shared.tryAdmit(id) };
    const consumerB = { admit: (id: string) => shared.tryAdmit(id) };
    const release = admitted(consumerA.admit(project(1)));
    expect(consumerB.admit(project(1))).toEqual({ ok: false, code: "migration_project_busy" });
    expect(consumerB.admit(project(2))).toEqual({ ok: false, code: "migration_capacity_busy" });
    release();
    admitted(consumerB.admit(project(2)))();

    const isolated = new MigrationAdmission({ limit: 1 });
    const held = admitted(shared.tryAdmit(project(1)));
    admitted(isolated.tryAdmit(project(1)))();
    held();
  });

  test("the process-wide admission is one shared instance with the service budget", () => {
    expect(processMigrationAdmission.limit).toBe(DATA_MIGRATION_CONNECTIONS);
    const releases: Array<() => void> = [];
    try {
      for (let i = 0; i < DATA_MIGRATION_CONNECTIONS; i++) releases.push(admitted(processMigrationAdmission.tryAdmit(project(100 + i))));
      expect(processMigrationAdmission.tryAdmit(project(200))).toEqual({ ok: false, code: "migration_capacity_busy" });
    } finally {
      for (const release of releases) release();
    }
    expect(processMigrationAdmission.active).toBe(0);
  });
});
