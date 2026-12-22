import axios from 'axios';

const rawURL = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const baseURL = rawURL ? (rawURL.endsWith('/api') ? rawURL : `${rawURL}/api`) : '/api';

const api = axios.create({
  baseURL,
  headers: {
    'Content-Type': 'application/json',
  },
});

let clerkTokenGetter = null;

export const setClerkTokenGetter = (getTokenFn) => {
  clerkTokenGetter = getTokenFn;
};

export async function getClerkToken(options) {
  let token = null;

  if (clerkTokenGetter) {
    try {
      token = await clerkTokenGetter(options);
    } catch (error) {
      console.error('Failed to retrieve Clerk token from getter:', error);
    }
  }

  if (!token && typeof window !== 'undefined' && window.Clerk?.session) {
    try {
      token = await window.Clerk.session.getToken(options);
    } catch {
      // ignore fallback failure
    }
  }

  return token || null;
}

api.interceptors.request.use(
  async (config) => {
    const token = await getClerkToken();
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

// Response interceptor: retry once on 401 if session token was in the middle of refreshing
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    if (
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      typeof window !== 'undefined' &&
      window.Clerk?.session
    ) {
      originalRequest._retry = true;
      try {
        const freshToken = await getClerkToken({ skipCache: true });
        if (freshToken) {
          originalRequest.headers.Authorization = `Bearer ${freshToken}`;
          return api(originalRequest);
        }
      } catch {
        // pass original error through if retry token retrieval fails
      }
    }
    return Promise.reject(error);
  }
);

export default api;
