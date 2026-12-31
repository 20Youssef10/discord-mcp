# Build stage: compile nothing, bundle each app with esbuild from the TypeScript sources.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
COPY apps ./apps
COPY packages ./packages
COPY tsconfig.json ./
RUN npm ci && npm run build

# Runtime stage: production dependencies only (the bundles keep third-party packages external).
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
ENV NODE_ENV=production
ENV MCP_HTTP_HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/discord-gateway/package.json ./apps/discord-gateway/package.json
COPY apps/mcp-http/package.json ./apps/mcp-http/package.json
COPY apps/mcp-stdio/package.json ./apps/mcp-stdio/package.json
COPY packages/analytics/package.json ./packages/analytics/package.json
COPY packages/audit/package.json ./packages/audit/package.json
COPY packages/automation/package.json ./packages/automation/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY packages/core/package.json ./packages/core/package.json
COPY packages/discord-gateway/package.json ./packages/discord-gateway/package.json
COPY packages/discord-rest/package.json ./packages/discord-rest/package.json
COPY packages/mcp/package.json ./packages/mcp/package.json
COPY packages/observability/package.json ./packages/observability/package.json
COPY packages/policy/package.json ./packages/policy/package.json
COPY packages/runtime/package.json ./packages/runtime/package.json
COPY packages/storage/package.json ./packages/storage/package.json
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/apps/mcp-http/dist ./apps/mcp-http/dist
COPY --from=build /app/apps/mcp-stdio/dist ./apps/mcp-stdio/dist
COPY --from=build /app/apps/discord-gateway/dist ./apps/discord-gateway/dist
RUN mkdir -p /data && chown node:node /data
USER node
ENV STORAGE_PATH=/data/discord-mcp.sqlite
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MCP_HTTP_PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/mcp-http/dist/index.js"]
