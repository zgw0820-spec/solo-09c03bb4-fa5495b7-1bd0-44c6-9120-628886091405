# 单一镜像：证书生成、接收端+管理网页、样例终端、自测均用它（不同 command）。
# 零第三方 npm 依赖，无需 npm install。
FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json ./
COPY scripts ./scripts
COPY server ./server
COPY terminal ./terminal
COPY test ./test

RUN chmod +x scripts/gen-certs.sh && mkdir -p /data

EXPOSE 8443 8080
CMD ["node", "server/src/server.js"]
