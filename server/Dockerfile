FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node http.ts ./
COPY --chown=node:node gateway/ ./gateway/
COPY --chown=node:node projects/ ./projects/
COPY --chown=node:node users/ ./users/
USER node
