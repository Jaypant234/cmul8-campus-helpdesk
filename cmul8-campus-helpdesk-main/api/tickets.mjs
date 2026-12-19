import { createApiHandler } from '../lib/api.mjs';
import { getDb } from '../lib/db.mjs';

export default createApiHandler({ getDb, fixedPath: '/tickets' });
