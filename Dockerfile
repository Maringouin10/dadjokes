FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8002 \
    DATA_DIR=/data \
    AUTODOCK_MESH_IDENTITY=/data/autodock-mesh.json

# ffmpeg: Instagram videos (question + music)
RUN apk add --no-cache ffmpeg

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.js config.js notifications.js email-templates.js stats.js ads.js print.js seo.js themes.js turnstile.js moderation.js instagram.js music.js autodock_mesh.js autodock_actions.js quebec-jokes.js fallback-jokes.json ./
COPY public ./public
COPY fonts ./fonts

RUN mkdir -p /data && chown node:node /data
USER node

EXPOSE 8002
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8002/healthz || exit 1

CMD ["node", "server.js"]
