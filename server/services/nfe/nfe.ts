/**
 * Adaptador público estável do motor NF-e (SAGAS.MODA / ERP SAGAS).
 *
 * CONTRATO FECHADO: este arquivo exporta exclusivamente as 4 operações fiscais
 * abaixo (e seus tipos internos), isolando completamente a biblioteca `nfewizard-io`
 * para permitir eventual troca de motor (ex: ponte NFePHP) sem refatoração do ERP.
 */

import {
  cancelarNFeEngine,
  cartaCorrecaoEngine,
  consultarNFeEngine,
  emitirNFeEngine,
} from './engine';
import type {
  CancelarNFeResult,
  CartaCorrecaoResult,
  ConsultaNFeStatus,
  EmitirNFePayload,
  EmitirNFeResult,
} from './types';

export type {
  CancelarNFeResult,
  CartaCorrecaoResult,
  ConsultaNFeStatus,
  EmitirNFePayload,
  EmitirNFeResult,
  NFeCsosn,
  NFeDestinatarioInput,
  NFeEnderecoInput,
  NFeItemInput,
  NFeMeioPagamento,
  NFePagamentoInput,
} from './types';

export async function emitirNFe(payload: EmitirNFePayload): Promise<EmitirNFeResult> {
  return emitirNFeEngine(payload);
}

export async function cancelarNFe(
  chave44: string,
  justificativa: string
): Promise<CancelarNFeResult> {
  return cancelarNFeEngine(chave44, justificativa);
}

export async function cartaCorrecao(
  chave44: string,
  texto: string
): Promise<CartaCorrecaoResult> {
  return cartaCorrecaoEngine(chave44, texto);
}

export async function consultarNFe(chave44: string): Promise<ConsultaNFeStatus> {
  return consultarNFeEngine(chave44);
}
