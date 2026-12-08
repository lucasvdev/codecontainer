import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { parse } from "yaml";
import { printWarning } from "./utils";
import type { Profile } from "./profiles";

export interface ComposePort {
  port: number;
  protocol: "tcp" | "udp";
}

export interface ComposePortsResult {
  file: string | null;
  ports: ComposePort[];
}

const COMPOSE_FILES = [
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
];

function interpolate(value: string): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_match, name: string, fallback?: string) => process.env[name] ?? fallback ?? "",
  );
}

function toPort(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
  }
  if (typeof value !== "string") return null;
  const resolved = interpolate(value).trim();
  if (!resolved || resolved.includes("-")) return null;
  const port = Number(resolved);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

function parseEntry(entry: unknown): ComposePort | null {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    const value = entry as { published?: unknown; protocol?: unknown };
    const protocol = value.protocol === "udp" ? "udp" : value.protocol === undefined || value.protocol === "tcp" ? "tcp" : null;
    if (!protocol) return null;
    const port = toPort(value.published);
    return port ? { port, protocol } : null;
  }

  if (typeof entry !== "string") return null;
  const [spec, protocolRaw] = entry.trim().split("/");
  const protocol = protocolRaw === undefined || protocolRaw === "tcp"
    ? "tcp"
    : protocolRaw === "udp"
      ? "udp"
      : null;
  if (!protocol) return null;

  const parts = interpolate(spec).split(":");
  if (parts.length < 2 || parts.length > 3) return null;

  // Provenance côté sandbox = port publié (partie gauche), pas le port cible du conteneur.
  const published = parts.length === 2 ? parts[0] : parts[1];
  if (!published || published.includes("-")) return null;
  const port = Number(published);
  return Number.isInteger(port) && port > 0 && port < 65536 ? { port, protocol } : null;
}

/** Ports publiés par les services du docker-compose du projet (côté sandbox). */
export function readComposePorts(projectPath: string): ComposePortsResult {
  const file = COMPOSE_FILES
    .map((name) => path.join(projectPath, name))
    .find((candidate) => fs.existsSync(candidate)) ?? null;

  if (!file) return { file: null, ports: [] };

  try {
    const document = parse(fs.readFileSync(file, "utf-8")) as { services?: unknown } | null;
    const services = document?.services;
    if (!services || typeof services !== "object") return { file, ports: [] };

    const seen = new Set<string>();
    const ports: ComposePort[] = [];
    for (const service of Object.values(services)) {
      if (!service || typeof service !== "object") continue;
      const declared = (service as { ports?: unknown }).ports;
      if (!Array.isArray(declared)) continue;
      for (const entry of declared) {
        const port = parseEntry(entry);
        if (!port) continue;
        const key = `${port.port}/${port.protocol}`;
        if (seen.has(key)) continue;
        seen.add(key);
        ports.push(port);
      }
    }
    return { file, ports };
  } catch (error) {
    printWarning(`Impossible de lire ${path.basename(file)} : ${String(error)}`);
    return { file, ports: [] };
  }
}

/** Ports app à exposer sur l'hôte : compose du projet, sinon fallback 8080/8443. */
export function desiredAppPorts(profile: Profile, projectPath: string): ComposePort[] {
  const compose = readComposePorts(projectPath);
  const base: ComposePort[] = compose.file
    ? compose.ports
    : [
        { port: profile.ports.http, protocol: "tcp" },
        { port: profile.ports.tls, protocol: "tcp" },
      ];
  return base.filter((entry) => entry.port !== profile.ports.ui);
}

export function appPortsHash(ports: ComposePort[]): string {
  return crypto
    .createHash("sha256")
    .update(ports.map((entry) => `${entry.port}/${entry.protocol}`).sort().join(","))
    .digest("hex");
}
