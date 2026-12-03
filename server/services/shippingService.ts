export type ShippingMethod = 'pac' | 'sedex' | 'express_sagas';

export interface ShippingRegionInfo {
  region: string;
  basePrice: number;
  baseDays: number;
  state: string;
}

export function getRegionFromCep(cleanCep: string): ShippingRegionInfo {
  const prefix2 = parseInt(cleanCep.substring(0, 2), 10);

  if (prefix2 >= 1 && prefix2 <= 19) {
    return { region: 'São Paulo', state: 'SP', basePrice: 12.9, baseDays: 2 };
  } else if (prefix2 >= 20 && prefix2 <= 28) {
    return { region: 'Rio de Janeiro', state: 'RJ', basePrice: 16.5, baseDays: 3 };
  } else if (prefix2 === 29) {
    return { region: 'Espírito Santo', state: 'ES', basePrice: 18.0, baseDays: 4 };
  } else if (prefix2 >= 30 && prefix2 <= 39) {
    return { region: 'Minas Gerais', state: 'MG', basePrice: 17.0, baseDays: 3 };
  } else if (prefix2 >= 40 && prefix2 <= 48) {
    return { region: 'Bahia', state: 'BA', basePrice: 22.9, baseDays: 5 };
  } else if (prefix2 >= 49 && prefix2 <= 65) {
    return { region: 'Nordeste', state: 'NE', basePrice: 26.5, baseDays: 6 };
  } else if (prefix2 >= 66 && prefix2 <= 69) {
    return { region: 'Norte', state: 'NO', basePrice: 34.0, baseDays: 8 };
  } else if (prefix2 >= 70 && prefix2 <= 76) {
    return { region: 'Centro-Oeste', state: 'CO', basePrice: 21.0, baseDays: 4 };
  } else if (prefix2 >= 80 && prefix2 <= 87) {
    return { region: 'Paraná', state: 'PR', basePrice: 16.9, baseDays: 3 };
  } else if (prefix2 >= 88 && prefix2 <= 89) {
    return { region: 'Santa Catarina', state: 'SC', basePrice: 17.5, baseDays: 3 };
  } else if (prefix2 >= 90 && prefix2 <= 99) {
    return { region: 'Rio Grande do Sul', state: 'RS', basePrice: 18.9, baseDays: 4 };
  }

  return { region: 'Nacional', state: 'BR', basePrice: 19.9, baseDays: 5 };
}

export function calculateShippingCost(args: {
  method?: ShippingMethod | string;
  cep?: string;
  weightGrams: number;
  subtotal: number;
}) {
  const subtotal = Number(args.subtotal) || 0;
  const rawMethod = String(args.method || 'pac').toLowerCase();
  const method: ShippingMethod =
    rawMethod.includes('sedex')
      ? 'sedex'
      : rawMethod.includes('express') || rawMethod.includes('jadlog')
      ? 'express_sagas'
      : 'pac';

  const cleanCep = String(args.cep || '').replace(/\D/g, '');
  const regionInfo =
    cleanCep.length >= 8
      ? getRegionFromCep(cleanCep)
      : { region: 'Nacional', state: 'BR', basePrice: 19.9, baseDays: 5 };

  const numericWeightGrams = Number(args.weightGrams) || 350;
  const weightSurcharge = Math.max(0, Math.ceil((numericWeightGrams - 500) / 500) * 1.5);
  const isFreeShippingEligible = subtotal >= 199;

  if (method === 'sedex') {
    return Math.round((regionInfo.basePrice * 1.65 + weightSurcharge * 1.2) * 100) / 100;
  }
  if (method === 'express_sagas') {
    return isFreeShippingEligible
      ? 0
      : Math.round((regionInfo.basePrice * 0.95 + weightSurcharge) * 100) / 100;
  }
  return isFreeShippingEligible
    ? 0
    : Math.round((regionInfo.basePrice + weightSurcharge) * 100) / 100;
}
