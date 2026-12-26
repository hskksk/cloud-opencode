FROM node:24-bookworm-slim AS build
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

FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*
COPY --chmod=0755 runtime-image/runtime-agent /usr/local/bin/runtime-agent
RUN --mount=from=build,source=/opt/cloud-opencode,target=/opt/cloud-opencode \
    ln -s /opt/cloud-opencode/opencode /usr/local/bin/opencode \
    && opencode --version \
    && git --version \
    && node --input-type=module -e 'await import("/opt/cloud-opencode/runtime-agent.mjs")'
COPY --from=build /opt/cloud-opencode /opt/cloud-opencode
