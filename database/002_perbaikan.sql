-- =====================================================================
--  POS & Pager Multi Device — Migrasi 002 (branch perbaikan-1-7)
--  File    : database/002_perbaikan.sql
--  Syarat  : 001_supabase_pos_pager_multitenant.sql sudah dijalankan.
--
--  IDEMPOTEN & hanya MENAMBAH (aman dijalankan berulang kali, satu transaksi):
--  (1) orders.client_order_id (uuid, boleh NULL): id pesanan buatan tablet
--      agar "Kirim ulang" setelah timeout tidak membuat pesanan dobel.
--  (2) Indeks unik (outlet_id, client_order_id) untuk baris yang terisi.
--
--  Sengaja TIDAK dilakukan: drop kolom order_items.image_url (menunggu
--  keputusan penyimpanan foto / perbaikan 3).
--
--  Urutan rilis: jalankan file ini SEBELUM men-deploy backend baru.
-- =====================================================================
begin;

alter table public.orders add column if not exists client_order_id uuid;

create unique index if not exists orders_outlet_client_order_uidx
  on public.orders (outlet_id, client_order_id)
  where client_order_id is not null;

commit;
