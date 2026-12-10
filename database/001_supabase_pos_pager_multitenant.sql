-- =====================================================================
--  POS & Pager Multi Device — Skema Supabase (schema public)
--  File    : database/001_supabase_pos_pager_multitenant.sql
--  Target  : Supabase PostgreSQL 15+ (diuji pada struktur live PG 17)
--
--  Dokumentasi + migrasi IDEMPOTEN yang sinkron dengan struktur Supabase
--  saat ini (9 tabel). Aman dijalankan berulang kali:
--  - CREATE TABLE IF NOT EXISTS (database baru dapat struktur lengkap).
--  - Tabel yang sudah ada hanya DITAMBAH kolom/indeks yang kurang.
--  - Tidak ada DROP TABLE / DROP COLUMN / ubah tipe kolom.
--  - Satu transaksi: bila gagal, tidak ada yang berubah.
--
--  PERBAIKAN yang dibawa file ini untuk database live:
--  (1) users: login Username ATAU Email -> username boleh NULL, unik
--      case-insensitive, CHECK minimal salah satu username/email terisi.
--  (2) DROP constraint orders_status_chk ('paid','void','refunded') yang
--      keliru: orders.status di skema ini = status tiket
--      ('preparing','ready','completed','cancelled'), sehingga constraint
--      itu memblokir setiap INSERT order baru.
--  (3) admin_register_outlet(p_outlet_name, p_username, p_email, p_password,
--      p_owner_name, p_address, p_phone, p_seed_categories) menggantikan
--      versi lama yang tidak mengisi outlet_code / username / name.
--
--  CATATAN DESAIN
--  - Tiket antrean disimpan di tabel ORDERS (kolom token, status,
--    call_count, called_at, completed_at) — dipakai backend & ticket.html.
--    Tabel TICKETS dipertahankan (sudah ada di Supabase) namun tidak dipakai
--    backend saat ini.
--  - Kolom outlets.name / phone / receipt_footer adalah duplikat opsional;
--    sumber data utama: outlet_name / phone_number / receipt_custom_text.
--  - RLS aktif tanpa policy -> anon/authenticated (PostgREST) tidak bisa
--    membaca apa pun; hanya backend Express (koneksi Postgres langsung).
-- =====================================================================

begin;

create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;   -- crypt()/gen_salt() untuk bcrypt

-- ---------------------------------------------------------------------
-- 0. Helper sementara (hilang otomatis setelah sesi)
-- ---------------------------------------------------------------------
create or replace function pg_temp.add_col(p_table text, p_col text, p_def text)
returns void language plpgsql as $$
begin
  execute format('alter table public.%I add column if not exists %I %s', p_table, p_col, p_def);
end $$;

create or replace function pg_temp.try_sql(p_label text, p_sql text)
returns void language plpgsql as $$
begin
  execute p_sql;
exception when others then
  raise notice '[DILEWATI] % -> %', p_label, sqlerrm;
end $$;

create or replace function pg_temp.add_constraint(p_table text, p_name text, p_def text)
returns void language plpgsql as $$
begin
  if exists (select 1 from pg_constraint
             where conname = p_name and conrelid = format('public.%I', p_table)::regclass) then
    return;
  end if;
  perform pg_temp.try_sql(format('constraint %s.%s', p_table, p_name),
    format('alter table public.%I add constraint %I %s', p_table, p_name, p_def));
end $$;

create or replace function public.tg_set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;


-- =====================================================================
-- 1. OUTLETS
-- =====================================================================
create table if not exists public.outlets (
  id                  uuid primary key default gen_random_uuid(),
  outlet_code         varchar not null unique,
  outlet_name         varchar not null default 'Kedai Kopi Aksiva',
  address             text    not null default '',
  phone_number        varchar not null default '',
  receipt_custom_text text    not null default '',
  is_active           boolean not null default true,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
select pg_temp.add_col('outlets', 'name',           'text');
select pg_temp.add_col('outlets', 'phone',          'text');
select pg_temp.add_col('outlets', 'receipt_footer', $$text default 'Terima kasih atas kunjungan Anda!'$$);
select pg_temp.add_col('outlets', 'logo_url',       'text');
select pg_temp.add_col('outlets', 'queue_prefix',   $$text not null default 'A'$$);
select pg_temp.add_col('outlets', 'timezone',       $$text not null default 'Asia/Jakarta'$$);
select pg_temp.add_constraint('outlets', 'outlets_queue_prefix_chk', $$check (queue_prefix ~ '^[A-Z]{1,3}$')$$);


-- =====================================================================
-- 2. USERS (1 user = 1 toko; login Username ATAU Email)
-- =====================================================================
create table if not exists public.users (
  id            uuid primary key default gen_random_uuid(),
  outlet_id     uuid not null references public.outlets(id) on delete cascade,
  name          varchar not null,
  username      varchar unique,
  password_hash varchar not null,          -- bcrypt ($2a$/$2b$) atau scrypt$<saltHex>$<hashHex>
  role          varchar not null default 'cashier',
  is_active     boolean not null default true,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
select pg_temp.add_col('users', 'email',         'text');
select pg_temp.add_col('users', 'full_name',     'text');
select pg_temp.add_col('users', 'last_login_at', 'timestamptz');
-- (1) username boleh kosong bila email diisi, minimal salah satu wajib.
select pg_temp.try_sql('DROP NOT NULL users.username', 'alter table public.users alter column username drop not null');
select pg_temp.add_constraint('users', 'users_username_or_email_chk',
  $$check (coalesce(nullif(btrim(username), ''), nullif(btrim(email), '')) is not null)$$);
select pg_temp.add_constraint('users', 'users_username_no_at_chk',
  $$check (username is null or position('@' in username) = 0)$$);
select pg_temp.add_constraint('users', 'users_role_chk',
  $$check (role in ('owner','admin','cashier','kitchen'))$$);
select pg_temp.try_sql('index users_username_lower_uidx',
  'create unique index if not exists users_username_lower_uidx on public.users (lower(username))');
select pg_temp.try_sql('index users_email_lower_uidx',
  'create unique index if not exists users_email_lower_uidx on public.users (lower(email))');
select pg_temp.try_sql('index users_one_per_outlet_uidx',
  'create unique index if not exists users_one_per_outlet_uidx on public.users (outlet_id)');
create index if not exists idx_users_outlet_id on public.users (outlet_id);


-- =====================================================================
-- 3. DEVICES (sesi login per perangkat — multi-device tanpa saling logout)
--    token mentah hanya di perangkat; DB menyimpan SHA-256 hex.
-- =====================================================================
create table if not exists public.devices (
  id           uuid primary key default gen_random_uuid(),
  outlet_id    uuid not null references public.outlets(id) on delete cascade,
  device_name  varchar not null,
  cashier_name varchar not null default 'Kasir',
  token_hash   varchar not null unique,
  is_active    boolean not null default true,
  last_seen_at timestamptz not null default now(),
  created_at   timestamptz not null default now()
);
select pg_temp.add_col('devices', 'valid_date',  'date');
select pg_temp.add_col('devices', 'expires_at',  'timestamptz');
select pg_temp.add_col('devices', 'user_id',     'uuid references public.users(id) on delete set null');
select pg_temp.add_col('devices', 'device_uid',  'text');
select pg_temp.add_col('devices', 'platform',    'text');
select pg_temp.add_col('devices', 'app_version', 'text');
select pg_temp.add_col('devices', 'revoked_at',  'timestamptz');
create index if not exists idx_devices_outlet_id on public.devices (outlet_id);
create index if not exists devices_outlet_active_idx on public.devices (outlet_id) where revoked_at is null;
select pg_temp.try_sql('index devices_outlet_device_uid_uidx',
  'create unique index if not exists devices_outlet_device_uid_uidx on public.devices (outlet_id, device_uid) where device_uid is not null');


-- =====================================================================
-- 4. CATEGORIES
-- =====================================================================
create table if not exists public.categories (
  id         serial primary key,
  outlet_id  uuid not null references public.outlets(id) on delete cascade,
  name       varchar not null,
  emoji      varchar not null default '',
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (outlet_id, name)
);
create index if not exists idx_categories_outlet_sort on public.categories (outlet_id, sort_order);
select pg_temp.try_sql('index categories_outlet_id_id_uidx',
  'create unique index if not exists categories_outlet_id_id_uidx on public.categories (outlet_id, id)');


-- =====================================================================
-- 5. PRODUCTS
-- =====================================================================
create table if not exists public.products (
  id           serial primary key,
  outlet_id    uuid not null references public.outlets(id) on delete cascade,
  category_id  integer references public.categories(id) on delete set null,
  name         varchar not null,
  price        integer not null check (price >= 0),
  is_available boolean not null default true,
  emoji        varchar not null default '',
  image_url    text,
  add_ons      jsonb not null default '[]'::jsonb,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
select pg_temp.add_col('products', 'sort_order', 'integer not null default 0');
create index if not exists idx_products_outlet_cat on public.products (outlet_id, category_id);
select pg_temp.try_sql('index products_outlet_id_id_uidx',
  'create unique index if not exists products_outlet_id_id_uidx on public.products (outlet_id, id)');
-- Kategori wajib milik toko yang sama (PG15+: SET NULL hanya category_id).
select pg_temp.add_constraint('products', 'products_outlet_category_fkey',
  'foreign key (outlet_id, category_id) references public.categories (outlet_id, id) on delete set null (category_id)');


-- =====================================================================
-- 6. DAILY_COUNTERS (counter antrean per toko per tanggal WIB)
-- =====================================================================
create table if not exists public.daily_counters (
  outlet_id     uuid not null references public.outlets(id) on delete cascade,
  business_date date not null,
  prefix        varchar not null default 'A',
  last_sequence integer not null default 0,
  updated_at    timestamptz not null default now(),
  primary key (outlet_id, business_date)
);


-- =====================================================================
-- 7. ORDERS (transaksi + tiket antrean pelanggan)
-- =====================================================================
create table if not exists public.orders (
  id             uuid primary key default gen_random_uuid(),
  outlet_id      uuid not null references public.outlets(id) on delete cascade,
  device_id      uuid references public.devices(id) on delete set null,
  cashier_name   varchar not null default 'Kasir',
  order_no       varchar not null,
  queue_number   varchar not null,
  token          varchar not null unique,               -- token publik URL QR (/t/:token)
  status         varchar not null default 'preparing',  -- status tiket
  order_type     varchar not null default 'dine_in',
  table_no       varchar not null default '',
  customer_name  varchar not null default 'Pelanggan',
  payment_method varchar not null default 'cash',
  subtotal       integer not null default 0,
  total_amount   integer not null default 0,
  cash_paid      integer not null default 0,
  call_count     integer not null default 0,
  items_summary  text not null default '',
  created_at     timestamptz not null default now(),
  called_at      timestamptz,
  completed_at   timestamptz,
  updated_at     timestamptz not null default now(),
  unique (outlet_id, order_no)
);
select pg_temp.add_col('orders', 'business_date', $$date not null default ((now() at time zone 'Asia/Jakarta')::date)$$);
select pg_temp.add_col('orders', 'discount',      'integer not null default 0');
select pg_temp.add_col('orders', 'tax',           'integer not null default 0');
select pg_temp.add_col('orders', 'cash_change',   'integer not null default 0');
-- (2) Hapus constraint keliru yang memblokir INSERT order baru.
alter table public.orders drop constraint if exists orders_status_chk;
select pg_temp.add_constraint('orders', 'orders_status_check',
  $$check (status in ('preparing','ready','completed','cancelled'))$$);
select pg_temp.add_constraint('orders', 'orders_order_type_check',
  $$check (order_type in ('dine_in','take_away'))$$);
select pg_temp.add_constraint('orders', 'orders_payment_method_chk',
  $$check (payment_method in ('cash','qris','card','transfer','ewallet'))$$);
create index if not exists idx_orders_outlet_created on public.orders (outlet_id, created_at desc);
create index if not exists idx_orders_outlet_status_created on public.orders (outlet_id, status, created_at desc);
create index if not exists orders_outlet_business_date_idx on public.orders (outlet_id, business_date);
select pg_temp.try_sql('index orders_outlet_id_id_uidx',
  'create unique index if not exists orders_outlet_id_id_uidx on public.orders (outlet_id, id)');


-- =====================================================================
-- 8. ORDER_ITEMS
-- =====================================================================
create table if not exists public.order_items (
  id               serial primary key,
  order_id         uuid not null references public.orders(id) on delete cascade,
  product_id       integer references public.products(id) on delete set null,
  item_name        varchar not null,
  image_url        text,
  unit_price       integer not null check (unit_price >= 0),
  quantity         integer not null check (quantity > 0),
  subtotal         integer not null check (subtotal >= 0),
  notes            text not null default '',
  selected_add_ons jsonb not null default '[]'::jsonb
);
select pg_temp.add_col('order_items', 'outlet_id',    'uuid');
select pg_temp.add_col('order_items', 'product_name', 'text');
select pg_temp.add_col('order_items', 'add_ons',      $$jsonb not null default '[]'::jsonb$$);
select pg_temp.add_col('order_items', 'created_at',   'timestamptz not null default now()');
create index if not exists idx_order_items_order_id on public.order_items (order_id);
create index if not exists idx_order_items_product_id on public.order_items (product_id);
select pg_temp.add_constraint('order_items', 'order_items_outlet_order_fkey',
  'foreign key (outlet_id, order_id) references public.orders (outlet_id, id) on delete cascade');


-- =====================================================================
-- 9. TICKETS (cadangan; backend saat ini memakai kolom tiket di ORDERS)
-- =====================================================================
create table if not exists public.tickets (
  id            uuid primary key default gen_random_uuid(),
  outlet_id     uuid not null,
  order_id      uuid not null,
  business_date date not null default ((now() at time zone 'Asia/Jakarta')::date),
  queue_number  text not null,
  token         text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  status        text not null default 'preparing'
                check (status in ('preparing','ready','completed','cancelled')),
  call_count    integer not null default 0,
  customer_name text,
  order_type    text,
  table_no      text,
  items_summary text,
  called_at     timestamptz,
  completed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  foreign key (outlet_id, order_id) references public.orders (outlet_id, id) on delete cascade
);
create unique index if not exists tickets_token_uidx on public.tickets (token);
create unique index if not exists tickets_order_uidx on public.tickets (order_id);


-- =====================================================================
-- 10. Trigger updated_at
-- =====================================================================
do $$
declare t text;
begin
  foreach t in array array['outlets','users','categories','products','orders','tickets'] loop
    execute format(
      'create or replace trigger %I before update on public.%I for each row execute function public.tg_set_updated_at()',
      'trg_' || t || '_updated_at', t);
  end loop;
end $$;


-- =====================================================================
-- 11. ANTREAN HARIAN (reset otomatis 00:00 WIB, atomik multi-device)
-- =====================================================================
create or replace function public.format_queue_number(p_prefix text, p_seq integer)
returns text language sql immutable as $$
  select coalesce(nullif(p_prefix, ''), 'A')
         || case when p_seq < 1000 then lpad(p_seq::text, 3, '0') else p_seq::text end
$$;

create or replace function public.next_queue_number(p_outlet_id uuid)
returns table (queue_number text, order_no text, business_date date, sequence_no integer)
language plpgsql
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_date   date := (now() at time zone 'Asia/Jakarta')::date;
  v_prefix text;
  v_seq    integer;
begin
  if p_outlet_id is null then
    raise exception 'outlet_id wajib diisi' using errcode = '22004';
  end if;

  select coalesce(nullif(o.queue_prefix, ''), 'A')
    into v_prefix
    from public.outlets o
   where o.id = p_outlet_id;
  if not found then
    raise exception 'Outlet % tidak ditemukan', p_outlet_id using errcode = 'P0002';
  end if;

  insert into public.daily_counters as dc (outlet_id, business_date, prefix, last_sequence, updated_at)
  values (p_outlet_id, v_date, v_prefix, 1, now())
  on conflict (outlet_id, business_date)
  do update set last_sequence = dc.last_sequence + 1,
                updated_at    = now()
  returning dc.last_sequence, dc.prefix into v_seq, v_prefix;

  queue_number  := public.format_queue_number(v_prefix, v_seq);
  order_no      := 'TRX-' || to_char(v_date, 'YYYYMMDD') || '-'
                   || case when v_seq < 10000 then lpad(v_seq::text, 4, '0') else v_seq::text end;
  business_date := v_date;
  sequence_no   := v_seq;
  return next;
end
$$;

create or replace function public.peek_next_queue_number(p_outlet_id uuid)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select public.format_queue_number(
           coalesce(dc.prefix, nullif(o.queue_prefix, ''), 'A'),
           coalesce(dc.last_sequence, 0) + 1)
    from public.outlets o
    left join public.daily_counters dc
      on dc.outlet_id = o.id
     and dc.business_date = (now() at time zone 'Asia/Jakarta')::date
   where o.id = p_outlet_id
$$;


-- =====================================================================
-- 12. ADMIN: daftar toko + akun owner sekaligus (atomik)
-- =====================================================================
drop function if exists public.admin_register_outlet(text, text, text, text, text, text, boolean);
drop function if exists public.admin_register_outlet(text, text, text, text, text, text, text, boolean);

create function public.admin_register_outlet(
  p_outlet_name     text,
  p_username        text,
  p_email           text,
  p_password        text,
  p_owner_name      text    default null,
  p_address         text    default null,
  p_phone           text    default null,
  p_seed_categories boolean default true
)
returns jsonb
language plpgsql
set search_path = public, extensions, pg_temp
as $$
declare
  v_username text := lower(nullif(btrim(p_username), ''));
  v_email    text := lower(nullif(btrim(p_email), ''));
  v_name     text := btrim(coalesce(p_outlet_name, ''));
  v_code     text;
  v_outlet   public.outlets%rowtype;
  v_user     public.users%rowtype;
begin
  if v_name = '' then
    raise exception 'Nama toko wajib diisi';
  end if;
  if v_username is null and v_email is null then
    raise exception 'Username atau email wajib diisi (minimal salah satu)';
  end if;
  if v_username is not null and v_username !~ '^[a-z0-9._-]{3,32}$' then
    raise exception 'Username hanya huruf/angka/titik/garis bawah/strip, 3-32 karakter: %', p_username;
  end if;
  if v_email is not null and v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'Format email tidak valid: %', p_email;
  end if;
  if length(coalesce(p_password, '')) < 8 then
    raise exception 'Password minimal 8 karakter';
  end if;
  if v_username is not null and exists (
       select 1 from public.users u where lower(u.username) = v_username or lower(u.email) = v_username) then
    raise exception 'Username % sudah terdaftar', v_username using errcode = '23505';
  end if;
  if v_email is not null and exists (
       select 1 from public.users u where lower(u.email) = v_email or lower(u.username) = v_email) then
    raise exception 'Email % sudah terdaftar', v_email using errcode = '23505';
  end if;

  -- outlet_code unik, mis. KEDAI-KOPI-AKSIVA-3F9A
  loop
    v_code := upper(left(trim(both '-' from regexp_replace(v_name, '[^A-Za-z0-9]+', '-', 'g')), 20))
              || '-' || upper(substr(md5(random()::text), 1, 4));
    exit when not exists (select 1 from public.outlets where outlet_code = v_code);
  end loop;

  insert into public.outlets (outlet_code, outlet_name, name, address, phone_number, phone)
  values (v_code, v_name, v_name, coalesce(p_address, ''), coalesce(p_phone, ''), p_phone)
  returning * into v_outlet;

  insert into public.users (outlet_id, name, full_name, username, email, password_hash, role)
  values (v_outlet.id,
          coalesce(nullif(btrim(p_owner_name), ''), v_name),
          nullif(btrim(p_owner_name), ''),
          v_username, v_email,
          crypt(p_password, gen_salt('bf', 10)),
          'owner')
  returning * into v_user;

  if p_seed_categories then
    insert into public.categories (outlet_id, name, emoji, sort_order) values
      (v_outlet.id, 'Kopi',     '☕', 1),
      (v_outlet.id, 'Non-Kopi', '🍵', 2),
      (v_outlet.id, 'Makanan',  '🥪', 3),
      (v_outlet.id, 'Camilan',  '🍟', 4);
  end if;

  return jsonb_build_object(
    'outlet_id',   v_outlet.id,
    'outlet_code', v_outlet.outlet_code,
    'outlet_name', v_outlet.outlet_name,
    'user_id',     v_user.id,
    'username',    v_user.username,
    'email',       v_user.email
  );
end
$$;


-- =====================================================================
-- 13. KEAMANAN: RLS aktif, fungsi tidak bisa dipanggil via PostgREST
-- =====================================================================
do $$
declare
  t text;
  r text;
  f regprocedure;
begin
  foreach t in array array['outlets','users','devices','categories','products',
                           'daily_counters','orders','order_items','tickets'] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;

  for f in
    select p.oid::regprocedure from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('next_queue_number','peek_next_queue_number','admin_register_outlet',
                        'format_queue_number','tg_set_updated_at')
  loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon','authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
end $$;

commit;

-- =====================================================================
-- CONTOH (jalankan terpisah):
--   select public.admin_register_outlet('Kedai Uji', 'kedaiuji', 'owner@kedaiuji.id', 'Rahasia123');
--   select public.admin_register_outlet('Kedai Email', null, 'owner@email.id', 'Rahasia123');
--   -- Logout paksa semua perangkat satu toko:
--   update public.devices set revoked_at = now(), is_active = false
--    where outlet_id = '<uuid>' and revoked_at is null;
-- =====================================================================
