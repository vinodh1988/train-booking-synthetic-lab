FROM node:22-bookworm-slim
WORKDIR /app
COPY --chown=node:node server.js ./
COPY --chown=node:node public ./public
USER node
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
