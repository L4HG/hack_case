FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Зависимости отдельным слоем — пересобирается только при изменении package*.json
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js cases.js teams.js ./
COPY public ./public

# Каталог данных создаётся заранее и отдаётся node: контейнер работает не от root,
# а том монтируется сюда через DATA_DIR.
RUN mkdir -p /data && chown -R node:node /data /app
USER node

EXPOSE 3000

# Healthcheck ходит в тот же /healthz, что и docker-compose — без curl, его нет в alpine
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "server.js"]
