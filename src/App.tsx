import React, { useState, useEffect } from 'react';
import { Navbar, ActiveTab } from './components/Navbar';
import { DashboardView } from './components/DashboardView';
import { CombosManager } from './components/CombosManager';
import { FlashSalesManager } from './components/FlashSalesManager';
import { ProductPublisher } from './components/ProductPublisher';
import { LogisticsHub } from './components/LogisticsHub';
import { StockSyncSimulator } from './components/StockSyncSimulator';
import { MobileAppPreview } from './components/MobileAppPreview';
import { ArchitectureDocs } from './components/ArchitectureDocs';
import { BiAnalyticsDashboard } from './components/BiAnalyticsDashboard';
import { IntegrationsHub } from './components/IntegrationsHub';
import { TrackingHub } from './components/TrackingHub';
import { SmartDataHub, SavedSegment } from './components/SmartDataHub';
import { AutomationEngineView } from './components/AutomationEngineView';
import { PurchasesAndFashionView } from './components/PurchasesAndFashionView';
import { AIIntegrations } from './pages/AIIntegrations';
import { Search, ArrowRight } from 'lucide-react';
import { ComboRuleModel, FlashSaleModel, Order, IntegrationLog, MarketplaceChannel } from './types';
import { useProducts } from './hooks/useProducts';
import apiClient from './services/apiClient';

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('dashboard');
  const [authLoading, setAuthLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const { products, setProducts } = useProducts(isAuthenticated);
  const [combos, setCombos] = useState<ComboRuleModel[]>([]);
  const [flashSales, setFlashSales] = useState<FlashSaleModel[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [logs, setLogs] = useState<IntegrationLog[]>([]);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [commandSearch, setCommandSearch] = useState('');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginError, setLoginError] = useState('');

  const [savedSegments, setSavedSegments] = useState<SavedSegment[]>([]);

  // Atalho global Ctrl+K / Cmd+K
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCommandPaletteOpen((prev) => !prev);
      }
      if (e.key === 'Escape') {
        setIsCommandPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    async function validateAdminSession() {
      const token = localStorage.getItem('sagas_admin_token');
      if (!token) {
        setIsAuthenticated(false);
        setAuthLoading(false);
        return;
      }
      try {
        const me = await apiClient.get<any>('/api/auth/me');
        if (me?.user?.role === 'ADMIN' || me?.user?.role === 'SUPER_ADMIN') {
          setIsAuthenticated(true);
        } else {
          localStorage.removeItem('sagas_admin_token');
          setIsAuthenticated(false);
        }
      } catch {
        localStorage.removeItem('sagas_admin_token');
        setIsAuthenticated(false);
      } finally {
        setAuthLoading(false);
      }
    }
    void validateAdminSession();
  }, []);

  async function handleAdminLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoginError('');
    try {
      const result = await apiClient.post<any>('/api/auth/login', {
        email: loginEmail,
        password: loginPassword,
      });
      if (!result?.token || !['ADMIN', 'SUPER_ADMIN'].includes(result?.user?.role)) {
        setLoginError('Acesso restrito a administradores.');
        return;
      }
      localStorage.setItem('sagas_admin_token', result.token);
      setIsAuthenticated(true);
    } catch (error: any) {
      setLoginError(error?.message || 'E-mail ou senha inválidos.');
    }
  }

  function mapBackendOrderToErpOrder(raw: any): Order {
    let erpStatus: Order['status'] = 'PENDING_PAYMENT';
    if (raw.status === 'PAID' || raw.status === 'PICKING') erpStatus = 'PAID';
    else if (raw.status === 'CHECKED' || raw.status === 'PACKED') erpStatus = 'LABEL_GENERATED';
    else if (raw.status === 'SHIPPED' || raw.status === 'OUT_FOR_DELIVERY') erpStatus = 'SHIPPED';
    else if (raw.status === 'DELIVERED') erpStatus = 'DELIVERED';
    else if (raw.status === 'CANCELLED' || raw.status === 'RETURN_REQUESTED' || raw.status === 'RETURNED') erpStatus = 'CANCELLED';

    let deliveryStatus: Order['deliveryStatus'] = 'PENDENTE';
    if (raw.status === 'PAID' || raw.status === 'PACKED') deliveryStatus = 'POSTADO';
    else if (raw.status === 'SHIPPED') deliveryStatus = 'EM_TRANSITO';
    else if (raw.status === 'OUT_FOR_DELIVERY') deliveryStatus = 'SAIU_ENTREGA';
    else if (raw.status === 'DELIVERED') deliveryStatus = 'ENTREGUE';
    else if (raw.status === 'RETURN_REQUESTED' || raw.status === 'RETURNED') deliveryStatus = 'DEVOLVIDO';

    const mappedItems = (Array.isArray(raw.items) ? raw.items : []).map((it: any, idx: number) => ({
      id: it.id || `it-${idx}`,
      productId: it.productId || it.variationId || `prod-${idx}`,
      productName: it.name || it.productTitle || it.title || 'Peça SAGAS',
      sku: it.sku || '',
      size: it.size || 'Único',
      color: it.color || 'Padrão',
      quantity: Number(it.quantity || 1),
      originalUnitPrice: Number(it.unitPrice || 0),
      finalUnitPrice: Number(it.unitPrice || 0),
      discountAllocated: 0,
    }));

    const computedItemsSubtotal = Math.round(
      mappedItems.reduce((sum: number, item: any) => sum + item.finalUnitPrice * item.quantity, 0) * 100
    ) / 100;
    const resolvedSubtotal =
      raw.subtotal !== undefined && raw.subtotal !== null
        ? Number(raw.subtotal)
        : computedItemsSubtotal > 0
        ? computedItemsSubtotal
        : Number(raw.total || raw.grossTotal || 0) - Number(raw.shipping || raw.shippingCharged || 0);

    const rawPackages = Array.isArray(raw.packages) ? raw.packages : [];
    const mappedPackages = rawPackages.map((pkg: any, idx: number) => {
      const rawEvents = Array.isArray(pkg.eventsJson) ? pkg.eventsJson : [];
      const pkgDeliveryStatus: Order['deliveryStatus'] =
        pkg.currentStatus === 'DELIVERED'
          ? 'ENTREGUE'
          : pkg.currentStatus === 'OUT_FOR_DELIVERY'
          ? 'SAIU_ENTREGA'
          : pkg.currentStatus === 'IN_TRANSIT'
          ? 'EM_TRANSITO'
          : pkg.currentStatus === 'POSTED'
          ? 'POSTADO'
          : deliveryStatus;
      return {
        packageId: pkg.id || `pkg-${idx + 1}`,
        packageLabel: `Volume ${pkg.packageIndex || idx + 1}`,
        trackingCode: pkg.trackingCode || raw.trackingCode || '',
        carrier: pkg.carrierName || 'Correios',
        service: pkg.carrierName || raw.shippingMethod || 'CORREIOS_PAC',
        weightKg: 0.4,
        itemsCount: mappedItems.length,
        currentStatus: pkgDeliveryStatus,
        events: rawEvents.map((ev: any, evIdx: number) => ({
          id: ev.id || `ev-${pkg.id || idx}-${evIdx}`,
          orderId: raw.id,
          timestamp: ev.timestamp || raw.updatedAt || raw.createdAt || new Date().toISOString(),
          location: ev.location || 'CD Principal SAGAS - São Paulo/SP',
          description: ev.description || 'Atualização de rastreio',
          status: pkgDeliveryStatus,
        })),
      };
    });

    return {
      id: raw.id,
      orderNumber: raw.orderNumber,
      channel: (raw.channel as MarketplaceChannel) || 'APP_SAGAS',
      channelOrderId: raw.externalOrderId || raw.orderNumber,
      customerId: raw.customerId || raw.customer?.id || undefined,
      customerName: raw.customerName || raw.customer?.fullName || 'Cliente SAGAS',
      customerEmail: raw.customerEmail || raw.customer?.email || undefined,
      customerDoc: raw.customerDoc || raw.customer?.cpf || '',
      customerPhone: raw.customerPhone || raw.customer?.phone,
      shippingAddress: {
        street: raw.address?.street || '',
        number: raw.address?.number || '',
        complement: raw.address?.complement || undefined,
        neighborhood: raw.address?.neighborhood || '',
        city: raw.address?.city || '',
        state: raw.address?.state || '',
        zipCode: raw.address?.cep || raw.address?.zipCode || '',
      },
      carrierService: raw.shippingMethod || rawPackages[0]?.carrierName || 'CORREIOS_PAC',
      items: mappedItems,
      subtotal: resolvedSubtotal,
      discount: Number(raw.discountTotal || 0),
      shippingFee: Number(raw.shipping || raw.shippingCharged || 0),
      total: Number(raw.total || raw.grossTotal || 0),
      paymentMethod: raw.paymentMethod || 'PIX',
      paymentStatus: raw.paymentStatus || (raw.status === 'PENDING_PAYMENT' ? 'PENDING' : 'APPROVED'),
      paidAt: raw.paidAt || null,
      nfeKey: raw.nfeKey44 || raw.nfeKey || null,
      nfeNumber: raw.nfeNumber || null,
      nfeSeries: raw.nfeSeries || null,
      nfeProtocol: raw.nfeProtocol || null,
      nfeStatus: raw.nfeStatus || (raw.nfeKey44 ? 'AUTORIZADA' : null),
      nfeError: raw.nfeError || null,
      nfeEmittedAt: raw.nfeEmittedAt || null,
      driveFileId: raw.driveFileId || null,
      marketplaceLabelUrl: raw.marketplaceLabelUrl || null,
      couponCode: raw.couponCode || null,
      saleType: 'NORMAL',
      status: erpStatus,
      backendStatus: raw.status,
      createdAt: raw.createdAt || new Date().toISOString(),
      trackingNumber: raw.trackingCode || '',
      trackingCode: raw.trackingCode || undefined,
      deliveryStatus,
      packages: mappedPackages,
      trackingEvents: mappedPackages[0]?.events || [],
      labelPrinted: Boolean(raw.labelPrintedAt) || ['PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(raw.status),
      printedAt: raw.labelPrintedAt || undefined,
    };
  }

  function mapBackendComboToModel(raw: any): ComboRuleModel {
    const fixedIds = Array.isArray(raw.fixedProductIds)
      ? raw.fixedProductIds
      : Array.isArray(raw.fixedVariationIds)
      ? raw.fixedVariationIds
      : [];

    return {
      id: raw.id,
      name: raw.name || '',
      tag: raw.tag || raw.name || '',
      type: raw.type || 'FIXED_PRICE',
      requiredQuantity: Number(raw.requiredQuantity || 3),
      paidQuantity:
        raw.paidQuantity !== undefined && raw.paidQuantity !== null
          ? Number(raw.paidQuantity)
          : undefined,
      bundlePrice: Number(raw.bundlePrice || 0),
      eligibleCategoryIds: Array.isArray(raw.eligibleCategoryIds)
        ? raw.eligibleCategoryIds
        : [],
      fixedProductIds: fixedIds,
      channelScope: raw.channelScope || 'ALL_CHANNELS',
      active: raw.active !== undefined ? Boolean(raw.active) : Boolean(raw.isActive),
      priority: Number(raw.priority || 1),
      description: raw.description || '',
      totalOrdersGenerated: Number(raw.totalOrdersGenerated || 0),
      marginEstimatedPercent:
        raw.marginEstimatedPercent !== undefined
          ? Number(raw.marginEstimatedPercent)
          : raw.estimatedMarginPct !== undefined
          ? Number(raw.estimatedMarginPct)
          : undefined,
    };
  }

  // Carregar dados reais do banco Neon após autenticação administrativa
  useEffect(() => {
    if (!isAuthenticated) {
      setOrders([]);
      setCombos([]);
      return;
    }

    async function loadRealData() {
      try {
        let resOrders: any;
        try {
          resOrders = await apiClient.get<any>('/api/admin/orders');
        } catch {
          resOrders = await apiClient.get<any>('/api/orders');
        }
        const rawList = Array.isArray(resOrders) ? resOrders : resOrders?.data || [];
        setOrders(Array.isArray(rawList) ? rawList.map(mapBackendOrderToErpOrder) : []);
      } catch {
        setOrders([]);
      }

      try {
        const resCombos = await apiClient.get<any>('/api/combos');
        const rawCombos = Array.isArray(resCombos) ? resCombos : resCombos?.data || [];
        setCombos(Array.isArray(rawCombos) ? rawCombos.map(mapBackendComboToModel) : []);
      } catch {
        setCombos([]);
      }
    }
    void loadRealData();
  }, [isAuthenticated]);

  const pendingLabelsCount = orders.filter((o) => !o.labelPrinted).length;
  const activeCombosCount = combos.filter((c) => c.active).length;

  const handlePlaceAppOrder = (newOrder: Order) => {
    setOrders((prev) => [newOrder, ...prev]);

    setProducts((prevProds) =>
      prevProds.map((p) => {
        const safeItems = Array.isArray(newOrder.items) ? newOrder.items : [];
        const orderItem = safeItems.find((i) => i.productId === p.id);
        if (!orderItem) return p;

        return {
          ...p,
          variations: (Array.isArray(p.variations) ? p.variations : []).map((v) =>
            v.sku === orderItem.sku
              ? {
                  ...v,
                  stockReserved: Number(v.stockReserved || 0) + orderItem.quantity,
                  stockReal: Math.max(0, Number(v.stockReal || 0) - orderItem.quantity),
                }
              : v
          ),
        };
      })
    );

    const newLog: IntegrationLog = {
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString(),
      channel: 'APP_SAGAS',
      action: 'ORDER_PULL',
      status: 'SUCCESS',
      message: `Pedido #${newOrder.orderNumber} finalizado no App sagas.moda. Estoque reservado e propagado.`,
    };
    setLogs((prev) => [newLog, ...prev]);
  };

  const quickCommands = [
    { label: 'Simular Lucro por Canal e Ajustar Preços', tab: 'publisher' as ActiveTab, section: 'Catálogo & Lucro' },
    { label: 'Consultar Central de Dados (Produtos, Pedidos, Clientes)', tab: 'smart_data' as ActiveTab, section: 'Central de Dados' },
    { label: 'Criar Regra no Motor de Automações (Quando → Então)', tab: 'automations' as ActiveTab, section: 'Automações' },
    { label: 'Gerar Pedido de Compra e Ver Devoluções por Tamanho', tab: 'purchases_fashion' as ActiveTab, section: 'Compras & Moda BI' },
    { label: 'Imprimir Etiquetas 10x15 com DANFE Simplificado', tab: 'logistics' as ActiveTab, section: 'Expedição' },
    { label: 'Acompanhar Rastreamento de Pacotes', tab: 'tracking' as ActiveTab, section: 'Pós-Venda' },
    { label: 'Analisar Indicadores Financeiros e DRE', tab: 'bi_analytics' as ActiveTab, section: 'Financeiro' },
    { label: 'Gerenciar Integrações AI, Chaves M2M e Preços Dinâmicos para Agentes', tab: 'ai_integrations' as ActiveTab, section: 'Agentic Commerce' },
  ].filter(
    (cmd) =>
      cmd.label.toLowerCase().includes(commandSearch.toLowerCase()) ||
      cmd.section.toLowerCase().includes(commandSearch.toLowerCase())
  );

  const tabMeta: Record<ActiveTab, { group: string; title: string }> = {
    dashboard: { group: 'Visão Geral & Finanças', title: 'Painel Geral' },
    bi_analytics: { group: 'Visão Geral & Finanças', title: 'Indicadores & DRE' },
    smart_data: { group: 'Visão Geral & Finanças', title: 'Central de Dados Universal' },
    publisher: { group: 'Catálogo, Estoque & Margem', title: 'Catálogo & Simulador de Lucro' },
    stock_sync: { group: 'Catálogo, Estoque & Margem', title: 'Estoque Multi-Depósito & Reserva' },
    purchases_fashion: { group: 'Catálogo, Estoque & Margem', title: 'Compras, Fornecedores & Moda BI' },
    combos: { group: 'Comercial & Promoções', title: 'Combos Dinâmicos' },
    flash_sales: { group: 'Comercial & Promoções', title: 'Ofertas Relâmpago' },
    logistics: { group: 'Expedição & Pós-Venda', title: 'Pedidos, Etiquetas 10x15cm & DANFE' },
    tracking: { group: 'Expedição & Pós-Venda', title: 'Rastreamento Unificado' },
    automations: { group: 'Automações & Canais', title: 'Motor de Automações (Quando → Então)' },
    integrations: { group: 'Automações & Canais', title: 'Canais Conectados' },
    ai_integrations: { group: 'Automações & Canais', title: 'Integrações AI & Agentic Commerce (M2M)' },
    mobile_app: { group: 'Automações & Canais', title: 'App sagas.moda (Preview Mobile)' },
    architecture: { group: 'Automações & Canais', title: 'Arquitetura & Documentação' },
  };

  if (authLoading) {
    return <div className="min-h-screen flex items-center justify-center">Validando acesso...</div>;
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-screen bg-stone-100 flex items-center justify-center p-6">
        <form onSubmit={handleAdminLogin} className="w-full max-w-sm bg-white border border-stone-200 rounded-2xl p-6 shadow-sm space-y-4">
          <h1 className="text-xl font-bold text-stone-900">Acesso administrativo</h1>
          {loginError && <p className="text-sm text-red-600">{loginError}</p>}
          <input
            type="email"
            value={loginEmail}
            onChange={(e) => setLoginEmail(e.target.value)}
            placeholder="E-mail administrativo"
            className="w-full h-11 px-3 border border-stone-300 rounded-lg"
            required
          />
          <input
            type="password"
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            placeholder="Senha"
            className="w-full h-11 px-3 border border-stone-300 rounded-lg"
            required
          />
          <button type="submit" className="w-full h-11 bg-stone-900 text-white rounded-lg font-semibold">
            Entrar
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-stone-100/70 text-stone-900 font-sans antialiased text-base flex flex-col lg:flex-row selection:bg-rose-500 selection:text-white">
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        pendingLabelsCount={pendingLabelsCount}
        activeCombosCount={activeCombosCount}
        onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <header className="hidden lg:flex h-16 bg-white border-b border-stone-200 px-4 sm:px-8 lg:px-12 items-center justify-between sticky top-0 z-20 w-full">
          <div className="flex items-center gap-2.5">
            <span className="text-stone-400 font-medium text-sm">
              {tabMeta[activeTab]?.group}
            </span>
            <span className="text-stone-300">/</span>
            <span className="font-extrabold text-stone-900 text-base">
              {tabMeta[activeTab]?.title}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setIsCommandPaletteOpen(true)}
              className="flex items-center gap-2.5 px-4 py-2 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 text-sm font-semibold border border-stone-200 transition-colors cursor-pointer"
            >
              <Search className="w-4 h-4 text-stone-400" />
              <span>Ir para tela ou buscar...</span>
              <kbd className="px-2 py-0.5 text-xs font-mono bg-white text-stone-600 rounded border border-stone-200 shadow-2xs">
                Ctrl+K
              </kbd>
            </button>
            <button
              type="button"
              onClick={() => {
                localStorage.removeItem('sagas_admin_token');
                setIsAuthenticated(false);
              }}
              className="px-3 py-2 rounded-lg border border-stone-300 text-sm"
            >
              Sair
            </button>
          </div>
        </header>

        <main className="flex-1 w-full px-4 sm:px-8 lg:px-12 py-6">
          {activeTab === 'dashboard' && (
            <DashboardView
              products={products}
              combos={combos}
              flashSales={flashSales}
              orders={orders}
              logs={logs}
              setActiveTab={setActiveTab}
            />
          )}

          {activeTab === 'bi_analytics' && <BiAnalyticsDashboard />}

          {activeTab === 'smart_data' && (
            <SmartDataHub
              products={products}
              setProducts={setProducts}
              orders={orders}
              savedSegments={savedSegments}
              setSavedSegments={setSavedSegments}
              onOpenCommandPalette={() => setIsCommandPaletteOpen(true)}
            />
          )}

          {activeTab === 'automations' && (
            <AutomationEngineView savedSegments={savedSegments} />
          )}

          {activeTab === 'purchases_fashion' && (
            <PurchasesAndFashionView
              products={products}
              setProducts={setProducts}
            />
          )}

          {activeTab === 'integrations' && <IntegrationsHub />}

          {activeTab === 'ai_integrations' && <AIIntegrations />}

          {activeTab === 'tracking' && (
            <TrackingHub
              orders={orders}
              setOrders={setOrders}
            />
          )}

          {activeTab === 'combos' && (
            <CombosManager
              combos={combos}
              setCombos={setCombos}
              products={products}
            />
          )}

          {activeTab === 'flash_sales' && (
            <FlashSalesManager
              flashSales={flashSales}
              setFlashSales={setFlashSales}
              products={products}
            />
          )}

          {activeTab === 'publisher' && (
            <ProductPublisher
              products={products}
              setProducts={setProducts}
              logs={logs}
              setLogs={setLogs}
            />
          )}

          {activeTab === 'logistics' && (
            <LogisticsHub
              orders={orders}
              setOrders={setOrders}
            />
          )}

          {activeTab === 'stock_sync' && (
            <StockSyncSimulator
              products={products}
              setProducts={setProducts}
              logs={logs}
              setLogs={setLogs}
            />
          )}

          {activeTab === 'mobile_app' && (
            <MobileAppPreview
              products={products}
              combos={combos}
              flashSales={flashSales}
              onPlaceAppOrder={handlePlaceAppOrder}
            />
          )}

          {activeTab === 'architecture' && <ArchitectureDocs />}
        </main>

        <footer className="bg-white border-t border-stone-200 py-3.5 px-4 sm:px-8 lg:px-12 text-xs text-stone-500 w-full">
          <div className="w-full flex flex-col sm:flex-row items-center justify-between gap-2">
            <p>
              <strong>sagas.moda ERP Omnichannel</strong> — Gestão Integrada para Loja Própria, Shopee, Mercado Livre e TikTok Shop.
            </p>
            <p className="text-[11px] text-stone-400">
              Atalho Rápido: Pressione <kbd className="px-1.5 py-0.5 bg-stone-100 rounded border border-stone-200 font-mono">Ctrl+K</kbd> para navegar entre qualquer tela
            </p>
          </div>
        </footer>
      </div>

      {isCommandPaletteOpen && (
        <div
          className="fixed inset-0 z-50 bg-stone-900/60 backdrop-blur-xs flex items-start justify-center pt-20 p-4"
          onClick={() => setIsCommandPaletteOpen(false)}
        >
          <div
            className="bg-white rounded-2xl max-w-xl w-full shadow-2xl border border-stone-200 overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 border-b border-stone-200 flex items-center gap-3">
              <Search className="w-4 h-4 text-stone-400" />
              <input
                type="text"
                autoFocus
                value={commandSearch}
                onChange={(e) => setCommandSearch(e.target.value)}
                placeholder="Para onde você quer ir ou qual ação deseja executar?"
                className="flex-1 text-sm font-medium text-stone-900 focus:outline-none"
              />
              <kbd className="px-2 py-0.5 text-[10px] font-mono bg-stone-100 text-stone-500 rounded">
                ESC
              </kbd>
            </div>
            <div className="p-2 max-h-80 overflow-y-auto divide-y divide-stone-100">
              {quickCommands.map((cmd, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => {
                    setActiveTab(cmd.tab);
                    setIsCommandPaletteOpen(false);
                    setCommandSearch('');
                  }}
                  className="w-full p-3 text-left hover:bg-stone-50 rounded-xl flex items-center justify-between text-xs transition-colors cursor-pointer"
                >
                  <div>
                    <span className="font-bold text-stone-900 block">{cmd.label}</span>
                    <span className="text-stone-400">{cmd.section}</span>
                  </div>
                  <ArrowRight className="w-4 h-4 text-stone-400" />
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
