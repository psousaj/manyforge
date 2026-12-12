// Static checks of the files that make the KVM harness safe to run. They read text only: nothing is executed
// and nothing here is hardware evidence.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const fixture = join(import.meta.dir, "..");
const repo = join(fixture, "..", "..", "..");
const read = (p: string): string => readFileSync(p, "utf8");

const stripComments = (s: string): string => s.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const launcher = read(join(fixture, "scripts", "pidns-launch.sh"));
const launcherCode = stripComments(launcher);
const workflow = read(join(repo, ".github", "workflows", "m0-kvm.yml"));
const workflowCode = stripComments(workflow);
const pkg = JSON.parse(read(join(fixture, "package.json"))) as { scripts: Record<string, string> };
const lifecycle = read(join(fixture, "src", "kvm-lifecycle.ts"));
const loopback = read(join(fixture, "src", "loopback-http.ts"));

describe("launcher", () => {
  test("uses the exact unprivileged PID namespace invocation and nothing privileged", () => {
    expect(launcher).toContain("unshare --user --map-current-user --pid --fork --mount-proc --kill-child=SIGKILL -- \"$@\"");
    expect(launcherCode).not.toMatch(/\bsudo\b|\bsysctl\b|\bchmod\b|\bsetfacl\b|iptables|\bnft\b/);
    expect(launcher).toContain("refusing to run as root");
  });
});

describe("package scripts", () => {
  test("source and compiled KVM runs both go through the launcher", () => {
    expect(pkg.scripts.kvm).toBe("bash scripts/pidns-launch.sh bun src/kvm-lifecycle.ts");
    expect(pkg.scripts["kvm:compiled"]).toContain("bash scripts/pidns-launch.sh out/kvm-lifecycle-compiled");
    expect(pkg.scripts["pidns:check"]).toBe("bash scripts/pidns-launch.sh bun src/pidns-check.ts");
  });
});

describe("workflow", () => {
  test("is manual and read-only with a single KVM job and no environments", () => {
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(workflowCode).not.toMatch(/pull_request|push:|schedule:|environment:|secrets\./);
    expect(workflow).toContain("contents: read");
    expect(workflow.match(/^ {2}kvm:$/gm)?.length).toBe(1);
  });

  test("the only sudo is the scoped /dev/kvm ACL; namespaces never use sudo", () => {
    const sudos = workflowCode.split("\n").filter((l) => /\bsudo\b/.test(l));
    expect(sudos.map((l) => l.trim())).toEqual(['sudo setfacl -m "u:${runner_user}:rw" /dev/kvm']);
    expect(workflowCode).not.toMatch(/sysctl|apparmor_parser|aa-teardown|chmod 0?666|echo [^\n]*> \/proc\/sys/);
  });

  test("the Actions workflow stays KVM-only: no standalone unit-test or typecheck step", () => {
    expect(workflowCode).not.toMatch(/bun run test|bun test|bun run typecheck/);
  });

  test("both runs launch through the PID-namespace launcher", () => {
    expect(workflow).toContain("bun run pidns:check");
    expect(workflow).toContain("bun run kvm\n");
    expect(workflow).toContain('bash "${fixture}/scripts/pidns-launch.sh" ./kvm-lifecycle-compiled');
  });
});

describe("supervisor source", () => {
  test("no force remove, no signals beyond owned phase children, namespace gating before the SDK", () => {
    expect(lifecycle).not.toMatch(/remove\([^)]*,\s*true\)/);
    expect(lifecycle).not.toMatch(/process\.kill\(/);
    expect(lifecycle.match(/\.kill\(/g)?.length).toBe(2); // phase timeout + interrupt handler, both on the owned child
    const idx = (needle: string): number => lifecycle.indexOf(needle);
    expect(idx("openRun(home, process.env.MF1_RUN_ID")).toBeLessThan(idx("await childHandshake(c, name)"));
    expect(idx("await childHandshake(c, name)")).toBeLessThan(idx("ev = c.ev"));
    expect(idx("ev = c.ev")).toBeLessThan(idx('await import("@boxlite-ai/boxlite")'));
  });

  test("final verdict comes from finalOutcome (primary remove only), never from the recovery cleanup alone", () => {
    expect(lifecycle).toContain("finalOutcome({ interrupted, phasesOk: ok, primary, recovery })");
    expect(lifecycle).not.toContain("finalExitCode");
  });

  test("the remove/cleanup phase exit is not announced as PASS before independent verification", () => {
    expect(lifecycle).toContain("independent verification pending");
    expect(lifecycle).toContain('console.error(v.verified ? "PASS remove (independently verified)"');
  });
});

describe("loopback fetch", () => {
  test("never follows redirects and is the only fetch in the harness", () => {
    expect(loopback).toContain('redirect: "error"');
    expect(lifecycle).not.toMatch(/\bfetch\(/);
  });
});
