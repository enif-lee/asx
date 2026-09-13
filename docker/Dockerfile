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

COPY dist ./dist

# Bake OAuth auth CLIs when a recipe exists. Runtime ensure in bin.js is still authoritative.
RUN node dist/engine/ensure-harnesses.js

ENV ASX_IN_CONTAINER=1
ENV ASX_GATEWAY_HOST=0.0.0.0
ENV ASX_GATEWAY_PORT=8080
ENV PATH="/usr/local/bin:/root/.local/bin:${PATH}"
ENV AGENT_CLI_CREDENTIAL_STORE=file

EXPOSE 8080

# Gateway HTTP server is PID 1.
CMD ["node", "dist/gateway/bin.js"]
