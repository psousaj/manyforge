/**
 * The narrow slice of the BoxLite SDK (`@boxlite-ai/boxlite` 0.16.4) this adapter relies on.
 *
 * The adapter only talks to this port, so tests can substitute a double without loading the native addon,
 * while production code binds the real SDK through `loadBoxliteSdk`. The real SDK must keep satisfying
 * these shapes: that is checked by the type checker in `loadBoxliteSdk` and by the KVM suite.
 */

export type BoxliteOutboundPolicy =
  | { readonly mode: "disabled" }
  | { readonly mode: "enabled"; readonly allowNet: string[] };

export type BoxlitePortSpec = {
  readonly guestPort: number;
  readonly protocol: "tcp";
  /** Always loopback: published ports are never reachable from other hosts. */
  readonly hostIp: "127.0.0.1";
};

export type BoxliteBoxOptions = {
  readonly image: string;
  readonly cpus: number;
  readonly memoryMib: number;
  readonly diskSizeGb: number;
  /** Boxes are owned by ManyForge state, never removed implicitly by the SDK. */
  readonly autoRemove: false;
  /** Never detached (M0 F1): a VM must not outlive the controller that owns it. */
  readonly detach: false;
  readonly security: { readonly jailerEnabled: boolean };
  /**
   * The box's main process. BoxLite ends exec for the whole box once the image's own main process exits
   * (M0 follow-up: `oven/bun` runs a REPL that exits at once, after which every exec fails with the
   * misleading `execution_exists`), so the adapter always replaces it with an inert keep-alive.
   */
  readonly entrypoint: string[];
  readonly cmd: string[];
  readonly network: { readonly outbound: BoxliteOutboundPolicy };
  readonly ports?: BoxlitePortSpec[];
};

export type BoxliteBoxState = {
  /** `configured` (never started), `running` or `stopped`; other values are treated as stopped. */
  readonly status: string;
  readonly running: boolean;
  readonly pid?: number | undefined;
};

export type BoxlitePublishedPort = {
  readonly guestPort: number;
  readonly hostIp: string;
  readonly hostPort: number;
  readonly protocol: string;
};

export type BoxliteBoxInfo = {
  readonly id: string;
  readonly name?: string | undefined;
  readonly state: BoxliteBoxState;
  readonly network: { readonly publishedPorts: readonly BoxlitePublishedPort[] | null } | null;
};

export type BoxliteExecStream = { next(): Promise<string | null> };

export type BoxliteExecution = {
  stdout(): Promise<BoxliteExecStream>;
  stderr(): Promise<BoxliteExecStream>;
  wait(): Promise<{ readonly exitCode: number; readonly errorMessage?: string | undefined }>;
  kill(): Promise<void>;
};

export type BoxliteCopyOptions = {
  readonly recursive?: boolean;
  readonly overwrite?: boolean;
  readonly followSymlinks?: boolean;
};

export interface BoxliteBox {
  readonly id: string;
  info(): Promise<BoxliteBoxInfo>;
  start(): Promise<void>;
  stop(): Promise<void>;
  exec(
    command: string,
    args: string[] | null,
    env: Array<[string, string]> | null,
    tty: boolean | null,
    user: string | null,
    timeoutSecs: number | null,
    workingDir: string | null,
  ): Promise<BoxliteExecution>;
  copyIn(hostPath: string, containerDest: string, options?: BoxliteCopyOptions | null): Promise<void>;
  copyOut(containerSrc: string, hostDest: string, options?: BoxliteCopyOptions | null): Promise<void>;
}

export interface BoxliteRuntime {
  create(options: BoxliteBoxOptions, name: string): Promise<BoxliteBox>;
  get(idOrName: string): Promise<BoxliteBox | null>;
  getInfo(idOrName: string): Promise<BoxliteBoxInfo | null>;
  listInfo(): Promise<BoxliteBoxInfo[]>;
  remove(idOrName: string, force?: boolean | null): Promise<void>;
  shutdown(timeoutSecs?: number | null): Promise<void>;
  /** Releases the handle, including the SDK's own lock on the BoxLite home. */
  close(): void;
}

export interface BoxliteSdk {
  createRuntime(options: { readonly homeDir: string }): BoxliteRuntime;
  /** The SDK's machine code for a failure, or `undefined` for anything else. */
  errorCode(error: unknown): string | undefined;
}

/**
 * Binds the real native SDK. The specifier must stay a literal so `bun build --compile` bundles it, and the
 * compiled executable needs `--external playwright-core` and the platform addon embedded (docs/runtime-interface.md).
 */
export async function loadBoxliteSdk(): Promise<BoxliteSdk> {
  const sdk = await import("@boxlite-ai/boxlite");
  return {
    createRuntime: (options) => new sdk.JsBoxlite({ homeDir: options.homeDir }),
    errorCode: (error) => sdk.errorCode(error),
  };
}
