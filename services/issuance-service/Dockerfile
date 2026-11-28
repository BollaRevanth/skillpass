FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/issuance-service/package.json services/issuance-service/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --workspace @skillpass/shared --workspace @skillpass/issuance-service --include-workspace-root
COPY packages/shared packages/shared
COPY services/issuance-service services/issuance-service
RUN npm run build -w @skillpass/shared \
    && npm run prisma:generate -w @skillpass/issuance-service \
    && npm run build -w @skillpass/issuance-service
WORKDIR /app/services/issuance-service
RUN install -d -o node -g node /data/certs
USER node
EXPOSE 4002
CMD ["sh", "-c", "npm run prisma:deploy && exec node dist/index.js"]
