FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache samba-client ffmpeg \
    && mkdir /state /local-recordings \
    && chown node:node /state /local-recordings
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node local.mjs server.mjs storage.mjs capture.mjs live-stream.mjs delivery.mjs playback.mjs ./
COPY --chown=node:node public/ ./public/
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
