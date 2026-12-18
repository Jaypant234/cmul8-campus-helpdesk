// Ticket rules: validation, queries and state changes.
// Every function takes a libsql client and returns { status, body } so the
// local server and the Vercel handlers can share them unchanged.

import { STATUSES, nowSql } from './db.mjs';

export class ApiError extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
  }
}

const LIMITS = { title: 120, room: 60, name: 60, note: 1000 };
const COLUMNS = 'id, title, room, status, owner, resolution_note, created_at, updated_at, resolved_at';

// ---------- validation (the server never trusts the browser) ----------

function cleanText(value, field, label, { max, multiline = false }) {
  if (typeof value !== 'string') {
    throw new ApiError(400, 'INVALID_INPUT', `${label} is required.`, field);
  }
  const text = value.trim();
  // trim() leaves zero-width characters behind, so check for visible content too.
  if (text.replace(/[\s\u200b-\u200d\u2060\ufeff]/g, '') === '') {
    throw new ApiError(400, 'INVALID_INPUT', `${label} cannot be blank.`, field);
  }
  const controlChars = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/;
  if (controlChars.test(text)) {
    throw new ApiError(400, 'INVALID_INPUT', `${label} contains unsupported characters.`, field);
  }
  if (text.length > max) {
    throw new ApiError(400, 'INVALID_INPUT', `${label} must be ${max} characters or fewer.`, field);
  }
  return text;
}

function parseId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new ApiError(400, 'INVALID_INPUT', 'A valid ticket id is required.', 'id');
  }
  return id;
}

// ---------- reads ----------

function toTicket(row) {
  return {
    id: Number(row.id),
    title: row.title,
    room: row.room ?? null, // null = not recorded; the UI shows a placeholder
    status: row.status,
    owner: row.owner ?? null,
    resolution_note: row.resolution_note ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at ?? null,
  };
}

async function getTicket(db, id) {
  const result = await db.execute({ sql: `SELECT ${COLUMNS} FROM tickets WHERE id = ?`, args: [id] });
  return result.rows[0] ? toTicket(result.rows[0]) : null;
}

export async function listTickets(db, statusFilter) {
  if (statusFilter && !STATUSES.includes(statusFilter)) {
    throw new ApiError(400, 'INVALID_INPUT', `Status must be one of: ${STATUSES.join(', ')}.`, 'status');
  }
  const result = await db.execute(`SELECT ${COLUMNS} FROM tickets ORDER BY id`);
  const all = result.rows.map(toTicket);

  // Counts always describe the whole queue, whatever filter is active.
  const counts = { total: all.length, open: 0, in_progress: 0, resolved: 0 };
  for (const ticket of all) counts[ticket.status] += 1;

  const tickets = statusFilter ? all.filter((t) => t.status === statusFilter) : all;
  return { status: 200, body: { tickets, counts } };
}

// ---------- writes ----------

export async function createTicket(db, input) {
  const title = cleanText(input.title, 'title', 'Problem title', { max: LIMITS.title });
  const room = cleanText(input.room, 'room', 'Room', { max: LIMITS.room });
  // The database assigns the id, so identical titles always get separate tickets.
  const result = await db.execute({
    sql: `INSERT INTO tickets (title, room, status, created_at, updated_at)
          VALUES (?, ?, 'open', ${nowSql}, ${nowSql}) RETURNING ${COLUMNS}`,
    args: [title, room],
  });
  const ticket = toTicket(result.rows[0]);
  return { status: 201, body: { ticket, message: `Ticket #${ticket.id} reported.` } };
}

export async function claimTicket(db, input) {
  const id = parseId(input.id);
  const name = cleanText(input.name, 'name', 'Volunteer name', { max: LIMITS.name });

  // CONCURRENCY: the check and the write are ONE statement. SQLite/Turso run
  // it atomically, so if two volunteers claim at the same moment only one
  // UPDATE matches the WHERE clause; the other changes 0 rows and is told so.
  // We never read-then-write in application code (that would be racy).
  const result = await db.execute({
    sql: `UPDATE tickets
          SET owner = ?, status = 'in_progress', updated_at = ${nowSql}
          WHERE id = ? AND status = 'open' AND owner IS NULL`,
    args: [name, id],
  });

  if (result.rowsAffected === 1) {
    const ticket = await getTicket(db, id);
    return { status: 200, body: { ticket, message: `You claimed ticket #${id}.` } };
  }

  // Claim lost (or ticket missing): look at the current state to explain why.
  const current = await getTicket(db, id);
  if (!current) throw new ApiError(404, 'NOT_FOUND', `Ticket #${id} does not exist.`, 'id');
  if (current.status === 'resolved') {
    throw new ApiError(409, 'ALREADY_RESOLVED', `Ticket #${id} has already been resolved.`, 'id');
  }
  if (current.owner && current.owner.toLowerCase() === name.toLowerCase()) {
    throw new ApiError(409, 'ALREADY_CLAIMED_BY_YOU', `You have already claimed ticket #${id}.`, 'id');
  }
  throw new ApiError(
    409,
    'ALREADY_CLAIMED',
    `Ticket #${id} was already claimed by ${current.owner ?? 'another volunteer'}. Pick another open ticket.`,
    'id',
  );
}

export async function resolveTicket(db, input) {
  const id = parseId(input.id);
  const note = cleanText(input.note, 'note', 'Resolution note', { max: LIMITS.note, multiline: true });

  // Same pattern as claiming: only an in-progress ticket can match, so a
  // repeat resolve (or resolving an open ticket) changes 0 rows.
  // The owner column is deliberately not touched, so the owner is preserved.
  const result = await db.execute({
    sql: `UPDATE tickets
          SET status = 'resolved', resolution_note = ?, resolved_at = ${nowSql}, updated_at = ${nowSql}
          WHERE id = ? AND status = 'in_progress'`,
    args: [note, id],
  });

  if (result.rowsAffected === 1) {
    const ticket = await getTicket(db, id);
    return { status: 200, body: { ticket, message: `Ticket #${id} resolved.` } };
  }

  const current = await getTicket(db, id);
  if (!current) throw new ApiError(404, 'NOT_FOUND', `Ticket #${id} does not exist.`, 'id');
  if (current.status === 'resolved') {
    const by = current.owner ? ` by ${current.owner}` : '';
    throw new ApiError(409, 'ALREADY_RESOLVED', `Ticket #${id} was already resolved${by}.`, 'id');
  }
  throw new ApiError(409, 'NOT_IN_PROGRESS', `Ticket #${id} has not been claimed yet. Claim it before resolving.`, 'id');
}
