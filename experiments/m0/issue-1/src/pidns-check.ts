// Read-only verification that this process is the PID-1 supervisor of a fresh, unprivileged PID namespace
// with a namespace-local /proc. Run via `bun run pidns:check` (scripts/pidns-launch.sh). No SDK, no KVM,
// no signals. Exit 0 verified, 2 not verified (reasons on stderr, facts on stdout).
import { readNsFacts, supervisorNamespaceProblems } from "./pidns.ts";

const facts = readNsFacts();
const problems = supervisorNamespaceProblems(facts);
console.log(JSON.stringify({ ok: problems.length === 0, problems, facts }, null, 2));
for (const p of problems) console.error(`PIDNS CHECK FAIL: ${p}`);
process.exit(problems.length === 0 ? 0 : 2);
