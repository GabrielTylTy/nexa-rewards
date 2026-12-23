'use strict';
// Worker do adaptador Postgres (ver src/postgres.js). Mantém UMA conexão e
// executa as queries em ordem (transações íntegras), respondendo pela
// SharedArrayBuffer. Nunca loga a DATABASE_URL.
const { parentPort, workerData } = require('node:worker_threads');

const i32 = new Int32Array(workerData.sab, 0, 2);
const bytes = new Uint8Array(workerData.sab, 8);

function reply(ok, payload) {
  const buf = Buffer.from(JSON.stringify(payload), 'utf8');
  if (buf.length > bytes.length) {
    const err = Buffer.from(JSON.stringify({ error: 'Resultado maior que o buffer do adaptador Postgres' }), 'utf8');
    bytes.set(err); Atomics.store(i32, 1, err.length); Atomics.store(i32, 0, 2);
  } else {
    bytes.set(buf); Atomics.store(i32, 1, buf.length); Atomics.store(i32, 0, ok ? 1 : 2);
  }
  Atomics.notify(i32, 0);
}

const normalize = rows => rows.map(row => {
  const out = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === 'bigint' ? Number(v) : v;
  return out;
});

let client = null;      // pg Client
let pglite = null;      // apenas testes (driver injetado, pacote dev)
let inTransaction = false;
let txBroken = false; // conexão caiu no meio da transação: nada mais grava até o ROLLBACK

async function connectPg() {
  const { Client, types } = require('pg');
  types.setTypeParser(20, v => Number(v)); // int8 (COUNT/SUM) como Number, igual ao SQLite
  // Neon entrega channel_binding=require; o node-postgres não aceita esse
  // parâmetro e a conexão falha — remover é o workaround documentado.
  let url = workerData.databaseUrl;
  try {
    const u = new URL(url);
    u.searchParams.delete('channel_binding');
    url = u.toString();
  } catch {}
  const isLocal = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
  const c = new Client({
    connectionString: url,
    // Verifica o certificado do servidor (Neon tem cert válido): sem isso,
    // MITM na conexão com o banco seria aceito silenciosamente.
    ssl: isLocal || /sslmode=disable/i.test(url) ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: 30000,
    keepAlive: true
  });
  c.on('error', () => { if (client === c) client = null; });
  await c.connect();
  client = c;
  return c;
}

async function ensure() {
  if (workerData.driver === 'pglite') {
    if (!pglite) {
      const { PGlite } = require('@electric-sql/pglite');
      pglite = new PGlite();
      await pglite.waitReady;
    }
    return;
  }
  if (!client) await connectPg();
}

async function execSql(sql) {
  await ensure();
  if (pglite) { await pglite.exec(sql); return { rows: [], rowCount: 0 }; }
  const r = await client.query(sql);
  const last = Array.isArray(r) ? r[r.length - 1] : r;
  return { rows: normalize(last?.rows || []), rowCount: last?.rowCount ?? 0 };
}

async function querySql(sql, params) {
  if (txBroken) {
    if (/^\s*(ROLLBACK|COMMIT|BEGIN)\b/i.test(sql)) { txBroken = false; inTransaction = false; return { rows: [], rowCount: 0 }; }
    throw new Error('Transação perdida por queda de conexão com o Postgres; operação abortada sem gravar');
  }
  await ensure();
  if (/^\s*BEGIN\b/i.test(sql)) inTransaction = true;
  try {
    let out;
    if (pglite) {
      const r = await pglite.query(sql, params);
      out = { rows: normalize(r.rows || []), rowCount: r.affectedRows ?? (r.rows || []).length };
    } else {
      const r = await client.query(sql, params);
      out = { rows: normalize(r.rows || []), rowCount: r.rowCount ?? 0 };
    }
    if (/^\s*(COMMIT|ROLLBACK)\b/i.test(sql)) inTransaction = false;
    return out;
  } catch (e) {
    // Erro dentro de transação no Postgres aborta a transação; o domínio já
    // emite ROLLBACK via tx(). Se a conexão caiu, força reconexão na próxima.
    if (!pglite && /connection|terminated|closed|ECONNRESET|ETIMEDOUT/i.test(String(e.message || e))) {
      try { await client?.end(); } catch {}
      client = null;
      if (inTransaction) txBroken = true;
      inTransaction = false;
    }
    throw e;
  }
}

let chain = Promise.resolve();
parentPort.on('message', msg => {
  chain = chain.then(async () => {
    try {
      if (msg.type === 'init') { await execSql(workerData.schema); reply(true, { ok: true }); }
      else if (msg.type === 'exec') reply(true, await execSql(msg.sql));
      else reply(true, await querySql(msg.sql, msg.params || []));
    } catch (e) {
      reply(false, { error: String(e.message || e) });
    }
  });
});
