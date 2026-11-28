FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/workflow-service/package.json services/workflow-service/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --workspace @skillpass/shared --workspace @skillpass/workflow-service --include-workspace-root
COPY packages/shared packages/shared
COPY services/workflow-service services/workflow-service
RUN npm run build -w @skillpass/shared \
    && npm run prisma:generate -w @skillpass/workflow-service \
    && npm run build -w @skillpass/workflow-service
WORKDIR /app/services/workflow-service
USER node
EXPOSE 4001
CMD ["sh", "-c", "npm run prisma:deploy && exec node dist/index.js"]
