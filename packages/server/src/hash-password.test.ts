import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { isAcceptableOperatorPasswordHash } from "./operator-password";

const MAIN = fileURLToPath(new URL("./hash-password-main.ts", import.meta.url));

async function run(stdin: string) {
  const proc = Bun.spawn([process.execPath, "run", MAIN], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "" } });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

describe("hash-password", () => {
  test("reads one line from piped stdin and prints only the PHC string on stdout", async () => {
    const password = "a very long operator password";
    const { stdout, stderr, code } = await run(`${password}\n`);
    expect(code).toBe(0);
    expect(stdout).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=1\$[^\s]+\n$/);
    const hash = stdout.trim();
    expect(isAcceptableOperatorPasswordHash(hash)).toBe(true);
    expect(await Bun.password.verify(password, hash)).toBe(true);
    expect(await Bun.password.verify("a different password!", hash)).toBe(false);
    expect(stdout + stderr).not.toContain(password);
  });

  test("a CRLF line ending is dropped but nothing else is trimmed", async () => {
    const { stdout, code } = await run("  padded password  \r\n");
    expect(code).toBe(0);
    expect(await Bun.password.verify("  padded password  ", stdout.trim())).toBe(true);
  });

  test("refuses a short password with exit code 2 and prints nothing on stdout", async () => {
    const { stdout, stderr, code } = await run("short\n");
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("at least 12 characters");
    expect(stderr).not.toContain("short\n");
  });

  test("an empty stdin is refused the same way", async () => {
    const { stdout, code } = await run("");
    expect(code).toBe(2);
    expect(stdout).toBe("");
  });
});
