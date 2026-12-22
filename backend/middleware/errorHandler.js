export function errorHandler(err, req, res, next) {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  if (status >= 500) {
    console.error('[API Error]', err?.stack || err?.message || err);
  }

  const isProd = process.env.NODE_ENV === 'production';
  const message = status >= 500 && isProd
    ? 'Internal Server Error'
    : (err?.message || 'Internal Server Error');

  if (res.headersSent) {
    return next(err);
  }

  res.status(status).json({ message });
}
