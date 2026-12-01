FROM node:24-alpine

WORKDIR /app

# Copy only runtime engine + shared core + server (zero external npm deps)
COPY memtopic ./memtopic
COPY packages/memory-core ./packages/memory-core
COPY packages/memory-server ./packages/memory-server

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3847 \
    MEMORY_DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3847/api/health || exit 1

CMD ["node", "packages/memory-server/bin/http.mjs"]
