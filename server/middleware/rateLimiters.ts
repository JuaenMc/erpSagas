import rateLimit from 'express-rate-limit';

const testMode = process.env.NODE_ENV === 'test';
const limit = (minutes: number, max: number) => rateLimit({
  windowMs: minutes * 60 * 1000,
  limit: testMode ? 10000 : max,
  standardHeaders: true,
  legacyHeaders: false,
});

export const assistantRateLimiter = limit(1, 15);
export const shippingRateLimiter = limit(1, 30);
export const ordersRateLimiter = limit(15, 15);
export const paymentsRateLimiter = limit(15, 20);
export const agentM2MRateLimiter = limit(1, 20);
export const loginRateLimiter = limit(15, 10);
export const registerRateLimiter = limit(60, 5);
export const couponRateLimiter = limit(15, 10);
