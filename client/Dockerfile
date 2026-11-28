FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY client/package.json client/
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --workspace @skillpass/client --include-workspace-root
COPY client client
RUN npm run build -w @skillpass/client \
    && install -d -o node -g node /app/node_modules/.vite-temp
WORKDIR /app/client
USER node
EXPOSE 5173
CMD ["node", "../node_modules/vite/bin/vite.js", "preview", "--host", "0.0.0.0", "--port", "5173", "--strictPort"]
