FROM node:20-bookworm-slim

# Install system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    git \
    ca-certificates \
    procps \
    sudo \
    passwd \
    openssl \
    && rm -rf /var/lib/apt/lists/*

# Pre-install agent CLIs globally where available via npm
RUN npm install -g @anthropic-ai/claude-code @openai/codex || true

# Allow sudo without password
RUN echo "%sudo ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

# Set up working directory
WORKDIR /workspace

EXPOSE 8080

CMD ["tail", "-f", "/dev/null"]
