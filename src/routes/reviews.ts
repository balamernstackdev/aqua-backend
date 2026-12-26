import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool';
import { getSessionFromRequest } from '../utils/auth';
import { sanitizeMultiline, sanitizeText } from '../utils/sanitize';

export const reviewsRouter = Router();

const reviewSubmitLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many review submissions. Please try again shortly.' },
});

const submitReviewSchema = z.object({
  reviewerName: z.string().trim().min(2, 'Please enter your name.').max(120),
  reviewerLocation: z.string().trim().max(120).optional().default(''),
  rating: z.number().int().min(1).max(5),
  title: z.string().trim().max(160).optional().default(''),
  comment: z
    .string()
    .trim()
    .min(10, 'Please share at least 10 characters in your review.')
    .max(2000),
});

// GET /api/reviews/testimonials — approved featured testimonials for the storefront homepage
reviewsRouter.get('/testimonials', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawLimit = Number(req.query.limit || 12);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 24) : 12;

    const result = await query<{
      id: string;
      reviewer_name: string;
      reviewer_location: string | null;
      rating: number;
      title: string | null;
      comment: string;
      is_verified_purchase: boolean;
      created_at: string;
      product_name: string;
      product_slug: string;
      product_image_url: string | null;
    }>(
      `
      SELECT
        r.id::text,
        r.reviewer_name,
        r.reviewer_location,
        r.rating,
        r.title,
        r.comment,
        r.is_verified_purchase,
        r.created_at,
        p.name AS product_name,
        p.slug AS product_slug,
        pi.image_url AS product_image_url
      FROM product_reviews r
      INNER JOIN products p ON p.id = r.product_id AND p.is_active = TRUE
      LEFT JOIN LATERAL (
        SELECT image_url
        FROM product_images
        WHERE product_id = p.id
        ORDER BY is_primary DESC, display_order ASC, id ASC
        LIMIT 1
      ) pi ON TRUE
      WHERE r.status = 'approved' AND r.is_testimonial = TRUE
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $1
      `,
      [limit]
    );

    res.json({
      items: result.rows.map((r) => ({
        id: Number(r.id),
        reviewerName: r.reviewer_name,
        reviewerLocation: r.reviewer_location,
        rating: Number(r.rating),
        title: r.title,
        comment: r.comment,
        isVerifiedPurchase: r.is_verified_purchase,
        createdAt: r.created_at,
        productName: r.product_name,
        productSlug: r.product_slug,
        productImageUrl: r.product_image_url,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/reviews/product/:slug — approved reviews & rating breakdown for a product
reviewsRouter.get('/product/:slug', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const slug = sanitizeText(String(req.params.slug || ''));
    if (!slug) {
      res.status(400).json({ error: 'Product slug is required.' });
      return;
    }

    const prodRes = await query<{ id: number }>(
      'SELECT id FROM products WHERE slug = $1 AND is_active = TRUE LIMIT 1',
      [slug]
    );
    const product = prodRes.rows[0];
    if (!product) {
      res.status(404).json({ error: 'Product not found.' });
      return;
    }

    const session = getSessionFromRequest(req);
    const [reviewsRes, statsRes, purchaseRes] = await Promise.all([
      query<{
        id: string;
        reviewer_name: string;
        reviewer_location: string | null;
        rating: number;
        title: string | null;
        comment: string;
        is_verified_purchase: boolean;
        created_at: string;
      }>(
        `
        SELECT id::text, reviewer_name, reviewer_location, rating, title, comment,
               is_verified_purchase, created_at
        FROM product_reviews
        WHERE product_id = $1 AND status = 'approved'
        ORDER BY created_at DESC, id DESC
        LIMIT 100
        `,
        [product.id]
      ),
      query<{
        total_reviews: string;
        avg_rating: string | null;
        star_5: string;
        star_4: string;
        star_3: string;
        star_2: string;
        star_1: string;
      }>(
        `
        SELECT
          COUNT(*)::text AS total_reviews,
          ROUND(AVG(rating)::numeric, 1)::text AS avg_rating,
          COUNT(*) FILTER (WHERE rating = 5)::text AS star_5,
          COUNT(*) FILTER (WHERE rating = 4)::text AS star_4,
          COUNT(*) FILTER (WHERE rating = 3)::text AS star_3,
          COUNT(*) FILTER (WHERE rating = 2)::text AS star_2,
          COUNT(*) FILTER (WHERE rating = 1)::text AS star_1
        FROM product_reviews
        WHERE product_id = $1 AND status = 'approved'
        `,
        [product.id]
      ),
      session?.userId
        ? query<{ exists_flag: boolean }>(
            `
            SELECT EXISTS (
              SELECT 1
              FROM orders o
              INNER JOIN order_items oi ON oi.order_id = o.id
              WHERE o.user_id = $1
                AND oi.product_id = $2
                AND o.order_status <> 'cancelled'
                AND NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
            ) AS exists_flag
            `,
            [session.userId, product.id]
          )
        : Promise.resolve({ rows: [{ exists_flag: false }] }),
    ]);

    const s = statsRes.rows[0];
    const canReview = Boolean(purchaseRes.rows[0]?.exists_flag);
    res.json({
      canReview,
      summary: {
        totalReviews: Number(s?.total_reviews || 0),
        averageRating: s?.avg_rating != null ? Number(s.avg_rating) : 0,
        breakdown: {
          5: Number(s?.star_5 || 0),
          4: Number(s?.star_4 || 0),
          3: Number(s?.star_3 || 0),
          2: Number(s?.star_2 || 0),
          1: Number(s?.star_1 || 0),
        },
      },
      items: reviewsRes.rows.map((r) => ({
        id: Number(r.id),
        reviewerName: r.reviewer_name,
        reviewerLocation: r.reviewer_location,
        rating: Number(r.rating),
        title: r.title,
        comment: r.comment,
        isVerifiedPurchase: r.is_verified_purchase,
        createdAt: r.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/reviews/product/:slug — submit a customer review (pending admin moderation)
reviewsRouter.post(
  '/product/:slug',
  reviewSubmitLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const slug = sanitizeText(String(req.params.slug || ''));
      if (!slug) {
        res.status(400).json({ error: 'Product slug is required.' });
        return;
      }

      const parsed = submitReviewSchema.safeParse({
        ...req.body,
        rating: Number(req.body?.rating),
      });
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Please check your review details.',
        });
        return;
      }

      const prodRes = await query<{ id: number }>(
        'SELECT id FROM products WHERE slug = $1 AND is_active = TRUE LIMIT 1',
        [slug]
      );
      const product = prodRes.rows[0];
      if (!product) {
        res.status(404).json({ error: 'Product not found.' });
        return;
      }

      const session = getSessionFromRequest(req);
      if (!session?.userId) {
        res.status(401).json({
          error: 'Only verified buyers can submit a review. Please sign in with the account used to purchase this product.',
        });
        return;
      }

      const orderCheck = await query<{ exists_flag: boolean }>(
        `
        SELECT EXISTS (
          SELECT 1
          FROM orders o
          INNER JOIN order_items oi ON oi.order_id = o.id
          WHERE o.user_id = $1
            AND oi.product_id = $2
            AND o.order_status <> 'cancelled'
            AND NOT (o.payment_method = 'razorpay' AND o.payment_status IN ('pending', 'failed', 'cancelled'))
        ) AS exists_flag
        `,
        [session.userId, product.id]
      );
      const isVerifiedPurchase = Boolean(orderCheck.rows[0]?.exists_flag);

      if (!isVerifiedPurchase) {
        res.status(403).json({
          error: 'Only customers who have purchased this product can submit a review.',
        });
        return;
      }

      const d = parsed.data;
      const ins = await query<{ id: string }>(
        `
        INSERT INTO product_reviews (
          product_id, user_id, reviewer_name, reviewer_location,
          rating, title, comment, status, is_testimonial, is_verified_purchase
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', FALSE, $8)
        RETURNING id::text
        `,
        [
          product.id,
          session?.userId ?? null,
          sanitizeText(d.reviewerName),
          d.reviewerLocation ? sanitizeText(d.reviewerLocation) : null,
          d.rating,
          d.title ? sanitizeText(d.title) : null,
          sanitizeMultiline(d.comment),
          isVerifiedPurchase,
        ]
      );

      res.status(201).json({
        success: true,
        id: Number(ins.rows[0].id),
        status: 'pending',
        message: 'Thank you! Your review has been submitted and will appear once approved by our team.',
      });
    } catch (err) {
      next(err);
    }
  }
);
