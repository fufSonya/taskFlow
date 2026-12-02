FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node gateway/ ./gateway/
COPY --chown=node:node projects/index.ts ./projects/index.ts
COPY --chown=node:node projects/002-tasks.sql ./projects/002-tasks.sql
USER node
