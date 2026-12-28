# Image of the published API. publicar.sh builds it from a clean copy of one commit, never from a working folder.
FROM node:24-alpine AS build
# publicar.sh deletes what a build leaves behind by this label.
LABEL memora-api=build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npx tsc && npm prune --omit=dev --no-audit --no-fund

FROM node:24-alpine
LABEL memora-api=build
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/src ./dist/src
USER node
CMD ["node", "dist/src/server.js"]
