# Reader: one container with the app (Bun) and the headless Chromium it uses to read pages.
FROM oven/bun:1.4

WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile || bun install --production
# Only the headless Chromium build and the system libraries it needs (version follows the pinned playwright package).
RUN bunx playwright install --with-deps --only-shell chromium && rm -rf /var/lib/apt/lists/*
COPY . .
RUN mkdir -p .cache && chown -R bun:bun /app

USER bun
ENV NODE_ENV=production PORT=8787
EXPOSE 8787
CMD ["bun", "app.ts"]
