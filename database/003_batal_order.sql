-- =====================================================================
--  POS & Pager Multi Device — Migrasi 003 (branch tahap-2, perbaikan 9)
--  File    : database/003_batal_order.sql
--  Syarat  : 001 dan 002 sudah dijalankan.
--
--  IDEMPOTEN & hanya MENAMBAH (aman dijalankan berulang kali, satu transaksi):
--  Kolom catatan pembatalan order (status 'cancelled' sudah ada di constraint):
--  - cancelled_at            : waktu pembatalan
--  - cancel_reason           : alasan dari kasir (1-200 karakter, divalidasi backend)
--  - cancelled_by_device_id  : device yang membatalkan (FK devices, boleh NULL)
--  - cancelled_by_name       : salinan nama kasir saat pembatalan (pola orders.cashier_name),
--                              agar catatan tidak berubah bila device login ulang.
--
--  Urutan rilis: jalankan file ini SEBELUM men-deploy backend tahap-2.
-- =====================================================================
begin;

alter table public.orders add column if not exists cancelled_at timestamptz;
alter table public.orders add column if not exists cancel_reason text;
alter table public.orders add column if not exists cancelled_by_device_id uuid
  references public.devices(id) on delete set null;
alter table public.orders add column if not exists cancelled_by_name text;

commit;
