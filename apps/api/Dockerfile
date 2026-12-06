FROM node:24-alpine AS build
WORKDIR /repo
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN npm install -g corepack@latest && corepack enable pnpm

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @warehouse/api...

COPY packages/shared packages/shared
COPY apps/api apps/api

RUN pnpm --filter @warehouse/api exec esbuild src/server.ts \
  --bundle \
  --platform=node \
  --target=node24 \
  --format=esm \
  --external:pg \
  --external:fastify \
  --external:@fastify/cors \
  --external:fastify-type-provider-zod \
  --external:drizzle-orm \
  --external:zod \
  --outfile=dist/server.js

RUN pnpm --filter @warehouse/api --prod deploy /prod/api && \
  cp -r apps/api/dist /prod/api/dist && \
  cp -r apps/api/drizzle /prod/api/drizzle

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

COPY --from=build --chown=node:node /prod/api/package.json ./package.json
COPY --from=build --chown=node:node /prod/api/node_modules ./node_modules
COPY --from=build --chown=node:node /prod/api/dist ./dist
COPY --from=build --chown=node:node /prod/api/drizzle ./drizzle

USER node
EXPOSE 3001
CMD ["node", "dist/server.js"]
