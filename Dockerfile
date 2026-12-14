# Code Container + OpenChamber (sandbox OpenCode UI + Docker-in-Docker)
# Generic Dockerfile for running coding tools in isolated project environments.

FROM ubuntu:26.04

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Europe/Warsaw
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

# Install ca-certificates and add any custom CA certs from ~/.code-container/certs/
RUN apt-get update && apt-get install -y ca-certificates gnupg
COPY certs/ /usr/local/share/ca-certificates/custom/
RUN update-ca-certificates

# System dependencies, build tools, Docker-in-Docker and Chrome runtime deps.
RUN apt-get install -y --no-install-recommends \
    build-essential \
    git \
    curl \
    wget \
    unzip \
    libssl-dev \
    zlib1g-dev \
    libffi-dev \
    vim \
    tree \
    tmux \
    zsh \
    jq \
    bc \
    bash \
    procps \
    ripgrep \
    openssh-client \
    tini \
    docker.io \
    docker-compose-v2 \
    iptables \
    iproute2 \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

# Chrome stable pour chrome-devtools-mcp (Ubuntu ne fournit plus Chromium hors snap).
RUN install -d -m 0755 /etc/apt/keyrings \
  && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
    | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
  && printf '%s\n' 'deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main' \
    > /etc/apt/sources.list.d/google-chrome.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends google-chrome-stable \
  && rm -rf /var/lib/apt/lists/*

# Install NVM (Node Version Manager) and Node.js
ENV NVM_DIR=/root/.nvm
ENV NODE_VERSION=26
RUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash \
    && . "$NVM_DIR/nvm.sh" \
    && nvm install ${NODE_VERSION} \
    && nvm use ${NODE_VERSION} \
    && nvm alias default ${NODE_VERSION} \
    && ln -sf "$NVM_DIR/versions/node/$(nvm current)/bin/"* /usr/local/bin/

RUN apt-get update \
    && apt-get install -y \
        python3 \
        python3-dev \
        python3-venv \
        python3-pip

RUN ln -sf /usr/bin/python3 /usr/bin/python

# Agent installation flags (set via --build-arg)
ARG INSTALL_CLAUDE=1
ARG INSTALL_OPENCODE=1
ARG INSTALL_CODEX=1
ARG INSTALL_GEMINI=1
ARG INSTALL_BROWSER_TOOLS=1

RUN if [ "$INSTALL_CLAUDE" = "1" ]; then \
      curl -fsSL https://claude.ai/install.sh | bash; \
    fi
ENV PATH="/root/.local/bin:${PATH}"

RUN if [ "$INSTALL_OPENCODE" = "1" ]; then \
      npm install -g opencode-ai; \
    fi

RUN if [ "$INSTALL_CODEX" = "1" ]; then \
      npm install -g @openai/codex; \
    fi

RUN if [ "$INSTALL_GEMINI" = "1" ]; then \
      npm install -g @google/gemini-cli; \
    fi

# Browser automation tools for agent-driven E2E checks (upstream codecontainer).
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN if [ "$INSTALL_BROWSER_TOOLS" = "1" ]; then \
      npm install -g @playwright/test agent-browser; \
      . "$NVM_DIR/nvm.sh" && ln -sf "$NVM_DIR/versions/node/$(nvm current)/bin/"* /usr/local/bin/; \
      ARCH=$(dpkg --print-architecture); \
      if [ "$ARCH" = "arm64" ]; then \
        apt-get update && apt-get install -y chromium-browser || apt-get install -y chromium; \
        npx playwright install-deps chromium; \
        CHROMIUM_PATH=$(which chromium-browser 2>/dev/null || which chromium 2>/dev/null); \
        echo "export CHROME_PATH=$CHROMIUM_PATH" >> /etc/environment; \
        echo "export CHROME_PATH=$CHROMIUM_PATH" >> /root/.bashrc; \
        echo "export CHROME_PATH=$CHROMIUM_PATH" >> /root/.zshrc; \
      else \
        npx playwright install --with-deps chromium; \
      fi; \
      agent-browser install || true; \
    fi

# OpenChamber + Chrome DevTools MCP dans le sandbox.
ENV PUPPETEER_SKIP_DOWNLOAD=1
RUN . "$NVM_DIR/nvm.sh" \
  && npm install -g @openchamber/web@2.10.0 chrome-devtools-mcp@0.23.0 \
  && ln -sf "$NVM_DIR/versions/node/$(nvm current)/bin/"* /usr/local/bin/ \
  && npm cache clean --force

# Utilisateur OpenChamber (UID hôte 1000) ; le conteneur reste root pour le shell agent.
RUN userdel -r ubuntu 2>/dev/null || true
RUN groupdel ubuntu 2>/dev/null || true
RUN groupadd -f docker \
  && useradd --create-home --uid 1000 --user-group --shell /bin/bash openchamber \
  && usermod -aG docker openchamber \
  && mkdir -p /home/openchamber/.config/openchamber /home/openchamber/.local \
    /home/openchamber/.ssh /home/openchamber/.npm-global \
    /home/openchamber/.cache /home/openchamber/.npm \
  && chown -R openchamber:openchamber /home/openchamber \
  && mkdir -p /root/.cache /root/.npm \
  && chmod 755 /root

COPY openchamber-entrypoint.sh /usr/local/bin/openchamber-sandbox-entrypoint
RUN chmod +x /usr/local/bin/openchamber-sandbox-entrypoint

ENV OPENCODE_CONFIG_DIR=/home/openchamber/.config/opencode \
    OPENCHAMBER_HOST=0.0.0.0 \
    HOME=/root

# Set working directory to root home
WORKDIR /root

# Configure bash prompt to show container name
RUN echo 'PS1="\[\033[01;32m\][code-container]\[\033[00m\] \[\033[01;34m\]\w\[\033[00m\]\$ "' >> /root/.bashrc

# Ensure PATH includes tool directories (Apple Container doesn't inherit ENV from Dockerfile)
RUN echo 'export PATH="/root/.local/bin:$PATH"' >> /root/.bashrc

# Source NVM in bashrc for interactive shells
RUN echo 'export NVM_DIR="$HOME/.nvm"' >> /root/.bashrc \
    && echo '[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"' >> /root/.bashrc \
    && echo '[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"' >> /root/.bashrc

# Configure zsh with same environment (Claude Code uses zsh as its shell)
RUN echo 'export PATH="/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"' >> /root/.zshrc \
    && echo 'export NVM_DIR="$HOME/.nvm"' >> /root/.zshrc \
    && echo '[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"' >> /root/.zshrc \
    && echo 'PROMPT="%F{green}[code-container]%f %F{blue}%~%f$ "' >> /root/.zshrc

# System-wide PATH so all shells (bash, zsh, sh) find installed tools
RUN echo 'PATH="/root/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"' > /etc/environment

# Install user-defined extra apt packages as the final build layer
COPY extra_packages.apt /tmp/extra_packages.apt
RUN if [ -s /tmp/extra_packages.apt ]; then \
      grep -v '^\s*#' /tmp/extra_packages.apt | grep -v '^\s*$' > /tmp/extra_packages.filtered; \
      if [ -s /tmp/extra_packages.filtered ]; then \
        apt-get update && xargs -r -a /tmp/extra_packages.filtered apt-get install -y; \
      fi; \
    fi

# Default command: bash shell
CMD ["/bin/bash"]
