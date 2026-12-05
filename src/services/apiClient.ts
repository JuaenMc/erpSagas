export function getApiBaseUrl(): string {
  const env = (import.meta as any).env || {};
  const explicit = env.VITE_ERP_API_URL || env.VITE_API_URL;
  if (explicit) {
    return String(explicit).replace(/\/+$/, '');
  }
  if (env.DEV) {
    return '';
  }
  return 'https://erpsagas.onrender.com';
}

export function buildApiUrl(endpoint: string): string {
  if (endpoint.startsWith('http://') || endpoint.startsWith('https://')) {
    return endpoint;
  }
  const base = getApiBaseUrl();
  const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return `${base}${normalizedEndpoint}`;
}

export function getAdminToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem('sagas_admin_token');
  } catch {
    return null;
  }
}

export interface ApiResponse<T> {
  success: boolean;
  count?: number;
  data: T;
  message?: string;
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const url = buildApiUrl(endpoint);
  const token = getAdminToken();

  const mergedHeaders = new Headers(options.headers || {});
  if (!mergedHeaders.has('Accept')) {
    mergedHeaders.set('Accept', 'application/json');
  }
  if (options.body !== undefined && !mergedHeaders.has('Content-Type')) {
    mergedHeaders.set('Content-Type', 'application/json');
  }
  if (token && !mergedHeaders.has('Authorization')) {
    mergedHeaders.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(url, {
    ...options,
    headers: mergedHeaders,
  });

  const json = await response.json().catch(() => null);

  if (!response.ok) {
    const err: any = new Error(json?.message || json?.error || `Erro HTTP ${response.status}`);
    err.status = response.status;
    err.code = json?.error;
    throw err;
  }

  return json as T;
}

export const apiClient = {
  get: <T>(endpoint: string, options?: RequestInit) =>
    request<T>(endpoint, { ...options, method: 'GET' }),
  post: <T>(endpoint: string, data?: any, options?: RequestInit) =>
    request<T>(endpoint, {
      ...options,
      method: 'POST',
      body: JSON.stringify(data ?? {}),
    }),
  put: <T>(endpoint: string, data?: any, options?: RequestInit) =>
    request<T>(endpoint, {
      ...options,
      method: 'PUT',
      body: JSON.stringify(data ?? {}),
    }),
  patch: <T>(endpoint: string, data?: any, options?: RequestInit) =>
    request<T>(endpoint, {
      ...options,
      method: 'PATCH',
      body: JSON.stringify(data ?? {}),
    }),
  delete: <T>(endpoint: string, options?: RequestInit) =>
    request<T>(endpoint, { ...options, method: 'DELETE' }),
  downloadBlob: async (endpoint: string): Promise<Blob> => {
    const url = buildApiUrl(endpoint);
    const token = getAdminToken();
    const headers = new Headers();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await fetch(url, { method: 'GET', headers });
    if (!response.ok) {
      const json = await response.json().catch(() => null);
      throw new Error(json?.message || json?.error || `Erro HTTP ${response.status}`);
    }
    return response.blob();
  },
};

export default apiClient;
