import { createApp } from './app';
import { env } from './config/env';
import { closePool } from './db/pool';

const app = createApp();

const server = app.listen(env.port, () => {
  console.log(`[auro-water-api] listening on http://localhost:${env.port} (${env.nodeEnv})`);
});

async function shutdown(signal: string) {
  console.log(`[auro-water-api] received ${signal}, shutting down...`);
  server.close(async () => {
    await closePool();
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
