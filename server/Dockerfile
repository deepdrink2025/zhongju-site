# 中聚人力电子名片服务端
FROM node:24-alpine

WORKDIR /app

# 先装依赖（利用分层缓存）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY fonts ./fonts
COPY src ./src
# 初始化脚本（首个主管理员、归属迁移）；deploy.sh 通过 exec 调用
COPY sql ./sql

# 部署机曾以 0600 检出部分代码和字体。只调整镜像中的应用文件，保持 root 所有。
RUN chmod -R a+rX,go-w package.json fonts src sql

ENV NODE_ENV=production \
    PORT=8787

USER node
# 在替换线上容器前，用实际运行账户检查 API、任务模块及 PDF 字体。
RUN node --input-type=module -e "import './src/app.js'; import './src/activities/worker.js'; import { accessSync, constants } from 'node:fs'; accessSync('fonts/NotoSerifSC-Regular.otf', constants.R_OK)"
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/api/health || exit 1

CMD ["node", "src/index.js"]
