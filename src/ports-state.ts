import * as fs from "fs";
import * as path from "path";
import { APPDATA_DIR } from "./paths";
import { printWarning } from "./utils";

export interface PersistedAppPort {
  container: number;
  host: number;
  protocol: "tcp" | "udp";
}

export interface ProjectPorts {
  ui?: number;
  apps: PersistedAppPort[];
}

interface PortsFile {
  version: 1;
  projects: Record<string, ProjectPorts>;
}

export function portsStatePath(): string {
  return process.env.CODECONTAINER_PORTS_STATE || path.join(APPDATA_DIR, "ports.json");
}

function projectKey(projectPath: string): string {
  return path.resolve(projectPath);
}

function loadState(): PortsFile {
  const file = portsStatePath();
  if (!fs.existsSync(file)) return { version: 1, projects: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.projects !== "object" || parsed.projects === null) {
      return { version: 1, projects: {} };
    }
    return { version: 1, projects: parsed.projects as Record<string, ProjectPorts> };
  } catch (error) {
    printWarning(`ports.json invalide (${String(error)}), réinitialisation des ports persistés.`);
    return { version: 1, projects: {} };
  }
}

function saveState(state: PortsFile): void {
  const file = portsStatePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // best effort
  }
}

export function getProjectPorts(projectPath: string): ProjectPorts | undefined {
  return loadState().projects[projectKey(projectPath)];
}

export function saveProjectPorts(projectPath: string, ports: ProjectPorts): void {
  const state = loadState();
  state.projects[projectKey(projectPath)] = {
    ui: ports.ui,
    apps: (ports.apps ?? []).map((app) => ({
      container: app.container,
      host: app.host,
      protocol: app.protocol,
    })),
  };
  saveState(state);
}

/** Ports hôte réservés aux autres projets codecontainer. */
export function reservedHostPorts(projectPath: string): Set<number> {
  const state = loadState();
  const current = projectKey(projectPath);
  const reserved = new Set<number>();
  for (const [project, ports] of Object.entries(state.projects)) {
    if (project === current) continue;
    if (ports.ui) reserved.add(ports.ui);
    for (const app of ports.apps ?? []) {
      if (app.host) reserved.add(app.host);
    }
  }
  return reserved;
}
