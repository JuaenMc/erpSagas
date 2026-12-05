import React from 'react';
import { Order } from '../types';

interface ThermalLabel100x150Props {
  order: Order;
  preview?: boolean;
  /** URL ou Data URL da etiqueta raster do marketplace (PDF/PNG) a preservar intacta na Zona A (~105mm). */
  marketplaceLabelImageUrl?: string | null;
  /** Quando true, emula estouro da Zona A (>105mm) imprimindo o bloco fiscal em 2ª etiqueta. */
  overflowSecondLabel?: boolean;
}

function formatNfeKey44(key?: string | null): string | null {
  if (!key) return null;
  const digits = key.replace(/\D/g, '');
  if (digits.length === 0) return null;
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

function formatCpfCnpj(doc?: string | null): string {
  const digits = String(doc || '').replace(/\D/g, '');
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
  }
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`;
  }
  return doc || '-';
}

export const ThermalLabel100x150: React.FC<ThermalLabel100x150Props> = ({
  order,
  preview = false,
  marketplaceLabelImageUrl,
  overflowSecondLabel = false,
}) => {
  const addr = order.shippingAddress;
  const items = Array.isArray(order.items) ? order.items : [];
  const totalPieces = items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const tracking = order.trackingCode || order.trackingNumber || 'SEM RASTREIO';
  const rawKey = (order.nfeKey || order.invoice?.chaveAcesso || '').replace(/\D/g, '');
  const nfeKeyFormatted = formatNfeKey44(rawKey);
  const nfeSeries = order.nfeSeries || (order.invoice?.serie ? String(order.invoice.serie) : '1');
  const nfeNumber = order.nfeNumber || (order.invoice?.numeroNfe ? String(order.invoice.numeroNfe) : null);
  const nfeProtocol = order.nfeProtocol || order.invoice?.protocoloAutorizacao || null;
  const emittedDate = order.nfeEmittedAt
    ? new Date(order.nfeEmittedAt).toLocaleDateString('pt-BR')
    : new Date(order.createdAt || Date.now()).toLocaleDateString('pt-BR');
  const resolvedMarketplaceImg = marketplaceLabelImageUrl ?? order.marketplaceLabelUrl ?? null;

  const pageClass = `thermal-label-page bg-white text-black font-sans border-2 border-black box-border flex flex-col justify-between overflow-hidden ${
    preview ? 'w-[340px] h-[510px] p-2.5 text-[9.5px]' : 'w-[100mm] h-[150mm] p-[3mm] text-[8.5pt]'
  }`;

  const renderFiscalBlock = (isSecondPage: boolean) => (
    <div
      className={`border-t-2 border-black pt-1.5 flex flex-col justify-between ${
        isSecondPage ? 'border-t-0 flex-1' : preview ? 'h-[150px]' : 'h-[45mm]'
      }`}
    >
      <div className="space-y-0.5">
        <div className="flex items-center justify-between font-black text-[8px] uppercase tracking-tight">
          <span>
            DANFE SIMPLIFICADO — NF-e nº {nfeNumber || '-'}
          </span>
          <span>SÉRIE {nfeSeries}</span>
        </div>

        <div className="flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0 space-y-0.5 text-[7px] leading-tight">
            <div className="truncate">
              <strong>REM:</strong> SAGAS.MODA • SP
            </div>
            <div className="truncate">
              <strong>DEST:</strong> {order.customerName.toUpperCase()} •{' '}
              {formatCpfCnpj(order.customerDoc)} • {addr?.state || '-'}
            </div>
            <div>
              <strong>TOTAL:</strong> R$ {Number(order.total || 0).toFixed(2)} •{' '}
              <strong>ITENS:</strong> {totalPieces} • <strong>DATA:</strong> {emittedDate}
            </div>
            {nfeKeyFormatted ? (
              <div className="font-mono text-[6.8px] font-bold break-all pt-0.5">
                CHAVE: {nfeKeyFormatted}
              </div>
            ) : (
              <div className="text-[7.5px] font-bold italic pt-0.5">
                NF-e pendente de emissão
              </div>
            )}
          </div>

          {/* Indicador visual do QR Code de consulta SEFAZ (gerado nativamente em ZPL/PDF) */}
          <div
            className="w-11 h-11 border border-black shrink-0 flex flex-col items-center justify-center text-[6px] font-mono font-bold text-center leading-none p-0.5"
            title={
              rawKey.length === 44
                ? `QR SEFAZ: ${rawKey}`
                : 'QR gerado após emissão da NF-e'
            }
          >
            <span>QR</span>
            <span className="mt-0.5">{rawKey.length === 44 ? 'SEFAZ' : 'PEND.'}</span>
          </div>
        </div>
      </div>

      {/* Faixa Code128 visual da chave 44 (no ZPL/PDF é impresso em Code128 nativo) */}
      <div className="pt-1 space-y-0.5">
        {rawKey.length === 44 ? (
          <>
            <div
              className="w-full h-5 border-y border-black/40"
              style={{
                backgroundImage:
                  'repeating-linear-gradient(90deg, #000 0px, #000 1.5px, #fff 1.5px, #fff 3px, #000 3px, #000 4px, #fff 4px, #fff 6px)',
              }}
              aria-label={`Código de barras Code128 da chave ${rawKey}`}
            />
            <div className="flex justify-between font-mono text-[6.5px]">
              <span>PROT: {nfeProtocol || '-'}</span>
              <span>PEDIDO: #{order.orderNumber}</span>
            </div>
          </>
        ) : (
          <div className="flex justify-between font-mono text-[7px] border-t border-black/30 pt-0.5">
            <span>PAGTO: {(order.paymentMethod || 'PIX').toUpperCase()}</span>
            <span>PEDIDO: #{order.orderNumber}</span>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className={pageClass}>
        {/* ZONA A (~105mm): Raster do Marketplace INTACTO ou Etiqueta de Expedição */}
        <div
          className={`flex flex-col justify-between overflow-hidden ${
            overflowSecondLabel
              ? 'flex-1'
              : preview
              ? 'h-[340px]'
              : 'h-[100mm]'
          }`}
        >
          {resolvedMarketplaceImg ? (
            <div className="w-full h-full flex items-center justify-center bg-white">
              <img
                src={resolvedMarketplaceImg}
                alt={`Etiqueta Marketplace Pedido ${order.orderNumber}`}
                className="max-w-full max-h-full object-contain"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              {/* Cabeçalho Remetente & Canal */}
              <div className="border-b-2 border-black pb-1 flex items-start justify-between gap-2">
                <div>
                  <div className="font-black text-xs tracking-tight leading-none">SAGAS.MODA</div>
                  <div className="text-[7px] font-bold uppercase mt-0.5">
                    ZONA A (105mm) • EXPEDIÇÃO 100×150
                  </div>
                  <div className="text-[8px] font-mono font-bold mt-0.5">
                    PEDIDO: #{order.orderNumber}
                  </div>
                </div>
                <div className="text-right">
                  <div className="inline-block bg-black text-white font-black text-[8px] px-1.5 py-0.5 uppercase">
                    {(order.carrierService || 'CORREIOS').replace(/_/g, ' ')}
                  </div>
                  <div className="text-[7px] font-bold uppercase mt-0.5">
                    CANAL: {order.channel.replace(/_/g, ' ')}
                  </div>
                </div>
              </div>

              {/* Rastreio em destaque */}
              <div className="border border-black py-1 px-2 text-center bg-white">
                <div className="text-[6.5px] font-bold uppercase tracking-widest">
                  CÓDIGO DE RASTREAMENTO
                </div>
                <div className="font-mono font-black text-xs tracking-widest mt-0.5 break-all">
                  {tracking}
                </div>
              </div>

              {/* Destinatário completo */}
              <div className="border-b border-black pb-1 space-y-0.5">
                <div className="text-[7px] font-black uppercase tracking-wider">DESTINATÁRIO</div>
                <div className="font-black text-[11px] uppercase leading-tight">
                  {order.customerName}
                </div>
                {order.customerDoc && (
                  <div className="text-[7.5px] font-mono">
                    CPF/CNPJ: {formatCpfCnpj(order.customerDoc)}
                  </div>
                )}
                <div className="text-[8px] font-semibold leading-snug">
                  {addr?.street || 'Endereço não informado'}
                  {addr?.number ? `, ${addr.number}` : ''}
                  {addr?.complement ? ` - ${addr.complement}` : ''}
                </div>
                {addr?.neighborhood && (
                  <div className="text-[8px]">Bairro: {addr.neighborhood}</div>
                )}
                <div className="flex items-center justify-between pt-0.5">
                  <span className="font-black text-[9px] uppercase">
                    {addr?.city || '-'} / {addr?.state || '-'}
                  </span>
                  <span className="font-mono font-black text-[10px] border border-black px-1.5 py-0.5">
                    CEP {addr?.zipCode || '00000-000'}
                  </span>
                </div>
              </div>

              {/* Itens compactos */}
              <div>
                <div className="text-[7px] font-black uppercase mb-0.5">
                  ITENS ({totalPieces} {totalPieces === 1 ? 'PEÇA' : 'PEÇAS'}) • TOTAL R${' '}
                  {Number(order.total || 0).toFixed(2)}
                </div>
                <div className="space-y-0.5 text-[7.5px]">
                  {items.slice(0, 4).map((item, idx) => (
                    <div key={item.id || idx} className="flex justify-between gap-1 truncate">
                      <span className="truncate">
                        <strong>{item.quantity}x</strong> {item.productName} ({item.size}/{item.color})
                      </span>
                      <span className="font-mono shrink-0">{item.sku || '-'}</span>
                    </div>
                  ))}
                  {items.length > 4 && (
                    <div className="text-[7px] italic">
                      + {items.length - 4} item(ns) no pedido
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ZONA B (~45mm): Bloco Fiscal DANFE Simplificado (na mesma etiqueta se não houver overflow) */}
        {!overflowSecondLabel && renderFiscalBlock(false)}
      </div>

      {/* Fallback 2ª Etiqueta quando Zona A estourar 105mm */}
      {overflowSecondLabel && (
        <div className={pageClass}>
          <div className="text-[8px] font-black uppercase text-center border-b border-black pb-1">
            CONTINUAÇÃO FISCAL — ETIQUETA 2/2 (MODO FALLBACK)
          </div>
          {renderFiscalBlock(true)}
        </div>
      )}
    </div>
  );
};
