-- 0001 — Foundation: schemas, reference data, identities, funding perimeters, books and accounts.
--
-- Runs as vr_owner (db/migrate.ts sets the role). Runtime logins never own objects and get no
-- direct DML: they call protected functions in vr_api and read their own tenant's rows under
-- forced row-level security (0007).
--
-- Source: VolumeRail Master Foundation v1.2.0 — financial specification §1, §3, §4; durable
-- contracts §1 (ADR11: separate security tenant, merchant party, recording entity, fund holder,
-- subject party and funding perimeter).

CREATE SCHEMA vr;      -- tables and internal kernel functions
CREATE SCHEMA vr_api;  -- the only callable surface for runtime logins
REVOKE ALL ON SCHEMA vr, vr_api FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE vr_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------
-- Small helpers
-- ---------------------------------------------------------------------------------------------

-- Canonical digest of a JSON document (jsonb text form is key-ordered and whitespace-normalised).
CREATE FUNCTION vr.digest(p jsonb) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$ SELECT encode(sha256(convert_to(p::text, 'UTF8')), 'hex') $$;

-- Amounts cross the API as canonical strings of integer minor units. Casting a decimal string to
-- numeric(38,0) would round silently, so parse strictly first: ASCII digits only, no sign,
-- decimal point, exponent, separator or leading zero, at most 38 digits.
CREATE FUNCTION vr.parse_amount(p text, p_allow_zero boolean DEFAULT false) RETURNS numeric
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p IS NULL OR p !~ '^(0|[1-9][0-9]{0,37})$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = 'amount must be a canonical string of integer minor units (digits only, at most 38)';
  END IF;
  IF p = '0' AND NOT p_allow_zero THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422', MESSAGE = 'amount must be positive';
  END IF;
  RETURN p::numeric(38,0);
END $$;

CREATE FUNCTION vr.check_key(p_name text, p_value text) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_value IS NULL OR p_value !~ '^[A-Za-z0-9._:-]{8,200}$' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR422',
      MESSAGE = format('%s must be 8-200 characters of A-Z a-z 0-9 . _ : -', p_name);
  END IF;
END $$;

-- Append-only tables: any UPDATE, DELETE or TRUNCATE is refused.
CREATE FUNCTION vr.forbid_mutation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'VR500',
    MESSAGE = format('%I.%I is append-only: %s is not permitted', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP);
END $$;

-- Tables with lifecycle state. Trigger arguments name the columns that may change:
--   'machine:column'  the column follows vr.state_transition for that machine
--   'once:column'     the column may change only from NULL to a value
--   'column'          the column may change (only kernel functions can write at all)
-- Every other column is immutable, and rows can never be deleted.
CREATE FUNCTION vr.guard_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_mutable text[] := ARRAY[]::text[];
  v_arg text; v_kind text; v_col text; v_old text; v_new text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('rows of %I.%I cannot be deleted', TG_TABLE_SCHEMA, TG_TABLE_NAME);
  END IF;
  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_arg := TG_ARGV[i];
    IF position(':' IN v_arg) > 0 THEN
      v_kind := split_part(v_arg, ':', 1);
      v_col := split_part(v_arg, ':', 2);
      v_old := to_jsonb(OLD) ->> v_col;
      v_new := to_jsonb(NEW) ->> v_col;
      IF v_old IS DISTINCT FROM v_new THEN
        IF v_kind = 'once' THEN
          IF v_old IS NOT NULL THEN
            RAISE EXCEPTION USING ERRCODE = 'VR500',
              MESSAGE = format('%I.%I.%I can be set only once', TG_TABLE_SCHEMA, TG_TABLE_NAME, v_col);
          END IF;
        ELSIF NOT EXISTS (
          SELECT 1 FROM vr.state_transition t
          WHERE t.machine = v_kind AND t.from_state = v_old AND t.to_state = v_new) THEN
          RAISE EXCEPTION USING ERRCODE = 'VR412',
            MESSAGE = format('%s transition %s -> %s is not allowed', v_kind, v_old, v_new);
        END IF;
      END IF;
    ELSE
      v_col := v_arg;
    END IF;
    v_mutable := v_mutable || v_col;
  END LOOP;
  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500',
      MESSAGE = format('immutable columns of %I.%I cannot change', TG_TABLE_SCHEMA, TG_TABLE_NAME);
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Reference data (immutable after migration)
-- ---------------------------------------------------------------------------------------------

-- Book asset identity is a registry id, not a ticker; unit precision is immutable per version.
CREATE TABLE vr.asset (
  asset_id      text PRIMARY KEY CHECK (asset_id ~ '^FIAT:[A-Z]{3}$'),
  iso_currency  char(3) NOT NULL UNIQUE,
  exponent      smallint NOT NULL CHECK (exponent BETWEEN 0 AND 4),
  asset_version integer NOT NULL DEFAULT 1
);
INSERT INTO vr.asset (asset_id, iso_currency, exponent) VALUES
  ('FIAT:GHS', 'GHS', 2),
  ('FIAT:PEN', 'PEN', 2);

-- Chart of accounts (financial specification §4). Disabled codes exist for traceability but no
-- account is ever created for them, so nothing can be posted there.
CREATE TABLE vr.chart (
  chart_code   text PRIMARY KEY CHECK (chart_code ~ '^[CPMX][0-9]{3}$'),
  book_class   text NOT NULL CHECK (book_class IN ('CORPORATE', 'SERVICING')),
  account_role text NOT NULL,
  normal_side  char(1) NOT NULL CHECK (normal_side IN ('D', 'C')),
  floor_policy text NOT NULL CHECK (floor_policy IN ('NONNEGATIVE', 'NONE')),
  enabled      boolean NOT NULL,
  description  text NOT NULL
);
INSERT INTO vr.chart VALUES
  ('C100', 'CORPORATE', 'CORPORATE_CASH',       'D', 'NONNEGATIVE', true,  'Corporate bank: VolumeRail cash confirmed at its own bank; never customer principal'),
  ('C110', 'CORPORATE', 'RECEIVABLE',           'D', 'NONNEGATIVE', true,  'Service receivable: merchant invoice debt owed to VolumeRail'),
  ('C115', 'CORPORATE', 'ALLOWANCE',            'C', 'NONNEGATIVE', true,  'Service-fee allowance for expected uncollectible fees'),
  ('C120', 'CORPORATE', 'RECEIVABLE',           'D', 'NONNEGATIVE', false, 'Processor receivable: disabled for client float in the entry model'),
  ('C200', 'CORPORATE', 'PAYABLE',              'C', 'NONNEGATIVE', true,  'Supplier payable'),
  ('C210', 'CORPORATE', 'PAYABLE',              'C', 'NONNEGATIVE', true,  'Tax payable'),
  ('C220', 'CORPORATE', 'LIABILITY',            'C', 'NONNEGATIVE', true,  'Own reserve liability when recognised; not a merchant fund pool'),
  ('C300', 'CORPORATE', 'EQUITY',               'C', 'NONNEGATIVE', true,  'Founder equity: paid-in capital'),
  ('C400', 'CORPORATE', 'REVENUE',              'C', 'NONNEGATIVE', true,  'Service revenue: earned contracted fee, never gross payment turnover'),
  ('C410', 'CORPORATE', 'FX_RESULT',            'D', 'NONE',        false, 'Own realised FX: future profile, disabled'),
  ('C500', 'CORPORATE', 'EXPENSE',              'D', 'NONNEGATIVE', true,  'Operating expense'),
  ('C510', 'CORPORATE', 'LOSS',                 'D', 'NONNEGATIVE', true,  'Financial loss when contractually borne'),
  ('C520', 'CORPORATE', 'ROUNDING',             'D', 'NONE',        false, 'Rounding gain/loss: not used in P0'),
  ('P100', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Processor claim available: merchant claim at the named processor'),
  ('P110', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Processor claim restricted: not yet released'),
  ('P120', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Processor claim reserved: committed position'),
  ('P130', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Processor claim in flight: outgoing principal not yet discharged'),
  ('P140', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Settlement in transit'),
  ('P150', 'SERVICING', 'PROCESSOR_CLAIM',      'D', 'NONNEGATIVE', true,  'Disputed or frozen claim'),
  ('M200', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant available entitlement (protected non-negative)'),
  ('M210', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant pending entitlement'),
  ('M220', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant reserved entitlement'),
  ('M230', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant in-flight entitlement'),
  ('M240', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant settlement entitlement'),
  ('M250', 'SERVICING', 'MERCHANT_ENTITLEMENT', 'C', 'NONNEGATIVE', true,  'Merchant frozen entitlement'),
  ('X900', 'SERVICING', 'EXCEPTION',            'D', 'NONNEGATIVE', true,  'Unresolved servicing exception: unexplained debit, zero spendability'),
  ('X901', 'SERVICING', 'EXCEPTION',            'C', 'NONNEGATIVE', true,  'Servicing deficit offset: debit beyond accessible backing');

-- Every journal kind and the only (side, account) pairs it may touch (financial specification §5).
CREATE TABLE vr.journal_kind (
  journal_kind text PRIMARY KEY,
  book_class   text NOT NULL CHECK (book_class IN ('CORPORATE', 'SERVICING')),
  description  text NOT NULL
);
CREATE TABLE vr.journal_kind_line (
  journal_kind text NOT NULL REFERENCES vr.journal_kind,
  side         char(1) NOT NULL CHECK (side IN ('D', 'C')),
  chart_code   text NOT NULL REFERENCES vr.chart,
  PRIMARY KEY (journal_kind, side, chart_code)
);
INSERT INTO vr.journal_kind VALUES
  ('J01', 'SERVICING', 'Merchant prefund recognised from confirmed processor receipt'),
  ('J02', 'SERVICING', 'Collection: provisional restricted claim'),
  ('J03', 'SERVICING', 'Collection released to available after independent accessibility evidence'),
  ('J04', 'SERVICING', 'External collection fee debited by the processor'),
  ('J05', 'SERVICING', 'Reserve payout or refund principal plus fee cap'),
  ('J06', 'SERVICING', 'Mark principal in flight at durable dispatch commitment'),
  ('J07', 'SERVICING', 'Recognise executed principal from a unique authoritative fact'),
  ('J08', 'SERVICING', 'Actual outgoing fee consumed from the fee reservation'),
  ('J09', 'SERVICING', 'Release the unused fee cap exactly once'),
  ('J10', 'SERVICING', 'Confirmed not-executed principal returned to available'),
  ('J11', 'CORPORATE', 'Corporate service fee invoiced'),
  ('J12', 'CORPORATE', 'Merchant pays a service invoice'),
  ('J13', 'SERVICING', 'Settlement committed: available claim moves to settlement in transit'),
  ('J14', 'SERVICING', 'Settlement received: discharge only the evidenced amount'),
  ('J15', 'SERVICING', 'Authorised freeze of available funds'),
  ('J16', 'CORPORATE', 'Corrective reversal of an unpaid service invoice'),
  ('J17', 'CORPORATE', 'Founder funding received at the corporate bank'),
  ('R05', 'SERVICING', 'Release a pre-dispatch reservation (cancellation or hold expiry)'),
  ('X01', 'SERVICING', 'External debit exception: record the real debit, freeze the perimeter');
INSERT INTO vr.journal_kind_line VALUES
  ('J01', 'D', 'P100'), ('J01', 'C', 'M200'),
  ('J02', 'D', 'P110'), ('J02', 'C', 'M210'),
  ('J03', 'D', 'P100'), ('J03', 'D', 'M210'), ('J03', 'C', 'P110'), ('J03', 'C', 'M200'),
  ('J04', 'D', 'M200'), ('J04', 'C', 'P100'),
  ('J05', 'D', 'P120'), ('J05', 'D', 'M200'), ('J05', 'C', 'P100'), ('J05', 'C', 'M220'),
  ('J06', 'D', 'P130'), ('J06', 'D', 'M220'), ('J06', 'C', 'P120'), ('J06', 'C', 'M230'),
  ('J07', 'D', 'M230'), ('J07', 'C', 'P130'),
  ('J08', 'D', 'M220'), ('J08', 'C', 'P120'),
  ('J09', 'D', 'P100'), ('J09', 'D', 'M220'), ('J09', 'C', 'P120'), ('J09', 'C', 'M200'),
  ('J10', 'D', 'P100'), ('J10', 'D', 'M230'), ('J10', 'C', 'P130'), ('J10', 'C', 'M200'),
  ('J11', 'D', 'C110'), ('J11', 'C', 'C400'),
  ('J12', 'D', 'C100'), ('J12', 'C', 'C110'),
  ('J13', 'D', 'P140'), ('J13', 'D', 'M200'), ('J13', 'C', 'P100'), ('J13', 'C', 'M240'),
  ('J14', 'D', 'M240'), ('J14', 'C', 'P140'),
  ('J15', 'D', 'P150'), ('J15', 'D', 'M200'), ('J15', 'C', 'P100'), ('J15', 'C', 'M250'),
  ('J16', 'D', 'C400'), ('J16', 'C', 'C110'),
  ('J17', 'D', 'C100'), ('J17', 'C', 'C300'),
  ('R05', 'D', 'P100'), ('R05', 'D', 'M220'), ('R05', 'C', 'P120'), ('R05', 'C', 'M200'),
  ('X01', 'D', 'X900'), ('X01', 'C', 'P100'), ('X01', 'C', 'X901');

-- Allowed lifecycle transitions; everything unlisted is forbidden (contracts/state-machines.json).
CREATE TABLE vr.state_transition (
  machine    text NOT NULL,
  from_state text NOT NULL,
  to_state   text NOT NULL,
  PRIMARY KEY (machine, from_state, to_state),
  CHECK (from_state <> to_state)
);
INSERT INTO vr.state_transition VALUES
  ('order', 'RESERVED', 'CANCELLED'),
  ('order', 'RESERVED', 'DISPATCH_COMMITTED'),
  ('order', 'DISPATCH_COMMITTED', 'PROCESSING'),
  ('order', 'DISPATCH_COMMITTED', 'UNKNOWN'),
  ('order', 'DISPATCH_COMMITTED', 'EXECUTED'),
  ('order', 'DISPATCH_COMMITTED', 'NOT_EXECUTED'),
  ('order', 'PROCESSING', 'UNKNOWN'),
  ('order', 'PROCESSING', 'EXECUTED'),
  ('order', 'PROCESSING', 'NOT_EXECUTED'),
  ('order', 'UNKNOWN', 'PROCESSING'),
  ('order', 'UNKNOWN', 'EXECUTED'),
  ('order', 'UNKNOWN', 'NOT_EXECUTED'),
  ('instruction', 'PREPARED', 'CANCELLED_BEFORE_DISPATCH'),
  ('instruction', 'PREPARED', 'DISPATCH_COMMITTED'),
  ('instruction', 'DISPATCH_COMMITTED', 'ACKNOWLEDGED'),
  ('instruction', 'DISPATCH_COMMITTED', 'UNKNOWN'),
  ('instruction', 'DISPATCH_COMMITTED', 'EXECUTED'),
  ('instruction', 'DISPATCH_COMMITTED', 'NO_EXECUTION_PROVEN'),
  ('instruction', 'ACKNOWLEDGED', 'UNKNOWN'),
  ('instruction', 'ACKNOWLEDGED', 'EXECUTED'),
  ('instruction', 'ACKNOWLEDGED', 'NO_EXECUTION_PROVEN'),
  ('instruction', 'UNKNOWN', 'ACKNOWLEDGED'),
  ('instruction', 'UNKNOWN', 'EXECUTED'),
  ('instruction', 'UNKNOWN', 'NO_EXECUTION_PROVEN'),
  ('principal', 'HELD', 'IN_FLIGHT'),
  ('principal', 'HELD', 'RELEASED'),
  ('principal', 'IN_FLIGHT', 'CONSUMED'),
  ('principal', 'IN_FLIGHT', 'RELEASED'),
  ('fee', 'HELD', 'RESOLVED'),
  ('collection', 'PROVISIONAL', 'AVAILABLE'),
  ('obligation', 'OPEN', 'PARTIAL'),
  ('obligation', 'OPEN', 'DISCHARGED'),
  ('obligation', 'PARTIAL', 'DISCHARGED'),
  ('invoice', 'ISSUED', 'PARTIALLY_PAID'),
  ('invoice', 'ISSUED', 'PAID'),
  ('invoice', 'PARTIALLY_PAID', 'PAID'),
  ('invoice', 'ISSUED', 'REVERSED'),
  ('tenant_execution', 'ACTIVE', 'PAUSED'),
  ('tenant_execution', 'PAUSED', 'ACTIVE'),
  ('book_restriction', 'OPEN', 'FROZEN'),
  ('flag', 'false', 'true');

-- ---------------------------------------------------------------------------------------------
-- Identities (ADR11: the same party may fill several roles; each role is explicit)
-- ---------------------------------------------------------------------------------------------

CREATE TABLE vr.legal_entity (
  legal_entity_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  jurisdiction    text NOT NULL CHECK (jurisdiction ~ '^[A-Z]{2}$'),
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE vr.party (
  party_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('MERCHANT', 'PROCESSOR', 'VOLUMERAIL', 'BANK', 'MNO')),
  name            text NOT NULL,
  legal_entity_id uuid REFERENCES vr.legal_entity,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- A human. Person identity is distinct from login identity: two logins of one person are one
-- approver, never a maker/checker pair.
CREATE TABLE vr.person (
  person_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference  text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Security tenant: whose credentials may request or see an operation. Not an accounting entity.
CREATE TABLE vr.tenant (
  tenant_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind              text NOT NULL CHECK (kind IN ('MERCHANT', 'PLATFORM')),
  name              text NOT NULL UNIQUE,
  merchant_party_id uuid REFERENCES vr.party,
  execution_state   text NOT NULL DEFAULT 'ACTIVE' CHECK (execution_state IN ('ACTIVE', 'PAUSED')),
  control_version   bigint NOT NULL DEFAULT 1,
  paused_reason     text,
  created_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at        timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind = 'MERCHANT') = (merchant_party_id IS NOT NULL))
);

-- Each authenticated runtime login is bound privately to one tenant and one purpose. Protected
-- functions and row-level security read this binding through session_user — never a GUC or a
-- header the caller can set.
CREATE TABLE vr.login_binding (
  login_name name PRIMARY KEY,
  tenant_id  uuid REFERENCES vr.tenant,
  purpose    text NOT NULL CHECK (purpose IN
               ('api', 'gateway', 'evidence', 'reconciliation', 'operations', 'finance', 'provisioning')),
  person_id  uuid REFERENCES vr.person,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((purpose = 'provisioning') = (tenant_id IS NULL)),
  CHECK (purpose NOT IN ('finance', 'operations') OR person_id IS NOT NULL)
);

-- Global authority epoch. Instructions carry the epoch they were prepared under; advancing the
-- epoch (recovery, release cut-over) fences every older undispatched authority.
CREATE TABLE vr.authority_epoch (
  singleton     boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  current_epoch bigint NOT NULL CHECK (current_epoch > 0),
  changed_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO vr.authority_epoch (current_epoch) VALUES (1);

CREATE FUNCTION vr.guard_epoch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' OR NEW.current_epoch <= OLD.current_epoch THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'the authority epoch can only advance';
  END IF;
  RETURN NEW;
END $$;

-- External account perimeter at a named fund holder. One processor account belongs to one tenant.
CREATE TABLE vr.funding_perimeter (
  perimeter_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES vr.tenant,
  fund_holder_party_id  uuid NOT NULL REFERENCES vr.party,
  processor_account_ref text NOT NULL,
  asset_id              text NOT NULL REFERENCES vr.asset,
  created_at            timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, perimeter_id),
  UNIQUE (tenant_id, perimeter_id, asset_id),
  UNIQUE (fund_holder_party_id, processor_account_ref, asset_id)
);

-- Book key: recording entity, class, merchant (servicing), perimeter (servicing) and asset.
-- SERVICING is a memorandum of one merchant's claim at one processor; it is not VolumeRail cash.
CREATE TABLE vr.book (
  book_id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES vr.tenant,
  book_class          text NOT NULL CHECK (book_class IN ('CORPORATE', 'SERVICING')),
  recording_entity_id uuid NOT NULL REFERENCES vr.legal_entity,
  merchant_party_id   uuid REFERENCES vr.party,
  perimeter_id        uuid UNIQUE,  -- P0: exactly one servicing book per funding perimeter
  asset_id            text NOT NULL REFERENCES vr.asset,
  restriction_state   text NOT NULL DEFAULT 'OPEN' CHECK (restriction_state IN ('OPEN', 'FROZEN')),
  restriction_reason  text,
  created_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at          timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, book_id),
  UNIQUE NULLS NOT DISTINCT (recording_entity_id, book_class, merchant_party_id, perimeter_id, asset_id),
  FOREIGN KEY (tenant_id, perimeter_id, asset_id) REFERENCES vr.funding_perimeter (tenant_id, perimeter_id, asset_id),
  CHECK (book_class <> 'SERVICING' OR (merchant_party_id IS NOT NULL AND perimeter_id IS NOT NULL)),
  CHECK (book_class <> 'CORPORATE' OR (merchant_party_id IS NULL AND perimeter_id IS NULL))
);

-- Account identity is a UUID. Chart code classifies; it is not the account's identity.
CREATE TABLE vr.account (
  account_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  book_id          uuid NOT NULL,
  chart_code       text NOT NULL REFERENCES vr.chart,
  account_role     text NOT NULL,
  subject_party_id uuid REFERENCES vr.party,
  normal_side      char(1) NOT NULL CHECK (normal_side IN ('D', 'C')),
  floor_policy     text NOT NULL CHECK (floor_policy IN ('NONNEGATIVE', 'NONE')),
  visibility       text NOT NULL CHECK (visibility IN ('TENANT', 'PLATFORM')),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, book_id) REFERENCES vr.book (tenant_id, book_id),
  UNIQUE (tenant_id, book_id, account_id),
  UNIQUE NULLS NOT DISTINCT (book_id, chart_code, subject_party_id)
);

-- Transactional balance projection, written only by vr.post_journal under row locks.
CREATE TABLE vr.account_balance (
  account_id      uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  book_id         uuid NOT NULL,
  debit_total     numeric(40,0) NOT NULL DEFAULT 0 CHECK (debit_total >= 0),
  credit_total    numeric(40,0) NOT NULL DEFAULT 0 CHECK (credit_total >= 0),
  balance         numeric(41,0) NOT NULL DEFAULT 0,
  version         bigint NOT NULL DEFAULT 0,
  last_journal_id uuid,
  FOREIGN KEY (tenant_id, book_id, account_id) REFERENCES vr.account (tenant_id, book_id, account_id)
);

-- SECURITY INVOKER on purpose: it reads the account as the writer of the balance row does (see
-- vr.assert_journal_balanced in 0002).
CREATE FUNCTION vr.check_balance_row() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_side char(1); v_floor text; v_code text;
BEGIN
  SELECT a.normal_side, a.floor_policy, a.chart_code INTO STRICT v_side, v_floor, v_code
  FROM vr.account a WHERE a.account_id = NEW.account_id;
  -- Parenthesised: PL/pgSQL would otherwise end the IF condition at the CASE's THEN.
  IF NEW.balance <> (CASE WHEN v_side = 'D' THEN NEW.debit_total - NEW.credit_total
                          ELSE NEW.credit_total - NEW.debit_total END) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = format('balance projection of %s is inconsistent', v_code);
  END IF;
  IF v_floor = 'NONNEGATIVE' AND NEW.balance < 0 THEN
    RAISE EXCEPTION USING ERRCODE = 'VR402', MESSAGE = format('protected balance %s cannot become negative', v_code);
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.debit_total < OLD.debit_total OR NEW.credit_total < OLD.credit_total) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR500', MESSAGE = 'posted totals can only grow';
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------------------------
-- Guards
-- ---------------------------------------------------------------------------------------------

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['asset', 'chart', 'journal_kind', 'journal_kind_line', 'state_transition',
                           'legal_entity', 'party', 'person', 'login_binding', 'funding_perimeter', 'account']
  LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON vr.%I
                    FOR EACH ROW EXECUTE FUNCTION vr.forbid_mutation()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation()', t);
  END LOOP;
END $$;

CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.tenant FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('tenant_execution:execution_state', 'control_version', 'paused_reason', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.book FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('book_restriction:restriction_state', 'restriction_reason', 'updated_at');
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.account_balance FOR EACH ROW
  EXECUTE FUNCTION vr.guard_update('debit_total', 'credit_total', 'balance', 'version', 'last_journal_id');
CREATE TRIGGER check_row BEFORE INSERT OR UPDATE ON vr.account_balance FOR EACH ROW
  EXECUTE FUNCTION vr.check_balance_row();
CREATE TRIGGER guard BEFORE UPDATE OR DELETE ON vr.authority_epoch FOR EACH ROW
  EXECUTE FUNCTION vr.guard_epoch();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.tenant FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.book FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.account_balance FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON vr.authority_epoch FOR EACH STATEMENT EXECUTE FUNCTION vr.forbid_mutation();

-- ---------------------------------------------------------------------------------------------
-- Caller identity
-- ---------------------------------------------------------------------------------------------

-- Resolve the authenticated login's binding and require one of the permitted purposes.
CREATE FUNCTION vr.require_caller(p_purposes text[]) RETURNS vr.login_binding
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE b vr.login_binding;
BEGIN
  SELECT * INTO b FROM vr.login_binding WHERE login_name = session_user;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'VR401', MESSAGE = 'this login is not bound to a tenant and purpose';
  END IF;
  IF NOT (b.purpose = ANY (p_purposes)) THEN
    RAISE EXCEPTION USING ERRCODE = 'VR401',
      MESSAGE = format('a %s login may not call this command', b.purpose);
  END IF;
  RETURN b;
END $$;

-- Used by row-level security policies (0007). They only reveal the caller's own binding.
CREATE FUNCTION vr.rls_tenant() RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT b.tenant_id FROM vr.login_binding b WHERE b.login_name = session_user $$;

CREATE FUNCTION vr.rls_is_provisioner() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$ SELECT EXISTS (SELECT 1 FROM vr.login_binding b WHERE b.login_name = session_user AND b.purpose = 'provisioning') $$;

-- Current authority for new work: tenant not paused and funding perimeter not frozen.
CREATE FUNCTION vr.require_execution_open(p_tenant vr.tenant, p_book vr.book) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_tenant.execution_state <> 'ACTIVE' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423', MESSAGE = 'tenant execution is paused';
  END IF;
  IF p_book.restriction_state <> 'OPEN' THEN
    RAISE EXCEPTION USING ERRCODE = 'VR423',
      MESSAGE = format('funding perimeter is frozen: %s', coalesce(p_book.restriction_reason, 'restricted'));
  END IF;
END $$;
