FROM node:24-alpine AS builder
RUN apk add --no-cache gcc musl-dev
COPY server/ds-scan.c /tmp/ds-scan.c
COPY server/ds-hash.c /tmp/ds-hash.c
RUN gcc -O2 -Wall -Wextra -pthread /tmp/ds-scan.c -o /tmp/ds-scan && \
    gcc -O3 -Wall -Wextra -pthread /tmp/ds-hash.c -o /tmp/ds-hash

FROM node:24-alpine

LABEL org.opencontainers.image.source="https://github.com/joshjarm/DriveShelf" \
      org.opencontainers.image.title="DriveShelf" \
      org.opencontainers.image.description="Drive inventory, bay and RAID pool planner, with an optional small server that shares your data across devices."

WORKDIR /app
COPY index.html ./
COPY server/ ./server/
COPY --from=builder /tmp/ds-scan ./server/ds-scan
COPY --from=builder /tmp/ds-hash ./server/ds-hash
RUN rm -f ./server/ds-scan.c ./server/ds-hash.c

ENV PORT=8484 \
    DATA_DIR=/data \
    SCAN_DIR=/scan \
    UV_THREADPOOL_SIZE=32 \
    NODE_ENV=production

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8484
VOLUME /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8484/api/health || exit 1

CMD ["node", "server/server.js"]
