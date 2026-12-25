import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { WorkspaceGitInfo } from "./types.ts";

const CACHE_TTL_MS = 2500;
const cache = new Map<string, { expires: number; info: WorkspaceGitInfo | null }>();

function runGit(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    timeout: 1200,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export function inspectWorkspaceGit(workspacePath?: string): WorkspaceGitInfo | null {
  const cwd = workspacePath?.trim();
  if (!cwd || !existsSync(cwd)) return null;

  const now = Date.now();
  const cached = cache.get(cwd);
  if (cached && cached.expires > now) {
    return cached.info;
  }

  let info: WorkspaceGitInfo | null = null;
  try {
    const branch = runGit(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (branch) {
      const statusRaw = runGit(["status", "--porcelain"], cwd);
      const lines = statusRaw ? statusRaw.split(/\r?\n/).filter((l) => l.trim().length > 0) : [];
      const modified_files = lines.slice(0, 15).map((l) => l.slice(3).trim());
      let head_commit = "";
      try {
        head_commit = runGit(["rev-parse", "--short", "HEAD"], cwd);
      } catch {
        head_commit = "";
      }
      info = {
        branch,
        dirty_count: lines.length,
        modified_files,
        head_commit,
      };
    }
  } catch {
    info = null;
  }

  cache.set(cwd, { expires: now + CACHE_TTL_MS, info });
  return info;
}
