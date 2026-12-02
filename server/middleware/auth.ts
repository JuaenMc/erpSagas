import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { prisma } from '../db';
import { recordSecurityAudit } from '../services/auditService';

function resolveJwtSecret(): string {
  const configured = process.env.JWT_SECRET;
  if (process.env.NODE_ENV === 'production') {
    if (!configured || configured.length < 32) {
      throw new Error('JWT_SECRET must be configured with at least 32 characters in production.');
    }
    return configured;
  }
  if (configured) return configured;
  if (process.env.NODE_ENV === 'test') return 'test-only-jwt-secret-for-vitest-32chars';
  return crypto.randomBytes(48).toString('hex');
}

export const JWT_SECRET = resolveJwtSecret();
export const ERP_INTERNAL_API_KEY =
  process.env.ERP_INTERNAL_API_KEY ||
  (process.env.NODE_ENV === 'test' ? 'test-only-erp-internal-key-for-vitest' : '');

export interface AuthenticatedUser {
  id: string;
  email: string;
  role: string;
  name?: string;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
  userId?: string;
}

/**
 * Middleware para identificar usuário opcionalmente (não rejeita se não autenticado)
 * Útil para carrinho anônimo ou rotas públicas que se enriquecem com usuário
 */
export function optionalAuth(req: AuthRequest, _res: Response, next: NextFunction) {
  const providedKey = req.headers['x-erp-api-key'] || req.headers['x-api-key'];
  if (typeof providedKey === 'string' && ERP_INTERNAL_API_KEY && safeEqualText(providedKey, ERP_INTERNAL_API_KEY)) {
    req.user = { id: 'internal-service', email: 'internal@erp.local', role: 'SUPER_ADMIN', name: 'Internal ERP' };
    req.userId = 'internal-service';
    return next();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    try {
      const decoded = jwt.verify(authHeader.substring(7), JWT_SECRET, { algorithms: ['HS256'] }) as any;
      if (
        decoded &&
        decoded.scope !== 'guest_order' &&
        typeof decoded.id === 'string' &&
        typeof decoded.email === 'string' &&
        ['CUSTOMER', 'ADMIN', 'SUPER_ADMIN'].includes(decoded.role)
      ) {
        req.user = decoded as AuthenticatedUser;
        req.userId = decoded.id;
      }
    } catch {
      // Invalid bearer tokens are ignored by optional auth.
    }
  }
  next();
}

/**
 * Middleware para exigir autenticação JWT
 */
export function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  const providedKey = req.headers['x-erp-api-key'] || req.headers['x-api-key'];
  if (typeof providedKey === 'string' && ERP_INTERNAL_API_KEY && safeEqualText(providedKey, ERP_INTERNAL_API_KEY)) {
    req.user = { id: 'internal-service', email: 'internal@erp.local', role: 'SUPER_ADMIN', name: 'Internal ERP' };
    req.userId = 'internal-service';
    return next();
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized',
      message: 'Token de autenticação ausente ou inválido.',
    });
  }

  const token = authHeader.substring(7);
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as AuthenticatedUser;
    if (!decoded.id || !decoded.email || !['CUSTOMER', 'ADMIN', 'SUPER_ADMIN'].includes(decoded.role)) {
      throw new Error('Invalid role');
    }
    if (decoded.role === 'guest_order') throw new Error('Guest token is not a user token');
    req.user = decoded;
    req.userId = decoded.id;
    next();
  } catch {
    return res.status(401).json({
      success: false,
      error: 'TokenExpiredOrInvalid',
      message: 'Sessão expirada ou token inválido. Por favor, faça login novamente.',
    });
  }
}

function safeEqualText(a: string, b: string): boolean {
  if (!a || !b) return false;
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.length === bBuffer.length && crypto.timingSafeEqual(aBuffer, bBuffer);
}

export async function requireAdmin(req: AuthRequest, res: Response, next: NextFunction) {
  const providedKey = req.headers['x-erp-api-key'] || req.headers['x-api-key'];
  if (typeof providedKey === 'string' && ERP_INTERNAL_API_KEY && safeEqualText(providedKey, ERP_INTERNAL_API_KEY)) {
    return next();
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    void recordSecurityAudit({
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'ADMIN_ACCESS_DENIED',
      entityName: 'Admin',
      entityId: 'auth',
      afterState: { reason: 'missing credential' },
    }).catch(() => undefined);
    return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Autenticação administrativa obrigatória.' });
  }

  try {
    const decoded = jwt.verify(authHeader.substring(7), JWT_SECRET, { algorithms: ['HS256'] }) as AuthenticatedUser;
    if (decoded.role !== 'ADMIN' && decoded.role !== 'SUPER_ADMIN') {
      void recordSecurityAudit({
        actorUserId: decoded.id,
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
        action: 'ADMIN_ACCESS_DENIED',
        entityName: 'Admin',
        entityId: 'role',
        afterState: { role: decoded.role },
      }).catch(() => undefined);
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'Acesso restrito a administradores.' });
    }

    const dbUser = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, role: true, deletedAt: true },
    });
    if (!dbUser || dbUser.deletedAt || (dbUser.role !== 'ADMIN' && dbUser.role !== 'SUPER_ADMIN')) {
      return res.status(403).json({ success: false, error: 'Forbidden', message: 'Acesso restrito a administradores.' });
    }
    req.user = decoded;
    req.userId = decoded.id;
    return next();
  } catch {
    return res.status(401).json({ success: false, error: 'Unauthorized', message: 'Token administrativo inválido ou expirado.' });
  }
}

export function signGuestOrderToken(orderId: string, orderNumber: string): string {
  return jwt.sign(
    { scope: 'guest_order', orderId, orderNumber },
    JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '2h' }
  );
}

export function verifyGuestOrderToken(req: Request): { orderId: string; orderNumber: string } | null {
  const authHeader = req.headers.authorization;
  const dedicated = req.headers['x-order-token'];
  const token =
    typeof dedicated === 'string'
      ? dedicated
      : typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7)
        : null;
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    if (decoded.scope !== 'guest_order' || !decoded.orderId || !decoded.orderNumber) return null;
    return { orderId: decoded.orderId, orderNumber: decoded.orderNumber };
  } catch {
    return null;
  }
}
