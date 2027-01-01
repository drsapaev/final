"""Disposable single-visit cash scenario on the pinned km17 synthetic restore.

No DSN, passwords, automatic commit or permanent target. The two new logins
start without credentials. The isolated fixture controls SCRAM and HBA.
"""

from pathlib import Path

from app.db.windows_roles import RECOVERY_MIGRATOR, RECOVERY_READER
from sqlalchemy.engine import Connection

from scripts import provision_confirmation_subject_role as subject
from scripts import provision_encounter_benefit_role as benefit
from scripts import provision_encounter_financial_role as financial
from scripts import provision_reconciliation_fence_role as reconciliation
from scripts import rehearse_km17_profile as baseline

APP = "km17_app"
OWNER = "km17_owner"
FINANCIAL = "km17_financial"
LOGINS = (RECOVERY_MIGRATOR, RECOVERY_READER)
SUBJECT = "km17_subject"
RECON = "km17_recon"
ROLES = (*LOGINS, FINANCIAL, SUBJECT, RECON)

# SQLAlchemy writes the nullable provider fields as NULL, including on cash
# receipts. The policy below verifies the row instead of granting a table write.
_PAYMENT = """
    visit_id,amount,currency,method,status,receipt_no,note,client_request_id,
    provider,provider_payment_id,provider_transaction_id,payment_url,provider_data,
    commission,created_at,updated_at,paid_at,refunded_amount,refund_reason,refunded_at,refunded_by
"""
_RECEIPT = "client_request_id,endpoint,response_payload,request_fingerprint,created_by,created_at"
_CASH = """method='cash' AND status='paid' AND currency='UZS' AND amount>0 AND amount<'Infinity'
    AND provider IS NULL AND provider_payment_id IS NULL AND provider_transaction_id IS NULL
    AND payment_url IS NULL AND coalesce(commission,0)=0 AND paid_at IS NOT NULL"""
_UUID = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'"
_CASHIER = "SELECT FROM public.users u WHERE u.role='Cashier' AND u.is_active AND u.id="
_INVOICE = """currency='UZS' AND total_amount>0 AND total_amount<'Infinity'
    AND provider IS NULL AND payment_url IS NULL AND payment_method='cash'
    AND provider_payment_id IS NULL AND provider_transaction_id IS NULL
    AND registrar_encounter_id_snapshot IS NOT NULL AND status IN ('pending','paid')"""


def _create_roles(q, database):
    for name in ROLES:
        mode = "LOGIN" if name in LOGINS else "NOLOGIN"
        # No IF NOT EXISTS. Never take over or reuse a pre-existing role.
        q(
            f"CREATE ROLE {name} {mode} NOINHERIT NOSUPERUSER NOBYPASSRLS "
            "NOCREATEDB NOCREATEROLE NOREPLICATION"
        )
    for name in LOGINS:
        if database == "clinic_test_cart":
            q(f"GRANT CONNECT ON DATABASE clinic_test_cart TO {name}")
        elif database == "kosmed_recovery":
            q(f"GRANT CONNECT ON DATABASE kosmed_recovery TO {name}")
        else:
            raise RuntimeError("Unexpected profile database")
        q(f"GRANT USAGE ON SCHEMA public TO {name}")
        q(f"ALTER ROLE {name} SET default_transaction_read_only = on")
        q(f"GRANT SELECT(version_num) ON public.alembic_version TO {name}")
        q(
            f"CREATE POLICY km17_revision_{name} ON public.alembic_version "
            f"FOR SELECT TO {name} USING (true)"
        )
    # Catalog reader only. No users, clinical records or private functions.
    for table, columns in (
        ("services", "id,service_code,category_id,currency,price,active"),
        ("service_categories", "id,code,specialty,active"),
    ):
        q(f"GRANT SELECT({columns}) ON public.{table} TO km17_reader")
        q(
            f"CREATE POLICY km17_catalog ON public.{table} FOR SELECT TO km17_reader USING (true)"
        )


def _payments(q):
    for table, columns in (
        ("payments", _PAYMENT),
        ("payment_client_requests", _RECEIPT),
    ):
        q(
            f"GRANT INSERT({columns}), SELECT(id,{columns}) ON public.{table} TO km17_app"
        )
        q(f"GRANT USAGE ON SEQUENCE public.{table}_id_seq TO km17_app")
    # Initial charge requires a key. mark-paid deliberately has no key and
    # may only cover the exact gap left by one partial refund.
    q(f"""CREATE POLICY km17_payment ON public.payments FOR INSERT TO km17_app
        WITH CHECK ({_CASH} AND refunded_by IS NULL AND refund_reason IS NULL
          AND refunded_at IS NULL AND coalesce(refunded_amount,0)=0
          AND EXISTS (
            SELECT FROM public.payment_invoice_visits l
              JOIN public.payment_invoices i ON i.id=l.invoice_id
            WHERE l.visit_id=payments.visit_id AND i.status='pending'
              AND i.currency=payments.currency AND i.total_amount=l.visit_amount
              AND i.provider IS NULL AND i.payment_url IS NULL AND i.payment_method='cash'
              AND i.provider_payment_id IS NULL AND i.provider_transaction_id IS NULL
              AND i.registrar_encounter_id_snapshot IS NOT NULL
              AND (SELECT count(*) FROM public.payment_invoice_visits other
                   WHERE other.invoice_id=i.id)=1
              AND ((payments.client_request_id ~ {_UUID} AND payments.amount=i.total_amount
                    AND NOT EXISTS (SELECT FROM public.payments prev WHERE prev.visit_id=l.visit_id))
                OR (payments.client_request_id IS NULL AND (
                    SELECT count(*)=1 AND bool_and(prev.method='cash' AND prev.status='paid'
                      AND prev.currency=i.currency AND prev.client_request_id IS NOT NULL
                      AND prev.amount=i.total_amount AND prev.refunded_amount=payments.amount
                      AND prev.refunded_amount<prev.amount)
                    FROM public.payments prev WHERE prev.visit_id=l.visit_id)))))""")
    q(f"""CREATE POLICY km17_refund ON public.payments FOR UPDATE TO km17_app
        USING ({_CASH} AND client_request_id ~ {_UUID} AND coalesce(refunded_amount,0)=0
          AND EXISTS (SELECT FROM public.payment_client_requests req
            WHERE req.endpoint='single' AND req.client_request_id=payments.client_request_id
              AND req.response_payload->>'id'=payments.id::text)
          AND EXISTS (SELECT FROM public.payment_invoice_visits l
            JOIN public.payment_invoices i ON i.id=l.invoice_id
            WHERE l.visit_id=payments.visit_id AND i.status='paid' AND i.paid_at IS NOT NULL
              AND i.currency=payments.currency AND i.total_amount=payments.amount
              AND i.total_amount=l.visit_amount AND i.payment_method='cash'
              AND i.provider IS NULL AND i.payment_url IS NULL
              AND i.provider_payment_id IS NULL AND i.provider_transaction_id IS NULL
              AND i.registrar_encounter_id_snapshot IS NOT NULL
              AND (SELECT count(*) FROM public.payment_invoice_visits other
                   WHERE other.invoice_id=i.id)=1))
        WITH CHECK ({_CASH} AND refunded_amount>0 AND refunded_amount<amount
          AND refunded_at IS NOT NULL AND length(btrim(refund_reason))>0
          AND EXISTS ({_CASHIER}payments.refunded_by))""")
    q(f"""CREATE POLICY km17_invoice ON public.payment_invoices FOR UPDATE TO km17_app
        USING ({_INVOICE}) WITH CHECK ({_INVOICE}
          AND (SELECT count(*) FROM public.payment_invoice_visits all_links
               WHERE all_links.invoice_id=payment_invoices.id)=1
          AND EXISTS (
            SELECT FROM public.payment_invoice_visits l JOIN public.payments p ON p.visit_id=l.visit_id
            WHERE l.invoice_id=payment_invoices.id
            GROUP BY l.invoice_id
            HAVING count(DISTINCT l.visit_id)=1 AND bool_and(p.method='cash' AND p.status='paid'
                AND p.currency='UZS' AND l.visit_amount=payment_invoices.total_amount)
              AND ((payment_invoices.status='paid' AND payment_invoices.paid_at IS NOT NULL
                    AND sum(p.amount-coalesce(p.refunded_amount,0))=payment_invoices.total_amount)
                OR (payment_invoices.status='pending' AND payment_invoices.paid_at IS NULL
                    AND sum(p.amount-coalesce(p.refunded_amount,0))>0
                    AND sum(p.amount-coalesce(p.refunded_amount,0))<payment_invoices.total_amount))))""")
    q("""CREATE POLICY km17_replay ON public.payment_client_requests FOR SELECT TO km17_app
         USING (endpoint IN ('single','refund'))""")
    q(f"""CREATE POLICY km17_receipt ON public.payment_client_requests FOR INSERT TO km17_app
        WITH CHECK (client_request_id ~ {_UUID} AND request_fingerprint ~ '^[0-9a-f]{{64}}$'
          AND jsonb_typeof(response_payload::jsonb)='object'
          AND EXISTS ({_CASHIER}payment_client_requests.created_by)
          AND EXISTS (SELECT FROM public.payments p
            WHERE p.id::text=response_payload->>'id' AND p.method='cash' AND p.currency='UZS'
              AND p.status='paid' AND response_payload->>'currency'='UZS'
              AND response_payload->>'status'='paid' AND (
               (endpoint='single' AND p.client_request_id=payment_client_requests.client_request_id
                AND response_payload->>'method'='cash'
                AND p.visit_id::text=response_payload->>'visit_id'
                AND (response_payload->>'amount')::numeric=p.amount)
               OR (endpoint='refund' AND p.refunded_by=payment_client_requests.created_by
                AND p.refunded_amount>0 AND p.refunded_amount<p.amount
                AND (response_payload->>'refunded_amount')::numeric=p.refunded_amount
                AND (response_payload->>'operation_amount')::numeric=p.refunded_amount
                AND (response_payload->>'original_amount')::numeric=p.amount
                AND (response_payload->>'remaining_amount')::numeric=p.amount-p.refunded_amount
                AND NOT (response_payload::jsonb ? 'reason')))))""")


def _registrar(q):
    # Keep the application's existing column UPDATE privileges unchanged.
    # The visit policy below allows row locks and rejects writes to open rows.
    for table, columns, check in (
        (
            "patient_access_audit_logs",
            (
                "subject_patient_id,actor_patient_id,actor_staff_user_id,actor_type,actor_telegram_user_id,"
                "resource_type,resource_id,action,outcome,ip_address,user_agent,session_id,correlation_id,extra_data,timestamp"
            ),
            "actor_type='staff' AND actor_staff_user_id IS NOT NULL AND subject_patient_id IS NOT NULL",
        ),
        (
            "user_audit_logs",
            "user_id,action,resource_type,resource_id,description,old_values,new_values,diff_hash,ip_address,user_agent,session_id,request_id,created_at",
            "user_id IS NOT NULL",
        ),
    ):
        returned = "id" if table == "patient_access_audit_logs" else "id,created_at"
        q(f"GRANT INSERT({columns}),SELECT({returned}) ON public.{table} TO km17_app")
        q(f"GRANT USAGE ON SEQUENCE public.{table}_id_seq TO km17_app")
        q(
            f"CREATE POLICY km17_log ON public.{table} FOR INSERT TO km17_app WITH CHECK ({check})"
        )
        q(
            f"CREATE POLICY km17_return ON public.{table} FOR SELECT TO km17_app USING ({check})"
        )
    q("""GRANT INSERT(user_id,last_name,first_name,middle_name,birth_date,birth_date_precision,
         gender,phone,email,doc_type,doc_number,address,emergency_contact,allergies,chronic_conditions,created_at,
         is_deleted,deleted_at,deleted_by) ON public.patients TO km17_app""")
    q("""GRANT USAGE ON SEQUENCE public.patients_id_seq,public.patient_birth_generation_seq,
         public.patient_notification_owner_clock TO km17_app""")
    q("""CREATE POLICY km17_patient ON public.patients FOR INSERT TO km17_app
         WITH CHECK (user_id IS NULL AND NOT is_deleted AND deleted_at IS NULL
                     AND deleted_by IS NULL AND birth_date IS NULL AND birth_date_precision='unknown')""")
    for table, columns, rule in (
        (
            "notification_events",
            (
                "event_id,schema_version,event_type,correlation_id,dedup_key,"
                "source_module,actor_id,actor_role,entity_type,entity_id,severity,priority,title,message,"
                "payload_snapshot,deep_link,expires_at,created_at,updated_at"
            ),
            "event_type IN ('patient_registered','payment_notification')",
        ),
        (
            "notification_deliveries",
            (
                "delivery_id,event_id,recipient_type,recipient_id,role,department_key,"
                "channel,dedup_key,sequence_id,delivery_status,dispatched_at,first_delivered_at,seen_at,read_at,"
                "archived_at,last_error,retry_count,payload_snapshot,created_at,updated_at"
            ),
            (
                "channel='in_app_inbox' AND EXISTS (SELECT FROM public.notification_events e "
                "WHERE e.id=notification_deliveries.event_id)"
            ),
        ),
    ):
        q(
            f"GRANT INSERT({columns}), SELECT(id,{columns}) ON public.{table} TO km17_app"
        )
        q(f"GRANT USAGE ON SEQUENCE public.{table}_id_seq TO km17_app")
        q(
            f"CREATE POLICY km17_inbox ON public.{table} FOR SELECT TO km17_app USING ({rule})"
        )
        q(
            f"CREATE POLICY km17_event ON public.{table} FOR INSERT TO km17_app WITH CHECK ({rule})"
        )
    # SELECT FOR UPDATE must see today's already opened visit. Permissive
    # WITH CHECK expressions are ORed. Guard the old row independently.
    q("""CREATE FUNCTION public.km17_no_open_write() RETURNS trigger
         LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
         BEGIN
           IF (session_user='km17_app' OR current_user='km17_app') AND OLD.status='open' THEN
             RAISE EXCEPTION 'Visit is lock only' USING ERRCODE='42501';
           END IF;
           RETURN NEW;
         END $$""")
    q("REVOKE ALL ON FUNCTION public.km17_no_open_write() FROM PUBLIC")
    q("""CREATE TRIGGER km17_no_open_write BEFORE UPDATE ON public.visits
         FOR EACH ROW EXECUTE FUNCTION public.km17_no_open_write()""")
    q("""CREATE POLICY km17_lock ON public.visits FOR UPDATE TO km17_app
         USING (status='open' AND discount_mode='none' AND approval_status IN ('none','approved')
           AND confirmation_token IS NULL AND repeat_proof_generation IS NULL
           AND visit_date=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tashkent')::date)
         WITH CHECK (false)""")
    q("GRANT SELECT ON public.medical_specialties TO km17_app")
    q(
        "CREATE POLICY km17_specialties ON public.medical_specialties FOR SELECT TO km17_app USING (true)"
    )


def _updates(q):
    return set(
        q("""SELECT c.relname,a.attname
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
        WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p')
          AND NOT a.attisdropped AND has_column_privilege('km17_app',c.oid,a.attnum,'UPDATE')""")
    )


def prepare(db: Connection, *, system_id: str, data_dir: Path) -> None:
    """From pristine 0177 only. Revert the whole scenario on any partial failure."""
    if not db.in_transaction() or db.connection.driver_connection.autocommit:
        raise RuntimeError("An explicit transaction is required")
    with db.begin_nested():
        initial = baseline.rehearse(db, system_id=system_id, data_dir=data_dir)
        _complete(db, initial, "clinic_test_cart")


def _complete(db: Connection, initial: tuple[str, ...], database: str) -> None:
    """Finish the restricted cash profile under the caller's verified target and savepoint."""
    q = db.exec_driver_sql
    expected = {
        "km17_migrator:LOGIN",
        "km17_reader:LOGIN",
        "payments:INSERT:ACL",
        "payments:INSERT:RLS",
        "payment_client_requests:INSERT:ACL",
        "payment_client_requests:INSERT:RLS",
        "payments:UPDATE:RLS",
        "payment_invoices:UPDATE:RLS",
    }
    if set(initial) != expected:
        raise RuntimeError("Expected the eight known gaps on a pristine copy")
    path = q("SHOW search_path").scalar_one()
    locks = q("SHOW lock_timeout").scalar_one()
    timeout = q("SHOW statement_timeout").scalar_one()
    q("SET LOCAL search_path=pg_catalog")
    q("SET LOCAL lock_timeout='2s'")
    q("SET LOCAL statement_timeout='45s'")
    previous = _updates(q)
    _create_roles(q, database)
    joined = baseline._SingleTransaction(db)
    roles = {
        "schema": "public",
        "backend_role": APP,
        "capability_role": FINANCIAL,
        "expected_owner": OWNER,
    }
    financial.provision(joined, **roles, grant_backend_adjustments=False)
    benefit.provision(joined, **roles)
    subject.provision(joined, "public", SUBJECT, APP, expected_owner=OWNER)
    for table in ("click_callback_receipts", "provider_reconciliation_mutex"):
        q(f"ALTER TABLE public.{table} OWNER TO km17_owner")
    reconciliation.provision(
        joined,
        schema="public",
        backend_role=APP,
        capability_role=RECON,
        expected_owner=OWNER,
    )
    q("SET LOCAL ROLE km17_owner")
    _registrar(q)
    _payments(q)
    # Re-run the canonical assertion for the exact eight UPDATE columns.
    db.connection.driver_connection.execute(
        (baseline.HERE / "provision_km17_cashier_refunds.psql").read_text(
            encoding="utf-8"
        )
    )
    q("SET LOCAL ROLE NONE")
    writers = q(
        """SELECT tablename,policyname FROM pg_catalog.pg_policies
        WHERE schemaname='public' AND tablename=ANY(%s) AND cmd IN ('UPDATE','ALL')
          AND ('public'=ANY(roles) OR 'km17_app'=ANY(roles))""",
        (list(baseline.FINANCE),),
    )
    if set(writers) != {
        ("payments", "km17_refund"),
        ("payment_invoices", "km17_invoice"),
    }:
        raise RuntimeError("Unexpected financial policies")
    if _updates(q) != previous or baseline._missing(db):
        raise RuntimeError("Unexpected application privileges or unresolved conditions")
    q("SELECT pg_catalog.set_config('statement_timeout',%s,true)", (timeout,))
    q("SELECT pg_catalog.set_config('lock_timeout',%s,true)", (locks,))
    q("SELECT pg_catalog.set_config('search_path',%s,true)", (path,))
