FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY db ./db
COPY contracts ./contracts
COPY api-manifest.yaml ./

RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

WORKDIR /app

COPY --from=build --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/dist ./dist
COPY --from=build --chown=1000:1000 /app/db ./db
COPY --from=build --chown=1000:1000 /app/contracts ./contracts
COPY --from=build --chown=1000:1000 /app/api-manifest.yaml ./
COPY --chown=1000:1000 package.json ./

# Remove bundled npm/npx/corepack from runtime image to eliminate npm-toolchain CVEs.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

ENV NODE_ENV=production
ENV PORT=8090

EXPOSE 8090

USER 1000:1000

CMD ["node", "dist/server.js"]
