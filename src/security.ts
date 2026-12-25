import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_TOKEN_PATH } from "./config.ts";

const ALLOWED_LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseHostHeader(hostHeader: string | undefined): { hostname: string; port: string } | null {
  if (!hostHeader) return null;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx === -1) return null;
    const hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    const port = rest.startsWith(":") ? rest.slice(1) : "";
    if (rest && !rest.startsWith(":")) return null;
    if (port && !/^\d+$/.test(port)) return null;
    return { hostname, port };
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    return { hostname: trimmed, port: "" };
  }
  if (trimmed.indexOf(":", colonIdx + 1) !== -1) {
    // Bare IPv6 like ::1 without brackets
    return { hostname: trimmed, port: "" };
  }
  const hostname = trimmed.slice(0, colonIdx);
  const port = trimmed.slice(colonIdx + 1);
  if (!hostname || (port && !/^\d+$/.test(port))) return null;
  return { hostname, port };
}

export function getOrCreateAuthToken(tokenPath = DEFAULT_TOKEN_PATH): string {
  const envToken = process.env.FUSION_TOKEN?.trim();
  if (envToken) return envToken;

  if (existsSync(tokenPath)) {
    try {
      const existing = readFileSync(tokenPath, "utf8").trim();
      if (existing.length >= 16) {
        try {
          chmodSync(tokenPath, 0o600);
        } catch {
          // Ignore permission change errors on unsupported filesystems
        }
        return existing;
      }
    } catch {
      // Fall through to regenerate
    }
  }

  mkdirSync(dirname(tokenPath), { recursive: true });
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tokenPath, 0o600);
  } catch {
    // Ignore permission change errors
  }
  return token;
}

export function readAuthToken(tokenPath = DEFAULT_TOKEN_PATH): string {
  const envToken = process.env.FUSION_TOKEN?.trim();
  if (envToken) return envToken;

  try {
    return readFileSync(tokenPath, "utf8").trim();
  } catch {
    return "";
  }
}

export function isAllowedLocalHost(hostHeader: string | undefined): boolean {
  const parsed = parseHostHeader(hostHeader);
  return Boolean(parsed && ALLOWED_LOCAL_HOSTNAMES.has(parsed.hostname));
}

export function isAllowedLocalOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined
): boolean {
  if (!originHeader) return true;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }

  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return false;
  }

  const originHost = originUrl.hostname.toLowerCase();
  if (!ALLOWED_LOCAL_HOSTNAMES.has(originHost)) {
    return false;
  }

  const parsedHost = parseHostHeader(hostHeader);
  if (parsedHost?.port) {
    const effectiveOriginPort =
      originUrl.port || (originUrl.protocol === "https:" ? "443" : "80");
    if (effectiveOriginPort !== parsedHost.port) {
      return false;
    }
  }

  return true;
}

export function verifyAuthToken(
  reqToken: string | undefined,
  expectedToken: string
): boolean {
  const actual = (reqToken || "").trim();
  const expected = (expectedToken || "").trim();
  if (!actual || !expected) return false;

  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}
