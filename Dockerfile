# RoboVacuum Assistant without Cloudflare. For Docker or Podman; the commands are in docs/home.md.
# No digest (the fingerprint of one image) at "node:24-bookworm-slim", on purpose: a build with --pull gets the newest Node.js 24.
FROM docker.io/library/node:24-bookworm-slim AS build
WORKDIR /app/worker
COPY worker/package.json worker/package-lock.json worker/.npmrc ./
RUN npm ci
COPY worker/ ./
# wrangler, which builds the program, sends no usage statistics to Cloudflare then.
ENV WRANGLER_SEND_METRICS=false
RUN npm run build

FROM docker.io/library/node:24-bookworm-slim
# The list of trusted certificates, for https to Xiaomi.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/worker
COPY worker/package.json worker/package-lock.json worker/.npmrc ./
RUN npm ci --omit=dev && npm cache clean --force
COPY LICENSE worker/wrangler.jsonc ./
COPY worker/local/server.ts worker/local/robot.ts local/
COPY worker/scripts/xiaomi-login.ts worker/scripts/connection.ts worker/scripts/login-file.ts worker/scripts/make-password.ts worker/scripts/private-files.ts scripts/
COPY worker/src src
COPY worker/migrations migrations
COPY worker/public public
COPY --from=build /app/worker/dist dist
# Without the notice about a newer npm, which would only confuse here.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false
# TIMEZONE is empty on purpose: a container does not know the time zone of the home, so the program asks for it.
ENV NODE_ENV=production TIMEZONE="" ROBOVACUUM_DATA=/data HOST=0.0.0.0 PORT=8787
RUN mkdir -m 700 /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8787
CMD ["node", "local/server.ts"]
