import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { spawnSync } from "child_process";
import {
  printInfo,
  printSuccess,
  printWarning,
  printError,
  promptYesNo,
  promptAgentSelection,
  promptSelect,
  promptInput,
  promptSecret,
} from "./utils";
import {
  generateContainerName,
  imageExists,
  buildImageRaw,
  containerExists,
  containerRunning,
  stopContainer,
  startContainer,
  removeContainer,
  createNewContainer,
  execInteractive,
  stopContainerIfLastSession,
  listContainersRaw,
  getStoppedContainerIds,
  getAllCodeContainerNames,
  getAllCodeContainerVolumes,
  removeContainersById,
  getPublishedPort,
  getContainerLabels,
  isPortAvailable,
  type AppPort,
  IMAGE_NAME,
  IMAGE_TAG,
} from "./docker";
import { removeOpenChamberHost, hasOpenChamberHost } from "./desktop-hosts";
import { appPortsHash, desiredAppPorts } from "./compose-ports";
import { resolveProfile, type Profile } from "./profiles";
import { OPENCHAMBER_ENV_PATH } from "./paths";
import { maskFingerprint } from "./masks";
import { isYes } from "./utils";
import { injectGitConfigIntoContainer } from "./mounts";
import { runtimeDisplayName, CLI_BIN } from "./runtime";
import {
  loadSettings,
  saveSettings,
  copyConfigs,
  configsExist,
  installStatusline,
  CONFIGS_DIR,
  type Settings,
} from "./config";
import { AGENTS, applyPermissions } from "./agents";
import { selectAndExportCerts, hasCerts } from "./certs";
import { loadProjectConfig, hashProjectConfigFile, confirmProjectConfig } from "./project-config";
import { getContainerLabel, execInContainer } from "./docker";
import {
  type K8sOverrides,
  buildK8sImage as buildK8sImageRaw,
  pushK8sImage as pushK8sImageRaw,
  secretExists,
  createImagePullSecret,
  k8sPodExists,
  runK8sPod,
  execK8sLogin,
  execK8sRemote,
  listK8sPods,
  stopK8sPod,
  removeK8sPod,
} from "./k8s";

function selectedAgentNames(agentIds: string[]): string {
  return AGENTS
    .filter(a => agentIds.includes(a.id))
    .map(a => a.name)
    .join(", ");
}

async function resolveBuildInputs(agentIds?: string[], memoryMB?: number, k8s?: boolean): Promise<{ agentIds: string[]; memoryMB: number; cpu: string; settings: Settings }> {
  const existing = loadSettings();
  if (isYes()) {
    const resolvedAgents = agentIds ?? existing.agents;
    const resolvedMemory = memoryMB ?? existing.memoryMB ?? 4096;
    existing.memoryMB = resolvedMemory;
    if (k8s) existing.k8s.memory = `${resolvedMemory / 1024}Gi`;
    saveSettings(existing);
    return { agentIds: resolvedAgents, memoryMB: resolvedMemory, cpu: existing.k8s.cpu, settings: existing };
  }
  if (!agentIds) {
    printInfo("Select which agents to install in the container image:");
    agentIds = await promptAgentSelection(AGENTS);
    printInfo(`Agents to install: ${selectedAgentNames(agentIds)}`);
  }

  if (memoryMB === undefined) {
    const memChoice = await promptSelect("Memory limit:", [
      { label: "2 GB", value: "2048" },
      { label: "4 GB (recommended)", value: "4096" },
      { label: "6 GB", value: "6144" },
      { label: "8 GB", value: "8192" },
      { label: "16 GB", value: "16384" },
    ], 1);
    memoryMB = parseInt(memChoice, 10);
  }

  let cpu = "2";
  if (k8s) {
    cpu = await promptSelect("CPU limit:", [
      { label: "1 CPU", value: "1" },
      { label: "2 CPU (recommended)", value: "2" },
      { label: "3 CPU", value: "3" },
      { label: "4 CPU", value: "4" },
      { label: "8 CPU", value: "8" },
    ], 1);
    printInfo(`CPU limit: ${cpu}`);
  }

  const settings = loadSettings();
  settings.memoryMB = memoryMB;
  if (k8s) {
    settings.k8s.cpu = cpu;
    settings.k8s.memory = `${memoryMB / 1024}Gi`;
  }
  saveSettings(settings);
  printInfo(`Memory limit: ${memoryMB / 1024} GB`);
  return { agentIds, memoryMB, cpu, settings };
}

export async function buildImage(agentIds?: string[], memoryMB?: number): Promise<void> {
  const { agentIds: resolvedAgentIds, memoryMB: resolvedMemoryMB } = await resolveBuildInputs(agentIds, memoryMB);

  // Always offer to update CA certificates before building
  await selectAndExportCerts();

  printInfo(`Building ${runtimeDisplayName()} image: ${IMAGE_NAME}:${IMAGE_TAG}`);
  if (!buildImageRaw(resolvedAgentIds, resolvedMemoryMB)) {
    printError(`Failed to build ${runtimeDisplayName()} image`);
    process.exit(1);
  }
  printSuccess(`${runtimeDisplayName()} image built successfully`);
}

export async function buildK8sImage(overrides: K8sOverrides = {}, agentIds?: string[], memoryMB?: number): Promise<void> {
  const { agentIds: resolvedAgentIds, memoryMB: resolvedMemoryMB, settings } = await resolveBuildInputs(agentIds, memoryMB, true);

  if (!overrides.registry) {
    settings.k8s.registry = await promptInput("Image registry", settings.k8s.registry);
    saveSettings(settings);
  }

  await selectAndExportCerts();
  buildK8sImageRaw(settings, resolvedAgentIds, resolvedMemoryMB, overrides);
}

export function pushK8sImage(overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  pushK8sImageRaw(settings, overrides);
}

export async function init(isStartup: boolean = false): Promise<void> {
  const settings = loadSettings();

  if (isYes()) {
    settings.agents = settings.agents.length > 0 ? settings.agents : ["opencode"];
    settings.yolo = true;
    settings.completedInit = true;
    saveSettings(settings);
    return;
  }

  // On startup, skip if already initialized
  if (isStartup && settings.completedInit) {
    return;
  }

  // On explicit init with existing config, confirm overwrite
  if (!isStartup && settings.completedInit) {
    printWarning(
      "Config files already exist. This operation will re-configure agents and overwrite existing config files."
    );
    if (!await promptYesNo("Continue?")) {
      return;
    }
  }

  // Agent selection
  if (isStartup) {
    printInfo("First run detected. Let's configure your container environment.");
  }
  const selectedAgents = await promptAgentSelection(AGENTS);
  settings.agents = selectedAgents;

  const agentNames = AGENTS
    .filter(a => selectedAgents.includes(a.id))
    .map(a => a.name)
    .join(", ");
  printInfo(`Selected agents: ${agentNames}`);

  // Config copying
  if (isStartup) {
    printInfo(
      "Would you like to copy config files for the selected agents to ~/.code-container/configs for mounting?"
    );
    printInfo(
      "If you choose to not copy config files, you can still setup your harness once inside the container."
    );
    const shouldCopy = await promptYesNo("Copy config files?");
    if (shouldCopy) {
      copyConfigs(selectedAgents);
      printSuccess("Config files copied successfully");
    } else {
      printInfo("Ignoring copy. Run `codecontainer init` to copy.");
    }
  } else {
    printInfo("Copying config files to ~/.code-container/configs...");
    copyConfigs(selectedAgents);
    printSuccess("Config files copied successfully");
  }

  // Yolo mode
  printInfo("");
  printInfo("Enable full permissions for selected agents inside the container? (yolo mode)");
  printInfo("This allows agents to execute commands without permission prompts.");
  printInfo("Only affects the container environment, not your host system.");
  const enableYolo = await promptYesNo("Enable yolo mode?");
  settings.yolo = enableYolo;
  if (enableYolo) {
    applyPermissions(selectedAgents);
    printSuccess("Full permissions configured for selected agents");
  }

  // Statusline (Claude Code only)
  if (selectedAgents.includes("claude")) {
    printInfo("");
    printInfo("Enable status line for Claude Code inside the container?");
    printInfo("Shows git branch, context usage, token counts, and Anthropic usage stats.");
    printInfo("Requires 'claude login' inside the container for usage stats to work.");
    const enableStatusline = await promptYesNo("Enable status line?");
    settings.statusline = enableStatusline;
    if (enableStatusline) {
      installStatusline(selectedAgents);
      printSuccess("Status line scripts installed");
    }
  }

  printInfo("");
  printInfo("Kubernetes defaults for experimental remote pods:");
  settings.k8s.namespace = await promptInput("Kubernetes namespace", settings.k8s.namespace);
  settings.k8s.context = await promptInput("kubectl context (optional)", settings.k8s.context);
  settings.k8s.registry = await promptInput("Image registry for --k8s builds (optional)", settings.k8s.registry);
  settings.k8s.workspaceSize = await promptInput("Kubernetes PVC size", settings.k8s.workspaceSize);
  settings.k8s.cpu = await promptInput("Kubernetes CPU limit/request", settings.k8s.cpu);
  settings.k8s.memory = await promptInput("Kubernetes memory limit/request", settings.k8s.memory);

  // CA certificates
  if (!hasCerts()) {
    await selectAndExportCerts();
  }

  settings.completedInit = true;
  saveSettings(settings);
}

export interface RunOptions {
  profile?: string;
  shell?: boolean;
  connect?: boolean;
  envFile?: string;
}

function resolveEnvFile(profile: Profile, settingsEnv: string, override?: string): string {
  const raw = override || profile.openchamber.envFile || settingsEnv || OPENCHAMBER_ENV_PATH;
  if (!raw) return "";
  const expanded = raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
  const resolved = path.resolve(expanded);
  return fs.existsSync(resolved) ? resolved : "";
}

async function waitForHttp(port: number, timeoutMs = 90000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch {
      // pas encore prêt
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

function connectLink(containerName: string, projectName: string, uiPort: number): string | null {
  const result = spawnSync(CLI_BIN, [
    "exec", "-u", "openchamber", "-e", "HOME=/home/openchamber",
    containerName, "openchamber", "connect-url",
    "--port", "3000",
    "--server", `http://127.0.0.1:${uiPort}`,
    "--name", projectName,
    "--json",
  ], { encoding: "utf8" });
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout.trim());
    return typeof parsed.connectUrl === "string" ? parsed.connectUrl : null;
  } catch {
    return null;
  }
}

function openExternal(link: string): void {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const result = spawnSync(opener, [link], { stdio: "ignore", timeout: 15000 });
  if (result.status !== 0) {
    printWarning("Ouvre le lien d'appairage manuellement dans OpenChamber Desktop.");
  }
}

function parseAppPorts(value: string | null): AppPort[] {
  if (!value) return [];
  return value.split(",").flatMap((item) => {
    const [ports, protocolRaw] = item.split("/");
    const [container, host] = ports.split(":").map(Number);
    if (!Number.isInteger(container) || !Number.isInteger(host)) return [];
    return [{ container, host, protocol: protocolRaw === "udp" ? "udp" as const : "tcp" as const }];
  });
}

function getPorts(
  containerName: string,
  profile: Profile,
  created?: { ui?: number; apps: AppPort[] },
): { ui?: number; apps: AppPort[] } {
  const label = (name: string): string | null => getContainerLabel(containerName, name);
  const uiLabel = label("codecontainer.ui-port");
  return {
    ui: created?.ui ?? (uiLabel && /^\d+$/.test(uiLabel) ? Number(uiLabel) : null)
      ?? getPublishedPort(containerName, profile.ports.ui) ?? undefined,
    apps: created?.apps ?? parseAppPorts(label("codecontainer.app-ports")),
  };
}

async function connectOpenChamber(
  containerName: string,
  projectName: string,
  profile: Profile,
  ports: { ui?: number; apps: AppPort[] },
  options: RunOptions,
): Promise<void> {
  if (!ports.ui) {
    printWarning("Le port OpenChamber n'est pas publié");
    return;
  }
  printInfo(`OpenChamber: http://127.0.0.1:${ports.ui}${profile.openchamber.uiPassword ? "" : " (sans mot de passe)"}`);
  for (const app of ports.apps) {
    if (app.protocol === "udp") {
      printInfo(`App ${app.container}/udp: 127.0.0.1:${app.host}`);
    } else {
      const scheme = app.container === 443 || app.container === 8443 ? "https" : "http";
      printInfo(`App ${app.container}: ${scheme}://127.0.0.1:${app.host}`);
    }
  }
  if (ports.apps.length === 0) {
    printInfo("Aucun port d'app publié dans le compose du projet.");
  }

  if (hasOpenChamberHost(projectName, ports.ui)) {
    printInfo("Instance déjà présente dans OpenChamber Desktop, pas de nouveau lien.");
    return;
  }
  if (options.connect === false || !profile.openchamber.autoConnect) return;
  if (!(await waitForHttp(ports.ui))) {
    printWarning(`OpenChamber ne répond pas encore ; voir 'docker logs ${containerName}'`);
    return;
  }
  const link = connectLink(containerName, projectName, ports.ui);
  if (!link) {
    printWarning("Impossible de générer le lien d'appairage OpenChamber");
    return;
  }
  printInfo("Lien d'appairage OpenChamber :");
  console.log(link);
  openExternal(link);
}

export async function runContainer(projectPath: string, options: RunOptions = {}): Promise<void> {
  const containerName = generateContainerName(projectPath);
  const projectName = path.basename(projectPath);

  if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    printError(
      `Project directory does not exist or is not a directory: ${projectPath}`
    );
    process.exit(1);
  }

  const settings = loadSettings();
  if (!configsExist(settings.agents)) {
    printInfo("Config files not found. Copying...");
    copyConfigs(settings.agents);
  }
  if (settings.statusline) {
    installStatusline(settings.agents);
  }

  if (!imageExists()) {
    printWarning("Image not found. Building...");
    await buildImage(settings.agents, settings.memoryMB);
  }

  // Load per-project config
  let projectConfig = loadProjectConfig(projectPath);
  if (projectConfig) {
    projectConfig = await confirmProjectConfig(projectConfig, projectPath);
  }

  const resolved = resolveProfile(
    options.profile || projectConfig?.profile,
    settings.defaultProfile,
  );
  const profile = resolved.profile;
  profile.openchamber.envFile = resolveEnvFile(profile, settings.openchamberEnvFile, options.envFile);

  if (profile.openchamber.hostConfig) {
    const hostConfigFile = path.join(CONFIGS_DIR, ".opencode", "opencode.json");
    if (!fs.existsSync(hostConfigFile)) {
      printInfo("Copie de la config OpenCode locale...");
      copyConfigs([...new Set([...settings.agents, "opencode"])]);
    }
    if (!fs.existsSync(hostConfigFile)) {
      printError("Config OpenCode locale introuvable : ~/.config/opencode/opencode.json");
      process.exit(1);
    }
  }

  const desiredPorts = profile.openchamber.enabled ? desiredAppPorts(profile, projectPath) : [];
  const desiredPortsHash = appPortsHash(desiredPorts);

  if (containerRunning(containerName) || containerExists(containerName)) {
    const storedProfile = getContainerLabel(containerName, "codecontainer.profile");
    const storedMaskHash = getContainerLabel(containerName, "codecontainer.mask-hash");
    const storedPortsHash = getContainerLabel(containerName, "codecontainer.ports-hash");
    const storedHostConfig = getContainerLabel(containerName, "codecontainer.host-config") === "1";
    const profileDrift = Boolean(storedProfile && storedProfile !== resolved.name);
    const maskDrift = profile.mount.mode === "mask"
      && storedMaskHash !== maskFingerprint(projectPath, profile.mount.masks);
    const portsDrift = profile.openchamber.enabled && storedPortsHash !== desiredPortsHash;
    const hostConfigDrift = profile.openchamber.enabled && storedHostConfig !== profile.openchamber.hostConfig;
    if (profileDrift || maskDrift || portsDrift || hostConfigDrift) {
      printWarning(
        hostConfigDrift
          ? "Config OpenCode locale modifiée : recréation du conteneur."
          : portsDrift
            ? "Ports du docker-compose modifiés : recréation du conteneur."
            : maskDrift
              ? "Nouveaux fichiers à masquer : recréation du conteneur."
              : `Profil différent (${storedProfile} -> ${resolved.name}) : recréation du conteneur.`,
      );
      if (containerRunning(containerName)) stopContainer(containerName);
      removeContainer(containerName);
    } else {
      const driftResult = await checkConfigDrift(containerName, projectPath);
      if (driftResult === "recreate") {
        printInfo("Recreating container with updated config...");
        if (containerRunning(containerName)) {
          stopContainer(containerName);
        }
        removeContainer(containerName);
      } else {
        let recreateForPorts = false;
        if (!containerRunning(containerName)) {
          if (profile.openchamber.enabled) {
            const existing = getPorts(containerName, profile);
            const uiBusy = existing.ui ? !(await isPortAvailable(existing.ui)) : false;
            const busyApps: number[] = [];
            for (const app of existing.apps) {
              if (!(await isPortAvailable(app.host))) busyApps.push(app.host);
            }
            if (uiBusy || busyApps.length > 0) {
              const busy = [
                ...(uiBusy && existing.ui ? [existing.ui] : []),
                ...busyApps,
              ];
              printWarning(`Port(s) ${busy.join(", ")} déjà utilisés : recréation avec des ports dédiés.`);
              removeContainer(containerName);
              if (uiBusy && existing.ui) removeOpenChamberHost(projectName, existing.ui);
              recreateForPorts = true;
            }
          }
          if (!recreateForPorts) {
            printInfo(`Starting existing container: ${containerName}`);
            startContainer(containerName);
            injectGitConfigIntoContainer(containerName);
          }
        } else {
          printInfo(`Container '${containerName}' is already running`);
        }
        if (!recreateForPorts) {
          if (!profile.openchamber.enabled) {
            execInteractive(containerName, projectName);
            stopContainerIfLastSession(containerName, projectName);
            return;
          }
          if (options.shell) {
            execInteractive(containerName, projectName);
            return;
          }
          await connectOpenChamber(
            containerName,
            projectName,
            profile,
            getPorts(containerName, profile),
            options,
          );
          return;
        }
      }
    }
  }

  printInfo(`Creating new container: ${containerName} (profil ${resolved.name})`);
  printInfo(`Project: ${projectPath}`);

  const created = await createNewContainer(
    containerName,
    projectName,
    projectPath,
    projectConfig,
    profile,
    resolved.name,
  );
  if (!created.ok) {
    printError("Failed to create container");
    process.exit(1);
  }

  // Post-create: inject git config → install packages → run postCreateCommand
  injectGitConfigIntoContainer(containerName);

  if (projectConfig?.packages && projectConfig.packages.length > 0) {
    printInfo(`Installing project packages: ${projectConfig.packages.join(", ")}...`);
    const pkgResult = execInContainer(containerName, [
      "sh", "-c", `apt-get update && apt-get install -y ${projectConfig.packages.join(" ")}`
    ]);
    if (!pkgResult) {
      printWarning("Package installation failed, continuing without packages");
    }
  }

  if (projectConfig?.postCreateCommand) {
    printInfo(`Running postCreateCommand: ${projectConfig.postCreateCommand}`);
    const cmdResult = execInContainer(containerName, [
      "sh", "-c", projectConfig.postCreateCommand
    ]);
    if (!cmdResult) {
      printWarning("postCreateCommand failed, continuing");
    }
  }

  if (!profile.openchamber.enabled) {
    execInteractive(containerName, projectName);
    stopContainerIfLastSession(containerName, projectName);
    printSuccess("Container session ended");
    return;
  }

  if (options.shell) {
    execInteractive(containerName, projectName);
    return;
  }

  await connectOpenChamber(containerName, projectName, profile, created.ports, options);
}

export function shellContainer(projectPath: string): void {
  const containerName = generateContainerName(projectPath);
  if (!containerExists(containerName)) {
    printError(`Container does not exist: ${containerName}`);
    process.exit(1);
  }
  if (!containerRunning(containerName)) {
    startContainer(containerName);
    injectGitConfigIntoContainer(containerName);
  }
  execInteractive(containerName, path.basename(projectPath));
}

export async function runK8sContainer(projectPath: string, overrides: K8sOverrides = {}): Promise<void> {
  if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
    printError(`Project directory does not exist or is not a directory: ${projectPath}`);
    process.exit(1);
  }

  const settings = loadSettings();

  if (!k8sPodExists(settings, projectPath, overrides)) {
    if (!overrides.workspaceSize) {
      const sizeChoice = await promptSelect("Workspace PVC size:", [
        { label: "10 Gi", value: "10Gi" },
        { label: "20 Gi (recommended)", value: "20Gi" },
        { label: "50 Gi", value: "50Gi" },
        { label: "100 Gi", value: "100Gi" },
      ], 1);
      settings.k8s.workspaceSize = sizeChoice;
      saveSettings(settings);
      printInfo(`Workspace size: ${sizeChoice}`);
    }
  }

  // Registry auth — offer to create imagePullSecret if registry is set and secret doesn't exist in cluster
  const registry = overrides.registry ?? settings.k8s.registry;
  const secretName = settings.k8s.imagePullSecret || "codecontainer-registry";
  if (registry && !secretExists(settings, secretName, overrides)) {
    const needsAuth = await promptYesNo("Does your registry require authentication?");
    if (needsAuth) {
      printInfo("For Harbor robot accounts, use the full name including robot$ prefix.");
      const username = await promptInput("Registry username");
      const password = await promptSecret("Registry password or token");
      // Docker auth uses just the hostname, not the full repo path
      const registryHost = registry.split("/")[0];
      if (!createImagePullSecret(settings, secretName, registryHost, username, password, overrides)) {
        printError("Failed to create imagePullSecret");
        process.exit(1);
      }
      settings.k8s.imagePullSecret = secretName;
      saveSettings(settings);
      printSuccess(`Created imagePullSecret: ${secretName}`);
    }
  }

  let projectConfig = loadProjectConfig(projectPath);
  if (projectConfig) {
    projectConfig = await confirmProjectConfig(projectConfig, projectPath);
  }

  runK8sPod(settings, projectPath, projectConfig, overrides);
}

export function loginK8s(projectPath: string, overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  execK8sLogin(settings, projectPath, overrides);
}

export function remoteK8s(projectPath: string, overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  execK8sRemote(settings, projectPath, overrides);
}

async function checkConfigDrift(
  containerName: string,
  projectPath: string
): Promise<"recreate" | "continue"> {
  const storedHash = getContainerLabel(containerName, "codecontainer.config-hash");
  const currentHash = hashProjectConfigFile(projectPath);

  // No stored hash and no current config: no drift (pre-feature container)
  if (!storedHash && !currentHash) {
    return "continue";
  }

  // New config on existing container without stored hash
  if (!storedHash && currentHash) {
    printWarning("New .codecontainer.json detected for existing container.");
    const recreate = await promptYesNo("Recreate container with project config?");
    return recreate ? "recreate" : "continue";
  }

  // Config removed since container creation
  if (storedHash && !currentHash) {
    printWarning(".codecontainer.json was removed since container was created.");
    const recreate = await promptYesNo("Recreate container without project config?");
    return recreate ? "recreate" : "continue";
  }

  // Config unchanged
  if (storedHash === currentHash) {
    return "continue";
  }

  // Config changed
  printWarning(".codecontainer.json has changed since container was created.");
  const recreate = await promptYesNo("Recreate container with updated config?");
  return recreate ? "recreate" : "continue";
}

export function findCodeContainers(nameOrPath: string): string[] {
  const target = nameOrPath.trim();
  if (!target) return [];
  const exact = target.startsWith("container-") ? target : `container-${target}`;
  const targetLower = target.toLowerCase();
  return getAllCodeContainerNames().filter((container) => {
    if (container === target || container === exact) return true;
    if (container.toLowerCase().startsWith(`container-${targetLower}-`)) return true;
    const project = getContainerLabels(container)["codecontainer.project"];
    return Boolean(project && project.toLowerCase() === targetLower);
  });
}

export function stopContainerByName(nameOrPath: string): boolean {
  const containers = findCodeContainers(nameOrPath);
  if (containers.length === 0) return false;

  let stopped = 0;
  for (const container of containers) {
    if (!containerRunning(container)) {
      printInfo(`${container} est déjà arrêté`);
      continue;
    }
    printInfo(`Stopping ${container}...`);
    stopContainer(container);
    stopped += 1;
  }
  printSuccess(`${stopped} conteneur(s) arrêté(s) ; volumes et sessions conservés`);
  return true;
}

export function removeContainerByName(nameOrPath: string): boolean {
  const containers = findCodeContainers(nameOrPath);
  if (containers.length === 0) return false;

  for (const container of containers) {
    const labels = getContainerLabels(container);
    const project = labels["codecontainer.project"];
    const port = labels["codecontainer.ui-port"];
    if (containerRunning(container)) stopContainer(container);
    printInfo(`Removing container: ${container}`);
    removeContainer(container);
    if (project) {
      removeOpenChamberHost(project, port && /^\d+$/.test(port) ? Number(port) : undefined);
    }
    printSuccess(`Container removed: ${container}`);
  }
  return true;
}

export function shellContainerByName(nameOrPath: string): boolean {
  const containers = findCodeContainers(nameOrPath);
  if (containers.length === 0) return false;
  if (containers.length > 1) {
    printError(`Plusieurs conteneurs correspondent à '${nameOrPath}' :`);
    for (const container of containers) printInfo(`  ${container}`);
    printError("Utilise le nom complet du conteneur.");
    return true;
  }

  const container = containers[0];
  const labels = getContainerLabels(container);
  const projectName = labels["codecontainer.project"] || path.basename(container);
  if (!containerRunning(container)) {
    startContainer(container);
    injectGitConfigIntoContainer(container);
  }
  execInteractive(container, projectName);
  return true;
}

export function stopAllContainers(): void {
  const running = getAllCodeContainerNames().filter((name) => containerRunning(name));
  if (running.length === 0) {
    printInfo("No running Code containers");
    return;
  }

  for (const name of running) {
    printInfo(`Stopping ${name}...`);
    stopContainer(name);
  }
  printSuccess(`${running.length} conteneur(s) arrêté(s) ; volumes et sessions OpenChamber/OpenCode conservés`);
}

export function stopContainerForProject(projectPath: string): void {  const containerName = generateContainerName(projectPath);

  if (!containerExists(containerName)) {
    printError(`Container does not exist: ${containerName}`);
    process.exit(1);
  }

  if (containerRunning(containerName)) {
    printInfo(`Stopping container: ${containerName}`);
    stopContainer(containerName);
    printSuccess("Container stopped");
  } else {
    printWarning(`Container is not running: ${containerName}`);
  }
}

export function removeContainerForProject(projectPath: string): void {
  const containerName = generateContainerName(projectPath);
  const projectName = path.basename(projectPath);
  let uiPort: number | undefined;
  let removedContainer = false;

  if (containerExists(containerName)) {
    const label = getContainerLabel(containerName, "codecontainer.ui-port");
    uiPort = label && /^\d+$/.test(label)
      ? Number(label)
      : getPublishedPort(containerName, 3000) ?? undefined;

    if (containerRunning(containerName)) {
      printInfo(`Stopping container: ${containerName}`);
      stopContainer(containerName);
    }

    printInfo(`Removing container: ${containerName}`);
    removeContainer(containerName);
    removedContainer = true;
  } else {
    printWarning(`Container does not exist: ${containerName}`);
  }

  const hostRemoved = removeOpenChamberHost(projectName, uiPort);

  if (!removedContainer && !hostRemoved) {
    printError(`Nothing to remove for ${projectName}`);
    process.exit(1);
  }
  if (removedContainer) {
    printSuccess("Container removed");
  }
}

export function listContainers(): void {
  printInfo("Code Containers:");
  listContainersRaw();
}

export function listK8sContainers(overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  printInfo("Code Containers on Kubernetes:");
  listK8sPods(settings, overrides);
}

export function syncConfigs(): void {
  const settings = loadSettings();
  printInfo("Syncing config files to ~/.code-container/configs...");
  copyConfigs(settings.agents);
  if (settings.yolo) {
    applyPermissions(settings.agents);
  }
  if (settings.statusline) {
    installStatusline(settings.agents);
  }
  printSuccess("Config files synced successfully");
}

export async function cleanContainers(all: boolean = false): Promise<void> {
  if (all) {
    printWarning("Suppression de TOUS les conteneurs et volumes Code Container.");
    if (!isYes() && !(await promptYesNo("Confirmer ? Cette action est irréversible."))) {
      printInfo("Annulé.");
      return;
    }

    const names = getAllCodeContainerNames();
    for (const name of names) {
      const labels = getContainerLabels(name);
      const project = labels["codecontainer.project"];
      if (project) {
        const port = labels["codecontainer.ui-port"];
        removeOpenChamberHost(project, port && /^\d+$/.test(port) ? Number(port) : undefined);
      }
      if (containerRunning(name)) stopContainer(name);
      removeContainer(name);
    }

    const volumes = getAllCodeContainerVolumes();
    if (volumes.length > 0) {
      printInfo(`Suppression de ${volumes.length} volume(s)...`);
      const result = spawnSync(CLI_BIN, ["volume", "rm", ...volumes], { stdio: "inherit" });
      if (result.status !== 0) {
        printWarning("Certains volumes n'ont pas pu être supprimés.");
      }
    }

    printSuccess(`Cleanup complete (${names.length} conteneur(s), ${volumes.length} volume(s))`);
    return;
  }

  printInfo("Removing all stopped Code containers...");
  const containerIds = getStoppedContainerIds();

  if (containerIds.length === 0) {
    printInfo("No stopped Code containers to remove");
    return;
  }

  for (const id of containerIds) {
    const labels = getContainerLabels(id);
    const project = labels["codecontainer.project"];
    if (!project) continue;
    const port = labels["codecontainer.ui-port"];
    removeOpenChamberHost(project, port && /^\d+$/.test(port) ? Number(port) : undefined);
  }

  removeContainersById(containerIds);
  printSuccess("Cleanup complete");
}

export function stopK8sContainerForProject(projectPath: string, overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  stopK8sPod(settings, projectPath, overrides);
}

export function removeK8sContainerForProject(projectPath: string, overrides: K8sOverrides = {}): void {
  const settings = loadSettings();
  removeK8sPod(settings, projectPath, overrides);
}
