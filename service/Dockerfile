# Build from the repository root: docker compose -f service/docker-compose.yml build
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY src src
COPY api api
COPY service service
RUN npx vite build -c service/vite.config.ts

FROM node:24-slim
# The coach's model: Claude Code, signed in with CLAUDE_CODE_OAUTH_TOKEN
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
  && npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.332
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist-service ./
RUN echo '{"type":"module"}' > package.json
USER node
CMD ["node", "main.js"]
