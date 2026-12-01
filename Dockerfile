FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache samba-client \
    && mkdir /state /local-recordings \
    && chown node:node /state /local-recordings
COPY --chown=node:node server.mjs storage.mjs capture.mjs live-stream.mjs delivery.mjs ./
COPY --chown=node:node public/ ./public/
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
