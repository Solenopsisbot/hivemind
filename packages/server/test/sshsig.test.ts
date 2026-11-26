/**
 * Verifies sshsig.ts against real `ssh-keygen -Y sign` output for every
 * supported key type. Needs OpenSSH >= 8.1 on PATH; skips otherwise.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { verifySshSig } from "../src/sshsig";

const hasSshKeygen = (() => {
  try {
    execFileSync("ssh-keygen", ["-Y", "sign", "-?"], { stdio: "ignore" });
    return true;
  } catch (e) {
    // `-?` exits non-zero but proves the binary exists; ENOENT means it doesn't.
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
})();

const dir = mkdtempSync(join(tmpdir(), "hivemind-sshsig-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeKey(name: string, args: string[]): { pub: string; path: string } {
  const path = join(dir, name);
  execFileSync("ssh-keygen", ["-q", "-N", "", "-C", "test", "-f", path, ...args]);
  return { pub: readFileSync(`${path}.pub`, "utf8").trim(), path };
}

function sign(keyPath: string, message: string, namespace: string): string {
  const msgPath = join(dir, `msg-${Math.random().toString(36).slice(2)}`);
  writeFileSync(msgPath, message);
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", keyPath, "-n", namespace, msgPath], { stdio: "ignore" });
  return readFileSync(`${msgPath}.sig`, "utf8");
}

const enc = (s: string) => new TextEncoder().encode(s);

describe.skipIf(!hasSshKeygen)("verifySshSig", () => {
  const keys = {
    ed25519: makeKey("ed", ["-t", "ed25519"]),
    rsa: makeKey("rsa", ["-t", "rsa", "-b", "2048"]),
    ecdsa256: makeKey("ec256", ["-t", "ecdsa", "-b", "256"]),
    ecdsa384: makeKey("ec384", ["-t", "ecdsa", "-b", "384"]),
    ecdsa521: makeKey("ec521", ["-t", "ecdsa", "-b", "521"]),
  };

  for (const [name, key] of Object.entries(keys)) {
    it(`accepts a valid ${name} signature`, async () => {
      const sig = sign(key.path, "hello hivemind", "hivemind");
      const res = await verifySshSig(sig, enc("hello hivemind"), "hivemind", ["ssh-ed25519 AAAAjunk", key.pub]);
      expect(res).toEqual({ ok: true, keyType: key.pub.split(" ")[0] });
    });
  }

  it("rejects a tampered message", async () => {
    const sig = sign(keys.ed25519.path, "hello", "hivemind");
    const res = await verifySshSig(sig, enc("hellO"), "hivemind", [keys.ed25519.pub]);
    expect(res.ok).toBe(false);
  });

  it("rejects the wrong namespace", async () => {
    const sig = sign(keys.ed25519.path, "hello", "git");
    const res = await verifySshSig(sig, enc("hello"), "hivemind", [keys.ed25519.pub]);
    expect(res).toMatchObject({ ok: false, reason: expect.stringContaining("namespace") });
  });

  it("rejects a key that isn't in the allowed list", async () => {
    const sig = sign(keys.ed25519.path, "hello", "hivemind");
    const res = await verifySshSig(sig, enc("hello"), "hivemind", [keys.rsa.pub, keys.ecdsa256.pub]);
    expect(res).toMatchObject({ ok: false, reason: expect.stringContaining("published SSH keys") });
  });

  it("rejects garbage", async () => {
    const res = await verifySshSig("nope", enc("hello"), "hivemind", [keys.ed25519.pub]);
    expect(res.ok).toBe(false);
  });
});
