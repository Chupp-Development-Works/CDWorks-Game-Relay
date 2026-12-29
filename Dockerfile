FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ws.js games.js loadtest.js ./
RUN mkdir data && chown node:node data
USER node
ENV PORT=8787 GAMES_FILE=/app/data/games.json
EXPOSE 8787
VOLUME /app/data
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
CMD ["node", "server.js"]
