FROM node:20-alpine

WORKDIR /app

# 零依赖，无需 npm install
COPY package.json ./
COPY server.mjs ./
COPY src ./src

ENV PORT=8080 HOST=0.0.0.0
EXPOSE 8080

# 用非 root 用户运行
USER node

CMD ["node", "server.mjs"]
