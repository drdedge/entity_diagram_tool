FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && find node_modules -type f \( -name '*.md' -o -name '*.map' -o -name '*.ts' -o -name '*.cts' -o -name '*.mts' \) -delete

FROM alpine:3.22
RUN apk add --no-cache nodejs && mkdir /data && chown 10001:10001 /data
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json LICENSE ./
COPY schemas ./schemas
COPY themes ./themes
COPY templates ./templates
COPY samples ./samples
COPY src ./src
COPY server ./server
COPY web ./web
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8321 DATA_DIR=/data
USER 10001:10001
VOLUME /data
EXPOSE 8321
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -q -O /dev/null "http://127.0.0.1:$PORT/healthz" || exit 1
CMD ["node", "server/index.mjs"]
