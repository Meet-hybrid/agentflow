# Sandbox image for verifying js-function submissions (#214).
#
#   docker build -f services/executor/Dockerfile -t agentflow-executor .
#
# Run it only through `runJsFunctionTestsInContainer`, which adds the network,
# file system, capability, memory, CPU and process restrictions.
FROM node:22-alpine

RUN corepack enable
WORKDIR /app
COPY . .
# Only the shared package's production dependencies (QuickJS WebAssembly, zod).
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --filter @agentflow/shared \
 && rm -rf /root/.local/share/pnpm /root/.cache

USER 65534:65534
# The worker reads {spec, code, limits} on stdin and writes the report on stdout.
ENTRYPOINT ["node", "--permission", "--allow-fs-read=/app", "--max-old-space-size=64", \
  "--disable-warning=ExperimentalWarning", "/app/packages/shared/src/js-function-worker.ts"]
