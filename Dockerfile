# Agent Office 3D — production image (MIT license, © Vitor Menoli + Hermes fork changes).
# Build the static UI + the local service, then run a minimal Node runtime.

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV AGENT_OFFICE_HOME=/data
# Pin the ingest token from the environment when provided (hex, 32+ chars).
COPY package.json package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
RUN mkdir -p /data
EXPOSE 4317
# OFFICE_ALLOWED_HOSTS: comma-separated public hostnames (defaults to office.nexxoia.com).
CMD ["sh", "-c", "node dist-server/server.mjs --host 0.0.0.0 --port 4317 --allow-remote $(echo \"$OFFICE_ALLOWED_HOSTS\" | tr ',' '\n' | sed 's/^/--allowed-host /' | tr '\n' ' ')"]
