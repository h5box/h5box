# The browsers of the browser tests (tests/e2e), with Playwright, for a machine
# that has none of its own: Chromium alone (the first stage), or all three.
#
#   docker build -t h5box-playwright:1.63 --target chromium - < tests/e2e/Dockerfile
#   docker build -t h5box-playwright:1.63-all - < tests/e2e/Dockerfile
#
# h5box-node:22 is the official node:22-slim under the project's prefix
# (docker pull node:22-slim && docker tag node:22-slim h5box-node:22). In a
# container of the image, with a checkout as the working directory:
# `node tests/e2e/run.mjs`, with BROWSER=firefox or webkit for the other two
# (NODE_PATH has Playwright).
FROM h5box-node:22 AS chromium
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN mkdir -p /opt/pw && cd /opt/pw && npm init -y >/dev/null \
 && npm install --no-audit --no-fund playwright@1.63.0 \
 && npx playwright install --with-deps chromium \
 && chmod -R a+rX /ms-playwright /opt/pw && rm -rf /var/lib/apt/lists/* /root/.npm
ENV NODE_PATH=/opt/pw/node_modules

FROM chromium
RUN cd /opt/pw && npx playwright install --with-deps firefox webkit \
 && chmod -R a+rX /ms-playwright && rm -rf /var/lib/apt/lists/* /root/.npm
