const BASE = '/api';

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

interface RequestOptions {
  notifyOnUnauthorized?: boolean;
  timeoutMs?: number;
}

async function req<T>(method: string, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const url = method === 'GET'
    ? `${BASE}${path}${path.includes('?') ? '&' : '?'}t=${Date.now()}`
    : `${BASE}${path}`;

  const controller = options.timeoutMs ? new AbortController() : undefined;
  const timeout = controller ? window.setTimeout(() => controller.abort(), options.timeoutMs) : undefined;
  try {
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {'Content-Type': 'application/json'},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller?.signal
    });
    if (!res.ok) {
      if (res.status === 401 && options.notifyOnUnauthorized !== false) {
        window.dispatchEvent(new Event('auth-expired'));
      }
      const msg = await res.json().then(d => d.error).catch(() => res.statusText);
      throw new ApiError(res.status, msg || 'Request failed');
    }
    return await res.json();
  } catch (error) {
    if (controller?.signal.aborted) throw new ApiError(0, '请求超时，请检查网络连接后重试。');
    throw error;
  } finally {
    if (timeout !== undefined) window.clearTimeout(timeout);
  }
}

export const api = {
  me: () =>
    req<{ account: string }>('GET', '/auth/me', undefined, { notifyOnUnauthorized: false, timeoutMs: 10000 }),
  logout: () =>
    req<{ ok: true }>('POST', '/auth/logout', {}, { notifyOnUnauthorized: false, timeoutMs: 10000 }),
  startSso: () => window.location.assign(`${BASE}/auth/sso/start`),

  getFinishers: (race?: string) =>
    req<any[]>('GET', `/finishers${race ? `?race=${encodeURIComponent(race)}` : ''}`),
  getFinisherById: (id: string) => req<any>('GET', `/finishers/${id}`),
  searchFinisher: (name: string, race: string) => req<any>('GET', `/finishers/search?name=${encodeURIComponent(name)}${race ? `&race=${encodeURIComponent(race)}` : ''}`),
  addFinisher: (f: any) => req<any>('POST', '/finishers', f),
  updateFinisher: (id: string, f: any) => req<any>('PUT', `/finishers/${id}`, f),
  deleteFinisher: (id: string) => req<any>('DELETE', `/finishers/${id}`),
  batchDeleteFinishers: (ids: string[]) => req<any>('POST', '/finishers/batch-delete', { ids }),
  batchFinishers: (items: any[]) => req<any>('POST', '/finishers/batch', items),

  getVolunteers: (race?: string) =>
    req<any[]>('GET', `/volunteers${race ? `?race=${encodeURIComponent(race)}` : ''}`),
  getVolunteerById: (id: string) => req<any>('GET', `/volunteers/${id}`),
  searchVolunteer: (name: string, race: string) => req<any>('GET', `/volunteers/search?name=${encodeURIComponent(name)}${race ? `&race=${encodeURIComponent(race)}` : ''}`),
  addVolunteer: (v: any) => req<any>('POST', '/volunteers', v),
  updateVolunteer: (id: string, v: any) => req<any>('PUT', `/volunteers/${id}`, v),
  deleteVolunteer: (id: string) => req<any>('DELETE', `/volunteers/${id}`),
  batchDeleteVolunteers: (ids: string[]) => req<any>('POST', '/volunteers/batch-delete', { ids }),
  batchVolunteers: (items: any[]) => req<any>('POST', '/volunteers/batch', items),

  getRaces: () => fetch(`${BASE}/races`).then(r => r.json()) as Promise<string[]>,

  generateQuote: (name: string, category: string, finishTime: string, lang: string) =>
    req<{ quote: string }>('POST', '/ai/quote', { name, category, finishTime, lang }),
  generateBatchQuotes: (runners: any[], lang: string) =>
    req<{ name: string; quote: string }[]>('POST', '/ai/quotes/batch', { runners, lang }),
  generateBadge: (theme: string) =>
    req<{ imageUrl: string | null }>('POST', '/ai/badge', { theme }),
};
