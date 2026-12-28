FROM node:24-bookworm-slim AS node-runtime
RUN npm install --global pnpm@11.25.0

FROM node-runtime AS build
WORKDIR /build
COPY . .
RUN set -eu; \
    npm install --global "$(node -p 'require("./package.json").packageManager')"; \
    pnpm install --frozen-lockfile; \
    pnpm --filter @cloud-opencode/runtime-agent exec esbuild src/main.ts \
      --bundle --platform=node --target=node24 --format=esm \
      --banner:js="import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" \
      --outfile=/opt/cloud-opencode/runtime-agent.mjs; \
    version="$(pnpm exec tsx -e "import { FIXED_OPENCODE_VERSION } from './packages/opencode-adapter/src/auth.ts'; console.log(FIXED_OPENCODE_VERSION)")"; \
    test -n "$version"; \
    archive="$(npm pack --silent --pack-destination /tmp "@opencode/cli-linux-x64-baseline@$version")"; \
    tar -xzf "/tmp/$archive" -C /opt/cloud-opencode --strip-components=2 package/bin/opencode; \
    rm "/tmp/$archive"; \
    actual="$(/opt/cloud-opencode/opencode --version)"; \
    test "$(printf '%s' "$actual" | sed -E 's/^opencode[[:space:]]+v?//')" = "$version"; \
    rm -rf /build/node_modules /build/apps /build/packages /root/.npm /root/.local/share/pnpm/store

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates curl gh git git-lfs jq pkg-config \
        python-is-python3 python3 python3-venv ripgrep unzip wget zip \
    && rm -rf /var/lib/apt/lists/*

# The official Node distribution includes npm; keep the matching pnpm alongside it.
COPY --from=node-runtime /usr/local/ /usr/local/

# Pin and verify the mise binary used for optional project-specific toolchains.
ARG MISE_VERSION=2026.12.20
ARG MISE_SHA256=8136a942406dbe008a5766ee59b796b043ea309aa2836b21b6c0c31eb3fd1144
RUN curl -fsSL "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-x64" -o /usr/local/bin/mise \
    && echo "${MISE_SHA256}  /usr/local/bin/mise" | sha256sum -c - \
    && chmod 0755 /usr/local/bin/mise \
    && python3 -m venv /opt/uv \
    && /opt/uv/bin/pip install --no-cache-dir 'uv==0.9.18' \
    && ln -s /opt/uv/bin/uv /usr/local/bin/uv \
    && mkdir -p /opt/mise/shims \
    && chmod 1777 /opt/mise /opt/mise/shims
ENV MISE_DATA_DIR=/opt/mise
ENV PATH=/opt/mise/shims:$PATH
COPY --chmod=0755 runtime-image/runtime-agent /usr/local/bin/runtime-agent
RUN --mount=from=build,source=/opt/cloud-opencode,target=/opt/cloud-opencode \
    ln -s /opt/cloud-opencode/opencode /usr/local/bin/opencode \
    && opencode --version \
    && git --version \
    && node --version && npm --version && pnpm --version \
    && python3 --version && uv --version && mise --version && gh --version \
    && python3 -m venv /tmp/runtime-venv \
    && /tmp/runtime-venv/bin/python -c 'print("python venv ok")' \
    && printf 'int main(void) { return 0; }\n' | cc -x c - -o /tmp/runtime-smoke \
    && /tmp/runtime-smoke \
    && rm -rf /tmp/runtime-venv /tmp/runtime-smoke \
    && node --input-type=module -e 'await import("/opt/cloud-opencode/runtime-agent.mjs")'
COPY --from=build /opt/cloud-opencode /opt/cloud-opencode
