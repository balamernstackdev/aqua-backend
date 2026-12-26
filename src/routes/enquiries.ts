import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool';
import { getSessionFromRequest } from '../utils/auth';
import { normalizeMobile, sanitizeMultiline, sanitizeText } from '../utils/sanitize';

export const enquiriesRouter = Router();

const enquiryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'Too many enquiry submissions from this address. Please try again in 15 minutes.',
  },
});

const ALLOWED_INTENDED_USES = [
  'Domestic / Home',
  'Commercial / Office',
  'Industrial / Plant',
  'Spares & Maintenance',
  'Dealer / Bulk Requirement',
  'Other',
] as const;

const enquirySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'Please enter your full name (at least 2 characters).')
    .max(120, 'Name must be 120 characters or fewer.'),
  mobileNumber: z
    .string()
    .trim()
    .min(7, 'Please enter a valid mobile number.')
    .max(30, 'Mobile number is too long.')
    .refine(
      (val) => {
        const digits = val.replace(/\D/g, '');
        return digits.length >= 7 && digits.length <= 15;
      },
      { message: 'Please enter a valid mobile number with 7 to 15 digits.' }
    ),
  cityArea: z
    .string()
    .trim()
    .min(2, 'Please enter your city or area.')
    .max(140, 'City/area must be 140 characters or fewer.'),
  intendedUse: z.enum(ALLOWED_INTENDED_USES, {
    errorMap: () => ({ message: 'Please select an intended use.' }),
  }),
  productId: z.number().int().positive().nullable().optional(),
  productSlug: z.string().trim().max(220).nullable().optional(),
  productName: z.string().trim().max(220).nullable().optional(),
  message: z
    .string()
    .trim()
    .max(2000, 'Message must be 2000 characters or fewer.')
    .optional()
    .default(''),
  sourcePage: z.string().trim().max(300).optional(),
  website: z.string().max(200).optional(), // Hidden honeypot field for spam bots
});

// POST /api/enquiries
enquiriesRouter.post('/', enquiryLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Silent honeypot trap: real users never fill the hidden `website` input
    if (typeof req.body?.website === 'string' && req.body.website.trim().length > 0) {
      res.status(201).json({
        message: 'Thank you! Your enquiry has been received.',
        enquiry: { id: 0 },
      });
      return;
    }

    const parsed = enquirySchema.safeParse(req.body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!fieldErrors[key]) {
          fieldErrors[key] = issue.message;
        }
      }
      res.status(400).json({
        error: 'Please check the highlighted fields and try again.',
        fieldErrors,
      });
      return;
    }

    const data = parsed.data;
    const cleanName = sanitizeText(data.name);
    const cleanMobile = normalizeMobile(data.mobileNumber);
    const cleanCity = sanitizeText(data.cityArea);
    const cleanMessage = sanitizeMultiline(data.message || '');
    const cleanSource = data.sourcePage ? sanitizeText(data.sourcePage) : null;

    let resolvedProductId: number | null = null;
    let resolvedProductName: string | null = data.productName ? sanitizeText(data.productName) : null;

    if (data.productId) {
      const prod = await query<{ id: number; name: string }>(
        'SELECT id, name FROM products WHERE id = $1 LIMIT 1',
        [data.productId]
      );
      if (prod.rows[0]) {
        resolvedProductId = prod.rows[0].id;
        resolvedProductName = prod.rows[0].name;
      }
    } else if (data.productSlug) {
      const prod = await query<{ id: number; name: string }>(
        'SELECT id, name FROM products WHERE slug = $1 LIMIT 1',
        [sanitizeText(data.productSlug)]
      );
      if (prod.rows[0]) {
        resolvedProductId = prod.rows[0].id;
        resolvedProductName = prod.rows[0].name;
      }
    }

    const session = getSessionFromRequest(req);
    const insertResult = await query<{ id: number; created_at: string }>(
      `
      INSERT INTO enquiries (
        user_id,
        name,
        mobile_number,
        city_area,
        intended_use,
        product_id,
        product_name_snapshot,
        message,
        source_page
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id, created_at
      `,
      [
        session?.userId ?? null,
        cleanName,
        cleanMobile,
        cleanCity,
        data.intendedUse,
        resolvedProductId,
        resolvedProductName,
        cleanMessage || null,
        cleanSource,
      ]
    );

    const created = insertResult.rows[0];
    res.status(201).json({
      success: true,
      enquiryId: created.id,
      createdAt: created.created_at,
      message: 'Your enquiry has been received and saved. The Auro Water team will follow up with product guidance.',
    });
  } catch (err) {
    next(err);
  }
});
