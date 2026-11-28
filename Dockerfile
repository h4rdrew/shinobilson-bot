FROM node:24-bookworm-slim AS build

WORKDIR /app

# O postinstall do youtube-dl-exec verifica o Python e baixa o yt-dlp para Linux.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# Fixe a versão para evitar que o cache do npm ci preserve um extrator obsoleto.
ARG YT_DLP_VERSION=2026.11.23
RUN YOUTUBE_DL_HOST="https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" npm ci \
    && test "$(./node_modules/youtube-dl-exec/bin/yt-dlp --version)" = "${YT_DLP_VERSION}"

COPY tsconfig.json ./
COPY src ./src
RUN npm run build \
    && npm prune --omit=dev

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

USER node

CMD ["node", "dist/index.js"]
