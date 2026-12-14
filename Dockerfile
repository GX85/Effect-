# Effect Server: studio, agent, terminal and previews in one container.
# The agent has full access inside the container: network, package managers, build tools.
FROM mcr.microsoft.com/playwright:v1.63.0-noble

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ripgrep bubblewrap python3 python3-pip python3-venv build-essential curl ca-certificates zip unzip jq \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build:static

# Browser for the screenshot tool (matches the browsers baked into the base image),
# and the `effect` terminal agent on PATH.
RUN npm install -g playwright@1.63.0 --no-audit --no-fund \
  && ln -sf /app/cli/effect.ts /usr/local/bin/effect \
  && git config --global user.name "Effect" && git config --global user.email "effect@localhost" \
  && git config --global init.defaultBranch main

ENV NODE_ENV=production \
    NODE_PATH=/usr/lib/node_modules \
    DATA_DIR=/data \
    PORT=8787

VOLUME /data
EXPOSE 8787 5100-5110
HEALTHCHECK --interval=30s --timeout=5s CMD curl -fs http://localhost:8787/api/health || exit 1
CMD ["node", "server/index.ts"]
