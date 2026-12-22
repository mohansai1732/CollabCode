import { getAuth } from '@clerk/express';

// Fail-closed auth extraction: only trusts verified Clerk session context.
export const requireAuth = (req, res, next) => {
  if (!process.env.CLERK_SECRET_KEY) {
    return res.status(503).json({ error: 'Authentication service is not configured.' });
  }

  let auth;
  try {
    auth = getAuth(req);
  } catch {
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing authentication token' });
  }

  if (!auth?.userId) {
    return res.status(401).json({ error: 'Unauthorized: Invalid or missing authentication token' });
  }

  req.userId = auth.userId;
  req.auth = auth;
  next();
};
