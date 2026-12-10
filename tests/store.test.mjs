// Store kini memakai PostgreSQL (lihat lib/store.mjs); uji end-to-end dijalankan
// terhadap database. File ini menguji bagian yang bisa diuji tanpa database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { verifyPassword } from '../lib/password.mjs';
import { hashToken } from '../lib/auth.mjs';

test('verifyPassword: bcrypt ($2a$/$2b$)', async () => {
  const h = bcrypt.hashSync('Rahasia123', 4);
  assert.equal(await verifyPassword('Rahasia123', h), true);
  assert.equal(await verifyPassword('salah', h), false);
});

test('verifyPassword: scrypt$<saltHex>$<hashHex> (salt sebagai string hex)', async () => {
  const salt = randomBytes(16).toString('hex');
  const stored = `scrypt$${salt}$${scryptSync('kasir123', salt, 64).toString('hex')}`;
  assert.equal(stored.length, 168);
  assert.equal(await verifyPassword('kasir123', stored), true);
  assert.equal(await verifyPassword('kasir124', stored), false);
});

test('verifyPassword: scrypt dengan salt sebagai bytes', async () => {
  const saltBuf = randomBytes(16);
  const stored = `scrypt$${saltBuf.toString('hex')}$${scryptSync('kasir123', saltBuf, 64).toString('hex')}`;
  assert.equal(await verifyPassword('kasir123', stored), true);
});

test('verifyPassword: hash kosong / format tak dikenal -> false', async () => {
  assert.equal(await verifyPassword('x', null), false);
  assert.equal(await verifyPassword('x', 'plain-text'), false);
});

test('hashToken = sha256 hex', () => {
  assert.equal(hashToken('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});
