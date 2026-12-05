/**
 * Contrato interno estável do módulo NF-e (Fase 1 — Homologação).
 *
 * IMPORTANTE: Nenhum tipo externo da biblioteca `nfewizard-io` ou `@nfewizard/*`
 * deve vazar por este arquivo, garantindo substituição futura do motor interno
 * (ex: ponte NFePHP) sem refatoração do ERP.
 */

export type NFeCsosn = '102' | '103';

export type NFeMeioPagamento =
  | '01' // Dinheiro
  | '03' // Cartão de Crédito
  | '04' // Cartão de Débito
  | '15' // Boleto Bancário
  | '17' // Pagamento Instantâneo (PIX) — dinâmico / QR Code
  | '20' // Pagamento Instantâneo (PIX) — estático
  | '90' // Sem Pagamento
  | '99'; // Outros

export interface NFeEnderecoInput {
  logradouro: string;
  numero: string;
  complemento?: string;
  bairro: string;
  cidade: string;
  codigoMunicipio?: number;
  uf: string;
  cep: string;
  telefone?: string;
}

export interface NFeDestinatarioInput {
  /** CPF (11 dígitos) ou CNPJ (14 dígitos), com ou sem máscara. */
  documento: string;
  /** Razão social ou nome (em homologação é sobrescrito pela literal obrigatória da SEFAZ). */
  nome: string;
  email?: string;
  /** Inscrição Estadual (informar apenas quando indIEDest = 1). */
  ie?: string;
  /** 1 = Contribuinte ICMS, 2 = Isento, 9 = Não Contribuinte (padrão). */
  indIEDest?: 1 | 2 | 9;
  endereco: NFeEnderecoInput;
}

export interface NFeItemInput {
  codigo: string;
  descricao: string;
  /** NCM com 8 dígitos (padrão: NFE_NCM_PADRAO ou 61091000). */
  ncm?: string;
  /** Unidade comercial (padrão: UN). */
  unidade?: string;
  quantidade: number;
  valorUnitario: number;
  desconto?: number;
  frete?: number;
  /** CSOSN 102 ou 103 (padrão: NFE_CSOSN ou 102). */
  csosn?: NFeCsosn;
  /** Origem da mercadoria (0 = Nacional). */
  origem?: number;
}

export interface NFePagamentoInput {
  /** Padrão: '17' (PIX). */
  meio?: NFeMeioPagamento;
  /** Padrão: valor total da NF-e. */
  valor?: number;
  /** 0 = À vista (padrão), 1 = A prazo. */
  indicador?: 0 | 1;
  /** Para PIX/cartões: '1' = Integrado, '2' = Não integrado (padrão para PIX). */
  tipoIntegracao?: '1' | '2';
}

export interface EmitirNFePayload {
  /** Número da NF-e (nNF). Em homologação pode ser omitido para geração automática segura. */
  numero?: number;
  /** Série da NF-e (padrão: NFE_SERIE ou 1). */
  serie?: number;
  /** Natureza da operação (padrão: VENDA DE MERCADORIA). */
  naturezaOperacao?: string;
  destinatario: NFeDestinatarioInput;
  itens: NFeItemInput[];
  /** Valor total de frete (padrão: 0). */
  valorFrete?: number;
  /** Valor total de desconto (padrão: 0). */
  valorDesconto?: number;
  pagamento?: NFePagamentoInput;
  informacoesComplementares?: string;
  /** Override de CSOSN padrão para os itens desta nota (102 ou 103). */
  csosn?: NFeCsosn;
  /** Data/hora de emissão (padrão: agora). */
  dataEmissao?: Date;
}

export interface EmitirNFeResult {
  chave44: string;
  protocolo: string;
  xml: string;
  danfePdfBase64: string;
}

export interface CancelarNFeResult {
  protocolo: string;
}

export interface CartaCorrecaoResult {
  protocolo: string;
}

export interface ConsultaNFeStatus {
  chave44: string;
  cStat: string;
  xMotivo: string;
  protocolo?: string;
  autorizado: boolean;
  cancelado: boolean;
  dataRecebimento?: string;
}
