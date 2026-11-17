// 数据目录解析：业务数据一律放在代码目录之外，升级替换代码永不触碰数据

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveDataDir(explicit?: string): string {
  if (explicit !== undefined && explicit.trim() !== "") return resolve(explicit.trim());
  const envDir = process.env.WISHING_WELL_DATA_DIR;
  if (envDir !== undefined && envDir.trim() !== "") return resolve(envDir.trim());
  const legacy = process.env.AIM_STATE_DIR;
  if (legacy !== undefined && legacy.trim() !== "") return resolve(legacy.trim());
  return join(homedir(), ".wishing-well");
}

export function ensureDataDir(dir: string): string {
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function dbPath(dir: string): string {
  return join(dir, "wishing-well.sqlite");
}

export function backupsDir(dir: string): string {
  return join(dir, "backups");
}

export function configPath(dir: string): string {
  return join(dir, "config.json");
}
