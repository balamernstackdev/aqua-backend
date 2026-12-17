import type { NextFunction, Request, Response } from 'express';
import { query } from '../db/pool';
import { clearSessionCookie, getSessionFromRequest, type UserRole } from '../utils/auth';

export interface AuthenticatedUser {
  id: number;
  fullName: string;
  email: string;
  mobileNumber: string;
  role: UserRole;
  accountType: 'individual' | 'b2b';
  companyName: string | null;
  gstNumber: string | null;
  cityArea: string | null;
  isActive: boolean;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthenticatedUser;
    }
  }
}

export async function resolveAuthUser(req: Request): Promise<AuthenticatedUser | null> {
  const session = getSessionFromRequest(req);
  if (!session) return null;

  const userRes = await query<{
    id: number;
    full_name: string;
    email: string;
    mobile_number: string;
    role: UserRole;
    account_type: 'individual' | 'b2b';
    company_name: string | null;
    gst_number: string | null;
    city_area: string | null;
    is_active: boolean;
  }>(
    `
    SELECT id, full_name, email, mobile_number, role, account_type, company_name, gst_number, city_area, is_active
    FROM users
    WHERE id = $1
    LIMIT 1
    `,
    [session.userId]
  );

  const row = userRes.rows[0];
  if (!row || !row.is_active) {
    return null;
  }

  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    mobileNumber: row.mobile_number,
    role: row.role === 'admin' ? 'admin' : 'customer',
    accountType: row.account_type,
    companyName: row.company_name,
    gstNumber: row.gst_number,
    cityArea: row.city_area,
    isActive: row.is_active,
  };
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await resolveAuthUser(req);
    if (!user) {
      clearSessionCookie(res);
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }
    req.authUser = user;
    next();
  } catch (err) {
    next(err);
  }
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const user = await resolveAuthUser(req);
    if (!user) {
      clearSessionCookie(res);
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }
    if (user.role !== 'admin') {
      res.status(403).json({ error: 'Admin privileges are required to access this resource.' });
      return;
    }
    req.authUser = user;
    next();
  } catch (err) {
    next(err);
  }
}
