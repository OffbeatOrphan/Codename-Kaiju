# ============================================================================
# Codename: Kaiju - Multi-stage Docker Build
# ============================================================================

# Codename: Kaiju's number: the publishing workflow passes the tag's (--build-arg VERSION=0.1.0, or 0.1.0-test.N).
# Without one the image says the package's number (src/version.ts).
ARG VERSION=

# Every base image is named by its tag and its fingerprint (the multi-platform index's sha256), so a moved tag changes
# nothing here; a newer base comes only with a new fingerprint. No npm install runs a package's own scripts.

# Stage 1: Build the settings app (React 19, Vite 8, Tailwind 4). Every stage is on Node 24 LTS, as CI's check
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS ui-builder
WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json* ./
RUN npm ci --ignore-scripts
COPY ui/ .
# The modules the pages share with the server (ui/src/app/biome.ts, and the Rate limits section with what it imports)
COPY src/biome/ /app/src/biome/
COPY src/indexers/rateLimits.ts /app/src/indexers/
COPY src/config/fixedValues.ts /app/src/config/
RUN npm run build && find dist -name '*.map' -exec rm -f {} +

# Stage 2: Build the backend TypeScript
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS backend-builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && find dist -name '*.map' -exec rm -f {} +

# Stage 3: Build the Yamata Reactor, the program that talks to the Usenet provider. On Alpine Rust builds one static
# program on musl. The image's Rust is the one distributor/rust-toolchain.toml names.
FROM rust:1.100.1-alpine3.25@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32 AS reactor-builder
# Its TLS and zstd are C, compiled here
RUN apk add --no-cache musl-dev cmake make
WORKDIR /src/reactor
# Every package it uses, built on a stand-in for its own source: kept until one of these files changes
COPY distributor/Cargo.toml distributor/Cargo.lock ./
COPY distributor/vendor/ ./vendor/
COPY distributor/providers/ ./providers/
COPY distributor/crates/core/ ./crates/core/
COPY distributor/crates/archive/ ./crates/archive/
COPY distributor/crates/nntp/ ./crates/nntp/
COPY distributor/crates/stream/ ./crates/stream/
COPY distributor/crates/reactor/Cargo.toml ./crates/reactor/
RUN mkdir crates/reactor/src && touch crates/reactor/src/lib.rs && echo 'fn main() {}' > crates/reactor/src/main.rs \
  && cargo build --release --locked -p reactor
COPY distributor/crates/reactor/src/ ./crates/reactor/src/
# touch: the copied files keep their older dates, and Cargo would take the stand-in's build for theirs
RUN find crates/reactor/src -name '*.rs' -exec touch {} + && cargo build --release --locked -p reactor \
  && install -D target/release/kaiju-distributor /app/kaiju-distributor

# Stage 4: Production runtime
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
ARG VERSION=
LABEL org.opencontainers.image.title="Codename: Kaiju"
LABEL org.opencontainers.image.description="Self-hosted Usenet streaming for Stremio and other players"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.source="https://github.com/OffbeatOrphan/Codename-Kaiju"
WORKDIR /app

# Apply Alpine security fixes for base runtime packages while upstream node:24-alpine still ships older versions.
RUN apk upgrade --no-cache

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
  && rm -rf \
    /usr/local/lib/node_modules/npm \
    /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm \
    /usr/local/bin/npx \
    /usr/local/bin/corepack \
    /usr/local/bin/yarn \
    /usr/local/bin/yarnpkg \
    /opt/yarn* \
    /root/.npm

# Copy built backend
COPY --from=backend-builder /app/dist ./dist

# Copy built UI
COPY --from=ui-builder /app/ui/dist ./ui/dist

# Copy built Yamata Reactor: Codename: Kaiju starts and stops it
COPY --from=reactor-builder /app/kaiju-distributor /app/kaiju-distributor

# Create config directory owned by node:node (1000:1000, matching docker-compose's default user)
RUN mkdir -p /app/config && chown -R node:node /app/config && chmod 0700 /app/config

# Copy entrypoint script
COPY scripts/docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# Default environment
ENV NODE_ENV=production
ENV PORT=1337
# The number Codename: Kaiju says it is (src/version.ts reads it): empty without a VERSION build argument.
ENV CODENAME_KAIJU_VERSION=${VERSION}

EXPOSE 1337

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:1337/health || exit 1

USER node

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
