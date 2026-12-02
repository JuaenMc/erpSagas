import { Router, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { prisma } from '../db';
import { JWT_SECRET, AuthRequest, requireAuth } from '../middleware/auth';
import { RoleType, MarketplaceChannel } from '@prisma/client';
import { encryptPii } from '../utils/piiCrypto';
import { recordSecurityAudit } from '../services/auditService';

const router = Router();

let firebaseCertificateCache: { expiresAt: number; certificates: Record<string, string> } | null = null;
const loginFailures = new Map<string, { failures: number; lockedUntil: number }>();

async function verifyFirebaseIdToken(idToken: string) {
  const now = Date.now();
  if (!firebaseCertificateCache || firebaseCertificateCache.expiresAt <= now) {
    const response = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
    if (!response.ok) throw new Error('Firebase certificate unavailable');
    const cacheControl = response.headers.get('cache-control') || '';
    const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
    const maxAgeSeconds = maxAgeMatch ? Number(maxAgeMatch[1]) : 300;
    firebaseCertificateCache = {
      expiresAt: now + Math.max(60, maxAgeSeconds) * 1000,
      certificates: await response.json(),
    };
  }
  const header = JSON.parse(Buffer.from(idToken.split('.')[0], 'base64url').toString('utf8')) as any;
  const certificate = firebaseCertificateCache.certificates[header.kid];
  if (!certificate) {
    firebaseCertificateCache = null;
    throw new Error('Firebase signing certificate not found');
  }
  const projectId = process.env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('FIREBASE_PROJECT_ID is not configured');
  const decoded = jwt.verify(idToken, certificate, { algorithms: ['RS256'] }) as jwt.JwtPayload;
  if (
    decoded.iss !== `https://securetoken.google.com/${projectId}` ||
    decoded.aud !== projectId ||
    !decoded.sub ||
    decoded.email_verified !== true
  ) {
    throw new Error('Invalid Firebase ID token');
  }
  return decoded;
}

function generateCustomerHash(identifier: string): string {
  return crypto.createHash('sha256').update(identifier.trim().toLowerCase()).digest('hex');
}

/**
 * POST /api/auth/register
 * Cadastro de usuário cliente na loja e sincronização com Customer no Neon
 */
router.post('/register', async (req: AuthRequest, res: Response) => {
  try {
    const { email, password, name, phone, firebaseIdToken } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'E-mail e senha são obrigatórios.',
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    let firebaseUser: jwt.JwtPayload | null = null;
    if (firebaseIdToken) {
      firebaseUser = await verifyFirebaseIdToken(String(firebaseIdToken));
      if (String(firebaseUser.email).trim().toLowerCase() !== normalizedEmail) {
        return res.status(401).json({ success: false, error: 'InvalidCredentials', message: 'E-mail ou senha inválidos.' });
      }
    } else {
      if (typeof password !== 'string' || password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        return res.status(400).json({
          success: false,
          error: 'WeakPassword',
          message: 'A senha deve ter pelo menos 8 caracteres, incluindo letras e números.',
        });
      }
    }

    // Obter Tenant Principal
    const tenant = await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } }) || await prisma.tenant.findFirst();
    if (!tenant) {
      return res.status(500).json({ success: false, error: 'TenantError', message: 'Tenant não configurado.' });
    }

    // Verificar se já existe User com esse email
    const existingUser = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    if (existingUser) {
      return res.status(409).json({
        success: false,
        error: 'EmailAlreadyExists',
        message: 'Já existe uma conta cadastrada com este e-mail.',
      });
    }

    const passwordHash = password && !firebaseIdToken
      ? await bcrypt.hash(password, 12)
      : 'FIREBASE_AUTH_PROVIDER';
    const fullName = name ? name.trim() : 'Cliente SAGAS';
    const userPhone = phone ? phone.trim() : null;

    // Transação para criar User e espelhar em Customer
    const result = await prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email: normalizedEmail,
          fullName,
          phone: userPhone,
          passwordHash,
          role: RoleType.CUSTOMER,
        },
      });

      const cpfHash = generateCustomerHash(firebaseUser?.sub || normalizedEmail);
      await tx.customer.upsert({
        where: { cpfHash },
        update: {
          fullName,
          email: normalizedEmail,
          phone: userPhone || '11999999999',
          passwordHash,
        },
        create: {
          tenantId: tenant.id,
          fullName,
          cpfHash,
          cpfEnc: encryptPii(firebaseUser?.sub || normalizedEmail),
          email: normalizedEmail,
          phone: userPhone || '11999999999',
          passwordHash,
          AcquisitionChannel: MarketplaceChannel.APP_SAGAS,
        },
      });

      return newUser;
    });

    // Gerar JWT real
    const token = jwt.sign(
      {
        id: result.id,
        email: result.email,
        name: result.fullName,
        role: result.role,
      },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '12h' }
    );
    void recordSecurityAudit({
      actorUserId: result.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'AUTH_REGISTER',
      entityName: 'User',
      entityId: result.id,
      afterState: { email: normalizedEmail, role: result.role },
    }).catch(() => undefined);

    return res.status(201).json({
      success: true,
      message: 'Conta criada com sucesso!',
      token,
      user: {
        id: result.id,
        email: result.email,
        name: result.fullName,
        phone: result.phone,
        role: result.role,
        createdAt: result.createdAt,
      },
    });
  } catch (error: any) {
    console.error('Erro em POST /api/auth/register:', error?.name || 'InternalError');
    return res.status(500).json({
      success: false,
      error: 'RegisterError',
      message: 'Falha ao registrar usuário.',
    });
  }
});

/**
 * POST /api/auth/login
 * Login com e-mail e senha ou validação de Firebase UID
 */
router.post('/login', async (req: AuthRequest, res: Response) => {
  try {
    const { email, password, firebaseIdToken, firebaseUid, name } = req.body;

    if (firebaseUid) {
      return res.status(400).json({
        success: false,
        error: 'FirebaseTokenRequired',
        message: 'Autenticação Firebase requer firebaseIdToken.',
      });
    }

    if (!email) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'E-mail é obrigatório.',
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const lockout = loginFailures.get(normalizedEmail);
    if (lockout && lockout.lockedUntil > Date.now()) {
      void recordSecurityAudit({
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
        action: 'AUTH_LOCKOUT',
        entityName: 'User',
        entityId: normalizedEmail,
        afterState: { email: normalizedEmail },
      }).catch(() => undefined);
      return res.status(429).json({ success: false, error: 'TooManyRequests', message: 'Muitas tentativas. Tente novamente mais tarde.' });
    }

    let firebaseUser: jwt.JwtPayload | null = null;
    if (firebaseIdToken) {
      try {
        firebaseUser = await verifyFirebaseIdToken(String(firebaseIdToken));
        if (String(firebaseUser.email).trim().toLowerCase() !== normalizedEmail) {
          throw new Error('Email mismatch');
        }
      } catch {
        return res.status(401).json({ success: false, error: 'InvalidCredentials', message: 'E-mail ou senha inválidos.' });
      }
    }

    let user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
    });
    if (!user) {
      await bcrypt.compare(password || 'invalid-password', '$2b$12$uPzQGJZr2Y7rI9qE2c0wSOWr5r8mR2qN4f3R2m7V2m9P5qX5lR1s.');
      const current = loginFailures.get(normalizedEmail) || { failures: 0, lockedUntil: 0 };
      current.failures += 1;
      if (current.failures >= 10) current.lockedUntil = Date.now() + 60 * 60 * 1000;
      else if (current.failures >= 5) current.lockedUntil = Date.now() + 15 * 60 * 1000;
      loginFailures.set(normalizedEmail, current);
      void recordSecurityAudit({
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
        action: 'AUTH_LOGIN_FAILED',
        entityName: 'User',
        entityId: normalizedEmail,
      }).catch(() => undefined);
      void recordSecurityAudit({
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'] as string,
        action: 'AUTH_LOGIN_FAILED',
        entityName: 'User',
        entityId: normalizedEmail,
      }).catch(() => undefined);
      return res.status(401).json({ success: false, error: 'InvalidCredentials', message: 'E-mail ou senha inválidos.' });
    }

    if (firebaseIdToken) {
      if (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') {
        return res.status(401).json({ success: false, error: 'InvalidCredentials', message: 'E-mail ou senha inválidos.' });
      }
      if (user.passwordHash !== 'FIREBASE_AUTH_PROVIDER') {
        // Existing password accounts may also bind to verified Firebase identity.
      }
    } else {
      if (!password) {
        return res.status(400).json({
          success: false,
          error: 'ValidationError',
          message: 'Senha é obrigatória.',
        });
      }

      // Se a conta foi criada via Firebase provider
      if (user.passwordHash === 'FIREBASE_AUTH_PROVIDER') {
        return res.status(401).json({ success: false, error: 'InvalidCredentials', message: 'E-mail ou senha inválidos.' });
      }

      const isMatch = await bcrypt.compare(password, user.passwordHash);
      if (!isMatch) {
        const current = loginFailures.get(normalizedEmail) || { failures: 0, lockedUntil: 0 };
        current.failures += 1;
        if (current.failures >= 10) current.lockedUntil = Date.now() + 60 * 60 * 1000;
        else if (current.failures >= 5) current.lockedUntil = Date.now() + 15 * 60 * 1000;
        loginFailures.set(normalizedEmail, current);
        return res.status(401).json({
          success: false,
          error: 'InvalidCredentials',
          message: 'E-mail ou senha inválidos.',
        });
      }
    }

    loginFailures.delete(normalizedEmail);
    // Atualizar último login
    await prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    // Gerar JWT real
    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        name: user.fullName,
        role: user.role,
      },
      JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '12h' }
    );
    void recordSecurityAudit({
      actorUserId: user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'AUTH_LOGIN_SUCCESS',
      entityName: 'User',
      entityId: user.id,
      afterState: { email: user.email, role: user.role },
    }).catch(() => undefined);

    return res.status(200).json({
      success: true,
      message: 'Login realizado com sucesso!',
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.fullName,
        phone: user.phone,
        role: user.role,
        lastLoginAt: user.lastLoginAt,
      },
    });
  } catch (error: any) {
    console.error('Erro em POST /api/auth/login:', error?.name || 'InternalError');
    return res.status(500).json({
      success: false,
      error: 'LoginError',
      message: 'Falha ao autenticar usuário.',
    });
  }
});

/**
 * POST /api/auth/logout
 */
router.post('/logout', (_req: AuthRequest, res: Response) => {
  return res.status(200).json({
    success: true,
    message: 'Sessão encerrada com sucesso.',
  });
});

/**
 * GET /api/auth/me
 * Retorna dados detalhados do usuário autenticado
 */
router.get('/me', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        role: true,
        createdAt: true,
        lastLoginAt: true,
        addresses: {
          orderBy: { isDefault: 'desc' },
        },
        _count: {
          select: {
            orders: true,
            favorites: true,
            cart: true,
          },
        },
      },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        error: 'UserNotFound',
        message: 'Usuário não encontrado.',
      });
    }

    return res.status(200).json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.fullName,
        phone: user.phone,
        role: user.role,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        addresses: user.addresses,
        activeOrdersCount: user._count.orders,
        favoritesCount: user._count.favorites,
        cartItemsCount: user._count.cart,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      error: 'AuthMeError',
      message: 'Falha ao carregar perfil do usuário.',
    });
  }
});

export default router;
