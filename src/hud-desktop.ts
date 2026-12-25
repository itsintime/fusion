import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HUD_DAEMON_LABEL = "com.fusion.hud";

export function getHudPlistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${HUD_DAEMON_LABEL}.plist`);
}

export function getHudBinaryPath(): string {
  return join(homedir(), ".fusion", "bin", "fusion-hud");
}

export function getHudLogPath(): string {
  return join(homedir(), ".fusion", "hud.log");
}

export function getHudSwiftSourcePath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "native", "FusionHud.swift");
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function assertMacOs(): void {
  if (process.platform !== "darwin") {
    throw new Error("Native desktop HUD is only supported on macOS");
  }
}

export function ensureDesktopHudBinary(opts?: {
  outPath?: string;
  force?: boolean;
}): { binaryPath: string; rebuilt: boolean } {
  assertMacOs();
  const sourcePath = getHudSwiftSourcePath();
  if (!existsSync(sourcePath)) {
    throw new Error(`Swift source not found: ${sourcePath}`);
  }
  const binaryPath = opts?.outPath ? resolve(opts.outPath) : getHudBinaryPath();
  const shouldRebuild =
    Boolean(opts?.force) ||
    !existsSync(binaryPath) ||
    statSync(sourcePath).mtimeMs > statSync(binaryPath).mtimeMs;

  if (!shouldRebuild) {
    return { binaryPath, rebuilt: false };
  }

  mkdirSync(dirname(binaryPath), { recursive: true });
  const tmpBinPath = `${binaryPath}.tmp.${process.pid}`;
  try {
    execFileSync(
      "/usr/bin/swiftc",
      [
        "-O",
        "-swift-version",
        "5",
        sourcePath,
        "-o",
        tmpBinPath,
        "-framework",
        "Cocoa",
        "-framework",
        "WebKit",
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    chmodSync(tmpBinPath, 0o755);
    renameSync(tmpBinPath, binaryPath);
  } catch (err) {
    if (existsSync(tmpBinPath)) {
      try {
        unlinkSync(tmpBinPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err;
  }
  return { binaryPath, rebuilt: true };
}

export function buildHudLaunchdPlist(opts: {
  binaryPath: string;
  hubUrl: string;
  logPath: string;
  side?: "left" | "right";
}): string {
  const args = [opts.binaryPath, "--url", opts.hubUrl];
  if (opts.side === "left" || opts.side === "right") {
    args.push("--side", opts.side);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(HUD_DAEMON_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n")}
  </array>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(opts.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(opts.logPath)}</string>
</dict>
</plist>
`;
}

export function installDesktopHud(opts: {
  hubUrl: string;
  side?: "left" | "right";
  forceRebuild?: boolean;
}): { plistPath: string; binaryPath: string; logPath: string; rebuilt: boolean } {
  assertMacOs();
  const { binaryPath, rebuilt } = ensureDesktopHudBinary({ force: opts.forceRebuild });
  const plistPath = getHudPlistPath();
  const logPath = getHudLogPath();

  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });

  const xml = buildHudLaunchdPlist({
    binaryPath,
    hubUrl: opts.hubUrl,
    logPath,
    side: opts.side,
  });
  writeFileSync(plistPath, xml, "utf8");

  try {
    execFileSync("launchctl", ["unload", plistPath], { stdio: "ignore" });
  } catch {
    // Not previously loaded
  }
  execFileSync("launchctl", ["load", "-w", plistPath], { stdio: "inherit" });

  return { plistPath, binaryPath, logPath, rebuilt };
}

export function uninstallDesktopHud(): { removed: boolean; plistPath: string } {
  assertMacOs();
  const plistPath = getHudPlistPath();
  let removed = false;
  if (existsSync(plistPath)) {
    try {
      execFileSync("launchctl", ["unload", "-w", plistPath], { stdio: "ignore" });
    } catch {
      // Ignore if already unloaded
    }
    unlinkSync(plistPath);
    removed = true;
  }
  const binaryPath = getHudBinaryPath();
  try {
    execFileSync("pkill", ["-f", binaryPath], { stdio: "ignore" });
  } catch {
    // No unmanaged process running
  }
  return { removed, plistPath };
}

export function getDesktopHudStatus(): {
  installed: boolean;
  running: boolean;
  binaryExists: boolean;
  binaryPath: string;
  plistPath: string;
  logPath: string;
  detail: string;
} {
  assertMacOs();
  const plistPath = getHudPlistPath();
  const binaryPath = getHudBinaryPath();
  const logPath = getHudLogPath();
  const installed = existsSync(plistPath);
  const binaryExists = existsSync(binaryPath);
  try {
    const out = execFileSync("launchctl", ["list", HUD_DAEMON_LABEL], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pidMatch = out.match(/"PID"\s*=\s*(\d+)/);
    return {
      installed,
      running: Boolean(pidMatch),
      binaryExists,
      binaryPath,
      plistPath,
      logPath,
      detail: pidMatch ? `PID ${pidMatch[1]}` : "loaded (not currently running)",
    };
  } catch {
    return {
      installed,
      running: false,
      binaryExists,
      binaryPath,
      plistPath,
      logPath,
      detail: installed ? "plist exists, not loaded" : "not installed",
    };
  }
}
