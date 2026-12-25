import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DAEMON_LABEL = "com.fusion.hub";

export function getDaemonPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${DAEMON_LABEL}.plist`);
}

export function getDefaultLogPath(): string {
  return join(homedir(), ".fusion", "hub.log");
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildLaunchdPlist(opts: {
  nodePath: string;
  cliPath: string;
  host: string;
  port: number;
  dbPath: string;
  logPath: string;
  workingDir?: string;
}): string {
  const args = [
    opts.nodePath,
    opts.cliPath,
    "serve",
    "--host",
    opts.host,
    "--port",
    String(opts.port),
    "--db",
    opts.dbPath,
  ];
  const workDir = opts.workingDir || dirname(dirname(opts.cliPath));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(DAEMON_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(opts.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(opts.logPath)}</string>
</dict>
</plist>
`;
}

function assertMacOs(): void {
  if (process.platform !== "darwin") {
    throw new Error("launchd daemon management is only supported on macOS");
  }
}

export function installDaemon(opts: {
  nodePath: string;
  cliPath: string;
  host: string;
  port: number;
  dbPath: string;
  logPath?: string;
}): { plistPath: string; logPath: string } {
  assertMacOs();
  const plistPath = getDaemonPlistPath();
  const logPath = opts.logPath || getDefaultLogPath();

  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });

  const xml = buildLaunchdPlist({
    ...opts,
    logPath,
  });
  writeFileSync(plistPath, xml, "utf8");

  try {
    execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
  } catch {
    // Not previously loaded
  }
  execFileSync("launchctl", ["load", "-w", plistPath], { stdio: "inherit" });

  return { plistPath, logPath };
}

export function uninstallDaemon(): { removed: boolean; plistPath: string } {
  assertMacOs();
  const plistPath = getDaemonPlistPath();
  if (!existsSync(plistPath)) {
    return { removed: false, plistPath };
  }
  try {
    execFileSync("launchctl", ["unload", "-w", plistPath], { stdio: "ignore" });
  } catch {
    // Ignore if already unloaded
  }
  unlinkSync(plistPath);
  return { removed: true, plistPath };
}

export function getDaemonStatus(): {
  installed: boolean;
  running: boolean;
  plistPath: string;
  detail: string;
} {
  assertMacOs();
  const plistPath = getDaemonPlistPath();
  const installed = existsSync(plistPath);
  try {
    const out = execFileSync("launchctl", ["list", DAEMON_LABEL], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pidMatch = out.match(/"PID"\s*=\s*(\d+)/);
    return {
      installed,
      running: Boolean(pidMatch),
      plistPath,
      detail: pidMatch ? `PID ${pidMatch[1]}` : "loaded (not currently running)",
    };
  } catch {
    return {
      installed,
      running: false,
      plistPath,
      detail: installed ? "plist exists, not loaded" : "not installed",
    };
  }
}
