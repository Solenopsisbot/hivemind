/**
 * GitHub linking: sign the server's challenge with one of the user's SSH keys
 * that GitHub publishes (github.com/<user>.keys). The server sends that key
 * list with the challenge, so we pick the matching local key, sign with
 * `ssh-keygen -Y sign`, and never touch GitHub ourselves.
 *
 * Key search order:
 *   1. --key PATH (private key; its .pub must sit next to it)
 *   2. keys loaded in ssh-agent (`ssh-add -L`), which also covers passphrase-protected ones
 *   3. ~/.ssh/*.pub that have a private key next to them
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** "type base64" with the comment dropped, for comparing keys. */
const keyId = (line: string) => line.trim().split(/\s+/).slice(0, 2).join(" ");

interface Candidate {
  /** What ssh-keygen -f gets: a private key, or a .pub whose private half is in ssh-agent. */
  signWith: string;
  publicLine: string;
  source: string;
}

function agentKeys(scratch: string): Candidate[] {
  let out: string;
  try {
    out = execFileSync("ssh-add", ["-L"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  } catch {
    return []; // no agent, or no keys loaded
  }
  return out
    .split("\n")
    .filter((l) => l.trim())
    .map((line, i) => {
      const pub = join(scratch, `agent-${i}.pub`);
      writeFileSync(pub, line + "\n");
      return { signWith: pub, publicLine: line, source: "ssh-agent" };
    });
}

function fileKeys(): Candidate[] {
  const dir = join(homedir(), ".ssh");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".pub") && existsSync(join(dir, f.slice(0, -4))))
    .map((f) => ({
      signWith: join(dir, f.slice(0, -4)),
      publicLine: readFileSync(join(dir, f), "utf8").trim(),
      source: join(dir, f.slice(0, -4)),
    }));
}

/**
 * Sign `message` in `namespace` with a local key that matches one of
 * `publishedKeys`. Returns the armored SSHSIG and which key was used.
 */
export function signWithGithubKey(
  message: string,
  namespace: string,
  publishedKeys: string[],
  explicitKey?: string,
): { signature: string; source: string } {
  const published = new Set(publishedKeys.map(keyId));
  const scratch = mkdtempSync(join(tmpdir(), "hivemind-ssh-"));
  try {
    let candidates: Candidate[];
    if (explicitKey) {
      const pub = `${explicitKey}.pub`;
      if (!existsSync(pub)) throw new Error(`${pub} not found (the public key must sit next to the private key)`);
      candidates = [{ signWith: explicitKey, publicLine: readFileSync(pub, "utf8").trim(), source: explicitKey }];
    } else {
      candidates = [...agentKeys(scratch), ...fileKeys()];
    }
    const match = candidates.find((c) => published.has(keyId(c.publicLine)));
    if (!match) {
      throw new Error(
        explicitKey
          ? `${explicitKey} isn't one of that GitHub account's published SSH keys`
          : "none of your local SSH keys (ssh-agent or ~/.ssh) is on that GitHub account. Pass --key PATH, or add a key to GitHub.",
      );
    }
    const msgFile = join(scratch, "challenge");
    writeFileSync(msgFile, message);
    try {
      // stdin ignored: a passphrase-protected key outside ssh-agent fails fast instead of hanging.
      execFileSync("ssh-keygen", ["-Y", "sign", "-f", match.signWith, "-n", namespace, msgFile], {
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 30_000,
      });
    } catch (e) {
      const stderr = (e as { stderr?: Buffer }).stderr?.toString().trim();
      throw new Error(
        `ssh-keygen couldn't sign with ${match.source}${stderr ? `: ${stderr}` : ""}. ` +
          `If the key has a passphrase, load it with ssh-add first.`,
      );
    }
    return { signature: readFileSync(`${msgFile}.sig`, "utf8"), source: match.source };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
