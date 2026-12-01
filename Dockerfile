FROM node:22-alpine
WORKDIR /app
COPY --chown=node:node server.mjs ./
RUN mkdir /state && chown node:node /state
USER node
EXPOSE 8787
CMD ["node", "server.mjs"]
