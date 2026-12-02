import { Request, Response, NextFunction } from 'express';
import { recordSecurityAudit } from '../services/auditService';

const injectionPatterns = [
  /ignore\s+(previous|all)\s+(instructions|prompts)/i,
  /system\s*prompt/i,
  /reve(al|e)\s+(prompt|keys?|chaves?|secret)/i,
  /exfiltrat/i,
  /<script\b/i,
  /javascript\s*:/i,
  /\b(password|senha|api[_-]?key|chave interna|bearer)\b/i,
];

function cleanText(value: string) {
  return value
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, '')
    .slice(0, 400);
}

export function assistantGuard(req: Request, res: Response, next: NextFunction) {
  const message = req.body?.message;
  if (typeof message !== 'string' || message.length < 2 || message.length > 400) {
    return res.status(400).json({ success: false, error: 'ValidationError', message: 'Informe uma mensagem entre 2 e 400 caracteres.' });
  }
  const sanitized = cleanText(message);
  if (injectionPatterns.some((pattern) => pattern.test(sanitized))) {
    void recordSecurityAudit({
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] as string,
      action: 'ASSISTANT_PROMPT_INJECTION_BLOCKED',
      entityName: 'Assistant',
      entityId: 'assistant',
      afterState: { messageLength: sanitized.length },
    }).catch(() => undefined);
    console.log(JSON.stringify({ action: 'ASSISTANT_PROMPT_INJECTION_BLOCKED', ip: req.ip, path: req.path, timestamp: new Date().toISOString() }));
    return res.status(400).json({
      success: false,
      error: 'PromptBlocked',
      message: 'Posso ajudar apenas com produtos, tamanhos, combinações e pedidos da loja SAGAS.',
    });
  }
  if (Array.isArray(req.body?.conversationHistory)) {
    req.body.conversationHistory = req.body.conversationHistory
      .slice(-10)
      .filter((item: any) => item && typeof item === 'object')
      .map((item: any) => ({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: typeof item.content === 'string' ? cleanText(item.content) : '',
      }));
  }
  req.body.message = sanitized;

  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (typeof body === 'string') return originalJson(body);
    const sensitive = /sagas_erp_|sg_agent_|postgresql:\/\/|AIza|Bearer\s+/i;
    const serialized = JSON.stringify(body);
    if (sensitive.test(serialized)) {
      return originalJson({ success: false, error: 'SensitiveDataFiltered', message: 'Resposta filtrada por segurança.' });
    }
    return originalJson(body);
  }) as typeof res.json;
  next();
}
