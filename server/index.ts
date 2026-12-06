import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { requireAdmin } from './middleware/auth';
import { assistantGuard } from './middleware/assistantGuard';
import {
  assistantRateLimiter,
  shippingRateLimiter,
  ordersRateLimiter,
  paymentsRateLimiter,
  agentM2MRateLimiter,
  loginRateLimiter,
  registerRateLimiter,
  couponRateLimiter,
} from './middleware/rateLimiters';
import { recordSecurityAudit } from './services/auditService';
import { prisma } from './db';
import productsRouter from './routes/products';
import ordersRouter from './routes/orders';
import couponsRouter from './routes/coupons';
import stockRouter from './routes/stock';
import shippingRouter from './routes/shipping';
import combosRouter from './routes/combos';
import authRouter from './routes/auth';
import adminRouter from './routes/admin';
import addressesRouter from './routes/addresses';
import cartRouter from './routes/cart';
import favoritesRouter from './routes/favorites';
import paymentRouter from './routes/payment';
import agentApiRouter from './routes/agent-api';
import mediaRouter from './routes/media';
import integrationsRouter from './routes/integrations';

const app = express();
const PORT = process.env.PORT || 3001;
if (process.env.NODE_ENV === 'production' && !process.env.ERP_INTERNAL_API_KEY) {
  throw new Error('ERP_INTERNAL_API_KEY is required in production.');
}
app.set('trust proxy', 1);

// ============================================================================
// 1. SEGURANÇA: HEADERS HTTP & CORS RESTRITO (C4)
// ============================================================================
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

const allowedOrigins = [
  'https://sagas.moda',
  'https://www.sagas.moda',
  'https://erp.sagas.moda',
  'https://erpsagas.onrender.com',
  'https://erp-sagas.vercel.app',
];
if (process.env.CORS_ORIGINS) {
  for (const origin of process.env.CORS_ORIGINS.split(',').map((item) => item.trim()).filter(Boolean)) {
    if (!allowedOrigins.includes(origin)) {
      allowedOrigins.push(origin);
    }
  }
}
if (process.env.NODE_ENV !== 'production') {
  allowedOrigins.push(
    'http://localhost:3000',
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:4173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000'
  );
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        (process.env.NODE_ENV !== 'production' && (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')))
      ) {
        callback(null, true);
      } else {
        callback(new Error(`Origem não autorizada pelo CORS: ${origin}`));
      }
    },
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Tenant-Slug',
      'x-api-key',
      'X-ERP-API-KEY',
      'x-erp-api-key',
      'x-agent-api-key',
      'x-agent-id',
      'X-Order-Token',
      'x-order-token',
    ],
    credentials: true,
  })
);

// ============================================================================
// 2. RATE LIMITING POR IP EM MEMÓRIA (300 requisições / 15 minutos)
// ============================================================================
const testMode = process.env.NODE_ENV === 'test';
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: testMode ? 10000 : 300,
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', globalLimiter);

// Upload de mídia com parser dedicado de 8MB montado antes do limite global de 512KB
app.use('/api/media', mediaRouter);

app.use(express.json({ limit: '512kb' }));

// ============================================================================
// 3. MIDDLEWARE DE AUTENTICAÇÃO POR API KEY OU JWT ADMIN PARA ROTAS SENSÍVEIS
// ============================================================================
export { requireAdmin as requireApiKey };

// ============================================================================
// 4. LOG DE AUDITORIA DE REQUISIÇÕES
// ============================================================================
app.use((req: Request, res: Response, next: NextFunction) => {
  const timestamp = new Date().toISOString();
  const started = Date.now();
  res.on('finish', () => {
    console.log(JSON.stringify({
      timestamp,
      ip: req.ip,
      method: req.method,
      path: req.path,
      statusCode: res.statusCode,
      durationMs: Date.now() - started,
    }));
  });
  next();
});

// ============================================================================
// 5. HEALTHCHECK
// ============================================================================
app.get('/api/health', async (_req: Request, res: Response) => {
  let db: 'ok' | 'error' = 'error';
  try {
    await prisma.$queryRaw`SELECT 1`;
    db = 'ok';
  } catch {
    db = 'error';
  }

  const rawNfeEnv = process.env.NFE_ENV?.trim();
  const nfeEnv =
    rawNfeEnv === 'production' || rawNfeEnv === 'homologation'
      ? rawNfeEnv
      : 'unconfigured';

  const driveConfigured = Boolean(
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim() &&
      process.env.DRIVE_FOLDER_ID?.trim()
  );

  const explicitPixMode = process.env.PIX_MODE?.trim().toLowerCase();
  const pixMode =
    explicitPixMode === 'static' ||
    explicitPixMode === 'mercadopago' ||
    explicitPixMode === 'hybrid'
      ? explicitPixMode
      : process.env.MERCADOPAGO_ACCESS_TOKEN?.trim()
        ? 'mercadopago'
        : 'static';

  res.status(200).json({
    status: 'ok',
    service: 'sagas.moda ERP Omnichannel API',
    timestamp: new Date().toISOString(),
    db,
    nfeEnv,
    driveConfigured,
    pixMode,
  });
});

// ============================================================================
// 6. PROTEÇÃO DE ESCRITA EM PRODUTOS E ESTOQUE (C4)
// ============================================================================
app.post('/api/products', requireAdmin);
app.put('/api/products/:id', requireAdmin);
app.patch('/api/products/:id/stock', requireAdmin);
app.delete('/api/products/:id', requireAdmin);
app.get('/api/stock', requireAdmin);
app.get('/api/stock/:variationId', requireAdmin);
app.post('/api/stock/movement', requireAdmin);
app.post('/api/orders/expire-pending', requireAdmin);
app.put('/api/orders/:id/status', requireAdmin);
app.post('/api/orders/:id/payment-confirmed', requireAdmin);
app.get('/api/coupons', requireAdmin);
app.post('/api/coupons', requireAdmin);
app.post('/api/combos', requireAdmin);
app.put('/api/combos/:id', requireAdmin);
app.delete('/api/combos/:id', requireAdmin);

app.post('/api/auth/login', loginRateLimiter);
app.post('/api/auth/register', registerRateLimiter);
app.post('/api/coupons/validate', couponRateLimiter);
app.post('/api/shipping/calculate', shippingRateLimiter);
app.post('/api/orders', ordersRateLimiter);
app.post('/api/payment/create-preference', paymentsRateLimiter);
app.post('/api/payment/create-pix', paymentsRateLimiter);
app.post('/api/v2/agent/cart/create', agentM2MRateLimiter);
app.get('/api/v2/agent/config', requireAdmin);
app.get('/api/v2/agent/logs', requireAdmin);
const agentMutationAudit = (action: string) => (req: Request, _res: Response, next: NextFunction) => {
  void recordSecurityAudit({
    actorUserId: (req as any).user?.id,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'] as string,
    action,
    entityName: 'Agent',
    entityId: req.params.id || 'agent-config',
  }).catch(() => undefined);
  next();
};
app.post('/api/v2/agent/keys', requireAdmin, agentMutationAudit('AGENT_ADMIN_MUTATION'));
app.patch('/api/v2/agent/keys/:id/toggle', requireAdmin, agentMutationAudit('AGENT_ADMIN_MUTATION'));
app.delete('/api/v2/agent/keys/:id', requireAdmin, agentMutationAudit('AGENT_ADMIN_MUTATION'));
app.put('/api/v2/agent/pricing-rules', requireAdmin, agentMutationAudit('AGENT_ADMIN_MUTATION'));
app.post('/api/v2/agent/assistant', assistantRateLimiter, assistantGuard);

// ============================================================================
// 7. REGISTRO DE ROTAS DA API
// ============================================================================
app.use('/api/auth', authRouter);
app.use('/api/admin', adminRouter);
app.use('/api/products', productsRouter);
app.use('/api/orders', ordersRouter);
app.use('/api/coupons', couponsRouter);
app.use('/api/stock', stockRouter);
app.use('/api/shipping', shippingRouter);
app.use('/api/combos', combosRouter);
app.use('/api/addresses', addressesRouter);
app.use('/api/cart', cartRouter);
app.use('/api/favorites', favoritesRouter);
app.use('/api/payment', paymentRouter);
app.use('/api/integrations', integrationsRouter);
app.use('/api/v2/agent', agentApiRouter);

// ============================================================================
// 8. TRATAMENTO PADRONIZADO DE ERROS (400, 401, 404, 409, 500)
// ============================================================================
app.use((req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: 'NotFoundError',
    message: `Rota não encontrada: ${req.method} ${req.path}`,
  });
});

app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[API Error]:', err?.name || 'InternalServerError');
  const statusCode = err.statusCode || err.status || 500;
  res.status(statusCode).json({
    success: false,
    error: statusCode >= 500 ? 'InternalServerError' : (err.name || 'RequestError'),
    message: statusCode >= 500 ? 'Erro interno no servidor ERP.' : (err.message || 'Requisição inválida.'),
  });
});

// Inicializa servidor apenas se não estiver em ambiente de teste unitário
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`🚀 Servidor ERP API rodando em http://localhost:${PORT}`);
  });
}

export default app;
