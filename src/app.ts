import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env';
import { healthRouter } from './routes/health';
import { productsRouter } from './routes/products';
import { categoriesRouter } from './routes/categories';
import { brandsRouter } from './routes/brands';
import { enquiriesRouter } from './routes/enquiries';
import { authRouter } from './routes/auth';
import { ordersRouter } from './routes/orders';
import { b2bRouter } from './routes/b2b';
import { sitemapRouter, llmsRouter } from './routes/sitemap';
import { adminRouter } from './routes/admin';
import { bannersRouter } from './routes/banners';
import { reviewsRouter } from './routes/reviews';
import { couponsRouter } from './routes/coupons';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(helmet());

  const DEFAULT_ALLOWED_ORIGINS = ['https://aqua-one-sigma.vercel.app'];
  const allowedOrigins = Array.from(
    new Set(
      [...env.corsOrigin.split(','), ...DEFAULT_ALLOWED_ORIGINS]
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )
  );

  app.use(
    cors((req, callback) => {
      // Razorpay Hosted Checkout returns via a top-level cross-site form POST
      // from api.razorpay.com / checkout.razorpay.com. It is authenticated via
      // HMAC signature verification (never browser cookies), so never reject it
      // in CORS middleware.
      if (req.path === '/api/orders/razorpay/callback') {
        callback(null, { origin: false, credentials: false });
        return;
      }

      const origin = req.header('Origin');
      const normalizedOrigin = origin ? origin.replace(/\/+$/, '') : '';
      if (
        !origin ||
        allowedOrigins.includes('*') ||
        allowedOrigins.includes(normalizedOrigin)
      ) {
        callback(null, {
          origin: true,
          methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Authorization'],
          credentials: true,
        });
        return;
      }
      callback(null, { origin: false });
    })
  );

  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use('/api/health', healthRouter);
  app.use('/api/banners', bannersRouter);
  app.use('/api/reviews', reviewsRouter);
  app.use('/api/coupons', couponsRouter);
  app.use('/api/products', productsRouter);
  app.use('/api/categories', categoriesRouter);
  app.use('/api/brands', brandsRouter);
  app.use('/api/enquiries', enquiriesRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/orders', ordersRouter);
  // app.use('/api/b2b-requests', b2bRouter);
  app.use('/api/admin', adminRouter);
  app.use('/sitemap.xml', sitemapRouter);
  app.use('/', llmsRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Global error handler — never expose internal stack traces or DB credentials
  app.use((err: Error & { code?: string }, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[API Error]', err.message);

    // Handle PostgreSQL connectivity issues honestly
    if (
      err.message.includes('DATABASE_URL is not configured') ||
      err.code === 'ECONNREFUSED' ||
      err.code === 'ENOTFOUND' ||
      err.code === 'EAI_AGAIN' ||
      err.code === 'ETIMEDOUT' ||
      err.code === 'ECONNRESET' ||
      err.code === '28P01' ||
      err.code === '3D000'
    ) {
      res.status(503).json({
        error: 'The catalogue database is currently unavailable. Please try again later or check server configuration.',
      });
      return;
    }

    res.status(500).json({
      error: 'An unexpected server error occurred. Please try again.',
    });
  });

  return app;
}
