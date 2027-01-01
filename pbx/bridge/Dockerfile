FROM node:22-slim AS node

FROM ubuntu:24.04
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates ffmpeg libstdc++6 > /dev/null \
 && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY package.json ./
COPY src ./src
# the same user as in the image of Asterisk: they share files
USER 2001
ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD node -e "fetch('http://127.0.0.1:8090/ws-auth').then(r => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))"
CMD ["node", "src/index.js"]
