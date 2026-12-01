# Build stage: compile the TypeScript sources (server + browser script) to dist/.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.client.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

# Runtime stage: production dependencies and the compiled server only.
FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist/src ./dist/src

# All state (SQLite incl. API key and SMTP password) lives in DATA_DIR: mount a volume there.
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
VOLUME ["/data"]

USER node
EXPOSE 3000

# Run node directly (not "npm start"), so SIGTERM reaches the app and it shuts down cleanly.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/src/server.js"]
