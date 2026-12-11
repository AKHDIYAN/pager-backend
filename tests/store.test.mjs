// Store kini memakai PostgreSQL (lihat lib/store.mjs); uji end-to-end dijalankan
// terhadap database. File ini menguji bagian yang bisa diuji tanpa database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, scryptSync } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { verifyPassword } from '../lib/password.mjs';
import { hashToken } from '../lib/auth.mjs';
import { invalidStatusMessage, parseCategoryInput, priceOrderItems } from '../lib/store.mjs';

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

// Perbaikan 2: pesan 409 untuk aksi antrean pada order yang sudah tidak aktif
test('invalidStatusMessage: completed / cancelled / lainnya', () => {
  assert.equal(invalidStatusMessage('A012', 'completed'), 'Pesanan A012 sudah selesai');
  assert.equal(invalidStatusMessage('A003', 'cancelled'), 'Pesanan A003 sudah dibatalkan');
  assert.equal(invalidStatusMessage(null, 'completed'), 'Pesanan ini sudah selesai');
  assert.match(invalidStatusMessage('A001', 'aneh'), /status: aneh/);
});

// Perbaikan 4: validasi input kategori
test('parseCategoryInput: wajib nama, sortOrder bulat, emoji opsional', () => {
  assert.deepEqual(parseCategoryInput({ name: '  Kopi ', sortOrder: 2 }), { name: 'Kopi', sortOrder: 2, emoji: '' });
  assert.deepEqual(parseCategoryInput({ name: 'Teh', emoji: '🍵' }), { name: 'Teh', sortOrder: 0, emoji: '🍵' });
  assert.throws(() => parseCategoryInput({ name: '   ' }), (e) => e.status === 400);
  assert.throws(() => parseCategoryInput({}), (e) => e.status === 400);
  assert.throws(() => parseCategoryInput({ name: 'X', sortOrder: 1.5 }), (e) => e.status === 400);
  assert.equal(parseCategoryInput({ name: 'x'.repeat(150) }).name.length, 100);
});

test('parseCategoryInput partial: hanya field yang dikirim', () => {
  assert.deepEqual(parseCategoryInput({ sortOrder: 5 }, { partial: true }), { sortOrder: 5 });
  assert.deepEqual(parseCategoryInput({}, { partial: true }), {});
  assert.throws(() => parseCategoryInput({ name: '' }, { partial: true }), (e) => e.status === 400);
});

// Perbaikan 6: harga dihitung dari data produk server
const catalog = new Map([
  [1, { id: 1, name: 'Kopi Susu', price: 18000, is_available: true,
        add_ons: [{ id: '1', name: 'Extra Shot', price: 5000 }, { id: '2', name: 'Oat Milk', price: 7000 }, { id: 'es', name: 'Es', price: 0 }] }],
  [2, { id: 2, name: 'Roti Bakar', price: 15000, is_available: true, add_ons: [] }],
  [3, { id: 3, name: 'Croissant', price: 20000, is_available: false, add_ons: [] }],
]);
const code = (fn) => { try { fn(); } catch (e) { return [e.status, e.code, e.extra?.productName]; } return null; };

test('priceOrderItems: harga & nama dari server, harga client diabaikan', () => {
  const r = priceOrderItems([{ productId: 1, name: 'Palsu', unitPrice: 1, price: 1, subtotal: 1, quantity: 2 }], catalog);
  assert.equal(r.lines[0].unitPrice, 18000);
  assert.equal(r.lines[0].name, 'Kopi Susu');
  assert.equal(r.lines[0].subtotal, 36000);
  assert.equal(r.total, 36000);
});

test('priceOrderItems: add-on dijumlahkan (id string, angka, objek APK lama); dobel dihitung sekali', () => {
  const r = priceOrderItems([
    { productId: 1, quantity: 1, selectedAddOns: ['1', 2] },
    { id: '1', quantity: 3, selectedAddOns: [{ id: '1', name: 'x', price: 1 }, { id: '1' }, 'es'] },
  ], catalog);
  assert.equal(r.lines[0].unitPrice, 18000 + 5000 + 7000);
  assert.deepEqual(r.lines[0].addOns.map((a) => a.name), ['Extra Shot', 'Oat Milk']);
  assert.equal(r.lines[1].productId, 1);
  assert.equal(r.lines[1].unitPrice, 23000);
  assert.equal(r.lines[1].addOns.length, 2);
  assert.equal(r.total, 30000 + 69000);
});

test('priceOrderItems: beberapa item, notes, kuantitas dinormalkan', () => {
  const r = priceOrderItems([
    { productId: 2, quantity: 0, notes: '  tanpa gula  ' },
    { productId: '2', quantity: '2' },
  ], catalog);
  assert.equal(r.lines[0].quantity, 1);
  assert.equal(r.lines[0].notes, 'tanpa gula');
  assert.equal(r.lines[1].quantity, 2);
  assert.equal(r.total, 45000);
});

test('priceOrderItems: penolakan 400', () => {
  assert.deepEqual(code(() => priceOrderItems([{ productId: 99 }], catalog)), [400, 'PRODUCT_NOT_FOUND', undefined]);
  assert.deepEqual(code(() => priceOrderItems([{ productId: 3 }], catalog)), [400, 'PRODUCT_UNAVAILABLE', 'Croissant']);
  assert.deepEqual(code(() => priceOrderItems([{ productId: 1, selectedAddOns: ['9'] }], catalog)), [400, 'ADDON_UNAVAILABLE', 'Kopi Susu']);
  assert.deepEqual(code(() => priceOrderItems([{ productId: 2, selectedAddOns: [{ id: '1' }] }], catalog)), [400, 'ADDON_UNAVAILABLE', 'Roti Bakar']);
  for (const bad of [-1700000000000, 0, null, undefined, 'abc', '1.5', 1.5, true, '']) {
    assert.deepEqual(code(() => priceOrderItems([{ productId: bad }], catalog)), [400, 'PRODUCT_NOT_SYNCED', undefined], String(bad));
  }
  assert.throws(() => priceOrderItems([{ productId: -5 }], catalog), /Menu belum tersinkron ke server/);
});
