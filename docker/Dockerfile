FROM node:20-bookworm-slim

LABEL asx.gateway="1"

RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    ca-certificates \
    procps \
    sudo \
    passwd \
    openssl \
    && rm -rf /var/lib/apt/lists/*

RUN echo "%sudo ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Harness CLIs are the expensive layer (~minutes, gigabytes). Copy only the
# installer so a JS-only app change does not reinstall claude/codex/grok/….
COPY dist/engine/harness-install.js dist/engine/ensure-harnesses.js ./dist/engine/
RUN node dist/engine/ensure-harnesses.js

# App JS. `asx start` bind-mounts host dist over this so local edits skip rebuild.
COPY dist ./dist

ENV ASX_IN_CONTAINER=1
ENV ASX_GATEWAY_HOST=0.0.0.0
ENV ASX_GATEWAY_PORT=8080
ENV PATH="/usr/local/bin:/root/.local/bin:${PATH}"
ENV AGENT_CLI_CREDENTIAL_STORE=file

EXPOSE 8080

# Gateway HTTP server is PID 1.
CMD ["node", "dist/gateway/bin.js"]
