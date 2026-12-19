// HTTP layer shared by the local server (server.mjs) and the Vercel functions (api/*.mjs).

import { ApiError, listTickets, createTicket, claimTicket, resolveTicket } from './tickets.mjs';

const MAX_BODY_BYTES = 8192;

const routes = {
  '/tickets': {
    GET: (db, { query }) => listTickets(db, query.get('status') || undefined),
    POST: (db, { body }) => createTicket(db, body),
  },
  '/claim': { POST: (db, { body }) => claimTicket(db, body) },
  '/resolve': { POST: (db, { body }) => resolveTicket(db, body) },
};

const badJson = () => new ApiError(400, 'INVALID_JSON', 'Request body must be valid JSON.');

async function readJsonBody(req) {
  let raw;
  try {
    // On Vercel the platform may already have parsed the body. Reading the
    // getter can throw if the JSON was malformed.
    raw = req.body;
  } catch {
    throw badJson();
  }
  if (raw === undefined) {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      text += chunk;
      if (text.length > MAX_BODY_BYTES) throw new ApiError(413, 'BODY_TOO_LARGE', 'Request body is too large.');
    }
    raw = text;
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw badJson();
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
  }
  return raw;
}

function send(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', // shared, changing data: never cache
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

// fixedPath: Vercel files pass their own route so we do not depend on how the
// platform reports req.url after a rewrite.
export function createApiHandler({ getDb, fixedPath } = {}) {
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    // Accept /tickets and /api/tickets (a Vercel rewrite can report either), with or without a trailing slash.
    const path = (fixedPath ?? url.pathname).replace(/^\/api(?=\/)/, '').replace(/(.)\/+$/, '$1');
    const route = routes[path];
    if (!route) return send(res, 404, { error: 'Unknown route', code: 'NOT_FOUND' });
    const action = route[req.method];
    if (!action) {
      return send(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, { Allow: Object.keys(route).join(', ') });
    }
    try {
      const body = req.method === 'POST' ? await readJsonBody(req) : undefined;
      const db = await getDb();
      const result = await action(db, { body, query: url.searchParams });
      return send(res, result.status, result.body);
    } catch (error) {
      if (error instanceof ApiError) {
        return send(res, error.status, { error: error.message, code: error.code, ...(error.field && { field: error.field }) });
      }
      // Unexpected: log for the operator, show the user nothing sensitive.
      console.error('Unexpected error:', error?.code ?? '', error?.message ?? error);
      return send(res, 500, { error: 'Something went wrong on our side. Please try again.', code: 'SERVER_ERROR' });
    }
  };
}
