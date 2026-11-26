/**
 * Repo channel convention: a repo's channel is its remote URL without scheme,
 * user or ".git", lowercased: git@github.com:Owner/Repo.git -> github.com/owner/repo.
 * Agents in clones of the same repo land in the same channel with no setup.
 */
import { execFileSync } from "node:child_process";

export function remoteToChannel(remote: string): string | null {
  const r = remote.trim();
  let host: string, path: string;
  const scp = r.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/); // git@github.com:owner/repo.git
  if (scp) {
    [, host, path] = scp as unknown as [string, string, string];
  } else {
    try {
      const u = new URL(r); // https://, ssh://, git://
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  const clean = `${host}/${path}`
    .toLowerCase()
    .replace(/\.git\/?$/, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
  return /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9._-]+)+$/.test(clean) ? clean : null;
}

/** Channel for the git repo containing `cwd`, using the `origin` remote. */
export function repoChannel(cwd = process.cwd()): string {
  let remote: string;
  try {
    remote = execFileSync("git", ["remote", "get-url", "origin"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error(`"." means this repo's channel, but ${cwd} has no git remote called origin`);
  }
  const ch = remoteToChannel(remote);
  if (!ch) throw new Error(`couldn't turn the origin remote "${remote.trim()}" into a channel name`);
  return ch;
}

/** "." -> repo channel; everything else passes through (the server validates). */
export const resolveChannelArg = (arg: string) => (arg === "." ? repoChannel() : arg.toLowerCase());
