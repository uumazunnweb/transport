-- UMAZUN STATE TRANSPORT SERVICES — database tables (safe to run again and again)
CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value BIGINT NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS roles (
  id SERIAL PRIMARY KEY, role_key VARCHAR(30) UNIQUE NOT NULL, name VARCHAR(80) NOT NULL,
  prefix VARCHAR(5) NOT NULL, permissions TEXT[] NOT NULL DEFAULT '{}');

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), staff_no VARCHAR(40) UNIQUE,
  display_name VARCHAR(120) NOT NULL, email VARCHAR(160) UNIQUE NOT NULL, username VARCHAR(120), phone VARCHAR(30),
  password_hash TEXT NOT NULL, role_id INT NOT NULL REFERENCES roles(id), active BOOLEAN NOT NULL DEFAULT true,
  must_change_password BOOLEAN NOT NULL DEFAULT false, last_login TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users(lower(username)) WHERE username IS NOT NULL;

CREATE TABLE IF NOT EXISTS unions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), union_no TEXT UNIQUE, name TEXT NOT NULL, leader TEXT, phone TEXT, notes TEXT,
  created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS parks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), park_no TEXT UNIQUE, name TEXT NOT NULL, zone TEXT, lga TEXT,
  capacity_kkn INT, capacity_txi INT, capacity_okd INT, notes TEXT,
  created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS routes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), route_no TEXT UNIQUE, name TEXT NOT NULL, start_point TEXT, end_point TEXT,
  categories TEXT, notes TEXT, created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS operators (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), operator_no TEXT UNIQUE NOT NULL, full_name TEXT NOT NULL,
  gender TEXT CHECK (gender IN ('Male','Female')), dob DATE, phone TEXT, nin TEXT, address TEXT, lga TEXT, state_of_origin TEXT,
  licence_no TEXT, guarantor_name TEXT, guarantor_phone TEXT, guarantor_address TEXT,
  union_id UUID REFERENCES unions(id) ON DELETE SET NULL, park_id UUID REFERENCES parks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Suspended')), notes TEXT, photo TEXT,
  created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS operators_nin_key ON operators(nin) WHERE nin IS NOT NULL;
CREATE INDEX IF NOT EXISTS operators_name_idx ON operators(lower(full_name));

CREATE TABLE IF NOT EXISTS vehicles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), vehicle_no TEXT UNIQUE NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('KKN','TXI','OKD')), plate_no TEXT, chassis_no TEXT NOT NULL, engine_no TEXT,
  make TEXT, model TEXT, colour TEXT, year INT, owner_name TEXT,
  operator_id UUID NOT NULL REFERENCES operators(id), park_id UUID REFERENCES parks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Suspended','Retired')), notes TEXT,
  created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS vehicles_chassis_key ON vehicles(upper(chassis_no));
CREATE UNIQUE INDEX IF NOT EXISTS vehicles_plate_key ON vehicles(upper(plate_no)) WHERE plate_no IS NOT NULL;
CREATE INDEX IF NOT EXISTS vehicles_operator_idx ON vehicles(operator_id);

CREATE TABLE IF NOT EXISTS fee_schedule (
  id SERIAL PRIMARY KEY, category TEXT NOT NULL, fee_type TEXT NOT NULL, amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  UNIQUE (category, fee_type));
INSERT INTO fee_schedule(category, fee_type)
  SELECT c, f FROM unnest(ARRAY['KKN','TXI','OKD']) c, unnest(ARRAY['Registration','Renewal','Sticker Replacement']) f
  ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), receipt_no TEXT UNIQUE NOT NULL,
  vehicle_id UUID REFERENCES vehicles(id), operator_id UUID REFERENCES operators(id), offence_id UUID,
  category TEXT, fee_type TEXT NOT NULL, amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT 'Cash', reference TEXT, notes TEXT,
  received_by UUID REFERENCES users(id), received_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS payments_received_idx ON payments(received_at);

CREATE TABLE IF NOT EXISTS permits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), permit_no TEXT UNIQUE NOT NULL,
  vehicle_id UUID NOT NULL REFERENCES vehicles(id), operator_id UUID REFERENCES operators(id),
  start_date DATE NOT NULL, expiry_date DATE NOT NULL, receipt_no TEXT, renewed_from UUID,
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Suspended','Cancelled')), notes TEXT,
  issued_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS permits_vehicle_idx ON permits(vehicle_id, expiry_date);

CREATE TABLE IF NOT EXISTS stickers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), sticker_no TEXT UNIQUE NOT NULL, vehicle_id UUID NOT NULL REFERENCES vehicles(id),
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Replaced')),
  issued_by UUID REFERENCES users(id), issued_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS inspections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), inspection_no TEXT UNIQUE, vehicle_id UUID NOT NULL REFERENCES vehicles(id),
  result TEXT NOT NULL CHECK (result IN ('Pass','Fail')), notes TEXT, inspected_on DATE NOT NULL, next_due DATE,
  inspector_id UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS offences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), offence_no TEXT UNIQUE, vehicle_id UUID NOT NULL REFERENCES vehicles(id),
  operator_id UUID REFERENCES operators(id), offence_type TEXT NOT NULL, description TEXT, location TEXT,
  fine_amount NUMERIC(12,2) NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Paid','Appealed','Waived')),
  appeal_note TEXT, decided_by UUID REFERENCES users(id), issued_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS complaints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), complaint_no TEXT UNIQUE, vehicle_id UUID REFERENCES vehicles(id),
  complainant_name TEXT, phone TEXT, category TEXT, details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','Investigating','Resolved','Closed')), resolution TEXT,
  source TEXT NOT NULL DEFAULT 'Staff', created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(), doc_no TEXT UNIQUE, operator_id UUID REFERENCES operators(id), vehicle_id UUID REFERENCES vehicles(id),
  doc_type TEXT NOT NULL, reference_no TEXT, expiry_date DATE, verified BOOLEAN NOT NULL DEFAULT false, notes TEXT,
  created_by UUID REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY, user_id UUID, user_name TEXT, action TEXT NOT NULL, entity TEXT, entity_ref TEXT, detail TEXT, ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS audit_created_idx ON audit_logs(created_at DESC);

INSERT INTO roles(role_key, name, prefix, permissions) VALUES
 ('gm','General Manager','GMR','{dashboard,operators,vehicles,permits,fees,fees_admin,stickers,inspections,offences,offences_admin,parks,unions,complaints,reports,documents,staff,audit}'),
 ('dgm','Deputy General Manager','DGM','{dashboard,operators,vehicles,permits,fees,fees_admin,stickers,inspections,offences,offences_admin,parks,unions,complaints,reports,documents,staff,audit}'),
 ('ict','Head of ICT','ICT','{dashboard,staff,audit,reports,documents}'),
 ('reg','Registry / Admin Officer','REG','{dashboard,operators,vehicles,documents,reports}'),
 ('rgo','Registration Officer','RGO','{dashboard,operators,vehicles,permits,stickers,documents,fees_view}'),
 ('vin','Vehicle Inspector','VIN','{dashboard,inspections,vehicles_view,operators_view,documents_view}'),
 ('enf','Enforcement Officer','ENF','{dashboard,offences,vehicles_view,operators_view,complaints}'),
 ('rev','Revenue / Finance Officer','REV','{dashboard,fees,reports,vehicles_view,operators_view}'),
 ('puc','Park & Union Coordinator','PUC','{dashboard,parks,unions,complaints,operators_view,vehicles_view}'),
 ('rec','Records & Statistics Officer','REC','{dashboard,operators,vehicles,reports,documents}'),
 ('leg','Legal Officer','LEG','{dashboard,offences,offences_admin,complaints,documents,vehicles_view,operators_view}'),
 ('stf','Other Authorised Staff','STF','{dashboard}')
ON CONFLICT (role_key) DO UPDATE SET name=EXCLUDED.name, prefix=EXCLUDED.prefix, permissions=EXCLUDED.permissions;
