export const MAX_ROOM_FILES = 50;
export const MAX_FILE_CONTENT_BYTES = 200_000;
export const MAX_PENDING_REQUESTS = 100;
export const MAX_CODE_LENGTH = 100_000;

export const EXT_TO_LANG = {
  js: 'javascript',
  jsx: 'react',
  ts: 'typescript',
  tsx: 'tsx',
  css: 'css',
  json: 'json',
  py: 'python',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  txt: 'text',
};

export const ALLOWED_FILE_LANGUAGES = new Set(Object.values(EXT_TO_LANG));

export function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function validUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function validProxyToken(value) {
  return typeof value === 'string' && /^[0-9a-f]{48}$/.test(value);
}

export function requireUserId(value, res) {
  if (!validId(value)) {
    res.status(400).json({ message: 'A valid userId is required.' });
    return false;
  }
  return true;
}

export function isValidLanguage(value) {
  return typeof value === 'string' && ALLOWED_FILE_LANGUAGES.has(value.trim().toLowerCase());
}
