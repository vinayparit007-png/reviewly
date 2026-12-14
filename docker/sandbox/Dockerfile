# Reviewly linter sandbox.
#
# Runs ESLint, Ruff and Semgrep on PR files with OUR baseline configs. The PR's own
# executable configs and dependencies are never used or installed: the container is
# started with --network none, a read-only root FS and a read-only /work mount.
# Build:  pnpm sandbox:build
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Python tools in a venv (Debian blocks system-wide pip installs).
RUN python3 -m venv /opt/py \
 && /opt/py/bin/pip install --no-cache-dir "ruff==0.8.*" "semgrep==1.*"

WORKDIR /opt/reviewly
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

COPY eslint.config.mjs semgrep-rules.yml ruff.toml run.mjs ./

ENV PATH="/opt/py/bin:/opt/reviewly/node_modules/.bin:${PATH}" \
    SEMGREP_SEND_METRICS=off \
    SEMGREP_ENABLE_VERSION_CHECK=0 \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/.cache

# Non-root: matches --user 10001:10001 in packages/review/src/sandbox.ts
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin reviewly
USER 10001:10001

ENTRYPOINT ["node", "/opt/reviewly/run.mjs"]
