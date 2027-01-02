# Development only. The production frontend/Dockerfile serves static assets.
FROM node:20.19.6-slim AS base

ENV NODE_ENV=development \
    CI=true

WORKDIR /app

COPY --chown=node:node frontend/package.json frontend/package-lock.json /app/
RUN npm ci --legacy-peer-deps --include=dev \
    && chown node:node /app/node_modules

# Never copy host node_modules or local environment files over the clean install.
COPY --chown=node:node frontend/src /app/src
COPY --chown=node:node frontend/public /app/public
COPY --chown=node:node frontend/types /app/types
COPY --chown=node:node frontend/index.html frontend/sw.template.js frontend/vite.config.ts frontend/nitro.config.ts frontend/tsconfig*.json /app/

# Vite writes its development cache under node_modules.
USER node
EXPOSE 5173
CMD ["npm", "run", "dev"]
