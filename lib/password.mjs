import { scryptSync, timingSafeEqual } from 'node:crypto';
import bcrypt from 'bcryptjs';

// Hash bcrypt valid untuk menyamakan waktu respons saat user tidak ditemukan.
const DUMMY_HASH = bcrypt.hashSync('pager-dummy-password', 10);

function safeEqualHex(aBuf, hex) {
  const b = Buffer.from(hex, 'hex');
  return aBuf.length === b.length && timingSafeEqual(aBuf, b);
}

/**
 * Verifikasi password untuk dua format yang ada di tabel users:
 * - bcrypt  : $2a$ / $2b$ / $2y$  (akun dari admin_register_outlet)
 * - scrypt  : scrypt$<saltHex>$<hashHex>  (akun lama, Node.js crypto.scrypt)
 */
export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || !password) return false;

  if (typeof stored !== 'string' || !stored) {
    await bcrypt.compare(password, DUMMY_HASH); // samakan waktu respons
    return false;
  }

  if (/^\$2[aby]\$\d{2}\$/.test(stored)) {
    return bcrypt.compare(password, stored);
  }

  const m = stored.match(/^scrypt\$([^$]+)\$([0-9a-fA-F]+)$/);
  if (m) {
    const [, salt, hashHex] = m;
    const keyLen = hashHex.length / 2;
    if (!Number.isInteger(keyLen) || keyLen < 16 || keyLen > 128) return false;
    // Umumnya salt dipakai sebagai string hex apa adanya; dukung juga salt sebagai bytes.
    if (safeEqualHex(scryptSync(password, salt, keyLen), hashHex)) return true;
    if (/^[0-9a-fA-F]+$/.test(salt) && salt.length % 2 === 0) {
      return safeEqualHex(scryptSync(password, Buffer.from(salt, 'hex'), keyLen), hashHex);
    }
    return false;
  }

  return false; // format tidak dikenal
}
