FROM node:lts-alpine
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
COPY services ./services
COPY cli ./cli
RUN npm ci --no-audit --no-fund && mkdir -p /outbox && chown node /outbox
COPY scripts ./scripts
COPY db ./db
COPY fixtures ./fixtures
COPY docker/rabbitmq ./docker/rabbitmq
USER node
