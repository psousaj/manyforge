import { describe, expect, test } from "bun:test";
import { getUser } from "./server";

const STATE = "x-manyforge-auth-state";
const USER = "x-manyforge-auth-user";

const future = () => new Date(Date.now() + 3_600_000).toISOString();
const valid = () => ({ userId: "u1", email: "ada@example.com", name: "Ada", emailVerified: true, sessionId: "s1", expiresAt: future() });
const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8").toString("base64url");

const requestWith = (headers: Record<string, string>) => new Request("https://site.example/", { headers });
const authenticated = (user: unknown, state = "authenticated") => requestWith({ [STATE]: state, [USER]: encode(user) });

describe("getUser", () => {
  test("returns the user the gateway resolved, with exactly the documented fields", () => {
    const user = valid();
    expect(getUser(authenticated(user))).toEqual(user);
  });

  test("decodes non-ASCII names and drops fields it does not know", () => {
    const user = { ...valid(), name: "José Çelik 日本", extra: "x", token: "secret" };
    const result = getUser(authenticated(user));
    expect(result?.name).toBe("José Çelik 日本");
    expect(Object.keys(result ?? {}).sort()).toEqual(["email", "emailVerified", "expiresAt", "name", "sessionId", "userId"]);
  });

  test("accepts an empty name and an unverified email", () => {
    expect(getUser(authenticated({ ...valid(), name: "", emailVerified: false }))).toMatchObject({ name: "", emailVerified: false });
  });

  test("is null without the headers", () => {
    expect(getUser(requestWith({}))).toBeNull();
    expect(getUser(requestWith({ [STATE]: "authenticated" }))).toBeNull();
    expect(getUser(requestWith({ [USER]: encode(valid()) }))).toBeNull();
  });

  test("is null for every state that is not exactly authenticated, even with a user header", () => {
    for (const state of ["anonymous", "unavailable", "disabled", "", "Authenticated", "authenticated, authenticated", "true"]) {
      expect(getUser(authenticated(valid(), state))).toBeNull();
    }
  });

  test("is null for invalid encodings", () => {
    const good = encode(valid());
    const bad = [
      "",
      "!!!!",
      `${good}=`, // padding is not base64url
      good.replaceAll("-", "+").replaceAll("_", "/") + "+", // standard alphabet characters
      `${good}${good}`, // two values glued together
      `${good}, ${good}`, // a duplicated header is joined with a comma
      "a", // impossible length
      `${good.slice(0, -1)}`, // truncated JSON
      "A".repeat(20_000), // oversize
      encode("ÿþ").slice(0, 4), // not valid UTF-8 / JSON
    ];
    for (const value of bad) expect(getUser(requestWith({ [STATE]: "authenticated", [USER]: value }))).toBeNull();
  });

  test("is null for invalid UTF-8 bytes", () => {
    const bytes = Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url");
    expect(getUser(requestWith({ [STATE]: "authenticated", [USER]: bytes }))).toBeNull();
  });

  test("is null when the payload is not a JSON object", () => {
    for (const payload of ["not json", "null", "[]", "1", '"text"', "true", `[${JSON.stringify(valid())}]`]) {
      expect(getUser(authenticated(payload))).toBeNull();
    }
  });

  test("is null when a field is missing, empty or of the wrong type", () => {
    const base = valid();
    for (const key of Object.keys(base) as (keyof typeof base)[]) {
      const { [key]: _removed, ...without } = base;
      expect(getUser(authenticated(without))).toBeNull();
      for (const wrong of [null, 1, true, {}, []]) {
        if (key === "emailVerified" && wrong === true) continue; // a valid value
        expect(getUser(authenticated({ ...base, [key]: wrong }))).toBeNull();
      }
    }
    for (const key of ["userId", "email", "sessionId"] as const) expect(getUser(authenticated({ ...base, [key]: "" }))).toBeNull();
    for (const wrong of ["true", "yes", 1, 0, null]) expect(getUser(authenticated({ ...base, emailVerified: wrong }))).toBeNull();
  });

  test("is null for a session that has expired or whose expiry is not a valid ISO instant", () => {
    expect(getUser(authenticated({ ...valid(), expiresAt: new Date(Date.now() - 1).toISOString() }))).toBeNull();
    expect(getUser(authenticated({ ...valid(), expiresAt: new Date(Date.now()).toISOString() }))).toBeNull();
    for (const bad of ["", "tomorrow", "2999-13-45T00:00:00.000Z", "2999-01-01", "2999-01-01T00:00:00+02:00", "2999-01-01 00:00:00", String(Date.now() + 1e9), "NaN"]) {
      expect(getUser(authenticated({ ...valid(), expiresAt: bad }))).toBeNull();
    }
  });

  test("a forged-looking __proto__ key does not pollute or leak", () => {
    const payload = `{"__proto__":{"userId":"evil"},"userId":"u1","email":"a@b.c","name":"n","emailVerified":true,"sessionId":"s","expiresAt":"${future()}"}`;
    const result = getUser(authenticated(payload));
    expect(result?.userId).toBe("u1");
    expect(({} as Record<string, unknown>).userId).toBeUndefined();
  });

  test("never throws, whatever the headers hold", () => {
    for (const value of ["%", "a".repeat(5), "é", encode("{")]) {
      expect(() => getUser(requestWith({ [STATE]: "authenticated", [USER]: value }))).not.toThrow();
    }
  });
});
