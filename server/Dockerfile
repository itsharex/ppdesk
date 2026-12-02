# 易连远程 EasyDesk 信令服务器
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=7788 \
    HOST=0.0.0.0 \
    DATA_FILE=/data/devices.json

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY index.js ./
COPY lib ./lib

RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node

EXPOSE 7788
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "index.js"]
