import { describe, expect, test } from "bun:test";
import { CaddyProvider } from "./caddy-provider";
import { isProviderActive } from "./provider";
import { FakeDomainProvider } from "./testing";
import { ProviderError } from "./provider";

describe("CaddyProvider", () => {
  test("a verified domain is active at once; nothing is created, polled or deleted elsewhere", async () => {
    const provider = new CaddyProvider();
    const created = await provider.create("www.cliente.com.br");
    expect(isProviderActive(created)).toBe(true);
    expect(await provider.get(created.id)).toMatchObject({ status: "active", sslStatus: "active" });
    expect(await provider.refresh(created.id)).toMatchObject({ status: "active", sslStatus: "active" });
    await provider.delete();
    expect(await provider.list()).toEqual([]);
  });
});

describe("FakeDomainProvider", () => {
  test("create adopts, statuses move only on request, failures can be injected", async () => {
    const fake = new FakeDomainProvider();
    const first = await fake.create("www.cliente.com.br");
    expect(await fake.create("www.cliente.com.br")).toEqual(first);
    expect(isProviderActive(first)).toBe(false);
    fake.set("www.cliente.com.br", "active");
    expect(isProviderActive((await fake.get(first.id))!)).toBe(true);
    fake.failNext(new ProviderError("network"), 1, /^delete/);
    await expect(fake.delete(first.id)).rejects.toBeInstanceOf(ProviderError);
    await fake.delete(first.id);
    expect(await fake.get(first.id)).toBeUndefined();
    expect(fake.callsTo("delete")).toHaveLength(2);
  });
});
