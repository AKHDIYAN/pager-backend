import 'dotenv/config';
import express from 'express';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { OrderStore, parseCancelReason } from './lib/store.mjs';
import { initDb } from './lib/db.mjs';
import { HttpError, login, logout, requireAuth } from './lib/auth.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PORT = process.env.PORT || 3100;
const app = express();
// Data disimpan di PostgreSQL Supabase (DATABASE_URL di .env), menggantikan data/db.json
initDb();
const store = new OrderStore();

// CORS middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

app.use(express.json({ limit: '8mb' })); // foto menu dikirim sebagai base64
app.use(express.static(join(__dirname, 'public')));

// In-memory SSE connections
// ticketToken -> Set of response objects
const ticketSubscribers = new Map();
// outletId -> Set of staff response objects (realtime hanya ke perangkat toko yang sama)
const staffSubscribers = new Map();

function broadcastToTicket(token, eventName, data) {
  const subscribers = ticketSubscribers.get(token);
  if (!subscribers || subscribers.size === 0) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) {
    try {
      res.write(payload);
    } catch (err) {
      // client disconnected
    }
  }
}

function broadcastToStaff(outletId, eventName, data) {
  const subscribers = staffSubscribers.get(String(outletId));
  if (!subscribers || subscribers.size === 0) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of subscribers) {
    try {
      res.write(payload);
    } catch (err) {
      // client disconnected
    }
  }
}

// Global SSE heartbeat every 10 seconds
setInterval(() => {
  const ping = ':ping\n\n';
  for (const set of ticketSubscribers.values()) {
    for (const res of set) {
      try { res.write(ping); } catch (e) {}
    }
  }
  for (const set of staffSubscribers.values()) {
    for (const res of set) {
      try { res.write(ping); } catch (e) {}
    }
  }
}, 10000);

// --- API ROUTES ---

// Express 4 tidak menangkap error async -> teruskan ke error handler JSON
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
// Wajib login (Authorization: Bearer <token>); semua data diambil per outlet_id device
const auth = requireAuth();

function baseUrlOf(req) {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const host = req.get('host');
  return `${protocol}://${host}`;
}

// 0. Auth (Multi-Device)
app.post('/api/v1/auth/login', wrap(async (req, res) => {
  res.json(await login(req.body, req.ip));
}));

app.post('/api/v1/auth/logout', auth, wrap(async (req, res) => {
  await logout(req.auth.deviceId);
  res.json({ success: true });
}));

// 1. Config
app.get('/api/v1/config', auth, wrap(async (req, res) => {
  const cfg = await store.getConfig(req.auth.outletId);
  res.json({
    ...cfg,
    baseUrl: baseUrlOf(req)
  });
}));

const handleUpdateConfig = wrap(async (req, res) => {
  const updated = await store.updateConfig(req.auth.outletId, req.body);
  res.json({
    ...updated,
    baseUrl: baseUrlOf(req)
  });
});
app.put('/api/v1/config', auth, handleUpdateConfig);
app.post('/api/v1/config', auth, handleUpdateConfig);

// Categories & Products
app.get('/api/v1/categories', auth, wrap(async (req, res) => {
  res.json(await store.getCategories(req.auth.outletId));
}));

// Setelah katalog berubah, tablet lain di outlet yang sama memuat ulang menu (event SSE catalog_updated)
const catalogUpdated = (req, entity, action, id) =>
  broadcastToStaff(req.auth.outletId, 'catalog_updated', { entity, action, id });

app.post('/api/v1/categories', auth, wrap(async (req, res) => {
  const c = await store.addCategory(req.auth.outletId, req.body);
  catalogUpdated(req, 'category', 'create', c.id);
  res.status(201).json(c);
}));

app.put('/api/v1/categories/:id', auth, wrap(async (req, res) => {
  const c = await store.updateCategory(req.auth.outletId, req.params.id, req.body);
  if (!c) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
  catalogUpdated(req, 'category', 'update', c.id);
  res.json(c);
}));

app.delete('/api/v1/categories/:id', auth, wrap(async (req, res) => {
  const ok = await store.deleteCategory(req.auth.outletId, req.params.id);
  if (!ok) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
  catalogUpdated(req, 'category', 'delete', Number(req.params.id));
  res.json({ success: true });
}));

app.get('/api/v1/products', auth, wrap(async (req, res) => {
  res.json(await store.getProducts(req.auth.outletId));
}));

app.post('/api/v1/products', auth, wrap(async (req, res) => {
  const p = await store.addProduct(req.auth.outletId, req.body);
  catalogUpdated(req, 'product', 'create', p.id);
  res.status(201).json(p);
}));

app.put('/api/v1/products/:id', auth, wrap(async (req, res) => {
  const p = await store.updateProduct(req.auth.outletId, req.params.id, req.body);
  if (!p) return res.status(404).json({ error: 'Product not found' });
  catalogUpdated(req, 'product', 'update', p.id);
  res.json(p);
}));

app.delete('/api/v1/products/:id', auth, wrap(async (req, res) => {
  const ok = await store.deleteProduct(req.auth.outletId, req.params.id);
  if (!ok) return res.status(404).json({ error: 'Product not found' });
  catalogUpdated(req, 'product', 'delete', Number(req.params.id));
  res.json({ success: true });
}));

// 1b. Next Queue Number (peek without creating)
app.get('/api/v1/queue/next', auth, wrap(async (req, res) => {
  res.json({
    nextQueue: await store.peekNextQueueNumber(req.auth.outletId)
  });
}));

// 1c. Orders History & Reports
app.get('/api/v1/orders', auth, wrap(async (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 50;
  res.json(await store.getOrders(req.auth.outletId, limit, req.query.date));
}));

app.get('/api/v1/reports/summary', auth, wrap(async (req, res) => {
  res.json(await store.getDailySummary(req.auth.outletId, req.query.date));
}));

app.get('/api/v1/reports/trends', auth, wrap(async (req, res) => {
  const days = parseInt(req.query.days, 10) || 7;
  res.json(await store.getRevenueTrends(req.auth.outletId, days));
}));

app.get('/api/v1/reports/hourly', auth, wrap(async (req, res) => {
  res.json(await store.getHourlySales(req.auth.outletId, req.query.date));
}));

app.get('/api/v1/reports/top-products', auth, wrap(async (req, res) => {
  const limit = parseInt(req.query.limit, 10) || 5;
  res.json(await store.getTopProducts(req.auth.outletId, limit));
}));

// 2. Create POS Order
app.post('/api/v1/pos/orders', auth, wrap(async (req, res) => {
  const { paymentMethod = 'cash', items = [], cashPaid = 0, customerName = 'Pelanggan', orderType = 'dine_in', tableNo = '', expectedTotal = null, clientOrderId = null } = req.body;
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Item pesanan tidak boleh kosong' });
  }

  // created=false: clientOrderId sudah pernah dipakai -> pesanan lama dikembalikan (200), tanpa broadcast ulang
  const { order, ticket, created } = await store.createOrder(req.auth.outletId, req.auth, { paymentMethod, items, cashPaid, customerName, orderType, tableNo, expectedTotal, clientOrderId });

  const ticketUrl = `${baseUrlOf(req)}/t/${ticket.token}`;
  ticket.ticketUrl = ticketUrl;

  // Generate QR Code SVG
  const qrSvg = await QRCode.toString(ticketUrl, {
    type: 'svg',
    margin: 1,
    width: 220,
    color: { dark: '#000000', light: '#ffffff' }
  });

  // Notify staff stream (hanya perangkat di toko yang sama)
  if (created) broadcastToStaff(req.auth.outletId, 'order_created', { ticket, order });

  res.status(created ? 201 : 200).json({
    orderId: ticket.ticketId,
    orderNo: ticket.orderNo,
    queueNumber: ticket.queueNumber,
    ticketToken: ticket.token,
    ticketUrl,
    qrSvg,
    ticket,
    createdAt: ticket.createdAt
  });
}));

// 3. Active Tickets for Staff
app.get('/api/v1/queue/active', auth, wrap(async (req, res) => {
  res.json({
    activeTickets: await store.getActiveTickets(req.auth.outletId),
    allTickets: await store.getAllTickets(req.auth.outletId, 20)
  });
}));

// Order yang sudah selesai/dibatalkan tidak boleh dipanggil/diselesaikan lagi → 409.
// Error lain diteruskan ke error handler /api seperti biasa.
async function runQueueAction(res, action) {
  try {
    return await action();
  } catch (err) {
    if (err instanceof HttpError && err.code === 'INVALID_STATUS') {
      res.status(409).json({ error: err.message, code: err.code, status: err.currentStatus });
      return undefined;
    }
    throw err;
  }
}

// 4. Call Ticket
app.post('/api/v1/queue/:ticketId/call', auth, wrap(async (req, res) => {
  const { ticketId } = req.params;
  const ticket = await runQueueAction(res, () => store.callTicket(req.auth.outletId, ticketId));
  if (ticket === undefined) return; // sudah dibalas 409
  if (!ticket) {
    return res.status(404).json({ error: 'Tiket antrean tidak ditemukan' });
  }

  // Broadcast to customer ticket (support both ticket_update and ticket:update)
  broadcastToTicket(ticket.token, 'ticket_update', ticket);
  broadcastToTicket(ticket.token, 'ticket:update', ticket);
  // Broadcast to staff
  broadcastToStaff(req.auth.outletId, 'ticket_updated', { ticket, action: 'call' });

  res.json({ success: true, ticket });
}));

// 5. Recall Ticket
app.post('/api/v1/queue/:ticketId/recall', auth, wrap(async (req, res) => {
  const { ticketId } = req.params;
  const ticket = await runQueueAction(res, () => store.recallTicket(req.auth.outletId, ticketId));
  if (ticket === undefined) return; // sudah dibalas 409
  if (!ticket) {
    return res.status(404).json({ error: 'Tiket antrean tidak ditemukan' });
  }

  broadcastToTicket(ticket.token, 'ticket_update', ticket);
  broadcastToTicket(ticket.token, 'ticket:update', ticket);
  broadcastToStaff(req.auth.outletId, 'ticket_updated', { ticket, action: 'recall' });

  res.json({ success: true, ticket });
}));

// 7. Complete Ticket
app.post('/api/v1/queue/:ticketId/complete', auth, wrap(async (req, res) => {
  const { ticketId } = req.params;
  const ticket = await runQueueAction(res, () => store.completeTicket(req.auth.outletId, ticketId));
  if (ticket === undefined) return; // sudah dibalas 409
  if (!ticket) {
    return res.status(404).json({ error: 'Tiket antrean tidak ditemukan' });
  }

  broadcastToTicket(ticket.token, 'ticket_update', ticket);
  broadcastToTicket(ticket.token, 'ticket:update', ticket);
  broadcastToStaff(req.auth.outletId, 'ticket_updated', { ticket, action: 'complete' });

  res.json({ success: true, ticket });
}));

// 6b. Cancel Ticket (perbaikan 9): hanya order preparing/ready; alasan wajib
app.post('/api/v1/queue/:ticketId/cancel', auth, wrap(async (req, res) => {
  const { ticketId } = req.params;
  const reason = parseCancelReason(req.body); // 400 bila kosong / > 200 karakter
  const ticket = await runQueueAction(res, () => store.cancelTicket(req.auth.outletId, ticketId, req.auth, reason));
  if (ticket === undefined) return; // sudah dibalas 409
  if (!ticket) {
    return res.status(404).json({ error: 'Tiket antrean tidak ditemukan' });
  }

  broadcastToTicket(ticket.token, 'ticket_update', ticket);
  broadcastToTicket(ticket.token, 'ticket:update', ticket);
  broadcastToStaff(req.auth.outletId, 'ticket_updated', { ticket, action: 'cancelled' });

  res.json({ success: true, ticket });
}));

// 7. Get Customer Ticket by Token (PUBLIK, tanpa token kasir)
app.get('/api/v1/tickets/:token', wrap(async (req, res) => {
  const { token } = req.params;
  const ticket = await store.getTicketByToken(token);
  if (!ticket) {
    return res.status(404).json({ error: 'Tiket antrean tidak ditemukan atau sudah kedaluwarsa' });
  }
  res.json({ ticket });
}));

// 8. Customer Realtime SSE Stream (PUBLIK)
app.get('/api/v1/tickets/:token/stream', wrap(async (req, res) => {
  const { token } = req.params;
  const ticket = await store.getTicketByToken(token);
  if (!ticket) {
    return res.status(404).send('Tiket tidak ditemukan');
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  if (!ticketSubscribers.has(token)) {
    ticketSubscribers.set(token, new Set());
  }
  ticketSubscribers.get(token).add(res);

  // Send initial snapshot
  res.write(`event: ticket_sync\ndata: ${JSON.stringify(ticket)}\n\n`);

  req.on('close', () => {
    const subs = ticketSubscribers.get(token);
    if (subs) {
      subs.delete(res);
      if (subs.size === 0) {
        ticketSubscribers.delete(token);
      }
    }
  });
}));

// 9. Staff Realtime SSE Stream (EventSource tidak bisa kirim header -> token boleh via ?token=)
app.get('/api/v1/staff/stream', requireAuth({ allowQueryToken: true }), wrap(async (req, res) => {
  const outletKey = String(req.auth.outletId);
  const activeTickets = await store.getActiveTickets(req.auth.outletId);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });

  if (!staffSubscribers.has(outletKey)) {
    staffSubscribers.set(outletKey, new Set());
  }
  staffSubscribers.get(outletKey).add(res);

  // Send initial snapshot
  res.write(`event: staff_sync\ndata: ${JSON.stringify({ activeTickets })}\n\n`);

  req.on('close', () => {
    const subs = staffSubscribers.get(outletKey);
    if (subs) {
      subs.delete(res);
      if (subs.size === 0) {
        staffSubscribers.delete(outletKey);
      }
    }
  });
}));

// Error handler JSON untuk seluruh /api
// eslint-disable-next-line no-unused-vars
app.use('/api', (err, req, res, next) => {
  // err.extra: field tambahan opsional (mis. productName, serverTotal); error & code tetap ada
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra || {}) });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Ukuran data terlalu besar.' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Body JSON tidak valid.' });
  if (err?.code === '22P02') return res.status(404).json({ error: 'Data tidak ditemukan (ID tidak valid).' });
  console.error('[api error]', req.method, req.originalUrl, err);
  res.status(500).json({ error: 'Terjadi kesalahan pada server.' });
});

// --- PAGE ROUTING ---

// POS Page
app.get('/pos', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'pos.html'));
});

app.get('/', (req, res) => {
  res.redirect('/pos');
});

// Queue Board Page
app.get('/queue', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'queue.html'));
});

// Customer ticket page (/t/:token, /pelanggan, /ticket, /customer)
app.get(['/t/:token', '/pelanggan', '/ticket', '/customer', '/t'], (req, res) => {
  res.sendFile(join(__dirname, 'public', 'ticket.html'));
});

// Cashier / Staff Simulator (legacy)
app.get('/sim', (req, res) => {
  res.sendFile(join(__dirname, 'public', 'sim.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Pager server running at http://localhost:${PORT}`);
  console.log(`Staff POS Simulator: http://localhost:${PORT}/sim`);
});
