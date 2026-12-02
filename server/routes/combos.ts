import { Router, Request, Response } from 'express';
import { prisma } from '../db';
import { ComboType } from '@prisma/client';
import { recordSecurityAudit } from '../services/auditService';
import { requireAdmin } from '../middleware/auth';

const router = Router();
const VALID_COMBO_TYPES = Object.values(ComboType) as string[];

function isNonNegativeFinite(val: unknown): val is number {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0;
}

function serializeCombo(c: any) {
  const fixedIds = Array.isArray(c.fixedVariationIds) ? c.fixedVariationIds : [];
  return {
    id: c.id,
    name: c.name,
    tag: c.tag,
    type: c.type,
    requiredQuantity: c.requiredQuantity,
    paidQuantity: c.paidQuantity,
    bundlePrice: Number(c.bundlePrice || 0),
    eligibleCategoryIds: Array.isArray(c.eligibleCategoryIds) ? c.eligibleCategoryIds : [],
    fixedVariationIds: fixedIds,
    fixedProductIds: fixedIds,
    active: Boolean(c.isActive),
    isActive: Boolean(c.isActive),
    priority: c.priority,
    createdAt: c.createdAt,
  };
}

/**
 * GET /api/combos
 * Lista todas as regras de combos comerciais cadastradas
 */
router.get('/', async (_req: Request, res: Response) => {
  try {
    const combos = await prisma.comboRule.findMany({
      orderBy: [{ priority: 'asc' }, { createdAt: 'desc' }],
    });

    return res.status(200).json({
      success: true,
      count: combos.length,
      data: combos.map(serializeCombo),
    });
  } catch (error: any) {
    console.error('Erro em GET /api/combos:', error);
    return res.status(500).json({
      success: false,
      error: 'GetCombosError',
      message: 'Falha ao buscar combos.',
    });
  }
});

/**
 * POST /api/combos
 * Cadastra nova regra de combo dinâmico
 */
router.post('/', requireAdmin, async (req: Request, res: Response) => {
  try {
    const {
      name,
      tag,
      type = 'BUY_X_PAY_Y',
      requiredQuantity = 3,
      paidQuantity = 2,
      bundlePrice = 0,
      eligibleCategoryIds = ['*'],
      fixedVariationIds,
      fixedProductIds,
      estimatedMarginPct = 32.5,
      active = true,
      priority = 1,
    } = req.body;

    if (!name || !tag || typeof name !== 'string' || typeof tag !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'name e tag são obrigatórios.',
      });
    }

    if (typeof type !== 'string' || !VALID_COMBO_TYPES.includes(type)) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: `Tipo de combo inválido: ${String(type)}.`,
      });
    }

    const reqQtyNum = Number(requiredQuantity);
    const paidQtyNum = paidQuantity !== undefined && paidQuantity !== null ? Number(paidQuantity) : null;
    const bundlePriceNum = Number(bundlePrice);
    const priorityNum = Number(priority);
    const marginNum = Number(estimatedMarginPct);

    if (
      !Number.isFinite(reqQtyNum) ||
      reqQtyNum < 1 ||
      (paidQtyNum !== null && (!Number.isFinite(paidQtyNum) || paidQtyNum < 0)) ||
      !isNonNegativeFinite(bundlePriceNum) ||
      !isNonNegativeFinite(priorityNum) ||
      !isNonNegativeFinite(marginNum)
    ) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Campos numéricos do combo devem ser finitos e não-negativos.',
      });
    }

    if (eligibleCategoryIds !== undefined && !Array.isArray(eligibleCategoryIds)) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'eligibleCategoryIds deve ser um array.',
      });
    }

    if (
      (fixedVariationIds !== undefined && !Array.isArray(fixedVariationIds)) ||
      (fixedProductIds !== undefined && !Array.isArray(fixedProductIds))
    ) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'fixedVariationIds/fixedProductIds deve ser um array.',
      });
    }

    const resolvedFixedIds = Array.isArray(fixedVariationIds)
      ? fixedVariationIds
      : Array.isArray(fixedProductIds)
      ? fixedProductIds
      : [];

    const tenant = (await prisma.tenant.findFirst({ where: { slug: 'sagas-moda' } })) || (await prisma.tenant.findFirst());
    if (!tenant) {
      return res.status(500).json({ success: false, error: 'TenantError', message: 'Tenant não encontrado.' });
    }

    const created = await prisma.comboRule.create({
      data: {
        tenantId: tenant.id,
        name: name.trim(),
        tag: tag.trim(),
        type: type as ComboType,
        requiredQuantity: Math.trunc(reqQtyNum),
        paidQuantity: paidQtyNum !== null ? Math.trunc(paidQtyNum) : null,
        bundlePrice: bundlePriceNum,
        eligibleCategoryIds: Array.isArray(eligibleCategoryIds) ? eligibleCategoryIds : ['*'],
        fixedVariationIds: resolvedFixedIds,
        estimatedMarginPct: marginNum,
        isActive: Boolean(active),
        priority: Math.trunc(priorityNum),
      },
    });

    void recordSecurityAudit({
      actorUserId: (req as any).user?.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'COMBO_CREATE',
      entityName: 'Combo',
      entityId: created.id,
    }).catch(() => undefined);
    return res.status(201).json({
      success: true,
      message: 'Combo criado com sucesso!',
      data: serializeCombo(created),
    });
  } catch (error: any) {
    console.error('Erro em POST /api/combos:', error);
    return res.status(500).json({
      success: false,
      error: 'CreateComboError',
      message: 'Falha ao cadastrar combo.',
    });
  }
});

/**
 * PUT /api/combos/:id
 * Atualiza combo existente
 */
router.put('/:id', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      name,
      tag,
      type,
      requiredQuantity,
      paidQuantity,
      bundlePrice,
      eligibleCategoryIds,
      fixedVariationIds,
      fixedProductIds,
      estimatedMarginPct,
      active,
      priority,
    } = req.body;

    if (type !== undefined && (typeof type !== 'string' || !VALID_COMBO_TYPES.includes(type))) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: `Tipo de combo inválido: ${String(type)}.`,
      });
    }

    if (
      (requiredQuantity !== undefined && (!Number.isFinite(Number(requiredQuantity)) || Number(requiredQuantity) < 1)) ||
      (paidQuantity !== undefined && paidQuantity !== null && !isNonNegativeFinite(paidQuantity)) ||
      (bundlePrice !== undefined && !isNonNegativeFinite(bundlePrice)) ||
      (priority !== undefined && !isNonNegativeFinite(priority)) ||
      (estimatedMarginPct !== undefined && !isNonNegativeFinite(estimatedMarginPct))
    ) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'Campos numéricos do combo devem ser finitos e não-negativos.',
      });
    }

    if (eligibleCategoryIds !== undefined && !Array.isArray(eligibleCategoryIds)) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'eligibleCategoryIds deve ser um array.',
      });
    }

    const resolvedFixedIds =
      fixedVariationIds !== undefined ? fixedVariationIds : fixedProductIds;
    if (resolvedFixedIds !== undefined && !Array.isArray(resolvedFixedIds)) {
      return res.status(400).json({
        success: false,
        error: 'ValidationError',
        message: 'fixedVariationIds/fixedProductIds deve ser um array.',
      });
    }

    const updated = await prisma.comboRule.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: String(name).trim() }),
        ...(tag !== undefined && { tag: String(tag).trim() }),
        ...(type !== undefined && { type: type as ComboType }),
        ...(requiredQuantity !== undefined && { requiredQuantity: Math.trunc(Number(requiredQuantity)) }),
        ...(paidQuantity !== undefined && {
          paidQuantity: paidQuantity === null ? null : Math.trunc(Number(paidQuantity)),
        }),
        ...(bundlePrice !== undefined && { bundlePrice: Number(bundlePrice) }),
        ...(eligibleCategoryIds !== undefined && { eligibleCategoryIds }),
        ...(resolvedFixedIds !== undefined && { fixedVariationIds: resolvedFixedIds }),
        ...(estimatedMarginPct !== undefined && { estimatedMarginPct: Number(estimatedMarginPct) }),
        ...(active !== undefined && { isActive: Boolean(active) }),
        ...(priority !== undefined && { priority: Math.trunc(Number(priority)) }),
        updatedAt: new Date(),
      },
    });

    void recordSecurityAudit({
      actorUserId: (req as any).user?.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'COMBO_UPDATE',
      entityName: 'Combo',
      entityId: id,
    }).catch(() => undefined);
    return res.status(200).json({
      success: true,
      message: 'Combo atualizado com sucesso!',
      data: serializeCombo(updated),
    });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Combo não encontrado.',
      });
    }
    return res.status(500).json({
      success: false,
      error: 'UpdateComboError',
      message: 'Falha ao atualizar combo.',
    });
  }
});

/**
 * DELETE /api/combos/:id
 */
router.delete('/:id', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.comboRule.delete({ where: { id } });
    void recordSecurityAudit({
      actorUserId: (req as any).user?.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'COMBO_DELETE',
      entityName: 'Combo',
      entityId: id,
    }).catch(() => undefined);
    return res.status(200).json({ success: true, message: 'Combo removido com sucesso.' });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      return res.status(404).json({
        success: false,
        error: 'NotFoundError',
        message: 'Combo não encontrado.',
      });
    }
    return res.status(500).json({
      success: false,
      error: 'DeleteComboError',
      message: 'Falha ao deletar combo.',
    });
  }
});

export default router;
