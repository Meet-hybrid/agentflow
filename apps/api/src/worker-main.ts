import { loadConfig } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { stellarGateway } from "./gateway.ts";
import { createLogger } from "./observability.ts";
import { startWorker } from "./worker.ts";

const config = loadConfig();
const db = createPool(config.DATABASE_URL);
await migrate(db);
const chain = stellarGateway(config);
const log = createLogger({ level: config.LOG_LEVEL, service: "worker" });
const stop = startWorker({
  db,
  chain,
  events: chain.client,
  log,
  arbiterAddress: config.ARBITER_ADDRESS,
});
log.info({ event: "worker_started" }, "worker started");
process.on("SIGTERM", () => {
  stop();
  void db.end().then(() => process.exit(0));
});
