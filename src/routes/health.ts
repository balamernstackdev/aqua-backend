import { Router } from 'express';
import { checkDatabaseConnection } from '../db/pool';

export const healthRouter = Router();

healthRouter.get('/', async (_req, res) => {
  const db = await checkDatabaseConnection();
  const statusCode = db.connected ? 200 : 503;

  if (!db.connected) {
    console.error('[health] database disconnected:', db.errorCode, db.dbHostKind, db.error);
  }

  res.status(statusCode).json({
    status: db.connected ? 'ok' : 'degraded',
    service: 'auro-water-api',
    database: db.connected ? 'connected' : 'disconnected',
    ...(db.connected
      ? {}
      : {
          errorCode: db.errorCode,
          dbHostKind: db.dbHostKind,
          reason: db.reason || 'Unable to reach PostgreSQL database from the API server.',
        }),
    timestamp: new Date().toISOString(),
  });
});
