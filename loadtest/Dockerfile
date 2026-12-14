# App image for the scalability tests. Build from the project root:
#   docker build -f loadtest/Dockerfile -t watchparty-lt .
FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY server ./server
COPY public ./public
CMD ["node", "server/index.js"]
