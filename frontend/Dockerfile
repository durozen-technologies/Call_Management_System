# Frontend (Next.js) image (staging). Build context: this folder (frontend/). Built by docker-compose.yml (profile "staging").
# NEXT_PUBLIC_API_BASE_URL is the address the BROWSER uses to reach the API; Next.js writes it into the page code at build time,
# so it is a build argument (default http://localhost:4000). No secret is baked in.

FROM node:24-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
ARG INTERNAL_BACKEND_URL=http://aicall-intel-backend:4000
ARG INTERNAL_STORAGE_URL=http://aicall-intel-rustfs:9000
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL} \
    INTERNAL_BACKEND_URL=${INTERNAL_BACKEND_URL} \
    INTERNAL_STORAGE_URL=${INTERNAL_STORAGE_URL}
RUN npm run build

FROM node:24-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
# The built app plus its packages (Next.js reads next.config.ts at start, which needs the TypeScript package).
COPY --from=build --chown=node:node /app ./
USER node
EXPOSE 3000
CMD ["npx", "next", "start", "--port", "3000"]
