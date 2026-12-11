// OrderStore versi PostgreSQL (Supabase) — menggantikan data/db.json.
// Nama method & bentuk JSON SAMA dengan versi JSON sebelumnya; bedanya:
// - semua method async,
// - setiap method menerima outletId (dari token device) sehingga data antar toko terisolasi,
// - nomor antrean dari fungsi DB next_queue_number() (reset 00:00 WIB, atomik multi-device).
import { randomBytes } from 'node:crypto';
import { one, query, withTransaction } from './db.mjs';
import { HttpError } from './auth.mjs';

// Pesan untuk aksi antrean pada order yang sudah tidak aktif (fungsi murni, diuji di tests/).
export function invalidStatusMessage(queueNumber, status) {
  const label = queueNumber ? `Pesanan ${queueNumber}` : 'Pesanan ini';
  if (status === 'completed') return `${label} sudah selesai`;
  if (status === 'cancelled') return `${label} sudah dibatalkan`;
  return `${label} tidak bisa diproses (status: ${status})`;
}

// Alasan batal order (fungsi murni, diuji di tests/): wajib string, 1–200 karakter setelah di-trim.
export const CANCEL_REASON_MAX = 200;
export function parseCancelReason(body) {
  const raw = body?.reason;
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (!reason || reason.length > CANCEL_REASON_MAX) {
    throw new HttpError(400, 'Alasan pembatalan wajib diisi (maks. 200 karakter)', 'INVALID_INPUT');
  }
  return reason;
}

const WIB_TODAY = `(now() at time zone 'Asia/Jakarta')::date`;
const toInt = (v, def = 0) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : def;
};
const str = (v, max = 200) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const isPosInt = (v) => Number.isInteger(Number(v)) && Number(v) > 0;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_ORDER_IDX = 'orders_outlet_client_order_uidx';

// Item pesanan dalam format JSON lama
const ITEMS_JSON = `
  coalesce((
    select json_agg(json_build_object(
             'id', oi.id,
             'productId', oi.product_id,
             'itemName', oi.item_name,
             'productName', coalesce(oi.product_name, oi.item_name),
             'name', oi.item_name,
             'unitPrice', oi.unit_price,
             'price', oi.unit_price,
             'quantity', oi.quantity,
             'subtotal', oi.subtotal,
             'notes', oi.notes
           ) order by oi.id)
      from public.order_items oi
     where oi.order_id = o.id
  ), '[]'::json)`;

const ORDER_SELECT = `
  select o.*, ot.outlet_name, ${ITEMS_JSON} as items
    from public.orders o
    join public.outlets ot on ot.id = o.outlet_id`;

// Bentuk "ticket" lama
function toTicket(r) {
  if (!r) return null;
  return {
    ticketId: r.id,
    id: r.id,
    orderNo: r.order_no,
    outletName: r.outlet_name,
    queueNumber: r.queue_number,
    customerName: r.customer_name,
    orderType: r.order_type,
    tableNo: r.table_no,
    token: r.token,
    status: r.status,
    callCount: r.call_count,
    itemsSummary: r.items_summary,
    items: r.items || [],
    totalAmount: r.total_amount,
    createdAt: r.created_at,
    calledAt: r.called_at,
    completedAt: r.completed_at,
    // tambahan (perbaikan 9): untuk dialog antrean (pengingat refund tunai) & status batal.
    // Alasan & nama kasir sengaja tidak dimasukkan: tiket juga dibaca halaman publik pelanggan.
    paymentMethod: r.payment_method,
    cashPaid: r.cash_paid,
    cancelledAt: r.cancelled_at ?? null,
  };
}

// Bentuk "order" lama
function toOrder(r) {
  return {
    orderId: r.id,
    id: r.id,
    orderNo: r.order_no,
    outletName: r.outlet_name,
    customerName: r.customer_name,
    orderType: r.order_type,
    tableNo: r.table_no,
    paymentMethod: r.payment_method,
    items: r.items || [],
    subtotal: r.subtotal,
    totalAmount: r.total_amount,
    cashPaid: r.cash_paid,
    createdAt: r.created_at,
    // tambahan (perbaikan 4): untuk cetak ulang struk & status di riwayat
    queueNumber: r.queue_number,
    token: r.token,
    status: r.status,
    // tambahan (perbaikan 9): catatan pembatalan untuk riwayat
    cancelledAt: r.cancelled_at ?? null,
    cancelReason: r.cancel_reason ?? null,
    cancelledByName: r.cancelled_by_name ?? null,
  };
}

const toConfig = (o) => ({
  outletName: o.outlet_name,
  address: o.address,
  phoneNumber: o.phone_number,
  receiptCustomText: o.receipt_custom_text,
});

const toCategory = (c) => ({ id: c.id, name: c.name, emoji: c.emoji, sortOrder: c.sort_order });

// Validasi body kategori (fungsi murni, diuji di tests/).
// partial=true (PUT): hanya field yang dikirim yang dikembalikan.
export function parseCategoryInput(body = {}, { partial = false } = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
  const out = {};
  if (!partial || has('name')) {
    const name = str(body?.name, 100);
    if (!name) throw new HttpError(400, 'Nama kategori wajib diisi', 'INVALID_INPUT');
    out.name = name;
  }
  if (!partial || has('sortOrder')) {
    const n = Number(body?.sortOrder ?? 0);
    if (!Number.isInteger(n)) throw new HttpError(400, 'Urutan kategori harus bilangan bulat', 'INVALID_INPUT');
    out.sortOrder = n;
  }
  if (!partial || has('emoji')) out.emoji = str(body?.emoji, 16);
  return out;
}

// Nama kategori unik per outlet tanpa membedakan huruf besar-kecil (selaras dengan pemetaan di Flutter).
async function assertCategoryNameFree(outletId, name, exceptId = null) {
  const dup = await one(
    'select 1 from public.categories where outlet_id = $1 and lower(name) = lower($2) and ($3::int is null or id <> $3::int)',
    [outletId, name, exceptId]);
  if (dup) throw new HttpError(409, `Kategori "${name}" sudah ada`, 'DUPLICATE_NAME');
}

const duplicateCategory = (err, name) =>
  (err?.code === '23505' ? new HttpError(409, `Kategori "${name}" sudah ada`, 'DUPLICATE_NAME') : err);

const toProduct = (p) => ({
  id: p.id,
  categoryId: p.category_id,
  name: p.name,
  price: p.price,
  isAvailable: p.is_available,
  emoji: p.emoji,
  imageUrl: p.image_url,
  addOns: Array.isArray(p.add_ons) ? p.add_ons : [],
});

const addOnsJson = (v) =>
  JSON.stringify(
    (Array.isArray(v) ? v : [])
      .filter((a) => a && str(a.name))
      .map((a, i) => ({ id: String(a.id ?? i + 1), name: str(a.name, 60), price: Math.max(0, toInt(a.price)) })),
  );

// ---------------- Harga pesanan (perbaikan 6) ----------------
// id produk dari client: hanya bilangan bulat positif (angka atau string digit). Selain itu -> null.
const toProductId = (v) => {
  const ok = (typeof v === 'number' && Number.isSafeInteger(v)) || (typeof v === 'string' && /^\d{1,15}$/.test(v.trim()));
  const n = ok ? Number(v) : 0;
  return n > 0 ? n : null;
};

const itemError = (status, message, code, productName) => {
  const err = new HttpError(status, message, code);
  if (productName) err.extra = { productName };
  return err;
};

/**
 * Hitung harga pesanan dari data produk di database (fungsi murni, diuji di tests/).
 * Harga & nama dari client diabaikan; yang dipakai dari client hanya productId, quantity,
 * notes, dan id add-on (selectedAddOns boleh berisi id atau objek {id,...} dari APK lama).
 * productsById: Map<id, {id, name, price, is_available, add_ons}> milik outlet ini.
 * Hasil: { lines: [{productId, name, unitPrice, quantity, subtotal, notes, addOns}], total }.
 */
export function priceOrderItems(items, productsById) {
  const lines = (Array.isArray(items) ? items : []).map((it) => {
    const id = toProductId(it?.productId ?? it?.id);
    if (!id) throw itemError(400, 'Menu belum tersinkron ke server', 'PRODUCT_NOT_SYNCED');
    const product = productsById.get(id);
    if (!product) throw itemError(400, 'Menu tidak ditemukan di server', 'PRODUCT_NOT_FOUND');
    if (product.is_available === false) {
      throw itemError(400, `${product.name} sedang habis`, 'PRODUCT_UNAVAILABLE', product.name);
    }

    const catalog = Array.isArray(product.add_ons) ? product.add_ons : [];
    const wantedIds = [...new Set(
      (Array.isArray(it?.selectedAddOns) ? it.selectedAddOns : [])
        .map((a) => (a !== null && typeof a === 'object' ? a.id : a))
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
        .map((v) => String(v).trim()),
    )];
    const addOns = wantedIds.map((addonId) => {
      const a = catalog.find((x) => String(x?.id) === addonId);
      if (!a) {
        throw itemError(400, `Add-on untuk ${product.name} sudah tidak tersedia`, 'ADDON_UNAVAILABLE', product.name);
      }
      return { id: String(a.id), name: str(a.name, 60), price: Math.max(0, toInt(a.price)) };
    });

    const unitPrice = Math.max(0, toInt(product.price)) + addOns.reduce((acc, a) => acc + a.price, 0);
    const quantity = Math.max(1, toInt(it?.quantity ?? 1, 1));
    return {
      productId: id,
      name: str(product.name, 100) || 'Menu',
      unitPrice,
      quantity,
      subtotal: unitPrice * quantity,
      notes: str(it?.notes, 300),
      addOns,
    };
  });
  return { lines, total: lines.reduce((acc, l) => acc + l.subtotal, 0) };
}

// ---------------- Pembayaran tunai (perbaikan 8) ----------------
export const CASH_PAID_MAX = 100_000_000;

/**
 * Tentukan cash_paid & cash_change dari total yang dihitung server (fungsi murni, diuji di tests/).
 * - Non-tunai: selalu cash_paid = total, kembalian 0 (nominal dari app diabaikan).
 * - Tunai: kosong/0 = uang pas (kompatibel APK lama); selain itu wajib bilangan bulat 0..CASH_PAID_MAX
 *   dan tidak boleh kurang dari total (400 CASH_INSUFFICIENT + shortfall).
 */
export function resolveCashPayment(paymentMethod, cashPaid, total) {
  if (paymentMethod !== 'cash') return { cashPaid: total, cashChange: 0 };
  if (cashPaid === null || cashPaid === undefined || cashPaid === '' || cashPaid === 0) {
    return { cashPaid: total, cashChange: 0 };
  }
  if (!Number.isSafeInteger(cashPaid) || cashPaid < 0 || cashPaid > CASH_PAID_MAX) {
    throw new HttpError(400, 'Nominal uang tunai harus bilangan bulat antara 0 dan 100.000.000', 'INVALID_INPUT');
  }
  if (cashPaid < total) {
    const shortfall = total - cashPaid;
    const err = new HttpError(400, `Uang tunai kurang Rp ${String(shortfall).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`, 'CASH_INSUFFICIENT');
    err.extra = { shortfall, serverTotal: total };
    throw err;
  }
  return { cashPaid, cashChange: cashPaid - total };
}

export class OrderStore {
  // ---------------- Config (profil toko) ----------------
  async getConfig(outletId) {
    const o = await one('select * from public.outlets where id = $1', [outletId]);
    return toConfig(o);
  }

  async updateConfig(outletId, data = {}) {
    const has = (k) => data[k] !== undefined && data[k] !== null;
    const o = await one(
      `update public.outlets set
          outlet_name         = coalesce($2, outlet_name),
          address             = coalesce($3, address),
          phone_number        = coalesce($4, phone_number),
          receipt_custom_text = coalesce($5, receipt_custom_text)
        where id = $1
        returning *`,
      [
        outletId,
        has('outletName') && str(data.outletName) ? str(data.outletName, 100) : null,
        has('address') ? str(data.address, 300) : null,
        has('phoneNumber') ? str(data.phoneNumber, 30) : null,
        has('receiptCustomText') ? str(data.receiptCustomText, 500) : null,
      ],
    );
    return toConfig(o);
  }

  // ---------------- Katalog ----------------
  async getCategories(outletId) {
    const { rows } = await query(
      'select * from public.categories where outlet_id = $1 order by sort_order, id', [outletId]);
    return rows.map(toCategory);
  }

  async addCategory(outletId, body) {
    const c = parseCategoryInput(body);
    await assertCategoryNameFree(outletId, c.name);
    try {
      const r = await one(
        `insert into public.categories (outlet_id, name, sort_order, emoji)
         values ($1, $2, $3, $4) returning *`,
        [outletId, c.name, c.sortOrder, c.emoji]);
      return toCategory(r);
    } catch (err) {
      throw duplicateCategory(err, c.name);
    }
  }

  async updateCategory(outletId, id, body) {
    if (!isPosInt(id)) return null;
    const cur = await one('select * from public.categories where outlet_id = $1 and id = $2', [outletId, Number(id)]);
    if (!cur) return null;
    const c = parseCategoryInput(body, { partial: true });
    const name = c.name ?? cur.name;
    if (c.name !== undefined) await assertCategoryNameFree(outletId, name, Number(id));
    try {
      const r = await one(
        `update public.categories set name = $3, sort_order = $4, emoji = $5, updated_at = now()
          where outlet_id = $1 and id = $2 returning *`,
        [outletId, Number(id), name, c.sortOrder ?? cur.sort_order, c.emoji ?? cur.emoji]);
      return r ? toCategory(r) : null;
    } catch (err) {
      throw duplicateCategory(err, name);
    }
  }

  // category_id produk otomatis menjadi NULL lewat FK (on delete set null)
  async deleteCategory(outletId, id) {
    if (!isPosInt(id)) return false;
    const { rowCount } = await query('delete from public.categories where outlet_id = $1 and id = $2', [outletId, Number(id)]);
    return rowCount > 0;
  }

  async getProducts(outletId) {
    const { rows } = await query('select * from public.products where outlet_id = $1 order by id', [outletId]);
    return rows.map(toProduct);
  }

  async addProduct(outletId, product = {}) {
    const p = await one(
      `insert into public.products (outlet_id, category_id, name, price, is_available, emoji, image_url, add_ons)
       values ($1,
               (select c.id from public.categories c where c.outlet_id = $1 and c.id = $2::int),
               $3, $4, $5, $6, $7, $8::jsonb)
       returning *`,
      [
        outletId,
        isPosInt(product.categoryId) ? Number(product.categoryId) : null,
        str(product.name, 100) || 'Menu Baru',
        Math.max(0, toInt(product.price)),
        product.isAvailable !== false,
        str(product.emoji, 16) || '🍽️',
        product.imageUrl || null,
        addOnsJson(product.addOns),
      ],
    );
    return toProduct(p);
  }

  async updateProduct(outletId, id, updates = {}) {
    if (!isPosInt(id)) return null;
    const cur = await one('select * from public.products where outlet_id = $1 and id = $2', [outletId, Number(id)]);
    if (!cur) return null;
    const has = (k) => Object.prototype.hasOwnProperty.call(updates, k);
    const cat = has('categoryId') ? updates.categoryId : cur.category_id;
    const p = await one(
      `update public.products set
          category_id  = (select c.id from public.categories c where c.outlet_id = $1 and c.id = $3::int),
          name         = $4,
          price        = $5,
          is_available = $6,
          emoji        = $7,
          image_url    = $8,
          add_ons      = $9::jsonb
        where outlet_id = $1 and id = $2
        returning *`,
      [
        outletId,
        Number(id),
        isPosInt(cat) ? Number(cat) : null,
        has('name') && str(updates.name) ? str(updates.name, 100) : cur.name,
        has('price') ? Math.max(0, toInt(updates.price)) : cur.price,
        has('isAvailable') ? updates.isAvailable !== false : cur.is_available,
        has('emoji') ? str(updates.emoji, 16) : cur.emoji,
        has('imageUrl') ? (updates.imageUrl || null) : cur.image_url,
        has('addOns') ? addOnsJson(updates.addOns) : JSON.stringify(cur.add_ons || []),
      ],
    );
    return p ? toProduct(p) : null;
  }

  async deleteProduct(outletId, id) {
    if (!isPosInt(id)) return false;
    const { rowCount } = await query('delete from public.products where outlet_id = $1 and id = $2', [outletId, Number(id)]);
    return rowCount > 0;
  }

  // ---------------- Antrean & Pesanan ----------------
  async peekNextQueueNumber(outletId) {
    const r = await one('select public.peek_next_queue_number($1) as q', [outletId]);
    return r?.q || 'A001';
  }

  /**
   * Sama seperti versi lama: mengembalikan { order, ticket }.
   * device = { deviceId, cashierName } dari token login.
   */
  async createOrder(outletId, device, {
    paymentMethod = 'cash', items = [], cashPaid = 0, customerName = 'Pelanggan', orderType = 'dine_in', tableNo = '',
    expectedTotal = null, clientOrderId = null,
  }) {
    // clientOrderId opsional (APK lama tidak mengirim); jika ada wajib UUID
    let clientId = null;
    if (clientOrderId !== null && clientOrderId !== undefined && clientOrderId !== '') {
      if (typeof clientOrderId !== 'string' || !UUID_RE.test(clientOrderId.trim())) {
        throw new HttpError(400, 'clientOrderId harus berformat UUID', 'INVALID_CLIENT_ORDER_ID');
      }
      clientId = clientOrderId.trim().toLowerCase();
    }
    // expectedTotal opsional (APK lama tidak mengirim); jika ada wajib bilangan bulat >= 0
    if (expectedTotal !== null && expectedTotal !== undefined
        && !(Number.isSafeInteger(expectedTotal) && expectedTotal >= 0)) {
      throw new HttpError(400, 'expectedTotal harus bilangan bulat >= 0', 'INVALID_INPUT');
    }
    const pay = ['cash', 'qris', 'card', 'transfer', 'ewallet'].includes(paymentMethod) ? paymentMethod : 'cash';
    const type = ['dine_in', 'take_away'].includes(orderType) ? orderType : 'dine_in';
    const token = randomBytes(24).toString('hex');

    const findExisting = async (db) => {
      const { rows: [row] } = await db.query(
        'select id from public.orders where outlet_id = $1 and client_order_id = $2', [outletId, clientId]);
      return row ? row.id : null;
    };

    let created = true;
    let orderId;
    try {
      orderId = await withTransaction(async (c) => {
      // 0. Kirim ulang pesanan yang sama -> kembalikan pesanan yang sudah ada (harga tidak dihitung ulang)
      if (clientId) {
        const existingId = await findExisting(c);
        if (existingId) { created = false; return existingId; }
      }

      // 1. Harga dihitung dari tabel products milik outlet ini (harga client diabaikan)
      const ids = [...new Set((items || []).map((it) => toProductId(it?.productId ?? it?.id)).filter(Boolean))];
      const productsById = new Map();
      if (ids.length) {
        const { rows } = await c.query(
          'select id, name, price, is_available, add_ons from public.products where outlet_id = $1 and id = any($2::int[])',
          [outletId, ids]);
        rows.forEach((r) => productsById.set(r.id, r));
      }
      const { lines: normalized, total } = priceOrderItems(items, productsById);

      // 2. Total di tablet beda dengan server (menu usang) -> tolak tanpa membuat order
      if (expectedTotal !== null && expectedTotal !== undefined && expectedTotal !== total) {
        const err = new HttpError(409, 'Harga menu berubah. Periksa ulang keranjang lalu konfirmasi lagi.', 'PRICE_CHANGED');
        err.extra = { serverTotal: total, expectedTotal };
        throw err;
      }

      const subtotal = total;
      const totalAmount = total;
      // 2b. Uang tunai cukup? (setelah cek harga, sebelum nomor antrean; kirim ulang tidak sampai ke sini)
      const { cashPaid: paid, cashChange } = resolveCashPayment(pay, cashPaid, totalAmount);
      const itemsSummary = normalized
        .map((it) => `${it.quantity}x ${it.name}${it.notes ? ` (${it.notes})` : ''}`)
        .join(', ') || 'Pesanan Reguler';

      // 3. Nomor antrean baru diambil setelah semua validasi lolos
      const { rows: [q] } = await c.query('select * from public.next_queue_number($1)', [outletId]);

      const { rows: [o] } = await c.query(
        `insert into public.orders
           (outlet_id, device_id, cashier_name, order_no, queue_number, token, status, order_type, table_no,
            customer_name, payment_method, subtotal, total_amount, cash_paid, cash_change, call_count,
            items_summary, business_date, client_order_id)
         values ($1,$2,$3,$4,$5,$6,'preparing',$7,$8,$9,$10,$11,$12,$13,$14,0,$15,$16,$17)
         returning id`,
        [outletId, device?.deviceId || null, str(device?.cashierName, 100) || 'Kasir', q.order_no, q.queue_number,
         token, type, str(tableNo, 20), str(customerName, 60) || 'Pelanggan', pay, subtotal, totalAmount, paid,
         cashChange, itemsSummary, q.business_date, clientId],
      );

      // Nama item = snapshot dari database; order_items.image_url tidak diisi lagi
      for (const it of normalized) {
        await c.query(
          `insert into public.order_items
             (order_id, outlet_id, product_id, item_name, product_name, unit_price, quantity, subtotal,
              notes, selected_add_ons, add_ons)
           values ($1,$2,$3,$4::text,$4::text,$5,$6,$7,$8,$9::jsonb,$9::jsonb)`,
          [o.id, outletId, it.productId, it.name,
           it.unitPrice, it.quantity, it.subtotal, it.notes, JSON.stringify(it.addOns)],
        );
      }
      return o.id;
      });
    } catch (err) {
      // Dua request bersamaan dengan clientOrderId sama: yang kalah kena unique violation.
      // Transaksinya sudah di-rollback (termasuk kenaikan nomor antrean) -> kembalikan pesanan pemenang.
      const isDuplicateClientId = clientId && err?.code === '23505'
        && (err.constraint === CLIENT_ORDER_IDX || String(err.message || '').includes(CLIENT_ORDER_IDX));
      if (!isDuplicateClientId) throw err;
      orderId = await findExisting({ query });
      if (!orderId) throw err;
      created = false;
    }

    const r = await one(`${ORDER_SELECT} where o.outlet_id = $1 and o.id = $2`, [outletId, orderId]);
    return { order: toOrder(r), ticket: toTicket(r), created };
  }

  /** Publik (halaman pelanggan): cari tiket berdasarkan token QR, lintas toko. */
  async getTicketByToken(token) {
    if (typeof token !== 'string' || !/^[0-9a-zA-Z_-]{8,128}$/.test(token)) return null;
    return toTicket(await one(`${ORDER_SELECT} where o.token = $1`, [token]));
  }

  async getTicketById(outletId, ticketId) {
    return toTicket(await one(`${ORDER_SELECT} where o.outlet_id = $1 and o.id::text = $2`, [outletId, String(ticketId)]));
  }

  async getActiveTickets(outletId) {
    const { rows } = await query(
      `${ORDER_SELECT} where o.outlet_id = $1 and o.status in ('preparing','ready') order by o.created_at desc`,
      [outletId]);
    return rows.map(toTicket);
  }

  async getAllTickets(outletId, limit = 30) {
    const { rows } = await query(
      `${ORDER_SELECT} where o.outlet_id = $1 order by o.created_at desc limit $2`,
      [outletId, Math.min(Math.max(toInt(limit, 30), 1), 200)]);
    return rows.map(toTicket);
  }

  // Panggil / panggil ulang / selesai hanya untuk order yang masih aktif (preparing/ready).
  // Cek status ada di WHERE yang sama dengan UPDATE, jadi aman jika 2 tablet menekan bersamaan.
  // Hasil: tiket (berhasil), null (tidak ditemukan → 404), atau HttpError 409 INVALID_STATUS.
  // extraParams (opsional) dipakai setSql sebagai $3, $4, ...
  async _updateTicket(outletId, ticketId, setSql, extraParams = []) {
    const r = await one(
      `update public.orders set ${setSql}
        where outlet_id = $1 and id::text = $2 and status in ('preparing','ready')
        returning id`,
      [outletId, String(ticketId), ...extraParams]);
    if (r) return this.getTicketById(outletId, r.id);

    const cur = await one(
      'select status, queue_number from public.orders where outlet_id = $1 and id::text = $2',
      [outletId, String(ticketId)]);
    if (!cur) return null;
    const err = new HttpError(409, invalidStatusMessage(cur.queue_number, cur.status), 'INVALID_STATUS');
    err.currentStatus = cur.status;
    throw err;
  }

  callTicket(outletId, ticketId) {
    return this._updateTicket(outletId, ticketId,
      `status = 'ready', call_count = call_count + 1, called_at = now()`);
  }

  recallTicket(outletId, ticketId) {
    return this._updateTicket(outletId, ticketId,
      `status = 'ready', call_count = call_count + 1, called_at = now()`);
  }

  completeTicket(outletId, ticketId) {
    return this._updateTicket(outletId, ticketId,
      `status = 'completed', completed_at = now()`);
  }

  // Batal order (perbaikan 9): hanya preparing/ready; device & nama kasir diambil dari sesi (req.auth)
  cancelTicket(outletId, ticketId, device, reason) {
    return this._updateTicket(outletId, ticketId,
      `status = 'cancelled', cancelled_at = now(), cancel_reason = $3,
       cancelled_by_device_id = $4, cancelled_by_name = $5`,
      [reason, device?.deviceId || null, str(device?.cashierName, 100) || 'Kasir']);
  }

  // ---------------- Riwayat & Laporan ----------------
  async getOrders(outletId, limit = 50, date = null) {
    const { rows } = await query(
      `${ORDER_SELECT} where o.outlet_id = $1 and ($3::date is null or o.business_date = $3::date)
        order by o.created_at desc limit $2`,
      [outletId, Math.min(Math.max(toInt(limit, 50), 1), 500), DATE_RE.test(date || '') ? date : null]);
    return rows.map(toOrder);
  }

  async getDailySummary(outletId, dateStr) {
    const r = await one(
      `select coalesce($2::date, ${WIB_TODAY})::text as date,
              coalesce(sum(total_amount) filter (where status <> 'cancelled'), 0)::bigint as total_revenue,
              count(*) filter (where status <> 'cancelled')::int as total_orders,
              coalesce(sum(total_amount) filter (where status <> 'cancelled' and payment_method = 'cash'), 0)::bigint as cash_revenue,
              coalesce(sum(total_amount) filter (where status <> 'cancelled' and payment_method = 'qris'), 0)::bigint as qris_revenue,
              count(*) filter (where status = 'cancelled')::int as cancelled_count,
              coalesce(sum(total_amount) filter (where status = 'cancelled'), 0)::bigint as cancelled_amount
         from public.orders
        where outlet_id = $1
          and business_date = coalesce($2::date, ${WIB_TODAY})`,
      [outletId, DATE_RE.test(dateStr || '') ? dateStr : null]);
    const totalRevenue = toInt(r.total_revenue);
    const totalOrders = r.total_orders;
    return {
      date: r.date,
      totalRevenue,
      totalOrders,
      averageOrderValue: totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0,
      cashRevenue: toInt(r.cash_revenue),
      qrisRevenue: toInt(r.qris_revenue),
      // tambahan (perbaikan 9): order batal per business_date order (tidak masuk omzet)
      cancelledCount: r.cancelled_count,
      cancelledAmount: toInt(r.cancelled_amount),
    };
  }

  // Penjualan per jam (WIB) untuk satu business_date; selalu 24 baris (0–23)
  async getHourlySales(outletId, dateStr) {
    const { rows } = await query(
      `select h::int as hour,
              coalesce(sum(o.total_amount), 0)::bigint as revenue,
              count(o.id)::int as orders
         from generate_series(0, 23) h
         left join public.orders o
           on o.outlet_id = $1 and o.status <> 'cancelled'
          and o.business_date = coalesce($2::date, ${WIB_TODAY})
          and extract(hour from o.created_at at time zone 'Asia/Jakarta')::int = h
        group by h
        order by h`,
      [outletId, DATE_RE.test(dateStr || '') ? dateStr : null]);
    return rows.map((r) => ({ hour: r.hour, revenue: toInt(r.revenue), orders: r.orders }));
  }

  async getRevenueTrends(outletId, days = 7) {
    const n = Math.min(Math.max(toInt(days, 7), 1), 366);
    const { rows } = await query(
      `select d::date::text as date,
              coalesce(sum(o.total_amount), 0)::bigint as revenue,
              count(o.id)::int as orders_count
         from generate_series(${WIB_TODAY} - ($2::int - 1), ${WIB_TODAY}, interval '1 day') d
         left join public.orders o
           on o.outlet_id = $1 and o.status <> 'cancelled' and o.business_date = d::date
        group by d
        order by d`,
      [outletId, n]);
    return rows.map((r) => ({ date: r.date, revenue: toInt(r.revenue), ordersCount: r.orders_count }));
  }

  async getTopProducts(outletId, limit = 5) {
    const { rows } = await query(
      `select coalesce(max(oi.product_id), 0) as product_id,
              oi.item_name as product_name,
              sum(oi.quantity)::bigint as total_quantity,
              coalesce(sum(oi.subtotal), 0)::bigint as total_revenue
         from public.order_items oi
         join public.orders o on o.id = oi.order_id
        where o.outlet_id = $1 and o.status <> 'cancelled'
        group by oi.item_name
        order by total_quantity desc
        limit $2`,
      [outletId, Math.min(Math.max(toInt(limit, 5), 1), 50)]);
    return rows.map((r) => ({
      productId: r.product_id,
      productName: r.product_name,
      totalQuantity: toInt(r.total_quantity),
      totalRevenue: toInt(r.total_revenue),
    }));
  }
}
