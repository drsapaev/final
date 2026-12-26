"""Opt-in registrar free-visit primitives. No login grants or triggers on upgrade.

The same 0120 decision remains the only writer of the ledger. Its non-login
owner can call the settlement primitive only from the ledger trigger. The
backend still owns bearer authentication and the full financial closure.
"""

import hashlib

from alembic import op

revision = "0180_free_visit_guard"
down_revision = "0179_registrar_cart_total"
branch_labels = None
depends_on = None

_SIGNATURES = {
    "begin_free_visit": "integer,integer,integer,date,text,text,integer,text",
    "lock_free_lines": "integer",
    "settle_free_visit": "integer,integer,integer,bigint,bigint,numeric,text,text,integer,jsonb",
    "free_visit_decision": "",
    "check_free_cart": "",
}


def _names():
    ctx = op.get_context()
    if ctx.dialect.name == "sqlite":
        return None
    name = ctx.opts.get("version_table_schema") or ctx.dialect.default_schema_name
    if ctx.dialect.name != "postgresql" or not name or len(name.encode()) > 63:
        raise RuntimeError("Trusted PostgreSQL schema required")
    key = hashlib.sha256(b"clinic-capability-schema-v1\0" + name.encode()).hexdigest()[
        :32
    ]
    return (
        ctx.dialect.identifier_preparer.quote_identifier(name),
        "clinic_internal_" + key,
    )


def upgrade() -> None:
    names = _names()
    if not names:
        return
    s, p = names
    op.execute(
        f"""
    CREATE FUNCTION {p}.begin_free_visit(
        patient integer, encounter integer, doctor integer, visit_day date,
        visit_hour text, department_key text, dept integer, note text
    ) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog SET row_security=on AS $$
    DECLARE result integer;
    BEGIN
      IF session_user <> 'km17_app' OR current_user = session_user OR visit_day IS NULL
         OR NOT EXISTS (SELECT FROM {s}.encounters e WHERE e.id=encounter
            AND e.patient_id=patient AND e.provenance='new'
            AND e.created_at=transaction_timestamp()) THEN
        RAISE EXCEPTION 'Fresh registrar encounter required';
      END IF;
      INSERT INTO {s}.visits(patient_id,encounter_id,doctor_id,visit_date,visit_time,
                          department,department_id,notes,discount_mode,approval_status,
                          status,created_at,source)
        VALUES(patient,encounter,doctor,visit_day,visit_hour,department_key,dept,note,
               'all_free','pending','pending_confirmation',clock_timestamp(),'desk')
        RETURNING id INTO result;
      RETURN result;
    END $$
    """
    )
    # Run on commit, after staging, invoice insertion and any policy decision.
    op.execute(
        f"""
    CREATE FUNCTION {p}.check_free_cart() RETURNS trigger LANGUAGE plpgsql
    SECURITY INVOKER SET search_path=pg_catalog SET row_security=on AS $$
    BEGIN
      IF NOT EXISTS (
        SELECT FROM {s}.visits v
        JOIN {s}.all_free_requests r ON r.visit_id=v.id AND r.encounter_id=v.encounter_id
        JOIN {s}.payment_invoice_visits l ON l.visit_id=v.id
        JOIN {s}.payment_invoices i ON i.id=l.invoice_id
        WHERE v.id=NEW.id AND v.patient_id=r.patient_id AND v.patient_id=i.patient_id
          AND r.status=v.approval_status AND i.registrar_encounter_id_snapshot=v.encounter_id
          AND i.registrar_encounter_generation_snapshot=r.encounter_generation
          AND l.visit_amount=CASE WHEN r.status='approved' THEN 0 ELSE r.baseline_total END
          AND r.baseline_total=(SELECT sum(gross_amount) FROM {s}.all_free_request_lines
                               WHERE request_id=r.id)
          AND EXISTS (SELECT FROM {s}.all_free_request_events WHERE request_id=r.id
                      AND event_type='requested' AND actor_user_id=r.requested_by_user_id)
      ) THEN RAISE EXCEPTION 'Incomplete free visit'; END IF;
      RETURN NULL;
    END $$
    """
    )
    op.execute(
        f"""
    CREATE FUNCTION {p}.lock_free_lines(vid integer) RETURNS integer[]
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET row_security=on AS $$
    DECLARE ids integer[];
    BEGIN
      IF session_user <> 'km17_app' OR NOT EXISTS (SELECT FROM {s}.visits v WHERE v.id=vid
          AND v.status='pending_confirmation' AND v.discount_mode='all_free'
          AND v.approval_status='pending' AND v.source='desk') THEN
        RAISE EXCEPTION 'Pending free visit required';
      END IF;
      SELECT array_agg(q.id ORDER BY q.id) INTO ids FROM (
        SELECT id FROM {s}.visit_services WHERE visit_id=vid ORDER BY id FOR UPDATE NOWAIT
      ) q;
      RETURN ids;
    END $$
    """
    )
    # The invoker is the 0120 decision owner. Only this role can read the
    # frozen ledger and invoke settlement. Runtime never receives that grant.
    op.execute(
        f"""
    CREATE FUNCTION {p}.free_visit_decision() RETURNS trigger LANGUAGE plpgsql
    SECURITY INVOKER SET search_path=pg_catalog SET row_security=on AS $$
    DECLARE frozen jsonb;
    BEGIN
      IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved','rejected')
         OR NEW.decision_context_epoch IS DISTINCT FROM OLD.visit_context_epoch
         OR NEW.decided_by_user_id IS DISTINCT FROM NEW.decided_by_user_id_snapshot
         OR (NEW.decision_kind='policy' AND (
            OLD.requested_by_user_id_snapshot IS DISTINCT FROM NEW.decided_by_user_id
            OR OLD.policy_auto_approve IS NOT TRUE OR NEW.status <> 'approved'
            OR lower(btrim(NEW.decided_by_role_snapshot)) NOT IN ('admin','superadmin','registrar','cashier')
         )) THEN RAISE EXCEPTION 'Invalid free decision'; END IF;
      SELECT jsonb_agg(jsonb_build_array(visit_service_id,service_id_snapshot,quantity,
                                        unit_price,gross_amount,currency) ORDER BY visit_service_id)
        INTO frozen FROM {s}.all_free_request_lines WHERE request_id=OLD.id;
      NEW.decision_context_epoch := {p}.settle_free_visit(
          OLD.visit_id,OLD.patient_id,OLD.encounter_id,OLD.visit_context_epoch,
          OLD.encounter_generation,OLD.baseline_total,NEW.status,NEW.decision_kind,
          NEW.decided_by_user_id,frozen);
      RETURN NEW;
    END $$
    """
    )
    op.execute(
        f"""
    CREATE FUNCTION {p}.settle_free_visit(
      vid integer, patient integer, encounter integer, epoch bigint, gen bigint,
      baseline numeric, outcome text, kind text, actor integer, frozen jsonb
    ) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
    SET search_path=pg_catalog SET row_security=on AS $$
    DECLARE bill integer; gross numeric; live jsonb; final_epoch bigint;
    BEGIN
      IF pg_trigger_depth()<>1 OR session_user <> 'km17_app' OR current_user=session_user
         OR kind IS NULL OR kind NOT IN ('policy','admin') OR outcome IS NULL
         OR outcome NOT IN ('approved','rejected') OR baseline IS NULL OR baseline<0
         OR frozen IS NULL OR actor IS NULL OR actor<=0
         OR (kind='policy' AND (outcome<>'approved' OR NOT EXISTS (
            SELECT FROM {s}.clinic_settings WHERE key='all_free_auto_approve'
               AND lower(btrim(value::text,' "')) IN ('1','true','yes','on')))) THEN
        RAISE EXCEPTION 'Invalid free settlement';
      END IF;
      PERFORM id FROM {s}.visits WHERE id=vid AND patient_id=patient AND encounter_id=encounter
        AND status='pending_confirmation' AND approval_status='pending' AND discount_mode='all_free'
        AND source='desk' AND confirmation_context_epoch=epoch
        AND confirmation_token IS NULL AND confirmed_at IS NULL FOR UPDATE NOWAIT;
      IF NOT FOUND THEN RAISE EXCEPTION 'Visit changed'; END IF;
      PERFORM {p}.lock_free_lines(vid);
      SELECT jsonb_agg(jsonb_build_array(id,service_id,qty,price,price*qty,currency) ORDER BY id),
             sum(price*qty)
        INTO live,gross FROM {s}.visit_services WHERE visit_id=vid;
      IF gross IS DISTINCT FROM baseline OR live IS DISTINCT FROM frozen THEN
        RAISE EXCEPTION 'Service baseline changed';
      END IF;
      SELECT invoice_id INTO STRICT bill FROM {s}.payment_invoice_visits
        WHERE visit_id=vid AND visit_amount=baseline FOR UPDATE NOWAIT;
      PERFORM id FROM {s}.payment_invoices i WHERE i.id=bill AND i.patient_id=patient
        AND i.registrar_encounter_id_snapshot=encounter AND i.registrar_encounter_generation_snapshot=gen
        AND i.status='pending' AND i.provider IS NULL AND i.paid_at IS NULL AND i.payment_url IS NULL
        AND i.provider_payment_id IS NULL AND i.provider_transaction_id IS NULL AND i.provider_data IS NULL
        AND i.total_amount >= baseline AND i.total_amount=(
          SELECT sum(l.visit_amount) FROM {s}.payment_invoice_visits l WHERE l.invoice_id=bill
        ) FOR UPDATE NOWAIT;
      IF NOT FOUND THEN RAISE EXCEPTION 'Invoice changed'; END IF;
      IF outcome='approved' THEN
        UPDATE {s}.visit_services SET price=0 WHERE visit_id=vid;
        IF NOT FOUND OR EXISTS (SELECT FROM {s}.visit_services WHERE visit_id=vid AND price IS DISTINCT FROM 0)
          THEN RAISE EXCEPTION 'Incomplete line update'; END IF;
        UPDATE {s}.payment_invoice_visits SET visit_amount=0 WHERE invoice_id=bill AND visit_id=vid;
        IF NOT FOUND THEN RAISE EXCEPTION 'Allocation changed'; END IF;
        UPDATE {s}.payment_invoices SET total_amount=total_amount-baseline, updated_at=clock_timestamp()
          WHERE id=bill AND total_amount-baseline=(
            SELECT sum(l.visit_amount) FROM {s}.payment_invoice_visits l WHERE l.invoice_id=bill);
        IF NOT FOUND THEN RAISE EXCEPTION 'Invoice changed'; END IF;
      END IF;
      IF kind='policy' THEN
        UPDATE {s}.visits SET approval_status=outcome, status='confirmed', confirmed_at=clock_timestamp(),
          confirmed_by='registrar_'||actor::text WHERE id=vid RETURNING confirmation_context_epoch INTO STRICT final_epoch;
      ELSE
        UPDATE {s}.visits SET approval_status=outcome,
          notes=CASE WHEN outcome='rejected' AND nullif(current_setting('clinic.free_rejection',true),'') IS NOT NULL
                     THEN coalesce(notes,'') || chr(10) || 'Отклонено: ' || current_setting('clinic.free_rejection')
                     ELSE notes END WHERE id=vid
          RETURNING confirmation_context_epoch INTO STRICT final_epoch;
      END IF;
      RETURN final_epoch;
    END $$
    """
    )
    # As in 0120, the migration connection can be a different role from
    # the owner of both schemas (e.g. pg_database_owner on a fresh DB).
    # Keep these routines owner-only until separately provisioned.
    tag = "$free_owner$"
    while tag in s:
        tag = tag[:-1] + "x$"
    app_literal = s.replace("'", "''")
    for name, args in _SIGNATURES.items():
        routine = f"{p}.{name}({args})"
        op.execute(f"REVOKE ALL ON FUNCTION {routine} FROM PUBLIC")
        op.execute(
            f"""
            DO {tag}
            DECLARE trusted_owner name;
            BEGIN
              SELECT r.rolname INTO STRICT trusted_owner
              FROM pg_catalog.pg_namespace n
              JOIN pg_catalog.pg_namespace app ON app.nspowner=n.nspowner
              JOIN pg_catalog.pg_roles r ON r.oid=n.nspowner
              WHERE n.nspname='{p}' AND app.oid='{app_literal}'::pg_catalog.regnamespace
                AND pg_catalog.pg_has_role(CURRENT_USER,n.nspowner,'USAGE');
              EXECUTE pg_catalog.format('ALTER FUNCTION {routine} OWNER TO %I', trusted_owner);
              IF EXISTS (
                SELECT FROM pg_catalog.pg_proc f,
                  LATERAL pg_catalog.aclexplode(COALESCE(f.proacl,
                    pg_catalog.acldefault('f', f.proowner))) a
                WHERE f.oid='{routine}'::pg_catalog.regprocedure AND a.grantee<>f.proowner
              ) THEN
                RAISE EXCEPTION 'Unexpected free-visit function privileges';
              END IF;
            END {tag}
            """
        )


def downgrade() -> None:
    names = _names()
    if not names:
        return
    _, p = names
    # RESTRICT intentionally blocks downgrade until the opt-in triggers
    # and role bindings have been removed by the operator.
    for name, args in reversed(_SIGNATURES.items()):
        op.execute(f"DROP FUNCTION {p}.{name}({args}) RESTRICT")
