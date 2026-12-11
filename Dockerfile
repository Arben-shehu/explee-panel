# Build the React app, then ship only the server (no runtime dependencies) and web/dist.
FROM node:24-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY jsconfig.json components.json ./
COPY web ./web
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY server ./server
COPY --from=web /app/web/dist ./web/dist
USER node
EXPOSE 4180
CMD ["node", "server/index.js"]
