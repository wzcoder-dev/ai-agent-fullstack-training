# syntax=docker/dockerfile:1

# ==============================================================================
# Stage 1: Builder - 安装完整依赖并编译 TypeScript
# ==============================================================================
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# 先仅复制依赖清单，最大化复用依赖层缓存
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 再复制源码并编译
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ==============================================================================
# Stage 2: Runtime - 仅保留生产依赖、编译产物与非 root 用户运行
# ==============================================================================
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    AGENT_HOST=0.0.0.0 \
    AGENT_PORT=8080 \
    AGENT_DATA_DIR=/app/data

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --from=builder /app/dist ./dist

# 准备数据目录并切换为非 root 用户 node 运行
RUN install -d -o node -g node /app/data

USER node

EXPOSE 8080

CMD ["node", "dist/server.js"]
