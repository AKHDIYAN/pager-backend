import { createHash, randomBytes } from 'node:crypto';
import { one, query } from './db.mjs';
import { verifyPassword } from './password.mjs';

const TOKEN_TTL_DAYS = Number(process.env.TOKEN_TTL_DAYS ?? 90);

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const hashToken = (token) => createHash('sha256').update(token, 'utf8').digest('hex');
const newToken = () => randomBytes(32).toString('hex');

const clean = (v, max = 120) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

// ---------------------------------------------------------------------
// Rate limit sederhana login (per IP + identifier), in-memory
// ---------------------------------------------------------------------
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = Number(process.env.LOGIN_MAX_ATTEMPTS || 10);

function checkRateLimit(key) {
  const e = attempts.get(key);
  if (e && Date.now() - e.first < WINDOW_MS && e.count >= MAX_ATTEMPTS) {
    throw new HttpError(429, 'Terlalu banyak percobaan login. Coba lagi dalam 15 menit.', 'RATE_LIMITED');
  }
}
function recordFailure(key) {
  const e = attempts.get(key);
  if (!e || Date.now() - e.first >= WINDOW_MS) attempts.set(key, { first: Date.now(), count: 1 });
  else e.count += 1;
}
setInterval(() => {
  for (const [k, v] of attempts) if (Date.now() - v.first >= WINDOW_MS) attempts.delete(k);
}, WINDOW_MS).unref();

// ---------------------------------------------------------------------
// Mapping JSON
// ---------------------------------------------------------------------
export function mapOutlet(o) {
  return {
    id: o.id,
    outletCode: o.outlet_code,
    outletName: o.outlet_name,
    address: o.address || '',
    phoneNumber: o.phone_number || '',
    receiptCustomText: o.receipt_custom_text || '',
  };
}

const mapUser = (u) => ({
  id: u.id,
  username: u.username || null,
  email: u.email || null,
  name: u.display_name,
  role: u.role,
});

const mapDevice = (d) => ({
  id: d.id,
  deviceName: d.device_name,
  cashierName: d.cashier_name,
  deviceUid: d.device_uid,
  platform: d.platform,
  expiresAt: d.expires_at,
  createdAt: d.created_at,
});

// ---------------------------------------------------------------------
// POST /api/v1/auth/login
// ---------------------------------------------------------------------
export async function login(body = {}, ip = '') {
  const identifier = clean(body.identifier ?? body.username ?? body.email, 254);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!identifier || !password) {
    throw new HttpError(400, 'Username/email dan password wajib diisi.', 'VALIDATION');
  }

  const rlKey = `${ip}|${identifier.toLowerCase()}`;
  checkRateLimit(rlKey);

  const user = await one(
    `select u.id, u.outlet_id, u.username, u.email, u.role, u.is_active, u.password_hash,
            coalesce(u.full_name, u.name) as display_name,
            o.is_active as outlet_active
       from public.users u
       join public.outlets o on o.id = u.outlet_id
      where lower(u.username) = lower($1) or lower(u.email) = lower($1)
      order by case when lower(u.username) = lower($1) then 0 else 1 end
      limit 1`,
    [identifier],
  );

  const ok = await verifyPassword(password, user?.password_hash);
  if (!user || !ok) {
    recordFailure(rlKey);
    throw new HttpError(401, 'Username/email atau password salah.', 'INVALID_CREDENTIALS');
  }
  if (user.is_active === false || user.outlet_active === false) {
    throw new HttpError(403, 'Akun atau toko ini sedang dinonaktifkan.', 'ACCOUNT_DISABLED');
  }
  attempts.delete(rlKey);

  const token = newToken();
  const params = [
    user.outlet_id,
    user.id,
    hashToken(token),
    clean(body.deviceName, 100) || 'Perangkat Kasir',
    clean(body.cashierName, 100) || user.display_name || 'Kasir',
    clean(body.deviceUid, 128),
    clean(body.platform, 32),
    clean(body.appVersion, 32),
    TOKEN_TTL_DAYS > 0 ? TOKEN_TTL_DAYS : null,
  ];
  const expiresSql = `case when $9::int is null then null else now() + make_interval(days => $9::int) end`;

  // Multi-device: tiap perangkat punya baris sendiri, perangkat lain TIDAK di-logout.
  // Login ulang dari deviceUid yang sama hanya merotasi token baris itu.
  const device = params[5]
    ? await one(
        `insert into public.devices
           (outlet_id, user_id, token_hash, device_name, cashier_name, device_uid, platform, app_version,
            is_active, last_seen_at, expires_at, revoked_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8, true, now(), ${expiresSql}, null)
         on conflict (outlet_id, device_uid) where device_uid is not null
         do update set user_id = excluded.user_id, token_hash = excluded.token_hash,
                       device_name = excluded.device_name, cashier_name = excluded.cashier_name,
                       platform = excluded.platform, app_version = excluded.app_version,
                       is_active = true, last_seen_at = now(),
                       expires_at = excluded.expires_at, revoked_at = null
         returning *`,
        params,
      )
    : await one(
        `insert into public.devices
           (outlet_id, user_id, token_hash, device_name, cashier_name, device_uid, platform, app_version,
            is_active, last_seen_at, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8, true, now(), ${expiresSql})
         returning *`,
        params,
      );

  await query('update public.users set last_login_at = now() where id = $1', [user.id]);
  const outlet = await one('select * from public.outlets where id = $1', [user.outlet_id]);

  return {
    token,
    tokenType: 'Bearer',
    expiresAt: device.expires_at,
    user: mapUser(user),
    outlet: mapOutlet(outlet),
    device: mapDevice(device),
  };
}

// POST /api/v1/auth/logout — hanya perangkat ini
export async function logout(deviceId) {
  await query(
    'update public.devices set revoked_at = now(), is_active = false where id = $1 and revoked_at is null',
    [deviceId],
  );
}

// ---------------------------------------------------------------------
// Middleware Bearer -> req.auth { deviceId, outletId, userId, cashierName, ... }
// ---------------------------------------------------------------------
function extractToken(req, allowQuery) {
  const m = (req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  if (allowQuery && typeof req.query.token === 'string') return req.query.token.trim();
  return null;
}

export function requireAuth({ allowQueryToken = false } = {}) {
  return async (req, res, next) => {
    try {
      const token = extractToken(req, allowQueryToken);
      if (!token) {
        return res.status(401).json({ error: 'Sesi login diperlukan.', code: 'UNAUTHENTICATED' });
      }
      const row = await one(
        `select d.id as device_id, d.outlet_id, d.user_id, d.device_name, d.cashier_name, d.last_seen_at
           from public.devices d
           join public.outlets o on o.id = d.outlet_id
           left join public.users u on u.id = d.user_id
          where d.token_hash = $1
            and d.is_active
            and d.revoked_at is null
            and (d.expires_at is null or d.expires_at > now())
            and o.is_active
            and coalesce(u.is_active, true)`,
        [hashToken(token)],
      );
      if (!row) {
        return res.status(401).json({ error: 'Sesi login tidak valid atau sudah berakhir. Silakan login ulang.', code: 'INVALID_TOKEN' });
      }
      req.auth = {
        deviceId: row.device_id,
        outletId: row.outlet_id,
        userId: row.user_id,
        deviceName: row.device_name,
        cashierName: row.cashier_name,
      };
      if (!row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > 60_000) {
        query('update public.devices set last_seen_at = now() where id = $1', [row.device_id])
          .catch((e) => console.error('[auth] last_seen_at:', e.message));
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
