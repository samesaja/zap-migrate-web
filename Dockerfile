FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY site ./site

USER node

EXPOSE 8080

CMD ["node", "server.js"]
