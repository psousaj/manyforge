/**
 * Builds the compiled-binary artifact directories of the hosting KVM suite (test code, not part of ManyForge):
 *
 *   out/binary-bun, out/binary-bun-v2     `bun build --compile --target=bun-linux-x64`
 *   out/binary-go, out/binary-go-v2       Go, static (CGO_ENABLED=0), in a pinned golang image
 *   out/binary-rust, out/binary-rust-v2   Rust, std only, linked against glibc, in a pinned rust image
 *   out/binary-broken                     Rust linked against a shared library the artifact does not contain
 *   out/binary-musl                       the Bun server built for musl: its ELF interpreter is not in the glibc guest
 *
 * The v2 of each differs only in `marker.txt`. Every directory is a complete artifact: the program `server`, the
 * marker and `.manyforge/runtime.json`. Needs Docker. Run after `build.ts` (which empties `out/`):
 * `bun packages/hosting/fixtures/build-binaries.ts`.
 */
import { chmodSync, copyFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, "binary");
const out = join(here, "out");
const work = join(out, "binary-work");
const GO_IMAGE = "golang:1.25-trixie@sha256:2c4c60ef415fbfa5e90300722293bef36c5e63fae17570ce18f580af933dbd73";
// trixie's glibc (2.41) is the guest's: a program built against a newer one does not start there.
const RUST_IMAGE = "rust:1.91-slim-trixie@sha256:f75071363e7f4771769d4cf81b1b7b290e607f4d4459e8731f6abdcee9982dc8";

const run = (cmd: string[]) => {
  const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")} failed:\n${result.stdout.toString()}\n${result.stderr.toString()}`);
};
const inImage = (image: string, script: string) =>
  run([
    "docker", "run", "--rm", "--network", "none", "--user", `${process.getuid!()}:${process.getgid!()}`,
    "-e", "HOME=/tmp", "-e", "GOCACHE=/tmp/go-cache", "-v", `${source}:/src:ro`, "-v", `${work}:/out`, "-w", "/out",
    image, "sh", "-ec", script,
  ]);

rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
for (const [target, name] of [["bun-linux-x64", "bun"], ["bun-linux-x64-musl", "musl"]] as const) {
  run(["bun", "build", "--compile", `--target=${target}`, join(source, "bun", "server.ts"), "--outfile", join(work, name)]);
}
inImage(GO_IMAGE, 'CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/go /src/go/main.go');
inImage(
  RUST_IMAGE,
  [
    "rustc --edition 2021 -C opt-level=3 -C strip=symbols -o /out/rust /src/rust/main.rs",
    "printf '#[no_mangle]\\npub extern \"C\" fn fixture_answer() -> i32 { 42 }\\n' > /tmp/fixture.rs",
    "rustc --edition 2021 --crate-type cdylib --crate-name fixture -o /tmp/libfixture.so /tmp/fixture.rs",
    "rustc --edition 2021 -C strip=symbols -L /tmp -o /out/broken /src/rust/broken.rs",
  ].join("\n"),
);

function artifact(name: string, program: string, marker: string, timeoutSeconds = 30) {
  const dir = join(out, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, ".manyforge"), { recursive: true });
  copyFileSync(join(work, program), join(dir, "server"));
  chmodSync(join(dir, "server"), 0o755);
  writeFileSync(join(dir, "marker.txt"), `${marker}\n`);
  writeFileSync(
    join(dir, ".manyforge", "runtime.json"),
    JSON.stringify({
      schema: 1,
      kind: "binary",
      runtime: "linux-x64-v1",
      entry: "server",
      health: { path: "/health", timeoutSeconds },
      env: { required: [], optional: ["FIXTURE_GREETING", "FIXTURE_SECRET", "DATABASE_URL"] },
    }),
  );
  console.log(`${name}: server ${statSync(join(dir, "server")).size} bytes`);
}

for (const lang of ["bun", "go", "rust"]) {
  artifact(`binary-${lang}`, lang, "v1");
  artifact(`binary-${lang}-v2`, lang, "v2");
}
artifact("binary-broken", "broken", "broken", 8);
artifact("binary-musl", "musl", "musl", 8);
rmSync(work, { recursive: true, force: true });
