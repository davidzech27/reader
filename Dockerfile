# Reader: one container with the app (Bun) and the headless Chromium it uses to read pages.
# The Playwright image ships Chromium and its system libraries; the tag must match the pinned playwright version.
FROM mcr.microsoft.com/playwright:v1.63.0-noble

COPY --from=oven/bun:1.4 /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile || bun install --production
COPY . .
RUN mkdir -p .cache && chown -R pwuser:pwuser /app

USER pwuser
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
CMD ["bun", "app.ts"]
