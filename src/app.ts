import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env } from './config/env';
import { healthRouter } from './routes/health';
import { productsRouter } from './routes/products';
import { categoriesRouter } from './routes/categories';
import { brandsRouter } from './routes/brands';
import { enquiriesRouter } from './routes/enquiries';
import { authRouter } from './routes/auth';
import { ordersRouter } from './routes/orders';
import { sitemapRouter, llmsRouter } from './routes/sitemap';
import { adminRouter } from './routes/admin';
import { bannersRouter } from './routes/banners';
import { reviewsRouter } from './routes/reviews';
import { couponsRouter } from './routes/coupons';

const SCANNER_PATH_PATTERN =
  /(\/\.(env|git|hg|svn|DS_Store|htaccess)|wp-admin|wp-login|wp-content|xmlrpc\.php|phpmyadmin|phpinfo|\.php$|\.\.\/|%2e%2e)/i;

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers via Helmet
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    })
  );

  // Immediately reject common automated vulnerability scanner & path-traversal probes
  app.use((req: Request, res: Response, next: NextFunction) => {
    const rawUrl = req.originalUrl || req.url || '';
    if (SCANNER_PATH_PATTERN.test(rawUrl)) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }
    next();
  });

  const DEFAULT_ALLOWED_ORIGINS = [
    'https://aqua-one-sigma.vercel.app',
    ...(env.nodeEnv !== 'production'
      ? ['http://localhost:5172', 'http://127.0.0.1:5172', 'http://localhost:5173']
      : []),
  ];
  const allowedOrigins = Array.from(
    new Set(
      [...env.corsOrigin.split(','), ...DEFAULT_ALLOWED_ORIGINS]
        .map((o) => o.trim().replace(/\/+$/, ''))
        .filter((o) => Boolean(o) && o !== '*')
    )
  );

  app.use(
    cors((req, callback) => {
      // Razorpay Hosted Checkout returns via a top-level cross-site form POST
      // authenticated via HMAC signature verification (never browser cookies).
      if (req.path === '/api/orders/razorpay/callback') {
        callback(null, { origin: false, credentials: false });
        return;
      }

      const origin = req.header('Origin');
      const normalizedOrigin = origin ? origin.replace(/\/+$/, '') : '';
      if (!origin || allowedOrigins.includes(normalizedOrigin)) {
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

  // Global API rate limiter (protects against scraping floods & DoS while allowing normal browsing)
  const globalApiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) =>
      req.path === '/health' || req.path === '/orders/razorpay/callback',
    message: {
      error: 'Too many requests from this IP. Please wait a few minutes and try again.',
    },
  });
  app.use('/api', globalApiLimiter);

  // Larger JSON body limit ONLY for admin media/catalogue management routes;
  // strict 150kb limit for all public storefront endpoints to prevent payload-flood DoS.
  app.use('/api/admin', express.json({ limit: '5mb' }));
  app.use(express.json({ limit: '150kb' }));
  app.use(express.urlencoded({ extended: true, limit: '150kb' }));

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
  app.use('/api/admin', adminRouter);
  app.use('/sitemap.xml', sitemapRouter);
  app.use('/', llmsRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  // Global error handler — never expose internal stack traces or DB credentials
  app.use((err: Error & { code?: string; status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[API Error]', err.message);

    if (err.status === 413) {
      res.status(413).json({ error: 'Request payload is too large.' });
      return;
    }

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
