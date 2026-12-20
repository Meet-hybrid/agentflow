import { buildApp } from "./app.ts";
import { loadConfigWithSecrets } from "./config.ts";
import { migrate } from "./db/migrate.ts";
import { createPool } from "./db/pool.ts";
import { stellarGateway } from "./gateway.ts";
import { startWorker } from "./worker.ts";

const { config, sep10Keyring } = await loadConfigWithSecrets(process.env, {
  audit: (event) => {
    process.stdout.write(`${JSON.stringify({ component: "secrets-audit", ...event })}\n`);
  },
});
const db = createPool(config.DATABASE_URL);
await migrate(db);
const chain = stellarGateway(config);
const app = buildApp({ config, db, chain, sep10Keyring });

// Trigger zero-downtime operator key rotation on SIGHUP without restarting the API.
process.on("SIGHUP", () => {
  void sep10Keyring
    .rotate(undefined, "signal:SIGHUP")
    .then((result) => app.log.info({ ...result }, "operator secret rotation completed"))
    .catch((err: unknown) =>
      app.log.error({ err: String(err) }, "operator secret rotation failed"),
    );
});

// The worker runs in-process by default; set RUN_WORKER=0 to run it separately.
const stopWorker =
  process.env.RUN_WORKER === "0"
    ? () => {}
    : startWorker({
        db,
        chain,
        events: chain.client,
        log: app.log,
        arbiterAddress: config.ARBITER_ADDRESS,
      });

const shutdown = async () => {
  stopWorker();
  await app.close();
  await db.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
