import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { query } from '../db/pool';
import { getSessionFromRequest } from '../utils/auth';
import { normalizeMobile, sanitizeMultiline, sanitizeText } from '../utils/sanitize';

export const b2bRouter = Router();

const b2bLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many B2B service requests. Please try again later.' },
});

const ALLOWED_B2B_SERVICES = [
  'Commercial / Industrial RO Plant Sizing',
  'Bulk Spares & Consumables Supply',
  'Annual Maintenance Contract (AMC)',
  'Raw Water Pre-Treatment & Softening',
  'Dealer / Institutional Procurement',
  'Other B2B Requirement',
] as const;

const b2bSchema = z.object({
  companyName: z.string().trim().min(2, 'Please enter your company or organization name.').max(160),
  contactName: z.string().trim().min(2, 'Please enter contact person name.').max(120),
  mobileNumber: z
    .string()
    .trim()
    .min(7, 'Please enter a valid mobile number.')
    .max(30)
    .refine((v) => {
      const digits = v.replace(/\D/g, '');
      return digits.length >= 7 && digits.length <= 15;
    }, 'Mobile number must have 7 to 15 digits.'),
  email: z.string().trim().email('Please enter a valid business email address.').max(180),
  cityArea: z.string().trim().min(2, 'Please enter city or site location.').max(140),
  gstNumber: z.string().trim().max(30).optional().default(''),
  serviceType: z.enum(ALLOWED_B2B_SERVICES),
  capacityRequirement: z.string().trim().max(120).optional().default(''),
  message: z.string().trim().max(2000).optional().default(''),
});

// POST /api/b2b-requests
b2bRouter.post('/', b2bLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = b2bSchema.safeParse(req.body);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] || 'form');
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      res.status(400).json({ error: 'Please check the highlighted B2B request fields.', fieldErrors });
      return;
    }

    const data = parsed.data;
    const session = getSessionFromRequest(req);

    const insertRes = await query<{ id: number; created_at: string }>(
      `
      INSERT INTO b2b_service_requests (
        user_id, company_name, contact_name, mobile_number, email,
        city_area, gst_number, service_type, capacity_requirement, message
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id, created_at
      `,
      [
        session?.userId ?? null,
        sanitizeText(data.companyName),
        sanitizeText(data.contactName),
        normalizeMobile(data.mobileNumber),
        sanitizeText(data.email).toLowerCase(),
        sanitizeText(data.cityArea),
        data.gstNumber ? sanitizeText(data.gstNumber).toUpperCase() : null,
        data.serviceType,
        data.capacityRequirement ? sanitizeText(data.capacityRequirement) : null,
        data.message ? sanitizeMultiline(data.message) : null,
      ]
    );

    const created = insertRes.rows[0];
    res.status(201).json({
      success: true,
      requestId: created.id,
      createdAt: created.created_at,
      message: 'Your B2B service request has been saved. Our commercial team will respond with tailored guidance.',
    });
  } catch (err) {
    next(err);
  }
});
