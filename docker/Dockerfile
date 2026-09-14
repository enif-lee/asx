FROM node:24-bookworm-slim

LABEL asx.gateway="1"

# OS tools only. OAuth CLIs (claude/codex/grok/…) install lazily on `asx login`
# into the /opt/asx-harnesses volume — they are not baked into this image.
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    ca-certificates \
    procps \
    sudo \
    passwd \
    openssl \
    && rm -rf /var/lib/apt/lists/*

RUN echo "%sudo ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers \
    && mkdir -p /opt/asx-harnesses/bin /opt/asx-harnesses/.local/bin /app/dist

WORKDIR /app

COPY dist/asx-gateway.mjs /app/dist/asx-gateway.mjs

ENV ASX_IN_CONTAINER=1
ENV ASX_GATEWAY_HOST=0.0.0.0
ENV ASX_GATEWAY_PORT=8080
ENV ASX_HARNESS_PREFIX=/opt/asx-harnesses
ENV PATH="/opt/asx-harnesses/bin:/opt/asx-harnesses/.local/bin:/usr/local/bin:/root/.local/bin:${PATH}"
ENV AGENT_CLI_CREDENTIAL_STORE=file

EXPOSE 8080

# Single bundled gateway. `asx start` bind-mounts host dist over /app/dist.
CMD ["node", "/app/dist/asx-gateway.mjs"]
