import { buildApp } from "./app.ts";
import { loadConfigWithSecrets } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { stellarGateway } from "./gateway.ts";
import { refreshKeys, secretsReader } from "./services/secretsManager.ts";
import { startWorker } from "./worker.ts";

const secrets = secretsReader(process.env);
const config = await loadConfigWithSecrets(process.env, secrets);
const rotation =
  secrets &&
  setInterval(() => {
    // Failed reads are audited by the provider. Retain the last valid snapshot.
    void refreshKeys(config, secrets.auth).catch(() => {});
  }, 30_000).unref();
const db = createPool(config.DATABASE_URL);
await migrate(db);
const chain = stellarGateway(config);
const app = buildApp({ config, db, chain });

// The worker runs in-process by default; set RUN_WORKER=0 to run it separately.
const stopWorker = config.RUN_WORKER
  ? startWorker({
      db,
      chain,
      events: chain.client,
      log: app.log,
      arbiterAddress: config.ARBITER_ADDRESS,
      email: config,
    })
  : () => {};

const shutdown = async () => {
  clearInterval(rotation);
  await stopWorker();
  await app.close();
  await db.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
