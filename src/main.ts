#!/usr/bin/env node

import * as fs from "fs";
import { printError, printInfo, promptYesNo, resolveProjectPath } from "./utils";
import {
  buildImage,
  buildK8sImage,
  pushK8sImage,
  runContainer,
  runK8sContainer,
  loginK8s,
  remoteK8s,
  stopContainerForProject,
  stopAllContainers,
  stopContainerByName,
  removeContainerByName,
  shellContainerByName,
  stopK8sContainerForProject,
  removeContainerForProject,
  listContainers,
  listK8sContainers,
  cleanContainers,
  syncConfigs,
  init,
  removeK8sContainerForProject,
  shellContainer,
} from "./commands";
import { checkRuntime } from "./docker";
import { loadSettings, saveSettings } from "./config";
import { ensureMountsFile } from "./mounts";
import type { K8sOverrides } from "./k8s";

const TOS = `
\x1b[33m⚠️  Security Advisory:\x1b[0m

The main purpose of Code Container is to protect commands like 'rm' or 'apt'
from unintentionally affecting your main system.

codecontainer does not protect from prompt injections in the event that an agent
becomes malaligned.

This is an innate problem within coding harness software and codecontainer does
not attempt to solve it.

Users are advised to not download or work with unverified software.
- Sensitive information inside the container may still be exfiltrated by
  an attacker just as with your regular system.
  - This includes:
  - OAuth credentials inside harness configs
  - API keys inside harness configs
  - SSH keys for git functionality if enabled

Never install or run your harness on unverified software. By using Code
Container, you agree that you are aware of these risks and will not hold the
author liable for any outcomes arising from usage of the software.
`;

async function ensureTosAccepted(): Promise<boolean> {
  const settings = loadSettings();
  if (settings.acceptedTos) {
    return true;
  }

  if (process.env.CODECONTAINER_YES === "1") {
    settings.acceptedTos = true;
    saveSettings(settings);
    return true;
  }

  console.log(TOS);
  const accepted = await promptYesNo("Do you accept these terms?");
  if (accepted) {
    settings.acceptedTos = true;
    saveSettings(settings);
    return true;
  }
  return false;
}

function isExistingDirectory(value: string): boolean {
  if (!value) return false;
  try {
    return fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
}

function usage(): void {  console.log(`
Usage: codecontainer [COMMAND] [PROJECT_PATH]

Manage Code containers for isolated project environments.

Commands:
    (none)         Start container for current directory (default)
    run            Start container for specified project path
    shell          Open a shell in the project container
    build          Build the container image
    push           Push a previously built Kubernetes image to the registry
    login          Run Claude login flow inside a Kubernetes pod
    remote         Start Claude Remote Control inside a Kubernetes pod
    init           Select agents, copy config files, and configure permissions
    sync           Re-sync config files from host to container configs
    stop           Stop the container for this project (--all: all running containers)
    remove         Remove the container for this project
    list           List all Code containers
    clean          Remove all stopped Code containers (--all: containers + volumes)

Arguments:
    PROJECT_PATH    Path to the project directory, or a codecontainer name
                    (stop/remove/shell: facegame, container-facegame-...)

Flags:
    --profile NAME        Container profile (full, no-env, plain, local; default local)
    --shell                Attach an interactive shell after starting
    --no-connect           Do not open the OpenChamber pairing link
    --env-file PATH        Env file with OPENCODE_API_KEY for the sandbox
    --yes                  Accept defaults and the ToS without prompting
    --all                  stop: all running containers; clean: all containers + volumes
    --k8s                  Use the experimental Kubernetes backend
    --namespace NAME       Override configured Kubernetes namespace
    --context NAME         Override kubectl context
    --registry REF         Override Kubernetes image registry
    --workspace-size SIZE  Override Kubernetes PVC size
    --cpu VALUE            Override Kubernetes CPU request/limit
    --memory VALUE         Override Kubernetes memory request/limit
    --name VALUE           Session name for \`remote --k8s\`

Examples:
    codecontainer --profile full                     # OpenChamber sandbox + project mount
    codecontainer --profile no-env                   # Same, .env/secrets masked
    codecontainer --profile plain --shell            # Upstream agent shell, no OpenChamber
    codecontainer shell                              # Shell into the project container
    codecontainer build                              # Build the container image
    codecontainer list                               # List all containers
    codecontainer stop                               # Stop this project's container
    codecontainer clean                              # Clean up stopped containers
    codecontainer stop --all                         # Stop all containers, keep volumes/sessions
    codecontainer clean --all                        # Remove all containers + volumes
    codecontainer clean --all --yes                  # Same, without confirmation
`);
  process.exit(0);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let command = "";
  let projectPath = "";
  const options: K8sOverrides & {
    k8s?: boolean;
    profile?: string;
    shell?: boolean;
    noConnect?: boolean;
    envFile?: string;
    yes?: boolean;
    all?: boolean;
  } = {};
  const validCommands = [
    "run",
    "shell",
    "build",
    "push",
    "login",
    "remote",
    "init",
    "sync",
    "stop",
    "remove",
    "list",
    "clean",
  ];

  if (args.length > 0) {
    const firstArg = args[0];
    if (firstArg === "help" || firstArg === "--help" || firstArg === "-h") {
      usage();
    }

    if (validCommands.includes(firstArg)) {
      command = firstArg;
      for (let i = 1; i < args.length; i++) {
        const arg = args[i];
        switch (arg) {
          case "--k8s":
            options.k8s = true;
            break;
          case "--namespace":
            options.namespace = args[++i];
            break;
          case "--context":
            options.context = args[++i];
            break;
          case "--registry":
            options.registry = args[++i];
            break;
          case "--workspace-size":
            options.workspaceSize = args[++i];
            break;
          case "--cpu":
            options.cpu = args[++i];
            break;
          case "--memory":
            options.memory = args[++i];
            break;
          case "--name":
            options.remoteName = args[++i];
            break;
          case "--profile":
            options.profile = args[++i];
            break;
          case "--shell":
            options.shell = true;
            break;
          case "--no-connect":
            options.noConnect = true;
            break;
          case "--env-file":
            options.envFile = args[++i];
            break;
          case "--yes":
            options.yes = true;
            break;
          case "--all":
            options.all = true;
            break;
          default:
            if (arg.startsWith("--")) {
              printError(`Unknown flag: ${arg}`);
              usage();
            }
            if (!projectPath) {
              projectPath = arg;
              break;
            }
            printError(`Unexpected argument: ${arg}`);
            usage();
        }
      }
    } else if (firstArg.startsWith("--")) {
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        switch (arg) {
          case "--k8s":
            options.k8s = true;
            break;
          case "--namespace":
            options.namespace = args[++i];
            break;
          case "--context":
            options.context = args[++i];
            break;
          case "--registry":
            options.registry = args[++i];
            break;
          case "--workspace-size":
            options.workspaceSize = args[++i];
            break;
          case "--cpu":
            options.cpu = args[++i];
            break;
          case "--memory":
            options.memory = args[++i];
            break;
          case "--name":
            options.remoteName = args[++i];
            break;
          case "--profile":
            options.profile = args[++i];
            break;
          case "--shell":
            options.shell = true;
            break;
          case "--no-connect":
            options.noConnect = true;
            break;
          case "--env-file":
            options.envFile = args[++i];
            break;
          case "--yes":
            options.yes = true;
            break;
          case "--all":
            options.all = true;
            break;
          default:
            printError(`Unknown flag: ${arg}`);
            usage();
        }
      }
    } else {
      printError(`Unknown command: ${firstArg}`);
      usage();
    }
  }

  if (options.yes) {
    process.env.CODECONTAINER_YES = "1";
  }

  if (!await ensureTosAccepted()) {
    printInfo("Terms not accepted. Exiting...");
    process.exit(1);
  }

  await ensureMountsFile();

  if (command === "init") {
    await init();
    return;
  }

  if (command === "sync") {
    syncConfigs();
    return;
  }

  await init(true);
  const resolvedPath = resolveProjectPath(projectPath);

  if (!options.k8s) {
    checkRuntime();
  }

  switch (command) {
    case "list":
      if (options.k8s) {
        listK8sContainers(options);
      } else {
        listContainers();
      }
      return;
    case "clean":
      if (options.k8s) {
        printError("The clean command currently supports only local containers.");
        process.exit(1);
      }
      await cleanContainers(options.all === true);
      return;
    case "build":
      if (options.k8s) {
        await buildK8sImage(options);
      } else {
        await buildImage();
      }
      return;
    case "push":
      if (!options.k8s) {
        printError("The push command currently supports only --k8s.");
        process.exit(1);
      }
      pushK8sImage(options);
      return;
    case "login":
      if (!options.k8s) {
        printError("The login command currently supports only --k8s.");
        process.exit(1);
      }
      loginK8s(resolvedPath, options);
      return;
    case "remote":
      if (!options.k8s) {
        printError("The remote command currently supports only --k8s.");
        process.exit(1);
      }
      remoteK8s(resolvedPath, options);
      return;
    case "stop":
      if (options.all) {
        if (options.k8s) {
          printError("stop --all supports only local containers.");
          process.exit(1);
        }
        stopAllContainers();
      } else if (options.k8s) {
        stopK8sContainerForProject(resolvedPath, options);
      } else if (!(projectPath && !isExistingDirectory(projectPath) && stopContainerByName(projectPath))) {
        stopContainerForProject(resolvedPath);
      }
      return;
    case "remove":
      if (options.k8s) {
        removeK8sContainerForProject(resolvedPath, options);
      } else if (!(projectPath && !isExistingDirectory(projectPath) && removeContainerByName(projectPath))) {
        removeContainerForProject(resolvedPath);
      }
      return;
    case "shell":
      if (options.k8s) {
        printError("The shell command currently supports only local containers.");
        process.exit(1);
      }
      if (!(projectPath && !isExistingDirectory(projectPath) && shellContainerByName(projectPath))) {
        shellContainer(resolvedPath);
      }
      return;
    case "run":
    case "":
      if (options.k8s) {
        await runK8sContainer(resolvedPath, options);
      } else {
        await runContainer(resolvedPath, {
          profile: options.profile,
          shell: options.shell,
          connect: !options.noConnect,
          envFile: options.envFile,
        });
      }
      return;
  }
}

main();
