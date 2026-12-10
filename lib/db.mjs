import pg from 'pg';

const { Pool, types } = pg;

// node-pg mengembalikan bigint (int8) & numeric sebagai string.
// Flutter mengharapkan angka, jadi parse ke Number (aman untuk nominal Rupiah & COUNT).
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));     // int8
types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));   // numeric
// DATE dikembalikan apa adanya ('YYYY-MM-DD') agar tidak bergeser zona waktu.
types.setTypeParser(1082, (v) => v);

let pool = null;

function sslOption(connectionString) {
  const flag = (process.env.DATABASE_SSL || '').toLowerCase();
  if (flag === 'false' || flag === 'disable' || flag === '0') return false;
  if (flag === 'true' || flag === 'require' || flag === '1') return { rejectUnauthorized: false };
  // Default: SSL untuk host remote (Supabase), tanpa SSL untuk localhost.
  return /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(connectionString) ? false : { rejectUnauthorized: false };
}

export function initDb(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error('DATABASE_URL belum diisi. Salin .env.example menjadi .env lalu isi connection string Supabase.');
  }
  pool = new Pool({
    connectionString,
    ssl: sslOption(connectionString),
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  return pool;
}

export function getPool() {
  if (!pool) throw new Error('Database belum diinisialisasi (panggil initDb()).');
  return pool;
}

export async function query(text, params) {
  return getPool().query(text, params);
}

export async function one(text, params) {
  const { rows } = await getPool().query(text, params);
  return rows[0] || null;
}

/** Jalankan fn(client) di dalam satu transaksi; rollback otomatis bila error. */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (err) {
    try { await client.query('rollback'); } catch { /* koneksi putus */ }
    throw err;
  } finally {
    client.release();
  }
}

export async function closeDb() {
  if (pool) await pool.end();
  pool = null;
}
