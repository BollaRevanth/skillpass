FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/mock-providers/package.json services/mock-providers/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --workspace @skillpass/shared --workspace @skillpass/mock-providers --include-workspace-root
COPY packages/shared packages/shared
COPY services/mock-providers services/mock-providers
RUN npm run build -w @skillpass/shared \
    && npm run build -w @skillpass/mock-providers
WORKDIR /app/services/mock-providers
USER node
EXPOSE 4004
CMD ["node", "dist/index.js"]
