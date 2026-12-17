import { Router } from 'express';
import { checkDatabaseConnection } from '../db/pool';

export const healthRouter = Router();

healthRouter.get('/', async (_req, res) => {
  const db = await checkDatabaseConnection();
  const statusCode = db.connected ? 200 : 503;

  res.status(statusCode).json({
    status: db.connected ? 'ok' : 'degraded',
    service: 'auro-water-api',
    database: db.connected ? 'connected' : 'disconnected',
    timestamp: new Date().toISOString(),
  });
});
