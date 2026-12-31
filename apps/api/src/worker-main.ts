import { createServer } from "node:http";
import { loadWorkerConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { stellarGateway } from "./gateway.ts";
import { jsonLogger } from "./observability.ts";
import { metrics } from "./services/metrics.ts";
import { startWorker } from "./worker.ts";

const config = await loadWorkerConfig();
const db = createPool(config.DATABASE_URL);
await migrate(db);
const chain = stellarGateway(config);
const log = jsonLogger(config.LOG_LEVEL);
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.url !== "/metrics") {
    res.writeHead(404).end();
    return;
  }
  res
    .writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
    .end(metrics.renderPrometheus());
});
server.listen(Number(process.env.WORKER_METRICS_PORT ?? 8788), config.HOST);
const stop = startWorker({
  db,
  chain,
  events: chain.client,
  log,
  arbiterAddress: config.ARBITER_ADDRESS,
  email: config,
});
log.info({}, "worker started");
process.on("SIGTERM", async () => {
  server.close();
  await stop();
  void db.end().then(() => process.exit(0));
});
