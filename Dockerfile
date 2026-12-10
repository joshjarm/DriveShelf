FROM node:24-alpine

LABEL org.opencontainers.image.source="https://github.com/joshjarm/DriveShelf" \
      org.opencontainers.image.title="DriveShelf" \
      org.opencontainers.image.description="Drive inventory, bay and RAID pool planner, with an optional small server that shares your data across devices."

WORKDIR /app
COPY index.html ./
COPY server/ ./server/

ENV PORT=8484 \
    DATA_DIR=/data \
    SCAN_DIR=/scan \
    UV_THREADPOOL_SIZE=16 \
    NODE_ENV=production

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8484
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8484/api/health || exit 1

CMD ["node", "server/server.js"]
