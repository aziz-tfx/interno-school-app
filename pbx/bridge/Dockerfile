FROM node:22-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json ./
COPY src ./src
# the same user as in the image of Asterisk: they share files
USER 2001
ENV NODE_ENV=production
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD wget -qO- http://127.0.0.1:8090/ws-auth 2>&1 | grep -q 403
CMD ["node", "src/index.js"]
