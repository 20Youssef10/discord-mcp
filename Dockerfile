# Build stage: compile nothing, bundle each app with esbuild from the TypeScript sources.
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps ./apps
COPY packages ./packages
COPY tsconfig.json ./
RUN npm ci && npm run build

# Runtime stage: production dependencies only (the bundles keep third-party packages external).
FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps ./apps
COPY packages ./packages
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/apps/mcp-http/dist ./apps/mcp-http/dist
COPY --from=build /app/apps/mcp-stdio/dist ./apps/mcp-stdio/dist
COPY --from=build /app/apps/discord-gateway/dist ./apps/discord-gateway/dist
RUN mkdir -p /data && chown node:node /data
USER node
ENV STORAGE_PATH=/data/discord-mcp.sqlite
EXPOSE 3000
CMD ["node", "apps/mcp-http/dist/index.js"]
