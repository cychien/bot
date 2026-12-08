FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS build
ARG PNPM_VERSION=11.21.0
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /src
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM caddy:2.10-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
COPY .preview/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /src/dist /srv
