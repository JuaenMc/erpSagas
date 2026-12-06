import React, { useState, useEffect } from 'react';
import {
  Printer,
  Package,
  CheckCircle2,
  Copy,
  Truck,
  Filter,
  Save,
  Loader2,
  AlertTriangle,
  CreditCard,
  FileText,
  Download,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { Order, DeliveryStatus } from '../types';
import { generateZpl10x15, ThermalLabelData } from '../logic/combo-engine';
import { ThermalLabel100x150 } from './ThermalLabel100x150';
import apiClient from '../services/apiClient';

interface LogisticsHubProps {
  orders: Order[];
  setOrders: React.Dispatch<React.SetStateAction<Order[]>>;
}

export const LogisticsHub: React.FC<LogisticsHubProps> = ({ orders, setOrders }) => {
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(orders[0] || null);
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [isZplView, setIsZplView] = useState(false);
  const [copiedZpl, setCopiedZpl] = useState(false);
  const [isBatchModalOpen, setIsBatchModalOpen] = useState(false);
  const [batchFeedback, setBatchFeedback] = useState<string | null>(null);

  // Estado para gestão real de Status e Código de Rastreio (Tarefa 4)
  const [statusInput, setStatusInput] = useState<string>('PENDING_PAYMENT');
  const [trackingInput, setTrackingInput] = useState<string>('');
  const [pixReferenceInput, setPixReferenceInput] = useState<string>('');
  const [savingOrderId, setSavingOrderId] = useState<string | null>(null);
  const [confirmingPixOrderId, setConfirmingPixOrderId] = useState<string | null>(null);
  const [emittingNfeOrderId, setEmittingNfeOrderId] = useState<string | null>(null);
  const [downloadingDocKey, setDownloadingDocKey] = useState<string | null>(null);
  const [orderNotice, setOrderNotice] = useState<string | null>(null);
  const [printQueue, setPrintQueue] = useState<Order[]>([]);

  const canEmitNfe = (order: Order): boolean => {
    if (order.nfeKey && order.nfeKey.trim().length === 44) return false;
    const pStatus = String(order.paymentStatus || '').toUpperCase();
    const bStatus = getOrderBackendStatus(order);
    return (
      pStatus === 'APPROVED' ||
      pStatus === 'PAID' ||
      ['PAID', 'PICKING', 'CHECKED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(
        bStatus
      )
    );
  };

  const handleEmitNfe = async (order: Order) => {
    if (!canEmitNfe(order)) return;
    try {
      setEmittingNfeOrderId(order.id);
      const res = await apiClient.post<any>(`/api/admin/orders/${order.id}/emit-nfe`, {});
      const data = res?.data;
      const updatedOrder: Order = {
        ...order,
        nfeKey: data?.nfeKey44 || order.nfeKey,
        nfeNumber: data?.nfeNumber || order.nfeNumber,
        nfeSeries: data?.nfeSeries || order.nfeSeries || '1',
        nfeProtocol: data?.nfeProtocol || order.nfeProtocol,
        nfeStatus: 'AUTORIZADA',
        nfeError: null,
        nfeEmittedAt: data?.nfeEmittedAt || new Date().toISOString(),
      };
      setOrders((prev) => prev.map((o) => (o.id === order.id ? updatedOrder : o)));
      if (selectedOrder?.id === order.id) {
        setSelectedOrder(updatedOrder);
      }
      setOrderNotice(
        `NF-e nº ${updatedOrder.nfeNumber} autorizada (Chave ${String(updatedOrder.nfeKey || '').slice(0, 12)}...).`
      );
      setTimeout(() => setOrderNotice(null), 5000);
    } catch (err: any) {
      const reason = err?.message || 'Falha ao emitir NF-e na SEFAZ.';
      const rejectedOrder: Order = {
        ...order,
        nfeStatus: err?.status === 409 ? order.nfeStatus : 'REJEITADA',
        nfeError: err?.status === 409 ? order.nfeError : reason,
      };
      setOrders((prev) => prev.map((o) => (o.id === order.id ? rejectedOrder : o)));
      if (selectedOrder?.id === order.id) {
        setSelectedOrder(rejectedOrder);
      }
      setOrderNotice(`NF-e rejeitada: ${reason}`);
      setTimeout(() => setOrderNotice(null), 6000);
    } finally {
      setEmittingNfeOrderId(null);
    }
  };

  const handleOpenOrDownloadAdminFile = async (
    endpoint: string,
    filename: string,
    mode: 'open' | 'download',
    key: string
  ) => {
    try {
      setDownloadingDocKey(key);
      const blob = await apiClient.downloadBlob(endpoint);
      const blobUrl = URL.createObjectURL(blob);
      if (mode === 'open') {
        window.open(blobUrl, '_blank', 'noopener,noreferrer');
      } else {
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    } catch (err: any) {
      setOrderNotice(`Erro ao baixar arquivo: ${err?.message || 'Falha na API'}`);
      setTimeout(() => setOrderNotice(null), 4000);
    } finally {
      setDownloadingDocKey(null);
    }
  };

  const getOrderBackendStatus = (order: Order): string =>
    order.backendStatus ||
    (order.status === 'PROCESSING'
      ? 'PAID'
      : order.status === 'LABEL_GENERATED'
      ? 'PACKED'
      : order.status);

  const isOrderPaidForDispatch = (order: Order): boolean => {
    const st = getOrderBackendStatus(order);
    if (st === 'CANCELLED' || st === 'PENDING_PAYMENT') return false;
    return true;
  };

  useEffect(() => {
    if (orders.length === 0) {
      if (selectedOrder !== null) setSelectedOrder(null);
      return;
    }
    if (!selectedOrder || !orders.some((o) => o.id === selectedOrder.id)) {
      setSelectedOrder(orders[0]);
    }
  }, [orders, selectedOrder]);

  useEffect(() => {
    if (selectedOrder) {
      const currentBackendStatus =
        selectedOrder.backendStatus ||
        (selectedOrder.status === 'PROCESSING'
          ? 'PAID'
          : selectedOrder.status === 'LABEL_GENERATED'
          ? 'PACKED'
          : selectedOrder.status);
      setStatusInput(currentBackendStatus);
      setTrackingInput(selectedOrder.trackingCode || selectedOrder.trackingNumber || '');
    }
  }, [selectedOrder]);

  useEffect(() => {
    setPixReferenceInput('');
  }, [selectedOrder?.id]);

  // Confirmação manual atômica de pagamento PIX (baixa estoque + libera NF-e e etiqueta 100x150)
  const handleConfirmPixPayment = async (order: Order, reference?: string) => {
    try {
      setConfirmingPixOrderId(order.id);
      const trimmedRef = (reference ?? '').trim();
      const res = await apiClient.post<any>(`/api/admin/orders/${order.id}/confirm-pix`, {
        ...(trimmedRef ? { paymentReference: trimmedRef } : {}),
      });

      const resolvedStatus = (res?.data?.status || 'PAID') as Order['backendStatus'];
      const updatedOrder: Order = {
        ...order,
        status:
          resolvedStatus === 'SHIPPED'
            ? 'SHIPPED'
            : resolvedStatus === 'DELIVERED'
            ? 'DELIVERED'
            : resolvedStatus === 'PACKED'
            ? 'LABEL_GENERATED'
            : 'PAID',
        backendStatus: resolvedStatus || 'PAID',
        paymentStatus: 'APPROVED',
        paidAt: res?.data?.paidAt || new Date().toISOString(),
        deliveryStatus:
          resolvedStatus === 'DELIVERED'
            ? 'ENTREGUE'
            : resolvedStatus === 'SHIPPED'
            ? 'EM_TRANSITO'
            : 'POSTADO',
      };

      setOrders((prev) => prev.map((o) => (o.id === order.id ? updatedOrder : o)));
      if (selectedOrder?.id === order.id) {
        setSelectedOrder(updatedOrder);
        setStatusInput(resolvedStatus || 'PAID');
        setPixReferenceInput('');
      }

      setOrderNotice(
        `Pagamento PIX confirmado para o pedido ${order.orderNumber}${
          trimmedRef ? ` (Ref: ${trimmedRef})` : ''
        }. Botões Emitir NF-e e Etiqueta 100x150 (PDF/ZPL) liberados!`
      );
      setTimeout(() => setOrderNotice(null), 5000);
    } catch (err: any) {
      setOrderNotice(`Erro ao confirmar pagamento PIX: ${err?.message || 'Falha na API'}`);
      setTimeout(() => setOrderNotice(null), 5000);
    } finally {
      setConfirmingPixOrderId(null);
    }
  };

  // Filtros Avançados
  const [filterChannel, setFilterChannel] = useState<string>('ALL');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [filterSaleType, setFilterSaleType] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const filteredOrders = orders.filter((order) => {
    if (filterChannel !== 'ALL' && order.channel !== filterChannel) return false;
    if (filterStatus === 'PENDING' && order.labelPrinted) return false;
    if (filterStatus === 'PRINTED' && !order.labelPrinted) return false;
    if (filterSaleType !== 'ALL' && order.saleType !== filterSaleType) return false;
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      const matchNum = order.orderNumber.toLowerCase().includes(q);
      const matchCustomer = order.customerName.toLowerCase().includes(q);
      const matchTracking = (order.trackingCode || order.trackingNumber || '')
        .toLowerCase()
        .includes(q);
      if (!matchNum && !matchCustomer && !matchTracking) return false;
    }
    return true;
  });

  const pendingOrders = filteredOrders.filter((o) => !o.labelPrinted && isOrderPaidForDispatch(o));
  const printableFilteredOrders = filteredOrders.filter((o) => isOrderPaidForDispatch(o));

  const handleSelectAll = (checked: boolean) => {
    if (checked) {
      setSelectedOrderIds(printableFilteredOrders.map((o) => o.id));
    } else {
      setSelectedOrderIds([]);
    }
  };

  const handleToggleSelectOrder = (order: Order) => {
    if (!isOrderPaidForDispatch(order)) return;
    setSelectedOrderIds((prev) =>
      prev.includes(order.id) ? prev.filter((x) => x !== order.id) : [...prev, order.id]
    );
  };

  // Persistir alteração de status e código de rastreio no banco Neon
  const handleUpdateOrderStatusAndTracking = async (
    order: Order,
    newBackendStatus: string,
    newTrackingCode?: string
  ) => {
    try {
      setSavingOrderId(order.id);
      const finalTracking =
        newTrackingCode !== undefined
          ? newTrackingCode.trim()
          : (selectedOrder?.id === order.id ? trackingInput.trim() : '') ||
            order.trackingCode ||
            order.trackingNumber;

      await apiClient.put(`/api/admin/orders/${order.id}/status`, {
        status: newBackendStatus,
        trackingCode: finalTracking,
      });

      let erpStatus: Order['status'] = 'PENDING_PAYMENT';
      if (newBackendStatus === 'PAID' || newBackendStatus === 'PICKING') erpStatus = 'PAID';
      else if (newBackendStatus === 'PACKED') erpStatus = 'LABEL_GENERATED';
      else if (newBackendStatus === 'SHIPPED') erpStatus = 'SHIPPED';
      else if (newBackendStatus === 'DELIVERED') erpStatus = 'DELIVERED';
      else if (newBackendStatus === 'CANCELLED') erpStatus = 'CANCELLED';

      let deliveryStatus: DeliveryStatus = 'PENDENTE';
      if (newBackendStatus === 'SHIPPED') deliveryStatus = 'EM_TRANSITO';
      else if (newBackendStatus === 'DELIVERED') deliveryStatus = 'ENTREGUE';
      else if (newBackendStatus === 'PAID' || newBackendStatus === 'PACKED') deliveryStatus = 'POSTADO';

      const updatedOrder: Order = {
        ...order,
        status: erpStatus,
        backendStatus: newBackendStatus as any,
        paymentStatus:
          newBackendStatus === 'PAID'
            ? 'APPROVED'
            : newBackendStatus === 'CANCELLED'
            ? order.paymentStatus === 'APPROVED'
              ? 'REFUNDED'
              : 'CANCELLED'
            : order.paymentStatus,
        trackingCode: finalTracking,
        trackingNumber: finalTracking || order.trackingNumber,
        deliveryStatus,
        labelPrinted:
          order.labelPrinted || ['PACKED', 'SHIPPED', 'DELIVERED'].includes(newBackendStatus),
      };

      setOrders((prev) => prev.map((o) => (o.id === order.id ? updatedOrder : o)));
      if (selectedOrder?.id === order.id) {
        setSelectedOrder(updatedOrder);
      }

      setOrderNotice(
        `Pedido ${order.orderNumber} atualizado para ${getStatusLabelPt(newBackendStatus)} no banco Neon!`
      );
      setTimeout(() => setOrderNotice(null), 4000);
    } catch (err: any) {
      setOrderNotice(`Erro ao atualizar pedido: ${err?.message || 'Falha na API'}`);
      setTimeout(() => setOrderNotice(null), 4000);
    } finally {
      setSavingOrderId(null);
    }
  };

  const getStatusLabelPt = (st?: string) => {
    switch (st) {
      case 'PENDING_PAYMENT':
        return 'Pendente';
      case 'PAID':
      case 'PROCESSING':
        return 'Pago';
      case 'PACKED':
      case 'LABEL_GENERATED':
        return 'Etiqueta Gerada';
      case 'SHIPPED':
        return 'Enviado';
      case 'DELIVERED':
        return 'Entregue';
      case 'CANCELLED':
        return 'Cancelado';
      default:
        return st || 'Pendente';
    }
  };

  const handlePrintSingle = async (order: Order) => {
    if (!isOrderPaidForDispatch(order)) {
      setOrderNotice(
        'Aguardando confirmação de pagamento. Confirme o pagamento (Pago) antes de imprimir etiqueta ou expedir.'
      );
      setTimeout(() => setOrderNotice(null), 4000);
      return;
    }

    const currentSt = getOrderBackendStatus(order);
    if (['PAID', 'PICKING', 'CHECKED'].includes(currentSt)) {
      await handleUpdateOrderStatusAndTracking(order, 'PACKED', order.trackingCode || order.trackingNumber);
    }

    setPrintQueue([order]);
    setTimeout(() => {
      window.print();
    }, 100);
  };

  const handleBatchPrint = async () => {
    const rawTargets =
      selectedOrderIds.length > 0
        ? orders.filter((o) => selectedOrderIds.includes(o.id))
        : pendingOrders;
    const targetOrders = rawTargets.filter((o) => isOrderPaidForDispatch(o));

    if (targetOrders.length === 0) {
      setBatchFeedback('Nenhum pedido pago disponível para emissão de etiqueta.');
      return;
    }

    setBatchFeedback(
      `Gerando lote de ${targetOrders.length} etiqueta(s) térmicas 100x150mm + DANFE Simplificado...`
    );

    for (const ord of targetOrders) {
      const st = getOrderBackendStatus(ord);
      if (['PAID', 'PICKING', 'CHECKED'].includes(st)) {
        await handleUpdateOrderStatusAndTracking(
          ord,
          'PACKED',
          ord.trackingCode || ord.trackingNumber
        );
      }
    }

    setPrintQueue(targetOrders);
    setBatchFeedback(
      `Lote de ${targetOrders.length} etiqueta(s) pronto! Abrindo impressão térmica 100x150mm...`
    );

    setTimeout(() => {
      window.print();
      setBatchFeedback(null);
      setIsBatchModalOpen(false);
    }, 200);
  };

  const getLabelData = (order: Order): ThermalLabelData => {
    const itemsSummary = (order.items || []).map((i) => `${i.quantity}x ${i.sku}`).join(', ');
    const totalItemsCount = (order.items || []).reduce(
      (sum, i) => sum + Number(i.quantity || 1),
      0
    );
    const addr = order.shippingAddress;

    return {
      orderId: order.orderNumber,
      channel: order.channel,
      trackingNumber: order.trackingCode || order.trackingNumber,
      recipientName: order.customerName,
      recipientDoc: order.customerDoc,
      addressLine1: `${addr?.street || ''}, ${addr?.number || ''}${
        addr?.complement ? ` - ${addr.complement}` : ''
      }`,
      addressLine2: addr?.neighborhood || '',
      city: addr?.city || '',
      state: addr?.state || '',
      zipCode: addr?.zipCode || '',
      serviceCode: order.carrierService || '',
      packageWeightGrams: 420,
      itemsSummary,
      declarationValue: Number(order.total || 0),
      totalItemsCount,
      nfeKey44: order.nfeKey || order.invoice?.chaveAcesso || null,
      nfeNumber: order.nfeNumber || (order.invoice?.numeroNfe ? String(order.invoice.numeroNfe) : null),
      nfeSeries: order.nfeSeries || (order.invoice?.serie ? String(order.invoice.serie) : '1'),
      nfeProtocol: order.nfeProtocol || order.invoice?.protocoloAutorizacao || null,
      nfeEmittedAt: order.nfeEmittedAt || order.createdAt,
    };
  };

  const currentZpl = selectedOrder ? generateZpl10x15(getLabelData(selectedOrder)) : '';

  const handleCopyZpl = () => {
    navigator.clipboard.writeText(currentZpl);
    setCopiedZpl(true);
    setTimeout(() => setCopiedZpl(false), 2000);
  };

  return (
    <div className="space-y-6">
      {/* Banner Superior */}
      <div className="bg-gradient-to-r from-stone-900 via-indigo-950 to-stone-900 rounded-2xl p-6 text-white shadow-md relative overflow-hidden">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-indigo-500/20 border border-indigo-500/40 text-indigo-300 text-xs font-semibold mb-2">
              <Printer className="w-3.5 h-3.5" />
              <span>Gestão de Pedidos Real-Time & Logística 10x15cm</span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight">
              Pedidos, Status (Pendente → Pago → Enviado → Entregue) & DANFE
            </h2>
            <p className="text-stone-300 text-sm mt-1 max-w-2xl">
              Gerencie os pedidos reais vindos da loja <strong>sagas.moda</strong>, atualize status e código de rastreio diretamente no banco Neon e imprima etiquetas térmicas 100x150mm.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={() => setIsBatchModalOpen(true)}
              disabled={printableFilteredOrders.length === 0}
              className="flex items-center gap-2 px-5 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs shadow-md transition-all shrink-0 cursor-pointer disabled:opacity-40"
            >
              <Printer className="w-4 h-4" />
              <span>
                {selectedOrderIds.length > 0
                  ? `Imprimir Selecionados (${selectedOrderIds.length})`
                  : `Imprimir Pagos do Filtro (${pendingOrders.length})`}
              </span>
            </button>
          </div>
        </div>
      </div>

      {orderNotice && (
        <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-900 text-xs font-bold flex items-center justify-between shadow-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{orderNotice}</span>
          </div>
          <button onClick={() => setOrderNotice(null)} className="text-emerald-700 font-bold">
            ✕
          </button>
        </div>
      )}

      {/* Barra de Filtros Avançados */}
      <div className="bg-white border border-stone-200 rounded-2xl p-4 shadow-xs space-y-3 text-xs">
        <div className="flex items-center justify-between pb-2 border-b border-stone-200 font-bold text-stone-800">
          <span className="flex items-center gap-1.5">
            <Filter className="w-4 h-4 text-indigo-600" />
            Filtros Avançados da Fila de Pedidos
          </span>
          <span className="text-stone-500 font-normal">
            Mostrando <strong>{filteredOrders.length}</strong> de {orders.length} pedidos no banco
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
          <div>
            <label className="block text-[11px] font-semibold text-stone-600 mb-1">
              Plataforma / Canal:
            </label>
            <select
              value={filterChannel}
              onChange={(e) => setFilterChannel(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-stone-300 text-stone-900 bg-white font-medium"
            >
              <option value="ALL">Todas as Plataformas</option>
              <option value="APP_SAGAS">App sagas.moda</option>
              <option value="SHOPEE">Shopee Brasil</option>
              <option value="MERCADO_LIVRE">Mercado Livre</option>
              <option value="TIKTOK_SHOP">TikTok Shop</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-stone-600 mb-1">
              Status da Etiqueta:
            </label>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-stone-300 text-stone-900 bg-white font-medium"
            >
              <option value="ALL">Todos os Status</option>
              <option value="PENDING">Pendente de Impressão</option>
              <option value="PRINTED">Já Impressas</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-stone-600 mb-1">
              Tipo de Venda:
            </label>
            <select
              value={filterSaleType}
              onChange={(e) => setFilterSaleType(e.target.value)}
              className="w-full px-2.5 py-1.5 rounded-lg border border-stone-300 text-stone-900 bg-white font-medium"
            >
              <option value="ALL">Todos os Tipos</option>
              <option value="COMBO">Combos</option>
              <option value="FLASH_SALE">Oferta Relâmpago (Flash Sale)</option>
              <option value="NORMAL">Venda Regular de Tabela</option>
            </select>
          </div>

          <div>
            <label className="block text-[11px] font-semibold text-stone-600 mb-1">
              Buscar Pedido / Cliente / Rastreio:
            </label>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Ex: SG-2026, Nome do cliente, BR..."
              className="w-full px-2.5 py-1.5 rounded-lg border border-stone-300 text-stone-900 bg-white"
            />
          </div>
        </div>
      </div>

      {/* Grid: Tabela de Pedidos Multicanal & Gestão de Status / Etiqueta Térmica */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Tabela de Pedidos (7 cols) */}
        <div className="lg:col-span-7 bg-white border border-stone-200 rounded-2xl p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={
                  selectedOrderIds.length === printableFilteredOrders.length &&
                  printableFilteredOrders.length > 0
                }
                disabled={printableFilteredOrders.length === 0}
                onChange={(e) => handleSelectAll(e.target.checked)}
                className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 disabled:opacity-40"
              />
              <span className="text-xs font-bold text-stone-800">
                Selecionar Pagos ({selectedOrderIds.length}/{printableFilteredOrders.length})
              </span>
            </div>
          </div>

          {filteredOrders.length === 0 ? (
            <div className="p-10 text-center bg-stone-50 rounded-xl border border-dashed border-stone-300">
              <Package className="w-8 h-8 text-stone-400 mx-auto mb-2" />
              <p className="text-stone-700 font-bold text-sm">
                Nenhum pedido registrado no banco Neon
              </p>
              <p className="text-stone-500 text-xs mt-1">
                Assim que um cliente finalizar uma compra em sagas.moda, o pedido aparecerá aqui em tempo real.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredOrders.map((order) => {
                const isSelected = selectedOrder?.id === order.id;
                const isChecked = selectedOrderIds.includes(order.id);
                const currentStatus = getOrderBackendStatus(order);
                const canDispatch = isOrderPaidForDispatch(order);
                const paymentMethodLabel = (order.paymentMethod || 'PIX').toUpperCase();
                const paymentStatusLabel = (
                  order.paymentStatus || (currentStatus === 'PENDING_PAYMENT' ? 'PENDING' : 'APPROVED')
                ).toUpperCase();

                return (
                  <div
                    key={order.id}
                    className={`p-4 rounded-xl border transition-all flex items-start gap-3 ${
                      isSelected
                        ? 'border-indigo-500 bg-indigo-50/40 ring-1 ring-indigo-400'
                        : 'border-stone-200 hover:border-stone-300 bg-white'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={!canDispatch}
                      title={!canDispatch ? 'Aguardando confirmação de pagamento' : 'Incluir no lote'}
                      onChange={() => handleToggleSelectOrder(order)}
                      className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 mt-1 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                    />

                    <div
                      className="flex-1 cursor-pointer"
                      onClick={() => setSelectedOrder(order)}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-extrabold text-stone-900 text-sm">
                              {order.orderNumber}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded ${
                                order.channel === 'APP_SAGAS'
                                  ? 'bg-rose-100 text-rose-800'
                                  : order.channel === 'SHOPEE'
                                  ? 'bg-orange-100 text-orange-800'
                                  : order.channel === 'MERCADO_LIVRE'
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-stone-800 text-white'
                              }`}
                            >
                              {order.channel.replace('_', ' ')}
                            </span>
                            <span
                              className={`text-[10px] font-extrabold px-2 py-0.5 rounded-full border ${
                                currentStatus === 'DELIVERED'
                                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                  : currentStatus === 'SHIPPED' || currentStatus === 'OUT_FOR_DELIVERY'
                                  ? 'bg-blue-100 text-blue-800 border-blue-300'
                                  : currentStatus === 'PAID' || currentStatus === 'PACKED'
                                  ? 'bg-indigo-100 text-indigo-800 border-indigo-300'
                                  : currentStatus === 'CANCELLED'
                                  ? 'bg-rose-100 text-rose-800 border-rose-300'
                                  : 'bg-amber-100 text-amber-800 border-amber-300'
                              }`}
                            >
                              {getStatusLabelPt(currentStatus)}
                            </span>
                            <span
                              className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                paymentStatusLabel === 'APPROVED'
                                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                  : paymentStatusLabel === 'CANCELLED' || paymentStatusLabel === 'REJECTED'
                                  ? 'bg-rose-50 text-rose-800 border-rose-200'
                                  : 'bg-amber-50 text-amber-800 border-amber-200'
                              }`}
                            >
                              <CreditCard className="w-3 h-3" />
                              {paymentMethodLabel} • {paymentStatusLabel}
                            </span>
                            {order.nfeKey ? (
                              <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-emerald-100 text-emerald-800 border-emerald-300">
                                <FileText className="w-3 h-3" />
                                NF-e #{order.nfeNumber || 'OK'} Autorizada
                              </span>
                            ) : order.nfeStatus === 'REJEITADA' ? (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-rose-100 text-rose-800 border-rose-300"
                                title={order.nfeError || 'Rejeitada pela SEFAZ'}
                              >
                                <XCircle className="w-3 h-3" />
                                NF-e Rejeitada
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full border bg-amber-50 text-amber-800 border-amber-200">
                                <FileText className="w-3 h-3" />
                                NF-e Pendente
                              </span>
                            )}
                          </div>

                          <p className="text-xs text-stone-700 font-semibold mt-1">
                            {order.customerName}
                          </p>
                          <p className="text-[11px] text-stone-500">
                            {order.shippingAddress?.city || ''} - {order.shippingAddress?.state || ''} • CEP{' '}
                            {order.shippingAddress?.zipCode || ''}
                          </p>
                          {!canDispatch && (
                            <p className="text-[11px] font-bold text-amber-700 flex items-center gap-1 mt-1">
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                              <span>Aguardando confirmação de pagamento</span>
                            </p>
                          )}
                        </div>

                        <div className="text-right shrink-0">
                          <span className="font-black text-stone-900 text-sm block">
                            R$ {Number(order.total || 0).toFixed(2)}
                          </span>
                          <span className="text-[10px] text-stone-500 block">
                            Sub R$ {Number(order.subtotal || 0).toFixed(2)} • Desc -R${' '}
                            {Number(order.discount || 0).toFixed(2)} • Frete R${' '}
                            {Number(order.shippingFee || 0).toFixed(2)}
                          </span>
                          <span className="text-[10px] font-mono text-stone-500 block mt-0.5">
                            Rastreio: {order.trackingCode || order.trackingNumber || 'Sem código'}
                          </span>
                        </div>
                      </div>

                      {/* Detalhes dos itens do pedido */}
                      <div className="mt-2 space-y-1 text-[11px] text-stone-600 bg-stone-50 rounded-lg p-2 border border-stone-100">
                        {(Array.isArray(order.items) ? order.items : []).map((it, idx) => (
                          <div key={it.id || idx} className="flex items-center justify-between gap-2">
                            <span className="truncate">
                              <strong>{it.quantity}x</strong> {it.productName}{' '}
                              <span className="text-stone-500">
                                (Tam {it.size} • {it.color})
                              </span>
                            </span>
                            <span className="font-mono text-[10px] text-stone-500 shrink-0">
                              SKU: {it.sku || '-'}
                            </span>
                          </div>
                        ))}
                      </div>

                      {/* Botões Rápidos de Mudança de Status (Ciclo Fechado Tarefa 4) */}
                      <div
                        className="mt-3 pt-2.5 border-t border-stone-100 flex flex-wrap items-center justify-end gap-1 text-xs"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {currentStatus === 'PENDING_PAYMENT' && (
                          <button
                            type="button"
                            disabled={confirmingPixOrderId === order.id || savingOrderId === order.id}
                            onClick={() => handleConfirmPixPayment(order)}
                            className="px-2.5 py-1 rounded-lg text-[10px] font-bold border border-emerald-600 bg-emerald-600 hover:bg-emerald-700 text-white transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1 mr-auto"
                          >
                            {confirmingPixOrderId === order.id ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <CheckCircle2 className="w-3 h-3" />
                            )}
                            <span>Confirmar pagamento PIX</span>
                          </button>
                        )}
                        {(
                          [
                            { id: 'PENDING_PAYMENT', label: 'Pendente', requiresPaid: false },
                            { id: 'PAID', label: 'Pago', requiresPaid: false },
                            { id: 'SHIPPED', label: 'Enviado', requiresPaid: true },
                            { id: 'DELIVERED', label: 'Entregue', requiresPaid: true },
                          ] as const
                        ).map((st) => {
                          const blockedUnpaid = st.requiresPaid && !canDispatch;
                          return (
                            <button
                              key={st.id}
                              type="button"
                              disabled={savingOrderId === order.id || blockedUnpaid}
                              title={blockedUnpaid ? 'Aguardando confirmação de pagamento' : undefined}
                              onClick={() => handleUpdateOrderStatusAndTracking(order, st.id)}
                              className={`px-2 py-1 rounded-lg text-[10px] font-bold border transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                currentStatus === st.id
                                  ? 'bg-stone-900 text-white border-stone-900'
                                  : 'bg-stone-50 text-stone-600 border-stone-200 hover:bg-stone-100'
                              }`}
                            >
                              {st.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Painel Lateral: Atualização de Status/Rastreio + Etiqueta Térmica 10x15cm (5 cols) */}
        {selectedOrder && (
          <div className="lg:col-span-5 space-y-4">
            {/* Card de Gestão Real do Pedido Selecionado */}
            <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-stone-200">
                <div className="flex items-center gap-2">
                  <Truck className="w-4 h-4 text-rose-600" />
                  <h3 className="font-bold text-stone-900 text-sm">
                    Atualizar Pedido #{selectedOrder.orderNumber}
                  </h3>
                </div>
                <span className="text-[11px] font-bold text-stone-500">
                  {selectedOrder.customerName}
                </span>
              </div>

              {getOrderBackendStatus(selectedOrder) === 'PENDING_PAYMENT' && (
                <div className="p-3.5 rounded-xl bg-emerald-50/80 border border-emerald-200 space-y-2.5 text-xs">
                  <div className="flex items-center gap-2 text-emerald-900 font-bold">
                    <CreditCard className="w-4 h-4 text-emerald-600 shrink-0" />
                    <span>Confirmação Manual de Pagamento PIX</span>
                  </div>
                  <div>
                    <label
                      htmlFor="pix-reference-input"
                      className="block text-[11px] font-bold text-emerald-900 mb-1"
                    >
                      Referência do comprovante PIX (opcional):
                    </label>
                    <input
                      id="pix-reference-input"
                      type="text"
                      value={pixReferenceInput}
                      onChange={(e) => setPixReferenceInput(e.target.value)}
                      placeholder="Ex: E2E123456789... ou comprovante WhatsApp"
                      maxLength={200}
                      className="w-full px-3 py-2 rounded-xl border border-emerald-300 bg-white text-stone-900 font-mono text-xs focus:outline-none focus:border-emerald-500"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={confirmingPixOrderId === selectedOrder.id || savingOrderId === selectedOrder.id}
                    onClick={() => handleConfirmPixPayment(selectedOrder, pixReferenceInput)}
                    className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {confirmingPixOrderId === selectedOrder.id ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Confirmando PIX & Baixando Estoque...</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Confirmar pagamento PIX</span>
                      </>
                    )}
                  </button>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-[11px] font-bold text-stone-600 mb-1">
                    Status do Pedido:
                  </label>
                  <select
                    value={statusInput}
                    onChange={(e) => setStatusInput(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 font-bold text-stone-900 bg-white"
                  >
                    <option value="PENDING_PAYMENT">1. Pendente (Aguardando Pagamento)</option>
                    <option value="PAID">2. Pago (Separar Estoque)</option>
                    <option value="SHIPPED">3. Enviado (Em Trânsito)</option>
                    <option value="DELIVERED">4. Entregue ao Cliente</option>
                    <option value="CANCELLED">Cancelado</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[11px] font-bold text-stone-600 mb-1">
                    Código de Rastreio:
                  </label>
                  <input
                    type="text"
                    value={trackingInput}
                    onChange={(e) => setTrackingInput(e.target.value.toUpperCase())}
                    placeholder="Ex: BR984210948SP"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 font-mono font-bold text-stone-900 uppercase"
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={savingOrderId === selectedOrder.id}
                onClick={() =>
                  handleUpdateOrderStatusAndTracking(selectedOrder, statusInput, trackingInput)
                }
                className="w-full py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
              >
                {savingOrderId === selectedOrder.id ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Gravando no Banco Neon...</span>
                  </>
                ) : (
                  <>
                    <Save className="w-4 h-4" />
                    <span>Salvar Status & Rastreio no Banco</span>
                  </>
                )}
              </button>
            </div>

            {/* Card Fiscal — Emissão NF-e SEFAZ (Fase 2) */}
            <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs space-y-3">
              <div className="flex items-center justify-between pb-2 border-b border-stone-200">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4 text-[#E4602C]" />
                  <h3 className="font-bold text-stone-900 text-sm">
                    Nota Fiscal Eletrônica (NF-e)
                  </h3>
                </div>
                {selectedOrder.nfeKey ? (
                  <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                    <CheckCircle2 className="w-3 h-3" />
                    Autorizada #{selectedOrder.nfeNumber || '-'}
                  </span>
                ) : selectedOrder.nfeStatus === 'REJEITADA' ? (
                  <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300">
                    <XCircle className="w-3 h-3" />
                    Rejeitada
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[10px] font-extrabold px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                    Pendente
                  </span>
                )}
              </div>

              {selectedOrder.nfeKey ? (
                <div className="space-y-2 text-xs">
                  <div className="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-1">
                    <div className="font-mono text-[10px] font-bold text-emerald-950 break-all">
                      CHAVE 44: {selectedOrder.nfeKey}
                    </div>
                    <div className="text-[11px] text-emerald-900 flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>NF-e nº <strong>{selectedOrder.nfeNumber || '-'}</strong></span>
                      <span>Série <strong>{selectedOrder.nfeSeries || '1'}</strong></span>
                      {selectedOrder.nfeProtocol && (
                        <span>Prot: <strong className="font-mono">{selectedOrder.nfeProtocol}</strong></span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={downloadingDocKey === `pdf-${selectedOrder.id}`}
                      onClick={() =>
                        handleOpenOrDownloadAdminFile(
                          `/api/admin/orders/${selectedOrder.id}/nfe.pdf`,
                          `DANFE-${selectedOrder.nfeKey}.pdf`,
                          'open',
                          `pdf-${selectedOrder.id}`
                        )
                      }
                      className="flex-1 py-2 rounded-xl bg-[#E4602C] hover:bg-[#cf5322] text-white font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      <span>Ver DANFE</span>
                    </button>
                    <button
                      type="button"
                      disabled={downloadingDocKey === `xml-${selectedOrder.id}`}
                      onClick={() =>
                        handleOpenOrDownloadAdminFile(
                          `/api/admin/orders/${selectedOrder.id}/nfe.xml`,
                          `${selectedOrder.nfeKey}.xml`,
                          'download',
                          `xml-${selectedOrder.id}`
                        )
                      }
                      className="flex-1 py-2 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-800 font-bold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Baixar XML</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5 text-xs">
                  {selectedOrder.nfeStatus === 'REJEITADA' && selectedOrder.nfeError && (
                    <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 text-[11px] font-semibold">
                      <span className="font-extrabold block mb-0.5">Motivo SEFAZ:</span>
                      {selectedOrder.nfeError}
                    </div>
                  )}

                  {!canEmitNfe(selectedOrder) && (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-2.5 font-semibold">
                      Emissão liberada somente para pedidos com pagamento aprovado (APPROVED/PAID).
                    </p>
                  )}

                  <button
                    type="button"
                    disabled={!canEmitNfe(selectedOrder) || emittingNfeOrderId === selectedOrder.id}
                    onClick={() => handleEmitNfe(selectedOrder)}
                    className="w-full py-2.5 rounded-xl bg-[#E4602C] hover:bg-[#cf5322] text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {emittingNfeOrderId === selectedOrder.id ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Transmitindo à SEFAZ...</span>
                      </>
                    ) : selectedOrder.nfeStatus === 'REJEITADA' ? (
                      <>
                        <RefreshCw className="w-4 h-4" />
                        <span>Tentar novamente</span>
                      </>
                    ) : (
                      <>
                        <FileText className="w-4 h-4" />
                        <span>Emitir NF-e</span>
                      </>
                    )}
                  </button>
                </div>
              )}
            </div>

            {/* Visualizador de Etiqueta Térmica 10x15cm + DANFE Resumido */}
            <div className="bg-white border border-stone-200 rounded-2xl p-5 shadow-xs space-y-4 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between pb-3 border-b border-stone-200">
                  <div className="flex items-center gap-2">
                    <Printer className="w-4 h-4 text-indigo-600" />
                    <h3 className="font-bold text-stone-900 text-sm">
                      Etiqueta Térmica 10x15cm + DANFE
                    </h3>
                  </div>

                  <div className="flex items-center gap-1 bg-stone-100 p-0.5 rounded-lg text-xs">
                    <button
                      onClick={() => setIsZplView(false)}
                      className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                        !isZplView ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-500'
                      }`}
                    >
                      Visual DANFE
                    </button>
                    <button
                      onClick={() => setIsZplView(true)}
                      className={`px-2.5 py-1 rounded-md font-semibold transition-colors ${
                        isZplView ? 'bg-white text-stone-900 shadow-xs' : 'text-stone-500'
                      }`}
                    >
                      ZPL
                    </button>
                  </div>
                </div>

                {!isZplView ? (
                  <div className="mt-3 p-3 bg-stone-50 rounded-xl border border-stone-300 flex justify-center overflow-x-auto">
                    <ThermalLabel100x150 order={selectedOrder} preview />
                  </div>
                ) : (
                  <div className="mt-3 relative">
                    <pre className="bg-stone-900 text-emerald-400 font-mono text-[10px] p-3 rounded-xl overflow-x-auto max-h-72 border border-stone-800 select-all">
                      {currentZpl}
                    </pre>
                    <button
                      onClick={handleCopyZpl}
                      className="absolute top-2 right-2 bg-stone-800 hover:bg-stone-700 text-white px-2 py-1 rounded text-[10px] font-bold flex items-center gap-1 border border-stone-700"
                    >
                      <Copy className="w-3 h-3" />
                      <span>{copiedZpl ? 'Copiado!' : 'Copiar ZPL'}</span>
                    </button>
                  </div>
                )}
              </div>

              {!isOrderPaidForDispatch(selectedOrder) && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs font-bold flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    Aguardando confirmação de pagamento. Confirme como Pago antes de imprimir a etiqueta ou expedir.
                  </span>
                </div>
              )}

              <div className="pt-3 border-t border-stone-200 flex flex-wrap items-center gap-2">
                <button
                  onClick={() => handlePrintSingle(selectedOrder)}
                  disabled={!isOrderPaidForDispatch(selectedOrder)}
                  className="flex-1 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Printer className="w-4 h-4" />
                  <span>Imprimir Etiqueta 10x15 + DANFE</span>
                </button>
                <button
                  type="button"
                  disabled={!isOrderPaidForDispatch(selectedOrder) || downloadingDocKey === `lpdf-${selectedOrder.id}`}
                  onClick={() =>
                    handleOpenOrDownloadAdminFile(
                      `/api/admin/orders/${selectedOrder.id}/label.pdf`,
                      `etiqueta-100x150-${selectedOrder.orderNumber}.pdf`,
                      'open',
                      `lpdf-${selectedOrder.id}`
                    )
                  }
                  className="px-3 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Baixar Etiqueta 100x150 PDF"
                >
                  <Download className="w-4 h-4" />
                  <span>PDF</span>
                </button>
                <button
                  type="button"
                  disabled={!isOrderPaidForDispatch(selectedOrder) || downloadingDocKey === `lzpl-${selectedOrder.id}`}
                  onClick={() =>
                    handleOpenOrDownloadAdminFile(
                      `/api/admin/orders/${selectedOrder.id}/label.zpl`,
                      `etiqueta-100x150-${selectedOrder.orderNumber}.zpl`,
                      'download',
                      `lzpl-${selectedOrder.id}`
                    )
                  }
                  className="px-3 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 font-bold text-xs flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Baixar arquivo ZPL 100x150"
                >
                  <Copy className="w-4 h-4" />
                  <span>ZPL</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Modal de Impressão em Lote */}
      {isBatchModalOpen && (
        <div className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-lg w-full p-6 shadow-2xl border border-stone-200 space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-stone-200">
              <h3 className="font-bold text-stone-900 text-lg flex items-center gap-2">
                <Printer className="w-5 h-5 text-indigo-600" />
                Emissão em Lote (Etiqueta 10x15 + DANFE)
              </h3>
              <button
                onClick={() => setIsBatchModalOpen(false)}
                className="text-stone-400 hover:text-stone-600 text-xl font-bold"
              >
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs text-stone-600">
              <p>
                Apenas pedidos com <strong>pagamento confirmado</strong> serão incluídos. Os pedidos ainda em separação/pago serão atualizados para <strong>Etiqueta Gerada (PACKED)</strong> no banco Neon e o lote de etiquetas térmicas 100x150mm será enviado para impressão.
              </p>

              {batchFeedback && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-lg flex items-center gap-2 font-semibold">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{batchFeedback}</span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-stone-200">
              <button
                type="button"
                onClick={() => setIsBatchModalOpen(false)}
                className="px-4 py-2 rounded-lg text-stone-600 font-semibold hover:bg-stone-100"
              >
                Fechar
              </button>
              <button
                type="button"
                onClick={() => void handleBatchPrint()}
                className="px-5 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-bold shadow-md transition-colors flex items-center gap-2 cursor-pointer"
              >
                <Printer className="w-4 h-4" />
                <span>Confirmar Emissão em Lote</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Container exclusivo de impressão térmica 100x150mm */}
      <div id="thermal-print-root">
        {(printQueue.length > 0 ? printQueue : selectedOrder ? [selectedOrder] : []).map((ord) => (
          <ThermalLabel100x150 key={ord.id} order={ord} />
        ))}
      </div>
    </div>
  );
};
