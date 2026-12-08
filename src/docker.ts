import { spawnSync } from "child_process";
import * as net from "net";
import * as path from "path";
import * as fs from "fs";
import * as crypto from "crypto";
import { printInfo, printError, printWarning } from "./utils";
import { APPDATA_DIR, DOCKERFILE_PATH, EXTRA_PACKAGES_APT_PATH, APPLE_GIT_INJECT_PATH, OPENCHAMBER_ENTRYPOINT_PATH, EMPTY_MASK_DIR, CONFIGS_DIR } from "./paths";
import { loadSettings } from "./config";
import { getAgentMounts, getCommonMounts, loadUserMounts } from "./mounts";
import { loadFlags } from "./flags";
import { CLI_BIN, isAppleContainer, isPodman, runtimeDisplayName } from "./runtime";
import type { ProjectConfig } from "./project-config";
import type { Profile } from "./profiles";
import { findMaskedPaths, maskFingerprint } from "./masks";
import { appPortsHash, desiredAppPorts } from "./compose-ports";
import { isCodeContainerVolume } from "./volumes";
import { getProjectPorts, reservedHostPorts, saveProjectPorts } from "./ports-state";

export const IMAGE_NAME = "code-container";
export const IMAGE_TAG = "latest";
const PACKAGED_DOCKERFILE = path.resolve(__dirname, "..", "Dockerfile");
const CONTAINER_PREFIX = "container";

export function checkRuntime(): void {
  if (isAppleContainer()) {
    const result = spawnSync(CLI_BIN, ["system", "version"], { stdio: "pipe" });
    if (result.status !== 0) {
      printInfo("Apple Container system not running. Starting...");
      const startResult = spawnSync(CLI_BIN, ["system", "start"], {
        stdio: "inherit",
        timeout: 30000,
      });
      if (startResult.status !== 0) {
        printError(
          "Apple Container is not available. Please install it: https://github.com/apple/container"
        );
        process.exit(1);
      }
    }
  } else {
    const result = spawnSync(CLI_BIN, ["info"], { stdio: "pipe" });
    if (result.status !== 0) {
      printError(
        isPodman()
          ? "Podman is not available. Please install Podman: https://podman.io/docs/installation"
          : "Docker is not available. Please install Docker: https://docs.docker.com/get-docker/"
      );
      process.exit(1);
    }
  }
}

export function getMounts(projectPath: string, projectName: string): string[] {
  const settings = loadSettings();
  const mounts: string[] = [];
  mounts.push(`${projectPath}:/root/${projectName}`);
  mounts.push(...getAgentMounts(settings.agents));
  mounts.push(...getCommonMounts());
  mounts.push(...loadUserMounts());
  return mounts;
}

export function generateContainerName(projectPath: string): string {
  const normalizedPath = projectPath.replace(/\/$/, "");
  const projectName = path.basename(normalizedPath);
  const pathHash = crypto
    .createHash("sha1")
    .update(normalizedPath)
    .digest("hex")
    .substring(0, 8);
  return `${CONTAINER_PREFIX}-${projectName}-${pathHash}`;
}

export function imageExists(imageRef: string = `${IMAGE_NAME}:${IMAGE_TAG}`): boolean {
  const result = spawnSync(
    CLI_BIN,
    ["image", "inspect", imageRef],
    { stdio: "pipe" }
  );
  return result.status === 0;
}

export function ensureDockerfile(): void {
  if (fs.existsSync(PACKAGED_DOCKERFILE)) {
    fs.copyFileSync(PACKAGED_DOCKERFILE, DOCKERFILE_PATH);
  } else if (!fs.existsSync(DOCKERFILE_PATH)) {
    throw new Error(
      `Dockerfile not found at ${DOCKERFILE_PATH} and no packaged Dockerfile available`
    );
  }
  const packagedEntrypoint = path.resolve(__dirname, "..", "openchamber-entrypoint.sh");
  if (fs.existsSync(packagedEntrypoint)) {
    fs.copyFileSync(packagedEntrypoint, OPENCHAMBER_ENTRYPOINT_PATH);
  } else if (!fs.existsSync(OPENCHAMBER_ENTRYPOINT_PATH)) {
    throw new Error(
      `OpenChamber entrypoint not found at ${OPENCHAMBER_ENTRYPOINT_PATH} and no packaged entrypoint available`
    );
  }
  ensureBuildAssets();
}

function ensureBuildAssets(): void {
  // Ensure certs/ directory exists in build context (Dockerfile COPY requires it)
  const certsDir = path.join(APPDATA_DIR, "certs");
  if (!fs.existsSync(certsDir)) {
    fs.mkdirSync(certsDir, { recursive: true, mode: 0o755 });
  }

  // Ensure extra_packages.apt exists in build context (Dockerfile COPY requires it)
  if (!fs.existsSync(EXTRA_PACKAGES_APT_PATH)) {
    fs.writeFileSync(
      EXTRA_PACKAGES_APT_PATH,
      "# One apt package per line, e.g.:\n# postgresql-client\n# redis-tools\n"
    );
  }
}

export function buildImageRaw(agentIds?: string[], memoryMB?: number, imageRef: string = `${IMAGE_NAME}:${IMAGE_TAG}`, targetArch?: string): boolean {
  ensureDockerfile();
  const args = ["build", "-t", imageRef];
  if (isAppleContainer()) {
    args.push("-m", `${memoryMB || 4096}MB`);
    args.push("--dns", "8.8.8.8");
    if (targetArch) {
      args.push("--arch", targetArch);
    }
  } else if (targetArch) {
    args.push("--platform", `linux/${targetArch}`);
  }
  if (agentIds) {
    const agentBuildArgMap: Record<string, string> = {
      claude: "INSTALL_CLAUDE",
      opencode: "INSTALL_OPENCODE",
      codex: "INSTALL_CODEX",
      gemini: "INSTALL_GEMINI",
    };
    for (const [id, argName] of Object.entries(agentBuildArgMap)) {
      args.push("--build-arg", `${argName}=${agentIds.includes(id) ? "1" : "0"}`);
    }
  }
  args.push(APPDATA_DIR);
  const result = spawnSync(CLI_BIN, args, { stdio: "inherit" });
  return result.status === 0;
}

export function pushImageRaw(imageRef: string): boolean {
  if (isAppleContainer()) {
    const result = spawnSync(CLI_BIN, ["image", "push", imageRef], { stdio: "inherit" });
    return result.status === 0;
  }
  const result = spawnSync(CLI_BIN, ["push", imageRef], { stdio: "inherit" });
  return result.status === 0;
}

export function containerExists(containerName: string): boolean {
  if (isAppleContainer()) {
    const result = spawnSync(CLI_BIN, ["inspect", containerName], {
      stdio: "pipe",
    });
    if (result.status !== 0) return false;
    // Apple container CLI returns exit 0 with empty "[]" for non-existent containers
    try {
      const data = JSON.parse(result.stdout.toString());
      return Array.isArray(data) ? data.length > 0 : !!data;
    } catch {
      return false;
    }
  }
  const result = spawnSync(CLI_BIN, ["container", "inspect", containerName], {
    stdio: "pipe",
  });
  return result.status === 0;
}

export function containerRunning(containerName: string): boolean {
  if (isAppleContainer()) {
    const result = spawnSync(
      CLI_BIN,
      ["inspect", "--format", "json", containerName],
      { stdio: "pipe" }
    );
    if (result.status !== 0) return false;
    try {
      const data = JSON.parse(result.stdout.toString());
      const status = Array.isArray(data) ? data[0]?.State?.Status : data?.State?.Status;
      return status === "running";
    } catch {
      return false;
    }
  }
  const result = spawnSync(
    CLI_BIN,
    ["container", "inspect", "-f", "{{.State.Running}}", containerName],
    { stdio: "pipe" }
  );
  return result.status === 0 && result.stdout.toString().trim() === "true";
}

export function stopContainer(containerName: string): void {
  if (isAppleContainer()) {
    spawnSync(CLI_BIN, ["stop", "--time", "3", containerName], { stdio: "inherit" });
  } else if (isPodman()) {
    spawnSync(CLI_BIN, ["stop", "--time", "3", containerName], { stdio: "inherit" });
  } else {
    spawnSync(CLI_BIN, ["stop", "--timeout", "3", containerName], { stdio: "inherit" });
  }
}

export function startContainer(containerName: string): void {
  spawnSync(CLI_BIN, ["start", containerName], { stdio: "inherit" });
}

export function removeContainer(containerName: string): void {
  if (isAppleContainer()) {
    spawnSync(CLI_BIN, ["delete", containerName], { stdio: "inherit" });
  } else {
    spawnSync(CLI_BIN, ["rm", containerName], { stdio: "inherit" });
  }
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(port, "0.0.0.0");
  });
}

export { isPortAvailable };

export async function findAvailablePortExcluding(
  preferred: number,
  range: number = 100,
  excluded: Set<number> = new Set(),
): Promise<number | null> {
  for (let port = preferred; port < preferred + range; port++) {
    if (excluded.has(port)) continue;
    if (await isPortAvailable(port)) return port;
  }
  return null;
}

export async function findAvailablePort(preferred: number, range: number = 100): Promise<number | null> {
  return findAvailablePortExcluding(preferred, range);
}

export interface AppPort {
  container: number;
  host: number;
  protocol: "tcp" | "udp";
}

export interface CreateResult {
  ok: boolean;
  ports: { ui?: number; apps: AppPort[] };
}

export async function createNewContainer(
  containerName: string,
  projectName: string,
  projectPath: string,
  projectConfig: ProjectConfig | null | undefined,
  profile: Profile,
  profileName: string,
): Promise<CreateResult> {
  const mounts = getMounts(projectPath, projectName);
  const settings = loadSettings();
  const args = ["run", "-d", "--name", containerName];
  const ports: CreateResult["ports"] = { apps: [] };
  const mappedContainerPorts = new Set<string>();
  const mappedHostPorts = new Set<number>();
  const savedPorts = getProjectPorts(projectPath);
  const reservedPorts = reservedHostPorts(projectPath);

  if (isAppleContainer()) {
    args.push("-m", `${settings.memoryMB || 4096}MB`);
  }

  args.push("-e", "TERM=xterm-256color");
  args.push("-v", "codecontainer-cli-cache:/root/.cache");
  args.push("-v", "codecontainer-cli-npm:/root/.npm");

  const addPort = async (
    containerPort: number,
    protocol: "tcp" | "udp" = "tcp",
    preferredHost?: number,
  ): Promise<number | null> => {
    const key = `${containerPort}/${protocol}`;
    if (mappedContainerPorts.has(key)) return null;
    const preferred = preferredHost && preferredHost > 0 ? preferredHost : containerPort;
    const excluded = new Set([...reservedPorts, ...mappedHostPorts]);
    const hostPort = await findAvailablePortExcluding(preferred, 100, excluded);
    if (!hostPort) {
      printWarning(`No available port found for container port ${containerPort}, skipping`);
      return null;
    }
    mappedContainerPorts.add(key);
    mappedHostPorts.add(hostPort);
    const hostBind = profile.openchamber.enabled ? "127.0.0.1:" : "";
    const suffix = protocol === "udp" ? "/udp" : "";
    args.push("-p", `${hostBind}${hostPort}:${containerPort}${suffix}`);
    if (hostPort !== preferred) {
      printWarning(`Port ${preferred} indisponible, mappé sur ${hostPort}`);
    }
    return hostPort;
  };

  if (profile.openchamber.enabled) {
    ports.ui = (await addPort(profile.ports.ui, "tcp", savedPorts?.ui)) ?? undefined;
    for (const desired of desiredAppPorts(profile, projectPath)) {
      const saved = savedPorts?.apps.find(
        (entry) => entry.container === desired.port && entry.protocol === desired.protocol,
      );
      const host = await addPort(desired.port, desired.protocol, saved?.host);
      if (host) {
        ports.apps.push({ container: desired.port, host, protocol: desired.protocol });
      }
    }
  }

  if (projectConfig?.forwardPorts && projectConfig.forwardPorts.length > 0) {
    for (const containerPort of projectConfig.forwardPorts) {
      if (profile.openchamber.enabled && containerPort === profile.ports.ui) continue;
      const saved = savedPorts?.apps.find(
        (entry) => entry.container === containerPort && entry.protocol === "tcp",
      );
      const host = await addPort(containerPort, "tcp", saved?.host);
      if (host && profile.openchamber.enabled) {
        ports.apps.push({ container: containerPort, host, protocol: "tcp" });
      }
    }
  } else if (!profile.openchamber.enabled) {
    await addPort(3000);
  }

  // Container environment variables from project config
  if (projectConfig?.containerEnv) {
    for (const [key, value] of Object.entries(projectConfig.containerEnv)) {
      args.push("-e", `${key}=${value}`);
    }
  }

  // Hostname from project config name
  if (projectConfig?.name) {
    args.push("--hostname", projectConfig.name);
  }

  args.push("-w", `/root/${projectName}`);

  for (const mount of mounts) {
    args.push("-v", mount);
  }

  // Project-specific mounts (additive)
  if (projectConfig?.mounts) {
    for (const mount of projectConfig.mounts) {
      args.push("-v", mount);
    }
  }

  // Profil "no-env" : masquer les fichiers sensibles du projet monté.
  if (profile.mount.mode === "mask") {
    const masked = findMaskedPaths(projectPath, profile.mount.masks);
    args.push("--label", `codecontainer.mask-hash=${maskFingerprint(projectPath, profile.mount.masks)}`);
    if (masked.length > 0) {
      fs.mkdirSync(EMPTY_MASK_DIR, { recursive: true, mode: 0o700 });
      for (const entry of masked) {
        const source = entry.isDir ? EMPTY_MASK_DIR : "/dev/null";
        args.push("-v", `${source}:/root/${projectName}/${entry.rel}:ro`);
      }
    }
  }

  if (profile.openchamber.enabled) {
    args.push("--env", `APP_DIR=/root/${projectName}`);
    args.push("--env", `OPENCHAMBER_PERMISSION_MODE=${profile.openchamber.permissionMode}`);
    args.push("--env", `OPENCODE_MODEL=${profile.openchamber.model}`);
    args.push("--env", `OPENCHAMBER_CHROME=${profile.openchamber.chrome ? "1" : "0"}`);
    args.push("--env", `OPENCHAMBER_DOCKER=${profile.openchamber.docker ? "1" : "0"}`);
    args.push("--env", "COMPOSE_PROJECT_NAME=app");
    if (profile.openchamber.uiPassword) {
      args.push("--env", `OPENCHAMBER_UI_PASSWORD=${profile.openchamber.uiPassword}`);
    } else {
      args.push("--env", "OPENCHAMBER_ALLOW_UNAUTHENTICATED_LAN=1");
    }
    for (const [key, value] of Object.entries(profile.openchamber.env)) {
      args.push("--env", `${key}=${value}`);
    }
    if (profile.openchamber.envFile && fs.existsSync(profile.openchamber.envFile) && !isAppleContainer()) {
      args.push("--env-file", profile.openchamber.envFile);
    }
    if (profile.openchamber.docker) {
      args.push("--privileged");
      args.push("--shm-size", "1g");
      args.push("-v", `${containerName}-docker:/var/lib/docker`);
    } else if (profile.openchamber.chrome) {
      args.push("--shm-size", "1g");
    }
    args.push("-v", `${containerName}-oc-config:/home/openchamber/.config`);
    args.push("-v", `${containerName}-oc-data:/home/openchamber/.local`);
    args.push("-v", `${containerName}-oc-ssh:/home/openchamber/.ssh`);
    args.push("-v", "codecontainer-openchamber-cache:/home/openchamber/.cache");
    args.push("-v", "codecontainer-openchamber-npm:/home/openchamber/.npm");
    if (profile.openchamber.hostConfig) {
      const hostConfigDir = path.join(CONFIGS_DIR, ".opencode");
      if (fs.existsSync(path.join(hostConfigDir, "opencode.json"))) {
        args.push("-v", `${hostConfigDir}:/home/openchamber/.config/opencode`);
        args.push("--env", "OPENCHAMBER_HOST_CONFIG=1");
      } else {
        printWarning("Config OpenCode locale absente (~/.code-container/configs/.opencode/opencode.json). Lance `codecontainer sync`.");
      }
    }
    args.push("--label", `codecontainer.profile=${profileName}`);
    args.push("--label", `codecontainer.project=${projectName}`);
    args.push("--label", `codecontainer.host-config=${profile.openchamber.hostConfig ? "1" : "0"}`);
    args.push("--label", "codecontainer.openchamber=1");
    if (ports.ui) args.push("--label", `codecontainer.ui-port=${ports.ui}`);
    if (ports.apps.length > 0) {
      const appLabel = ports.apps
        .map((entry) => `${entry.container}:${entry.host}${entry.protocol === "udp" ? "/udp" : ""}`)
        .join(",");
      args.push("--label", `codecontainer.app-ports=${appLabel}`);
    }
    const desired = desiredAppPorts(profile, projectPath);
    args.push("--label", `codecontainer.ports-hash=${appPortsHash(desired)}`);
  }

  if (!isAppleContainer()) {
    const flags = loadFlags();
    args.push(...flags);

    // Project-specific runArgs (Docker/Podman only)
    if (projectConfig?.runArgs) {
      args.push(...projectConfig.runArgs);
    }
    if (profile.runArgs.length > 0) {
      args.push(...profile.runArgs);
    }
  } else if (projectConfig?.runArgs && projectConfig.runArgs.length > 0) {
    printWarning("runArgs are not supported on Apple Container, skipping");
  }

  // Store config hash as label for drift detection
  const { hashProjectConfigFile } = await import("./project-config");
  const configHash = hashProjectConfigFile(projectPath);
  if (configHash && !isAppleContainer()) {
    args.push("--label", `codecontainer.config-hash=${configHash}`);
  }

  args.push(`${IMAGE_NAME}:${IMAGE_TAG}`);
  if (profile.openchamber.enabled) {
    args.push("/usr/local/bin/openchamber-sandbox-entrypoint");
  } else {
    args.push("sleep", "infinity");
  }

  const result = spawnSync(CLI_BIN, args, { stdio: "inherit" });
  if (result.status === 0) {
    saveProjectPorts(projectPath, { ui: ports.ui, apps: ports.apps });
  }
  return { ok: result.status === 0, ports };
}

export function getPublishedPort(containerName: string, containerPort: number): number | null {
  const result = spawnSync(CLI_BIN, ["port", containerName, `${containerPort}/tcp`], {
    encoding: "utf8",
  });
  if (result.status !== 0) return null;
  const line = result.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  const match = line.match(/:(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

export function getContainerLabel(containerName: string, label: string): string | null {
  const result = spawnSync(CLI_BIN, [
    "inspect", "--format", `{{index .Config.Labels "${label}"}}`, containerName
  ], { stdio: "pipe" });

  if (result.status !== 0) return null;
  const value = result.stdout?.toString().trim();
  if (!value || value === "<no value>") return null;
  return value;
}

export function getContainerLabels(containerName: string): Record<string, string> {
  const result = spawnSync(CLI_BIN, [
    "inspect", "--format", "{{json .Config.Labels}}", containerName
  ], { encoding: "utf8" });

  if (result.status !== 0) return {};
  try {
    const parsed = JSON.parse(result.stdout.trim());
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function execInContainer(containerName: string, command: string[]): boolean {
  const result = spawnSync(CLI_BIN, ["exec", containerName, ...command], { stdio: "inherit" });
  return result.status === 0;
}

export function execInteractive(
  containerName: string,
  projectName: string
): void {
  const args = [
    "exec",
    "-it",
    "-e",
    "TERM=xterm-256color",
  ];

  // Apple Container doesn't inherit ENV PATH from Dockerfile in exec sessions
  if (isAppleContainer()) {
    args.push("-e", "PATH=/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
    args.push("-e", "NVM_DIR=/root/.nvm");
    args.push("-e", `GIT_CONFIG_GLOBAL=${APPLE_GIT_INJECT_PATH}/.gitconfig`);
  }

  args.push("-w", `/root/${projectName}`, containerName,
    "/bin/bash");

  spawnSync(CLI_BIN, args, { stdio: "inherit" });
}

export function getOtherSessionCount(
  containerName: string,
  projectName: string
): number {
  const result = spawnSync("ps", ["ax", "-o", "command="], {
    encoding: "utf-8",
  });
  if (result.status !== 0) return 0;

  const execCmd = `${CLI_BIN} exec`;
  const lines = result.stdout.split("\n");
  let count = 0;

  for (const line of lines) {
    const hasExec = line.includes(execCmd);
    const hasIt = line.includes("-it");
    const hasContainerName = line.includes(containerName);
    const hasBash = line.includes("/bin/bash");
    const hasWorkdir = line.includes(`-w /root/${projectName}`);

    if (hasExec && hasIt && hasContainerName && hasBash && hasWorkdir) {
      count++;
    }
  }

  return count;
}

export function stopContainerIfLastSession(
  containerName: string,
  projectName: string
): void {
  const otherSessions = getOtherSessionCount(containerName, projectName);
  if (otherSessions === 0) {
    stopContainer(containerName);
  } else {
    printInfo(
      `Skipping stop; ${otherSessions} other terminal(s) still attached`
    );
  }
}

export function listContainersRaw(): void {
  if (isAppleContainer()) {
    const result = spawnSync(CLI_BIN, ["list", "--format", "json"], {
      encoding: "utf8",
    });
    if (result.status !== 0 || !result.stdout.trim()) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const containers: any[] = JSON.parse(result.stdout);
      const filtered = (Array.isArray(containers) ? containers : []).filter(
        (c) => {
          const name = c.configuration?.id || c.Name || c.Names || "";
          return name.startsWith(`${CONTAINER_PREFIX}-`);
        }
      );
      if (filtered.length === 0) return;
      console.log("NAMES\tSTATUS\tCREATED");
      for (const c of filtered) {
        const name = c.configuration?.id || c.Name || c.Names || "";
        const status = c.status || c.Status || c.State || "";
        const created = c.startedDate
          ? new Date(c.startedDate * 1000).toISOString()
          : c.CreatedAt || c.Created || "";
        console.log(`${name}\t${status}\t${created}`);
      }
    } catch {
      spawnSync(CLI_BIN, ["list"], { stdio: "inherit" });
    }
  } else {
    spawnSync(
      CLI_BIN,
      [
        "ps",
        "-a",
        "--filter",
        `name=${CONTAINER_PREFIX}-`,
        "--format",
        "table {{.Names}}\t{{.Status}}\t{{.CreatedAt}}",
      ],
      { stdio: "inherit" }
    );
  }
}

export function getStoppedContainerIds(): string[] {  if (isAppleContainer()) {
    const result = spawnSync(CLI_BIN, ["list", "--format", "json"], {
      encoding: "utf8",
    });
    if (result.status !== 0 || !result.stdout.trim()) return [];
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const containers: any[] = JSON.parse(result.stdout);
      return (Array.isArray(containers) ? containers : [])
        .filter((c) => {
          const name = c.configuration?.id || c.Name || c.Names || "";
          const status = (c.status || c.Status || c.State || "").toLowerCase();
          return (
            name.startsWith(`${CONTAINER_PREFIX}-`) &&
            (status === "exited" || status === "stopped")
          );
        })
        .map((c) => c.configuration?.id || c.Id || c.ID || c.Name || c.Names || "");
    } catch {
      return [];
    }
  }

  const result = spawnSync(
    CLI_BIN,
    [
      "ps",
      "-a",
      "--filter",
      `name=${CONTAINER_PREFIX}-`,
      "--filter",
      "status=exited",
      "--quiet",
    ],
    { encoding: "utf8" }
  );

  const containerIds = result.stdout.trim();
  if (!containerIds) return [];

  return containerIds.split("\n");
}


export function getAllCodeContainerNames(): string[] {
  const result = spawnSync(
    CLI_BIN,
    ["ps", "-a", "--filter", `name=${CONTAINER_PREFIX}-`, "--format", "{{.Names}}"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter((name) => name.startsWith(`${CONTAINER_PREFIX}-`));
}

export function getAllCodeContainerVolumes(): string[] {
  const result = spawnSync(
    CLI_BIN,
    ["volume", "ls", "--format", "{{.Name}}"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .map((name) => name.trim())
    .filter(isCodeContainerVolume);
}


export function removeContainersById(ids: string[]): void {
  if (isAppleContainer()) {
    spawnSync(CLI_BIN, ["delete", ...ids], { stdio: "inherit" });
  } else {
    spawnSync(CLI_BIN, ["rm", ...ids], { stdio: "inherit" });
  }
}
