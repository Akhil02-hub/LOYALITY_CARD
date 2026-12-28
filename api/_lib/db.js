import { Pool, neonConfig } from '@neondatabase/serverless';
import WebSocket from 'ws';

// Node 22+ ships a global WebSocket; the `ws` package keeps Node 20 working
// too. @neondatabase/serverless uses it for interactive transactions.
neonConfig.webSocketConstructor = globalThis.WebSocket || WebSocket;

let pool = null;

function connectionString() {
  const url = process.env.NEON_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    const err = new Error('NEON_DATABASE_URL is not configured. Add it to Vercel environment variables or .env.local.');
    err.status = 500;
    err.code = 'NOT_CONFIGURED';
    throw err;
  }
  return url;
}

function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: connectionString(),
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 15_000,
    });
    // Without this listener a dropped idle socket crashes the process.
    pool.on('error', (err) => console.error('[db] idle client error:', err));
  }
  return pool;
}

/** Build a parameterised query from a tagged template. */
function toQuery(strings, values) {
  let text = '';
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) text += `$${i + 1}`;
  }
  return { text, values };
}

/**
 * Tagged-template client for one-shot queries:
 *   const rows = await db`select ... where id = ${id}`;
 * Rows are plain objects, matching neon().
 */
export async function db(strings, ...values) {
  const result = await getPool().query(toQuery(strings, values));
  return result.rows;
}

/**
 * Run `fn` inside a single database transaction. `fn` receives its own tagged
 * template bound to the checked-out client, and the transaction commits only
 * when the promise resolves.
 */
export async function tx(fn) {
  const client = await getPool().connect();
  const query = async (strings, ...values) => {
    const result = await client.query(toQuery(strings, values));
    return result.rows;
  };

  try {
    await client.query('begin');
    const result = await fn(query);
    await client.query('commit');
    return result;
  } catch (err) {
    try {
      await client.query('rollback');
    } catch (rollbackErr) {
      console.error('[db] rollback failed:', rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}
