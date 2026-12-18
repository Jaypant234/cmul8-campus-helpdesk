// Local development server: node server.mjs  ->  http://127.0.0.1:3030
// Serves the page and the same API routes that run on Vercel.

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createApiHandler } from './lib/api.mjs';
import { getDb } from './lib/db.mjs';

// Optional .env for local use (see .env.example). Leave TURSO_* unset to use desk.sqlite.
try { process.loadEnvFile(); } catch { /* no .env file */ }

const page = new URL('./public/index.html', import.meta.url);
const api = createApiHandler({ getDb });
const port = Number(process.env.PORT) || 3030;

createServer((req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (req.method === 'GET' && path === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(readFileSync(page)); // read per request so HTML edits show on refresh
  }
  return api(req, res);
}).listen(port, '127.0.0.1', () => console.log(`Open http://127.0.0.1:${port}`));
