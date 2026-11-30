# Backend API image (staging). Build context: this folder (backend/). Built by docker-compose.yml (profile "staging").
# Two stages: compile the TypeScript, then ship only the compiled code and the production packages.
# No secret is baked in: all settings (database, JWT, storage, Redis) arrive as environment variables from docker-compose.yml.

FROM node:24-slim AS build
WORKDIR /app
ARG CACHEBUST=20261130_05
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:24-slim AS runtime
WORKDIR /app
ARG CACHEBUST=20261130_05
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# The "node" user already exists in the official image: never run the API as root.
USER node
EXPOSE 4000
CMD ["node", "dist/server.js"]

