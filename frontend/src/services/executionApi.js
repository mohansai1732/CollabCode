import api from './api';

export function resolveLiveServerUrl(livePath) {
  if (!livePath) return '';
  if (/^https?:\/\//i.test(livePath)) return livePath;
  const base = (api.defaults.baseURL || '/api').replace(/\/+$/, '');
  const originPrefix = base.endsWith('/api') ? base.slice(0, -4) : base;
  if (!originPrefix && typeof window !== 'undefined') {
    return `${window.location.origin}${livePath}`;
  }
  return `${originPrefix}${livePath}`;
}

export const executeCode = async ({ roomId, language, code, entryFile, files, stdin = '', broadcast = false }) => {
  const response = await api.post('/execute', {
    roomId,
    language,
    code,
    ...(entryFile ? { entryFile } : {}),
    ...(files ? { files } : {}),
    stdin,
    broadcast,
  });
  return response.data;
};

export const startServer = async ({ roomId, entryFile, code, files }) => {
  const response = await api.post('/execute/server/start', {
    roomId,
    entryFile,
    code,
    files,
  });
  return response.data;
};

export const stopServer = async ({ roomId, serverId }) => {
  const response = await api.post('/execute/server/stop', { roomId, serverId });
  return response.data;
};

export const fetchActiveServer = async (roomId) => {
  const response = await api.get(`/execute/server/${roomId}/active`);
  return response.data;
};

export const requestRunningServer = async ({ roomId, serverId, method = 'GET', path = '/', body }) => {
  const cleanPath = String(path || '/').replace(/^\/+/, '');
  const suffix = cleanPath ? `/${cleanPath}` : '';
  let parsedBody = body;
  if (typeof body === 'string' && body.trim()) {
    try {
      parsedBody = JSON.parse(body);
    } catch {
      parsedBody = body;
    }
  }
  const response = await api.request({
    url: `/execute/server/${roomId}/${serverId}/request${suffix}`,
    method,
    ...(!['GET', 'HEAD'].includes(method.toUpperCase()) && body !== undefined && body !== ''
      ? { data: parsedBody }
      : {}),
    transformResponse: [(data) => data],
    validateStatus: () => true,
  });
  return {
    status: response.status,
    contentType: response.headers?.['content-type'] || '',
    body: typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2),
  };
};
