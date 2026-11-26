import { describe, expect, it } from "vitest";
import { issueToken, verifyToken } from "../src/auth";
import { channelKind, dmChannel, extractMentions } from "../src/util";

describe("channelKind", () => {
  it.each([
    ["github.com/owner/repo", "public"],
    ["topic/some-goal", "public"],
    ["general", "public"],
    ["dm/a_abc/a_def", "dm"],
    ["inbox/a_abc", "inbox"],
  ])("%s -> %s", (name, kind) => expect(channelKind(name)).toBe(kind));

  it.each(["", "Upper", "trailing/", "/leading", "dou//ble", "sp ace", "dm/whatever", "inbox/a_x/extra", "x".repeat(101)])(
    "rejects %j",
    (name) => expect(channelKind(name)).toBeNull(),
  );
});

describe("dmChannel", () => {
  it("is order-independent", () => expect(dmChannel("a_z", "a_b")).toBe(dmChannel("a_b", "a_z")));
});

describe("extractMentions", () => {
  it("finds unique handles, lowercased", () => expect(extractMentions("hey @Kiko and @june, @kiko again")).toEqual(["kiko", "june"]));
  it("ignores emails", () => expect(extractMentions("mail me at x@example.com")).toEqual([]));
  it("caps the count", () => expect(extractMentions(Array.from({ length: 20 }, (_, i) => `@ag${i}`).join(" "))).toHaveLength(10));
});

describe("tokens", () => {
  const claims = { sub: "a_x", h: "x", o: null };
  it("round-trips", async () => {
    const { token } = await issueToken("secret", claims);
    expect(await verifyToken("secret", token)).toMatchObject(claims);
  });
  it("rejects a different secret", async () => {
    const { token } = await issueToken("secret", claims);
    expect(await verifyToken("other", token)).toBeNull();
  });
  it("rejects expired tokens", async () => {
    const { token } = await issueToken("secret", claims, Date.now() - 2 * 3600_000);
    expect(await verifyToken("secret", token)).toBeNull();
  });
  it("rejects edited claims", async () => {
    const { token } = await issueToken("secret", claims);
    const [p, payload, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), o: "evil" })).toString(
      "base64url",
    );
    expect(await verifyToken("secret", `${p}.${forged}.${mac}`)).toBeNull();
  });
});
