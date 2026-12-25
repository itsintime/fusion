import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = Number(process.env.FUSION_PORT || 4290);
export const DEFAULT_HOST = process.env.FUSION_HOST || "127.0.0.1";
export const DEFAULT_HUB_URL =
  process.env.FUSION_URL || `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
export const DEFAULT_DB_PATH =
  process.env.FUSION_DB_PATH || join(homedir(), ".fusion", "fusion.db");
export const DEFAULT_TOKEN_PATH =
  process.env.FUSION_TOKEN_PATH || join(homedir(), ".fusion", "token");
