export type ShippingMethod = 'pac' | 'sedex' | 'express_sagas';

export function calculateShippingCost(args: {
  method?: ShippingMethod;
  cep?: string;
  weightGrams: number;
  subtotal: number;
}) {
  const subtotal = Number(args.subtotal) || 0;
  const method = args.method || 'pac';
  if (subtotal >= 199 && (method === 'pac' || method === 'sedex')) {
    return 0;
  }
  const cep = String(args.cep || '').replace(/\D/g, '');
  if (cep.length !== 8) return 18.9;
  const weightKg = Math.max(0.1, (Number(args.weightGrams) || 100) / 1000);
  if (method === 'sedex') return Number((18.9 + weightKg * 3.5).toFixed(2));
  if (method === 'express_sagas') return Number((24.9 + weightKg * 4.5).toFixed(2));
  return Number((12.9 + weightKg * 2.2).toFixed(2));
}
