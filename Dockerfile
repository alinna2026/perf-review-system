FROM node:20-alpine

LABEL maintainer="内部绩效系统"

WORKDIR /app

# 只拷贝运行必需的代码，镜像体积小、启动快
COPY server.js ./server.js
COPY public ./public

# 数据目录挂载出来，容器删了数据还在
RUN mkdir -p /app/data /app/data/backup

ENV NODE_ENV=production
ENV PORT=3000
ENV TZ=Asia/Shanghai

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:3000/ > /dev/null || exit 1

CMD ["node", "server.js"]