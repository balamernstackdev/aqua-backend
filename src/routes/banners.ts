import { Router, Request, Response, NextFunction } from 'express';
import { getHomepageBanners } from '../services/banners';

export const bannersRouter = Router();

// GET /api/banners — public active homepage hero banners
bannersRouter.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await getHomepageBanners(true);
    res.json({ items: data.items, updatedAt: data.updatedAt });
  } catch (err) {
    next(err);
  }
});
