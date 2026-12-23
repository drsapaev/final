"""Allow an unfinished lab report to pin the approved configuration once."""

from alembic import op

revision = "0114_lab_draft_bind_guard"
down_revision = "0113_lab_current_main_merge"
branch_labels = None
depends_on = None

_POSTGRES_GUARD = """
CREATE OR REPLACE FUNCTION public.enforce_lab_report_managed_release()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
    IF OLD.managed_release IS DISTINCT FROM NEW.managed_release
       OR OLD.clinical_configuration_version_id IS DISTINCT FROM NEW.clinical_configuration_version_id THEN
        -- Only a one-way adoption of an unfinished report is allowed. The
        -- application locks the report and the selected approved version.
        IF NOT (
            NEW.managed_release IS TRUE
            AND OLD.clinical_configuration_version_id IS NULL
            AND NEW.clinical_configuration_version_id IS NOT NULL
            AND OLD.status IN ('DRAFT', 'IN_PROGRESS', 'READY')
            AND NEW.status = CASE WHEN OLD.status = 'READY' THEN 'IN_PROGRESS' ELSE OLD.status END
            AND NEW.patient_id IS NOT DISTINCT FROM OLD.patient_id
            AND NEW.visit_id IS NOT DISTINCT FROM OLD.visit_id
            AND NEW.order_id IS NOT DISTINCT FROM OLD.order_id
            AND NEW.template_id IS NOT DISTINCT FROM OLD.template_id
            AND NEW.template_version_id IS NOT DISTINCT FROM OLD.template_version_id
            AND NEW.supersedes_instance_id IS NOT DISTINCT FROM OLD.supersedes_instance_id
            AND EXISTS (
                SELECT 1 FROM public.lab_clinical_configuration_versions AS approved
                WHERE approved.id = NEW.clinical_configuration_version_id
                  AND approved.status = 'APPROVED'
                  AND approved.approved_at IS NOT NULL
                  AND approved.primary_lab_physician_user_id IS NOT NULL
            )
            AND EXISTS (
                SELECT 1 FROM public.lab_report_template_versions AS template
                WHERE template.id = OLD.template_version_id
                  AND template.status IN ('PUBLISHED', 'ARCHIVED')
                  AND template.published_at IS NOT NULL
            )
        ) THEN
            RAISE EXCEPTION 'Laboratory draft binding requires an approved configuration and unchanged report identity';
        END IF;
    END IF;
    IF NEW.managed_release AND NEW.status = 'FINALIZED' AND OLD.status <> 'REVIEWED' THEN
        RAISE EXCEPTION 'Managed laboratory release requires a reviewed report';
    END IF;
    RETURN NEW;
END;
$$;
"""

_PREVIOUS_POSTGRES_GUARD = """
CREATE OR REPLACE FUNCTION public.enforce_lab_report_managed_release()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.managed_release IS DISTINCT FROM NEW.managed_release THEN
        RAISE EXCEPTION 'Laboratory report release mode is fixed at creation';
    END IF;
    IF NEW.managed_release AND NEW.status = 'FINALIZED' AND OLD.status <> 'REVIEWED' THEN
        RAISE EXCEPTION 'Managed laboratory release requires a reviewed report';
    END IF;
    RETURN NEW;
END;
$$;
"""


def upgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        op.execute(_POSTGRES_GUARD)


def downgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        op.execute(_PREVIOUS_POSTGRES_GUARD)
