"""Lab launch fixture and two-person HTTP rehearsal, synthetic data only."""

import re
from urllib.parse import urlencode
from uuid import uuid4

from sqlalchemy import select, text
from sqlalchemy.engine import Engine

from app.models.lab import LabTemplateServiceBinding
from app.models.role_permission import Permission, Role, user_roles_table
from app.models.user import User
from app.services import lab_clinical_configuration_service as configuration
from app.services.lab_reporting import LabReportingService
from app.services.service_mapping import normalize_service_code
from tests._pg_admin_guard import is_local_admin_dsn

LAB = "/api/v1/lab"
TEMPLATE = "cbc_oak"


def provision_lab(engine: Engine, schema: str, runtime: Engine) -> None:
    """Grant the HTTP login just the lab operations in this local launch fixture."""
    database = engine.url.database or ""
    suffix = re.fullmatch(r"clinic_test_launch_([0-9a-f]{12})", database)
    role = runtime.url.username
    if (
        not suffix
        or schema != "public"
        or runtime.url.database != database
        or role != f"clinic_launch_web_{suffix[1]}"
        or not all(is_local_admin_dsn(str(e.url)) for e in (engine, runtime))
    ):
        raise ValueError("Expected the disposable local launch database")

    reads = """
        settings user_profiles user_preferences user_notification_settings
        lab_catalog_units lab_catalog_analytes lab_catalog_reference_ranges
        lab_report_templates lab_template_service_bindings lab_report_template_versions
        lab_report_sections lab_report_field_defs lab_clinical_configuration_versions
    """.split()
    additions = """
        lab_orders lab_order_tests lab_results lab_report_instances lab_report_values
        lab_report_workflow_events lab_specimens lab_specimen_assignments lab_specimen_events
        lab_report_creation_receipts lab_draft_mutation_receipts
        notification_deliveries notification_events
        lab_critical_communications lab_critical_communication_events
    """.split()
    updates = {
        "lab_report_instances": "status, updated_at, finalized_at, signer_snapshot, patient_snapshot",
        "lab_specimens": "status, revision, collected_at, received_at, accepted_at",
        "lab_critical_communications": "recipient_user_id, state, attempts, next_attempt_at, inbox_recorded_at, acknowledged_at, acknowledged_by_id, escalated_at",
    }
    clinical_inbox = {
        "equipment": "id, name, model",
        "lab_equipment_integration_profiles": "id, equipment_id, device_role",
        "lab_equipment_integration_profile_versions": (
            "id, profile_id, version_no, adapter_key, protocol_code, mapping_profile, "
            "simulator_validation_status, simulator_evidence_ref, physical_validation_status, "
            "physical_evidence_ref, created_at, status, clinical_approved_by_user_id"
        ),
    }
    tables = reads + additions + list(clinical_inbox)
    grantee = engine.dialect.identifier_preparer.quote_identifier(role)
    with engine.begin() as conn:
        safe = conn.execute(
            text("""
                SELECT current_database() = :database AND r.rolcanlogin
                  AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb)
                  AND (SELECT count(*) FROM pg_catalog.pg_class c
                       WHERE c.relnamespace = 'public'::regnamespace
                         AND c.relname = ANY(:tables) AND c.relrowsecurity
                         AND c.relowner <> r.oid) = :count
                FROM pg_catalog.pg_roles r WHERE r.rolname = :role
            """),
            {
                "database": database,
                "role": role,
                "tables": tables,
                "count": len(tables),
            },
        ).scalar_one_or_none()
        if safe is not True:
            raise ValueError("Expected migrated RLS tables and the non-owner test role")
        sql = conn.exec_driver_sql
        # The reviewer check must inspect authorship of draft edits.
        sql(
            f"GRANT SELECT (action, entity_type, entity_id, actor_user_id) ON public.audit_logs TO {grantee}"
        )
        for table in tables:
            columns = f" ({clinical_inbox[table]})" if table in clinical_inbox else ""
            sql(f"GRANT SELECT{columns} ON public.{table} TO {grantee}")
            sql(
                f"CREATE POLICY launch_lab_read ON public.{table} FOR SELECT TO {grantee} USING (true)"
            )
        for table in additions:
            sql(f"GRANT INSERT ON public.{table} TO {grantee}")
            sql(
                f"CREATE POLICY launch_lab_add ON public.{table} FOR INSERT TO {grantee} WITH CHECK (true)"
            )
            if not table.endswith("_receipts"):
                seq = sql(
                    f"SELECT pg_get_serial_sequence('public.{table}', 'id')"
                ).scalar()
                if seq:
                    sql(f"GRANT USAGE ON SEQUENCE {seq} TO {grantee}")
        # SELECT FOR NO KEY UPDATE locks the order during specimen allocation.
        sql(f"GRANT UPDATE (id) ON public.lab_orders TO {grantee}")
        sql(
            f"CREATE POLICY launch_lab_lock ON public.lab_orders FOR UPDATE TO {grantee} "
            "USING (true) WITH CHECK (false)"
        )
        for table, columns in updates.items():
            sql(f"GRANT UPDATE ({columns}) ON public.{table} TO {grantee}")
            sql(
                f"CREATE POLICY launch_lab_change ON public.{table} FOR UPDATE TO {grantee} USING (true)"
            )


def seed_lab(db, service, author, reviewer, *, critical=False):
    """Bootstrap the disposable clinic using the normal approval workflow."""
    db.flush()
    assert author.id != reviewer.id
    assert all(
        u.role == "Lab" and u.is_active and u.full_name for u in (author, reviewer)
    )
    admin = db.scalars(
        select(User)
        .where(User.role == "Admin", User.is_active.is_(True))
        .order_by(User.id)
    ).first()
    assert admin is not None
    grants = []
    for code in ("lab:review", "lab:release", "lab:qc"):
        grant = db.scalar(select(Permission).filter_by(codename=code))
        if grant is None:
            grant = Permission(name=code, codename=code)
        else:
            assert grant.is_active
        grants.append(grant)
    role = Role(
        name=f"synthetic_lab_review_{reviewer.id}",
        display_name="SYNTHETIC Lab reviewer",
        permissions=grants,
    )
    db.add(role)
    db.flush()
    db.execute(user_roles_table.insert().values(user_id=reviewer.id, role_id=role.id))
    draft = configuration.create_draft(
        db,
        configuration_snapshot={
            "method_instructions": [
                {
                    "method_code": "SYNTHETIC",
                    "method_version": "SYNTHETIC-1",
                    "language_code": "ru",
                    "instruction_text": "SYNTHETIC software rehearsal only.",
                    "source_ref": "clinic-document://synthetic/software-rehearsal",
                }
            ],
            "reference_intervals": [],
            "critical_values": [
                {
                    "rule_code": "SYNTHETIC-CRITICAL",
                    "analyte_code": "hgb",
                    "method_code": "SYNTHETIC",
                    "unit_code": "g_per_l",
                    "direction": "below",
                    "threshold": 135.5,
                    "source_ref": "test://critical",
                }
            ]
            if critical
            else [],
            "qc_rules": [],
            "not_applicable_reasons": {
                "reference_intervals": "Synthetic UI data without clinical ranges.",
                **(
                    {}
                    if critical
                    else {
                        "critical_values": "Synthetic UI data without clinical thresholds."
                    }
                ),
                "qc_rules": "Synthetic manual QC is recorded in the workflow.",
            },
        },
        primary_lab_physician_user_id=reviewer.id,
        substitute_lab_physician_user_id=author.id,
        actor=admin,
    )
    configuration.submit_for_approval(db, version_id=draft.id, actor=admin)
    approved = configuration.approve_version(db, version_id=draft.id, actor=reviewer)
    assert approved.status == "APPROVED" and approved.approved_by_user_id == reviewer.id

    reporting = LabReportingService(db)
    template = next(t for t in reporting.list_templates() if t.code == TEMPLATE)
    assert template.is_active and any(
        v.status == "PUBLISHED" for v in template.versions
    )
    if critical:
        published = next(v for v in template.versions if v.status == "PUBLISHED")
        draft = reporting.create_template_version(template.id, published.id)
        hgb = reporting._field_map(draft)["hgb"]
        hgb.analyte_code = "hgb"
        hgb.unit_code = "g_per_l"
        hgb.reference_mode = "static_text"
        db.commit()
        reporting.publish_template_version(draft.id)
    reporting.ensure_default_template_bindings()
    code = normalize_service_code(service.service_code or service.code)
    assert code
    binding = db.scalar(
        select(LabTemplateServiceBinding).filter_by(
            service_code=code, template_code=TEMPLATE
        )
    )
    if binding is None:
        db.add(
            LabTemplateServiceBinding(
                service_code=code,
                template_code=TEMPLATE,
                is_default=True,
                is_active=True,
            )
        )
        db.commit()
    else:
        assert binding.is_active and binding.is_default
    return template.id


def _accept_specimen(send, author, reviewer, report, allocation):
    specimen = send(
        author,
        "POST",
        f"{LAB}/orders/{report['order_id']}/specimens",
        {
            "request_id": str(uuid4()),
            "material_code": "synthetic-blood",
            "container_code": "synthetic-tube",
            "visit_service_ids": [allocation],
            "report_instance_ids": [report["id"]],
        },
    )
    for actor, action in (
        (author, "collect"),
        (reviewer, "receive"),
        (reviewer, "accept"),
    ):
        specimen = send(
            actor,
            "POST",
            f"{LAB}/specimens/{specimen['id']}/events",
            {
                "request_id": str(uuid4()),
                "expected_revision": specimen["revision"],
                "action": action,
            },
        )
    assert specimen["status"] == "accepted"
    assert report["id"] in specimen["report_instance_ids"]


def run_lab(
    send, author, reviewer, patient_id, visit_id, service_id, *, critical=False
):
    """Find a paid catalog service, release and read back the same report."""
    work = send(author, "POST", LAB + "/worklist/search", {"view": "actionable"})
    (item,) = [
        row
        for row in work["entries"]
        if row["patient_id"] == patient_id and row["visit_id"] == visit_id
    ]
    (detail,) = [
        line
        for line in item["service_details"]
        if line["id"] == service_id and not line["canceled"]
    ]
    allocation = detail["visit_service_id"]
    assert allocation and detail["code"]
    context = {
        "patient_id": patient_id,
        "visit_id": visit_id,
        "service_codes": [detail["code"]],
    }
    resolved = send(author, "POST", LAB + "/template-resolutions/resolve", context)
    assert detail["code"] in resolved["matched_service_codes"]
    template = resolved["default_template"]
    assert template["code"] == TEMPLATE and template["published_version_id"]
    report = send(
        author,
        "POST",
        LAB + "/report-instances",
        {
            **context,
            "visit_service_ids": [allocation],
            "template_id": template["id"],
            "template_version_id": template["published_version_id"],
            "order_id": item["order_id"],
        },
        key=str(uuid4()),
    )
    assert report["managed_release"] and report["status"] == "DRAFT"
    assert report["patient_id"] == patient_id and report["visit_id"] == visit_id
    assert report["order_id"]
    if item["order_id"] is not None:
        assert report["order_id"] == item["order_id"]

    _accept_specimen(send, author, reviewer, report, allocation)
    path = f"{LAB}/report-instances/{report['id']}"
    report = send(author, "GET", path)
    query = urlencode(
        {"expected_updated_at": report["updated_at"], "draft_request_id": str(uuid4())}
    )
    values = {"hgb": "135", "wbc": "5.2"}
    updates = [
        {"field_key": field, "value_text": value} for field, value in values.items()
    ]
    if critical:
        next(item for item in updates if item["field_key"] == "hgb")["method_code"] = (
            "SYNTHETIC"
        )
    saved = send(
        author,
        "POST",
        f"{path}/bulk-values?{query}",
        updates,
    )
    assert set(saved["updated_field_keys"]) == set(values)
    report = saved["instance"]
    report = send(
        reviewer,
        "POST",
        path + "/qc",
        {
            "expected_updated_at": report["updated_at"],
            "status": "accepted",
            "method": "SYNTHETIC",
            "series_ref": "SYNTHETIC-1",
        },
    )
    report = send(
        author,
        "POST",
        path + "/submit-review",
        {"expected_updated_at": report["updated_at"]},
    )
    assert report["status"] == "IN_REVIEW"
    assert "review" not in report["available_actions"]
    send(
        author,
        "POST",
        path + "/review",
        {"expected_updated_at": report["updated_at"]},
        expected=(403,),
    )
    report = send(reviewer, "GET", path)
    assert report["status"] == "IN_REVIEW"
    assert not report["release_holds"] and "review" in report["available_actions"]
    report = send(
        reviewer,
        "POST",
        path + "/review",
        {"expected_updated_at": report["updated_at"]},
    )
    assert report["status"] == "REVIEWED"
    assert "finalize" in report["available_actions"]
    released = send(
        reviewer,
        "POST",
        path + "/finalize",
        {"expected_updated_at": report["updated_at"]},
    )
    assert released["status"] == "FINALIZED" and released["finalized_at"]
    result = send(author, "GET", path)
    assert result["status"] == "FINALIZED"
    assert result["signer_snapshot"]["approver_name"] == reviewer.full_name
    actors = {e["kind"]: e["actor_user_id"] for e in result["workflow_events"]}
    assert actors["submitted"] == author.id
    assert actors["reviewed"] == actors["finalized"] == reviewer.id
    fields = {
        field["field_key"]: field["value_text"]
        for section in result["sections"]
        for field in section["fields"]
        if field["field_key"] in values
    }
    assert fields == values
    return result
