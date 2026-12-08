# codecontainer

AI Development Environment for Coding Agents

Run Claude Code, Codex CLI, Gemini CLI, and OpenCode in isolated project containers.

`codecontainer` gives you a local AI development environment with safer defaults, persistent per-project containers, and built-in support for Docker, Podman, and Apple Container.

Use it when you want local AI coding, containerized development, and a practical sandbox for AI agents without building your own workflow from scratch.

The container image also includes browser automation tooling for agent-driven UI checks:
- Playwright with Chromium for deterministic headless E2E tests
- `agent-browser` for quick interactive smoke checks and debugging

Supports **Docker**, **Podman** (Linux), and **Apple Container** (macOS 26+) with automatic runtime detection.

## Fork: OpenChamber sandbox (Docker-in-Docker + profiles)

This fork adds a per-project **OpenChamber** instance inside the sandbox, with an internal
Docker daemon so the project's Compose stack runs in the container. It also adds container
profiles and automatic pairing with the OpenChamber desktop.

```bash
# Depuis un projet, profil local par défaut (conf OpenCode de l'hôte)
cd ~/projets/mon-projet
codecontainer

# Conf OpenChamber générée, sans la conf OpenCode de l'hôte
codecontainer --profile full

# Sandbox sans .env ni secrets
codecontainer --profile no-env

# Comportement amont : shell agent, sans OpenChamber ni DinD
codecontainer --profile plain --shell

# Shell dans un conteneur déjà lancé
codecontainer shell
```

Chaque profil peut définir :
- `mount.mode` : `full` (tout le projet) ou `mask` (monte tout sauf `mount.masks`).
- `openchamber` : `enabled`, `permissionMode` (`auto`, `safety`, `ask`), `model`,
  `docker` (DinD), `chrome` (chrome-devtools-mcp), `autoConnect`, `envFile`, `env`,
  `hostConfig` (monte la conf OpenCode de l'hôte).
- `ports` : port interne de l'UI (3000) et repli HTTP/HTTPS (8080/8443) sans compose.
- `runArgs` : flags Docker additionnels.

Les ports de l'app sont lus dans le `docker-compose.yml` du projet (ports **publiés**, côté
gauche, de tous les services) et exposés sur l'hôte ; le port 3000 reste réservé à
OpenChamber. `expose`, les plages et les ports dynamiques sont ignorés. Si le compose change,
le conteneur est recréé automatiquement.

Les profils intégrés sont `local` (**défaut**), `full`, `no-env` et `plain` :
- `local` monte `~/.code-container/configs/.opencode` (copie de `~/.config/opencode`, faite par
  `codecontainer sync`) dans OpenChamber.
- `full` garde la conf OpenChamber générée (modèle, permissions, MCP chrome uniquement).

Après un `codecontainer sync`, relancer le conteneur (`stop` puis `codecontainer`) pour
remonter la copie. Ajoute les tiens dans `~/.code-container/profiles.json` (`extends` pour
hériter d'un profil) :

```json
{
  "paranoid": {
    "extends": "no-env",
    "openchamber": { "permissionMode": "ask" },
    "runArgs": ["--cpus=2"]
  }
}
```

Le sandbox démarre OpenChamber sans mot de passe, publié sur `127.0.0.1` uniquement. Après le
démarrage, `codecontainer` génère un lien d'appairage et l'ouvre avec `xdg-open` (ou `open` sur
macOS) : l'instance est ajoutée automatiquement à l'OpenChamber Desktop. `--no-connect` coupe
l'ouverture automatique.

`codecontainer remove` supprime aussi l'hôte distant correspondant dans OpenChamber Desktop
(label du projet + URL locale) ; `codecontainer stop` le laisse en place. Le fichier de
réglages est sauvegardé en `settings.json.codecontainer.bak` avant modification.

### Caches

- **Plugins / npm OpenChamber et OpenCode CLI** : volumes globaux
  `codecontainer-openchamber-cache`, `codecontainer-openchamber-npm`,
  `codecontainer-cli-cache`, `codecontainer-cli-npm`, partagés entre projets. Ils survivent
  aux `stop`/`remove`/recreations et ne sont pas supprimés par `clean --all`.
- **Images Docker des apps + cache de build** : volume par projet
  `container-<projet>-<hash>-docker` monté sur `/var/lib/docker`. Il survit aux
  `stop`/`remove`/recreations ; `docker compose up` ne reconstruit pas une image existante.
  `clean --all` supprime ce volume : l'app sera reconstruite au prochain lancement.
- **Image codecontainer** `code-container:latest` : construite une fois par
  `codecontainer build` ; `codecontainer` ne la reconstruit pas si elle existe.
- **Données OpenChamber / sessions** : volume `-oc-data` par projet ; conservé par
  `stop`/`remove`/recreations.

Pour vider aussi les caches globaux :
```bash
docker volume rm codecontainer-openchamber-cache codecontainer-openchamber-npm \
  codecontainer-cli-cache codecontainer-cli-npm
```

Pour tout supprimer d'un coup (tous les conteneurs `container-*`, leurs volumes
`container-*-{docker,oc-config,oc-data,oc-ssh}` et leurs hôtes desktop) :

```bash
codecontainer clean --all          # demande confirmation
codecontainer clean --all --yes    # sans confirmation
```

L'image `code-container:latest` et `~/.code-container` (clé, profils) sont conservés.
`codecontainer clean` sans `--all` ne supprime que les conteneurs arrêtés, sans volumes.

Pour tout **arrêter** sans rien supprimer (volumes, sessions OpenChamber/OpenCode et hôtes
desktop conservés) :

```bash
codecontainer stop --all
```

Chaque projet redémarre ensuite avec `codecontainer` depuis son dossier.

`stop`, `remove` et `shell` acceptent aussi un **nom** au lieu d'un chemin, depuis
n'importe quel dossier :

```bash
codecontainer stop facegame
codecontainer remove facegame
codecontainer shell facegame
```

Le nom est résolu via le label `codecontainer.project` ou le préfixe
`container-<nom>-<hash>` ; le nom complet du conteneur fonctionne aussi.

Si l'hôte est déjà présent dans les serveurs du desktop (même label, URL locale et port),
`codecontainer` ne réaffiche pas le lien d'appairage et ne relance pas `xdg-open`.

La clé OpenCode Go est lue depuis un fichier d'environnement, jamais affichée :

```bash
printf 'OPENCODE_API_KEY=...\n' > ~/.code-container/openchamber.env
chmod 600 ~/.code-container/openchamber.env
```

`--env-file PATH` surcharge ce chemin. Le fichier est passé à `docker run --env-file`.

Profil `no-env` : les fichiers `.env*`, `*.pem`, `*.key`, `id_rsa`, `id_ed25519`,
`.git-credentials`, `deploy/secrets` et `deploy/tls` sont masqués par des montages (fichier
vide ou répertoire vide), le reste du projet reste monté.

DinD impose `--privileged` au conteneur du sandbox. Pas de socket Docker de l'hôte, mais le
noyau est partagé : ne pas y exposer de secrets inutiles.

**Remarque** : `codecontainer build` construit l'image (Ubuntu + agents + OpenChamber +
Docker + Chrome). Le premier build prend plusieurs minutes.

## Why This Exists

Running AI coding agents directly on your host machine gets risky quickly:
- they can modify the wrong files
- they can break local toolchains and dependencies
- they can access secrets and config you did not mean to expose

`codecontainer` solves this by creating a containerized development environment for each project, so AI agents can work locally with better isolation, repeatability, and safety.

## Why Not Docker Alone?

Docker gives you containers, but it does not give you an opinionated local AI coding setup.

`codecontainer` adds the missing layer for AI-assisted development:
- per-project persistent containers
- agent-specific setup for Claude, Codex, Gemini, and OpenCode
- shared harness configs across projects
- optional yolo mode contained inside the sandbox
- browser testing tools available in the default image

## How It Works

```text
Host machine
  -> codecontainer
  -> Project container
  -> AI coding agent
  -> Your codebase
```

This makes `codecontainer` useful both as an AI agents sandbox and as a repeatable AI development environment for local coding workflows.

## Use Cases

- Run Claude Code, Codex CLI, Gemini CLI, or OpenCode in an isolated container
- Create a containerized dev environment for local AI coding
- Keep project dependencies and agent state separate across repositories
- Test AI-generated UI changes with Playwright or `agent-browser`

## FAQ

### What is codecontainer?

`codecontainer` is a CLI that creates a local AI development environment inside containers. It is designed for developers who want to run AI coding agents locally with better isolation and repeatable project setup.

### Which AI coding agents does it support?

It supports Claude Code, Codex CLI, Gemini CLI, and OpenCode. You select which agents to install during setup.

### Why use codecontainer instead of Docker alone?

Docker gives you raw containers. `codecontainer` adds agent-aware setup, per-project persistence, shared harness configs, permission choices, browser tooling, and a workflow designed specifically for local AI coding.

### Is this a good fit for local AI coding?

Yes. If you want a local AI coding setup that reduces risk to your host machine while keeping your workflow fast, this is the main use case.

### Does it work as an AI agents sandbox?

Yes. Each project runs in its own container, which makes `codecontainer` useful as an AI agents sandbox for experimenting with code changes, tool installs, and agent-driven browser testing.

### Which container runtimes are supported?

`codecontainer` supports Docker, Podman on Linux, and Apple Container on macOS 26+ with Apple Silicon. Runtime detection is automatic, but you can override it with an environment variable.

### Can I use it as a containerized development environment even without AI?

You can, but the product is optimized for AI-assisted development. The main value is the combination of containerized development and agent-specific setup for Claude, Codex, Gemini, and OpenCode.

## Quickstart

### Prerequisites

- **Container Runtime** (one of):
  - **Apple Container** (macOS 26+, Apple Silicon) — [github.com/apple/container](https://github.com/apple/container) — auto-detected
  - **Podman** (Linux) — [podman.io](https://podman.io/) — auto-detected on Linux when available
  - **Docker** — [Docker Desktop](https://www.docker.com/products/docker-desktop/) or Docker Engine
- **Node.js** 18+

### Installation

```bash
npm install -g @pibylick/codecontainer
```

### Setup

```bash
codecontainer init    # Select agents, configure certs, copy configs
codecontainer build   # Build container image
```

During `init`, you will:
1. Choose which AI agents to install (Claude Code, OpenCode, Codex CLI, Gemini CLI)
2. Copy harness configs from `~/` to `~/.code-container/configs/`
3. Enable/disable yolo mode (full permissions inside container)
4. Select CA certificates from your system keystore to include in the image
5. Configure experimental Kubernetes defaults for `--k8s` commands

### Usage

```bash
cd /path/to/your/project
codecontainer              # Enter container for current directory
```

Inside the container, start your harness and develop as normal. Container state persists across sessions.

### Commands

```bash
codecontainer                  # Enter the container
codecontainer run /path/to     # Enter container for specific project
codecontainer build            # Build container image
codecontainer build --k8s      # Build Kubernetes image variant
codecontainer login --k8s      # Run Claude login flow in Kubernetes
codecontainer remote --k8s     # Start Claude Remote Control in Kubernetes
codecontainer init             # Configure agents, certs, and permissions
codecontainer sync             # Re-sync config files from host
codecontainer list             # List all containers
codecontainer stop             # Stop current project's container
codecontainer remove           # Remove current project's container
codecontainer clean            # Remove all stopped containers
```

## Experimental Kubernetes Mode

`codecontainer` also includes an experimental Kubernetes backend for persistent remote pods. The K8s image uses the same Dockerfile and selected CA certificates as the local image, but is tagged separately so you can work locally and on Kubernetes without image drift.

Kubernetes mode currently focuses on a simple Claude Remote Control workflow:

```bash
codecontainer build --k8s
codecontainer run --k8s
codecontainer login --k8s
codecontainer remote --k8s
```

What it does:
- builds a Kubernetes-tagged image from the same base Dockerfile
- creates a pod plus PVC for persistent agent state and workspace data
- keeps Claude config and login state on the PVC
- opens official `claude auth login` inside the pod, without storing your Claude token in `codecontainer`
- starts `claude remote-control` inside the pod through a wrapper command

Current limitations:
- Kubernetes mode requires `kubectl` access to a cluster
- local project files are copied into the pod on first run instead of being bind-mounted
- `.codecontainer.json` mounts and `runArgs` are ignored in Kubernetes mode
- `clean` is still local-only

For a fast cluster sanity check after `npm run build`, run:

```bash
scripts/k8s-smoke-test.sh /path/to/project
```

## Features

### Agent Selection

Choose which AI coding agents to install during `init` and `build`. Only selected agents are installed in the container image, keeping it lean.

### CA Certificate Management

During `init`, codecontainer extracts CA certificates from your OS trust store and lets you pick which to include:

- **macOS**: Reads from System Keychain (`/Library/Keychains/System.keychain`)
- **Windows**: Reads from Certificate Store (`Cert:\LocalMachine\Root`)
- **Linux**: Place `.crt` files manually in `~/.code-container/certs/`

### Customization

**Adding tools/packages**: Edit `~/.code-container/extra_packages.apt` and rebuild. These packages are installed in the final build layer:

```text
postgresql-client
redis-tools
```

**Adding mount points**: Edit `~/.code-container/MOUNTS.txt`:

```
/absolute/path/on/host:/path/in/container
/absolute/path/on/host:/path/in/container:ro
```

**Adding Docker flags**: Edit `~/.code-container/DOCKER_FLAGS.txt`:

```
-p 3000:3000
--network host
--gpus all
```

### Per-Project Configuration

Add a `.codecontainer.json` file to any project root to declare container settings per-project:

```json
{
  "name": "my-project",
  "forwardPorts": [3000, 5432],
  "containerEnv": {
    "DATABASE_URL": "postgres://localhost:5432/mydb",
    "NODE_ENV": "development"
  },
  "packages": ["postgresql-client", "redis-tools"],
  "mounts": ["~/data:/root/data:ro"],
  "runArgs": ["--cpus=4"],
  "postCreateCommand": "npm install"
}
```

All fields are optional. Per-project config merges additively with global settings — global mounts and flags are always preserved.

| Field | Description |
|-------|-------------|
| `name` | Display name and container hostname |
| `profile` | Profile name (`full`, `no-env`, `plain`, or custom) |
| `forwardPorts` | Ports to map from container to host (replaces default port 3000) |
| `containerEnv` | Environment variables set inside the container |
| `packages` | Apt packages installed at runtime on first container creation |
| `mounts` | Additional volume mounts (additive with global mounts) |
| `runArgs` | Extra Docker/Podman run flags (skipped on Apple Container) |
| `postCreateCommand` | Command run after container creation (after packages) |

**Security:** Fields that execute as root or expose host resources (`runArgs`, `packages`, `postCreateCommand`, `mounts`, `containerEnv`) require user confirmation on first use. Acceptance is stored per config hash — if the file changes, you are prompted again.

**Config drift:** If `.codecontainer.json` changes between sessions, you are prompted to recreate the container.

### Browser Testing

The default image ships with:

- `@playwright/test`
- Playwright-managed `chromium`
- `agent-browser`

Typical workflow inside the container:

```bash
# Start your app first, then run headless E2E
npx playwright test

# Quick smoke/debug session driven by an agent
agent-browser open http://host.docker.internal:3000
agent-browser snapshot -i
```

If your app is running on the host and you use Docker, add host access in `~/.code-container/DOCKER_FLAGS.txt` if needed:

```text
--add-host=host.docker.internal:host-gateway
```

For stable regression coverage, prefer Playwright tests committed to the repo. Use `agent-browser` mainly for exploratory checks, reproductions, and fast validation while coding.

### Runtime Detection

Automatic detection of the best container runtime:

- **macOS (Apple Silicon)**: Uses Apple Container if installed, falls back to Docker
- **Linux**: Uses Podman if installed, falls back to Docker
- **WSL / other**: Uses Docker

Override with `CODE_CONTAINER_RUNTIME` env var:
```bash
CODE_CONTAINER_RUNTIME=docker codecontainer          # Force Docker
CODE_CONTAINER_RUNTIME=podman codecontainer          # Force Podman
CODE_CONTAINER_RUNTIME=apple-container codecontainer  # Force Apple Container
```

### Security

- Host filesystem protected — destructive operations only affect the container
- Project isolation prevents cross-contamination
- Git config and SSH keys mounted read-only
- Yolo mode (full agent permissions) only affects the container, not your host

> **Note:** Network access is available inside containers. Do not work with unverified software. Sensitive information (OAuth tokens, API keys, SSH keys) may be exposed to code running inside the container.

### Simultaneous Work

Multiple agents/terminals can work on the same project simultaneously. Container stops automatically when the last session exits.

## Uninstalling

```bash
npm uninstall -g @pibylick/codecontainer
rm -rf ~/.code-container
```

## License

MIT — see [LICENSE](LICENSE).

Based on [code-container](https://github.com/kevinMEH/code-container) by Kevin Liao.
