import { execFileSync } from "node:child_process";

export const KEYCHAIN_SERVICE = "fusion-hub";
export const KEYCHAIN_PREFIX = "keychain:";

export interface KeychainAdapter {
  isAvailable(): boolean;
  set(account: string, secret: string): void;
  get(account: string): string;
  delete(account: string): void;
}

export const macOsKeychain: KeychainAdapter = {
  isAvailable(): boolean {
    return process.platform === "darwin";
  },
  set(account: string, secret: string): void {
    execFileSync(
      "security",
      ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", account, "-w", secret],
      { stdio: "ignore" }
    );
  },
  get(account: string): string {
    try {
      return execFileSync(
        "security",
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
    } catch {
      return "";
    }
  },
  delete(account: string): void {
    try {
      execFileSync(
        "security",
        ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account],
        { stdio: "ignore" }
      );
    } catch {
      // Ignore missing entries
    }
  },
};

export function isKeychainRef(val: string): boolean {
  return val.trim().startsWith(KEYCHAIN_PREFIX);
}

export function toKeychainRef(account: string): string {
  return `${KEYCHAIN_PREFIX}${account.trim()}`;
}

export function parseKeychainAccount(val: string): string {
  return val.trim().slice(KEYCHAIN_PREFIX.length).trim();
}
