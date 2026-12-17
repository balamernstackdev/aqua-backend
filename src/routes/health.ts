import { Router } from 'express';
import { checkDatabaseConnection } from '../db/pool';

export const healthRouter = Router();

healthRouter.get('/', async (_req, res) => {
  const db = await checkDatabaseConnection();
  const statusCode = db.connected ? 200 : 503;

  if (!db.connected) {
    console.error('[health] database disconnected:', db.error);
  }

  res.status(statusCode).json({
    status: db.connected ? 'ok' : 'degraded',
    service: 'auro-water-api',
    database: db.connected ? 'connected' : 'disconnected',
    ...(db.connected
      ? {}
      : {
          reason:
            db.error === 'DATABASE_URL is not set'
              ? 'DATABASE_URL environment variable is not configured on the server.'
              : 'Unable to reach PostgreSQL database from the API server.',
        }),
    timestamp: new Date().toISOString(),
  });
});
