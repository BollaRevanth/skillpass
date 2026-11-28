FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/verification-service/package.json services/verification-service/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --workspace @skillpass/shared --workspace @skillpass/verification-service --include-workspace-root
COPY packages/shared packages/shared
COPY services/verification-service services/verification-service
RUN npm run build -w @skillpass/shared \
    && npm run prisma:generate -w @skillpass/verification-service \
    && npm run build -w @skillpass/verification-service
WORKDIR /app/services/verification-service
USER node
EXPOSE 4003
CMD ["sh", "-c", "npm run prisma:deploy && exec node dist/index.js"]
