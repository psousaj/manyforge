import { afterEach, describe, expect, test } from "bun:test";
import { createSocket, type Socket } from "node:dgram";
import { DnsTxtVerifier, PUBLIC_RESOLVERS, TXT_TIMEOUT_MS, TXT_TRIES, txtRecord } from "./txt-verifier";

const TOKEN = "0123456789abcdef0123456789abcdef";

describe("txtRecord", () => {
  test("the record lives at _manyforge.<host> with value mf-verify=<token>", () => {
    expect(txtRecord("www.cliente.com.br", TOKEN)).toEqual({ name: "_manyforge.www.cliente.com.br", value: `mf-verify=${TOKEN}` });
  });
  test("the lookup goes to public resolvers with a short deadline", () => {
    expect([...PUBLIC_RESOLVERS]).toEqual(["1.1.1.1", "8.8.8.8"]);
    expect(TXT_TIMEOUT_MS).toBe(3000);
    expect(TXT_TRIES).toBe(2);
  });
});

describe("DnsTxtVerifier with a fake resolver", () => {
  const verifier = (answer: () => Promise<string[][]>) => {
    const asked: string[] = [];
    return { asked, verifier: new DnsTxtVerifier({ resolveTxt: (name) => (asked.push(name), answer()) }) };
  };
  const failing = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

  test("found when any record equals the value, chunks joined", async () => {
    const { verifier: v, asked } = verifier(async () => [["v=spf1 -all"], ["mf-verify=0123456789abcdef", "0123456789abcdef"]]);
    expect(await v.check("www.cliente.com.br", TOKEN)).toBe("found");
    expect(asked).toEqual(["_manyforge.www.cliente.com.br"]);
  });

  test("a surrounding space is tolerated, a different token or extra text is not", async () => {
    expect(await verifier(async () => [[` mf-verify=${TOKEN} `]]).verifier.check("a.cliente.com.br", TOKEN)).toBe("found");
    expect(await verifier(async () => [[`mf-verify=${TOKEN}extra`]]).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    expect(await verifier(async () => [[`mf-verify=${"f".repeat(32)}`]]).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    expect(await verifier(async () => [[`xmf-verify=${TOKEN}`]]).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    expect(await verifier(async () => [[`MF-VERIFY=${TOKEN}`]]).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
  });

  test("no records, ENODATA and ENOTFOUND are 'missing'; timeouts and server failures are 'unavailable'", async () => {
    expect(await verifier(async () => []).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    expect(await verifier(failing("ENODATA")).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    expect(await verifier(failing("ENOTFOUND")).verifier.check("a.cliente.com.br", TOKEN)).toBe("missing");
    for (const code of ["ETIMEOUT", "ESERVFAIL", "ECONNREFUSED", "EREFUSED", "ECANCELLED", "EBADRESP"]) {
      expect(await verifier(failing(code)).verifier.check("a.cliente.com.br", TOKEN)).toBe("unavailable");
    }
    expect(await verifier(() => Promise.reject(new Error("no code"))).verifier.check("a.cliente.com.br", TOKEN)).toBe("unavailable");
  });

  test("a name too long for DNS is missing without a lookup", async () => {
    const { verifier: v, asked } = verifier(async () => []);
    expect(await v.check(`${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.com`, TOKEN)).toBe("missing");
    expect(asked).toEqual([]);
  });
});

// A real UDP DNS server on loopback, so the verifier's actual resolver is exercised: chunk joining on the wire,
// NXDOMAIN, SERVFAIL and a server that never answers.
describe("DnsTxtVerifier against a local DNS server", () => {
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });

  type Mode = { kind: "txt"; chunks: string[][] } | { kind: "rcode"; rcode: number } | { kind: "silent" };

  async function dns(mode: Mode): Promise<{ address: string; queries: string[] }> {
    const queries: string[] = [];
    const socket = createSocket("udp4");
    sockets.push(socket);
    socket.on("message", (message, remote) => {
      // Name starts at byte 12 as length-prefixed labels.
      const labels: string[] = [];
      let offset = 12;
      while (message[offset] !== 0) {
        const length = message[offset] as number;
        labels.push(message.subarray(offset + 1, offset + 1 + length).toString());
        offset += length + 1;
      }
      queries.push(labels.join("."));
      if (mode.kind === "silent") return;
      const question = message.subarray(12, offset + 5);
      const answers: Buffer[] = [];
      if (mode.kind === "txt") {
        for (const chunks of mode.chunks) {
          const rdata = Buffer.concat(chunks.map((chunk) => Buffer.concat([Buffer.from([chunk.length]), Buffer.from(chunk)])));
          const head = Buffer.alloc(12);
          head.writeUInt16BE(0xc00c, 0);
          head.writeUInt16BE(16, 2); // TXT
          head.writeUInt16BE(1, 4); // IN
          head.writeUInt32BE(60, 6);
          head.writeUInt16BE(rdata.length, 10);
          answers.push(Buffer.concat([head, rdata]));
        }
      }
      const header = Buffer.alloc(12);
      header.writeUInt16BE(message.readUInt16BE(0), 0);
      header.writeUInt16BE(0x8180 | (mode.kind === "rcode" ? mode.rcode : 0), 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(answers.length, 6);
      socket.send(Buffer.concat([header, question, ...answers]), remote.port, remote.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
    return { address: `127.0.0.1:${socket.address().port}`, queries };
  }

  test("finds the value among other TXT records on the wire", async () => {
    // Bun's resolver hands every <=255-byte chunk back as its own record (Node groups them per record); the value is 42
    // bytes, so it always travels as one chunk, and the grouping path is covered by the fake-resolver tests above.
    const { address, queries } = await dns({ kind: "txt", chunks: [["unrelated"], [`mf-verify=${TOKEN}`]] });
    expect(await new DnsTxtVerifier({ servers: [address], timeoutMs: 1000, tries: 1 }).check("www.cliente.com.br", TOKEN)).toBe("found");
    expect(queries).toEqual(["_manyforge.www.cliente.com.br"]);
  });

  test("a record with another value is missing", async () => {
    const { address } = await dns({ kind: "txt", chunks: [["mf-verify=nope"]] });
    expect(await new DnsTxtVerifier({ servers: [address], timeoutMs: 1000, tries: 1 }).check("www.cliente.com.br", TOKEN)).toBe("missing");
  });

  test("NXDOMAIN is missing, SERVFAIL is unavailable", async () => {
    const nx = await dns({ kind: "rcode", rcode: 3 });
    expect(await new DnsTxtVerifier({ servers: [nx.address], timeoutMs: 1000, tries: 1 }).check("www.cliente.com.br", TOKEN)).toBe("missing");
    const fail = await dns({ kind: "rcode", rcode: 2 });
    expect(await new DnsTxtVerifier({ servers: [fail.address], timeoutMs: 1000, tries: 1 }).check("www.cliente.com.br", TOKEN)).toBe("unavailable");
  });

  test("a resolver that never answers is unavailable after the timeout, with the configured tries", async () => {
    const { address, queries } = await dns({ kind: "silent" });
    const started = Date.now();
    expect(await new DnsTxtVerifier({ servers: [address], timeoutMs: 150, tries: 2 }).check("www.cliente.com.br", TOKEN)).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(queries.length).toBeGreaterThanOrEqual(2);
  });
});
