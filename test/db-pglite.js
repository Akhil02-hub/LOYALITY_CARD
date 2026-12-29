/* pglite-backed replacement for api/_lib/db.js so the API can be exercised
 * against a real Postgres (PGlite WASM) without a Neon connection. Used only
 * by the local test harness (test/run-tests.mjs) — never deployed.
 */
import { PGlite } from '@electric-sql/pglite';

let pg = null;

export async function initDb(schemaSql) {
  pg = new PGlite();
  await pg.exec(schemaSql);
  return pg;
}

function toQuery(strings, values) {
  let text = '';
  for (let i = 0; i < strings.length; i++) {
    text += strings[i];
    if (i < values.length) text += `$${i + 1}`;
  }
  return { text, values };
}

export async function db(strings, ...values) {
  const { text, values: params } = toQuery(strings, values);
  const result = await pg.query(text, params);
  return result.rows;
}

export async function tx(fn) {
  return pg.transaction(async (tx) => {
    const query = async (strings, ...values) => {
      const { text, values: params } = toQuery(strings, values);
      const result = await tx.query(text, params);
      return result.rows;
    };
    return await fn(query);
  });
}
