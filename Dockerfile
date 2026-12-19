FROM node:22-slim

ENV NODE_ENV=production \
    PORT=20128 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js auth.js v1.js admin.js ./
COPY open-sse ./open-sse
COPY public ./public
COPY src ./src

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 20128

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 20128) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
