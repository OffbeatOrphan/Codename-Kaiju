# ============================================================================
# Codename: Kaiju - Multi-stage Docker Build
# ============================================================================

# Codename: Kaiju's number: the publishing workflow passes the tag's (--build-arg VERSION=0.1.0, or 0.1.0-test.N).
# Without one the image says the package's number (src/version.ts).
ARG VERSION=

# Stage 1: Build the settings app (React 19, Vite 8, Tailwind 4). Every stage is on Node 24 LTS, as CI's check
FROM node:24-alpine AS ui-builder
WORKDIR /app/ui
COPY ui/package.json ui/package-lock.json* ./
RUN npm ci
COPY ui/ .
RUN npm run build

# Stage 2: Build the backend TypeScript
FROM node:24-alpine AS backend-builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# Stage 3: Production runtime
FROM node:24-alpine AS runtime
ARG VERSION=
LABEL org.opencontainers.image.title="Codename: Kaiju"
LABEL org.opencontainers.image.description="Self-hosted Usenet streaming for Stremio and other players"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.source="https://github.com/OffbeatOrphan/Codename-Kaiju"
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy built backend
COPY --from=backend-builder /app/dist ./dist

# Copy built UI
COPY --from=ui-builder /app/ui/dist ./ui/dist

# Create config directory (config.json is created at runtime by entrypoint)
RUN mkdir -p /app/config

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

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
