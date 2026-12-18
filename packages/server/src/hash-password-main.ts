/**
 * `manyforge hash-password` (or `bun run hash-password`): reads the operator password from stdin
 * without echoing it and prints the argon2id PHC string for `MANYFORGE_OPERATOR_PASSWORD_HASH` (the alternative to `MANYFORGE_OPERATOR_PASSWORD`) on
 * stdout. On a terminal it asks twice; with piped input it reads one line. Nothing else is written
 * to stdout, and the password is never written anywhere.
 */
import { hashOperatorPassword, OPERATOR_PASSWORD_MIN_LENGTH } from "./operator-password";

/** Reads one line from a TTY in raw mode so nothing is echoed. Returns `undefined` on Ctrl-C or Ctrl-D with no input. */
function readHidden(prompt: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const finish = (result: string | undefined) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      resolve(result);
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\u0003") return finish(undefined); // Ctrl-C
        if (char === "\u0004") return finish(value.length === 0 ? undefined : value); // Ctrl-D
        if (char === "\r" || char === "\n") return finish(value);
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else if (char >= " ") value += char;
      }
    };
    stdin.on("data", onData);
  });
}

async function readPiped(): Promise<string> {
  const text = await new Response(Bun.stdin.stream()).text();
  return text.replace(/\r?\n$/, "");
}

async function main(): Promise<number> {
  let password: string | undefined;
  if (process.stdin.isTTY) {
    password = await readHidden("Operator password: ");
    if (password === undefined) return 130;
    const again = await readHidden("Repeat the password: ");
    if (again === undefined) return 130;
    if (again !== password) {
      console.error("the passwords do not match");
      return 2;
    }
  } else {
    password = await readPiped();
  }
  if (password.length < OPERATOR_PASSWORD_MIN_LENGTH) {
    console.error(`the password must be at least ${OPERATOR_PASSWORD_MIN_LENGTH} characters`);
    return 2;
  }
  try {
    process.stdout.write(`${await hashOperatorPassword(password)}\n`);
  } catch (error) {
    console.error(error instanceof RangeError ? error.message : "could not hash the password");
    return 2;
  }
  return 0;
}

process.exit(await main());
