import { prisma } from '../db';

export async function recordSecurityAudit(input: {
  actorUserId?: string;
  ipAddress?: string;
  userAgent?: string;
  action: string;
  entityName: string;
  entityId?: string;
  beforeState?: any;
  afterState?: any;
}) {
  const sanitized = (value: any) => {
    if (!value || typeof value !== 'object') return value;
    const copy = { ...value };
    for (const key of Object.keys(copy)) {
      if (/secret|password|token|key|authorization/i.test(key)) copy[key] = '[REDACTED]';
    }
    return copy;
  };
  const tenant = await prisma.tenant.findFirst();
  if (!tenant) return;
  let actorUserId: string | null = null;
  if (input.actorUserId && input.actorUserId !== 'internal-service') {
    try {
      const actor = await prisma.user.findUnique({ where: { id: input.actorUserId }, select: { id: true } });
      if (actor) actorUserId = actor.id;
    } catch {
      actorUserId = null;
    }
  }
  let auditCreated = false;
  try {
  await prisma.auditLog.create({
    data: {
      tenantId: tenant.id,
      actorUserId,
      ipAddress: input.ipAddress,
      userAgent: input.userAgent,
      action: input.action,
      entityName: input.entityName,
      entityId: input.entityId || 'N/A',
      beforeState: sanitized(input.beforeState),
      afterState: sanitized(input.afterState),
    },
  });
    auditCreated = true;
  } catch (error) {
    console.error('[auditService] Falha transitória ao gravar auditoria:', error instanceof Error ? error.name : 'DatabaseError');
  }
  console.log(JSON.stringify({ audit: auditCreated, action: input.action, entityName: input.entityName, entityId: input.entityId, timestamp: new Date().toISOString() }));
}
