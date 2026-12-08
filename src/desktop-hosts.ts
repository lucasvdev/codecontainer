import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { printInfo, printWarning } from "./utils";

interface DesktopHost {
  label?: unknown;
  url?: unknown;
  apiUrl?: unknown;
  [key: string]: unknown;
}

interface DesktopSettings {
  path: string;
  settings: Record<string, unknown>;
  hosts: DesktopHost[];
}

/** Fichier de réglages du client OpenChamber Desktop (hôtes distants). */
export function desktopSettingsPath(): string | null {
  const override = process.env.OPENCHAMBER_DESKTOP_SETTINGS;
  if (override) return override;

  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "OpenChamber", "settings.json");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    return appData ? path.join(appData, "OpenChamber", "settings.json") : null;
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "openchamber", "settings.json");
}

function isLocalAddress(value: unknown): URL | null {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return null;
  return url;
}

function loadSettings(): DesktopSettings | null {
  const settingsPath = desktopSettingsPath();
  if (!settingsPath || !fs.existsSync(settingsPath)) return null;

  let raw: string;
  try {
    raw = fs.readFileSync(settingsPath, "utf-8");
  } catch {
    return null;
  }

  let settings: Record<string, unknown>;
  try {
    settings = JSON.parse(raw);
  } catch {
    printWarning(`OpenChamber Desktop settings invalides : ${settingsPath}`);
    return null;
  }

  const hosts = settings.desktopHosts;
  if (!Array.isArray(hosts)) return null;
  return { path: settingsPath, settings, hosts: hosts as DesktopHost[] };
}

function isMatchingHost(entry: DesktopHost, projectName: string, uiPort?: number): boolean {
  if (!entry || typeof entry !== "object") return false;
  if (entry.label !== projectName) return false;

  const urls = [isLocalAddress(entry.url), isLocalAddress(entry.apiUrl)].filter((url): url is URL => url !== null);
  if (urls.length === 0) return false;
  if (uiPort === undefined) return true;

  return urls.some((url) => {
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    return port === uiPort;
  });
}

/** L'instance est-elle déjà dans les serveurs distants du desktop ? */
export function hasOpenChamberHost(projectName: string, uiPort?: number): boolean {
  const data = loadSettings();
  return data ? data.hosts.some((entry) => isMatchingHost(entry, projectName, uiPort)) : false;
}

/** Supprime l'hôte distant correspondant au sandbox dans OpenChamber Desktop. */
export function removeOpenChamberHost(projectName: string, uiPort?: number): boolean {
  const data = loadSettings();
  if (!data) return false;

  const kept = data.hosts.filter((entry) => !isMatchingHost(entry, projectName, uiPort));
  if (kept.length === data.hosts.length) return false;

  try {
    fs.copyFileSync(data.path, `${data.path}.codecontainer.bak`);
    fs.writeFileSync(
      data.path,
      JSON.stringify({ ...data.settings, desktopHosts: kept }, null, 2),
      { mode: 0o600 },
    );
  } catch (error) {
    printWarning(`Impossible de mettre à jour OpenChamber Desktop : ${String(error)}`);
    return false;
  }

  printInfo(`Hôte OpenChamber Desktop supprimé : ${projectName}`);
  return true;
}
