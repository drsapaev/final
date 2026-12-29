"""RQ-08 backend slice: the doctor's own today-panel must show every queue
the doctor OWNS, regardless of its queue_tag.

Defect (F-07 / plan RQ-08 result «врач видит положенные ему записи»):
``GET /doctor/{specialty}/queue/today`` scopes DailyQueue by
``specialist_id == doctor.id`` (ownership — D-5 world) but then subtracts
queues whose ``queue_tag`` is not in the hard-coded
``DOCTOR_QUEUE_ALLOWED_TAGS`` allow-list. Queue tags are free strings
chosen per service (``Service.queue_tag`` — e.g. ``cardiology_diagnostics``,
``cardio_echo``) or by profiles, so a doctor's own queue created by the
wizard (``registrar_wizard/_helpers.py`` creates one DailyQueue per unique
``service.queue_tag`` with ``specialist_id = visit.doctor_id``) is
invisible in the owner's panel: the doctor sees ``queue_exists: false``
while patients wait in a queue only they can serve.

Scope of this slice: visibility of OWNED queues in the doctor panel only.
RBAC, D-5 no-substitution 403, same-specialty collaboration and the
general-sentinel path are NOT changed; new-profile tag discovery,
frontend alias lists and ``wizardUtils.filterDoctorsForService`` remain a
separate child slice per the plan.

Disposable PostgreSQL: the module provisions its own scratch database
(rq08_check), runs ``alembic upgrade head`` against it and drops it at the
end. Skips (NOT_RUN, per plan P0) when no disposable PostgreSQL server is
reachable. SQLite is never a substitute here. Only synthetic data is used
(synthetic names/phones), no PHI/PII.
"""

from __future__ import annotations

import os
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path

import psycopg
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import sessionmaker

BACKEND_DIR = Path(__file__).resolve().parents[2]
SCRATCH_DB_PREFIX = "rq08_check"
SCRATCH_DB = f"{SCRATCH_DB_PREFIX}_{uuid.uuid4().hex[:12]}"

sys.path.insert(0, str(BACKEND_DIR))

from tests._pg_admin_guard import is_local_admin_dsn  # noqa: E402


def _candidate_admin_urls() -> list[str]:
    """Admin DSNs for scratch provisioning — LOCAL servers only."""
    urls: list[str] = []

    explicit = os.getenv("RQ08_PG_ADMIN_URL", "").strip()
    if explicit:
        urls.append(explicit)

    local_pw = os.getenv("LOCAL_PG_SUPERUSER_PASSWORD", "").strip()
    if local_pw:
        urls.append(f"postgresql://postgres:{local_pw}@localhost:5432/postgres")

    env_url = os.getenv("DATABASE_URL", "").strip()
    if env_url:
        u = make_url(env_url)
        # PR #3468 audit P1: a libpq DSN can carry a comma-separated
        # failover host list (netloc host or ?host= / ?hostaddr= query
        # params). EVERY possible endpoint — not just the first failover
        # target — must be local before scratch provisioning may run.
        if u.host and is_local_admin_dsn(env_url):
            urls.append(
                f"postgresql://{u.username}:{u.password}@{u.host}:{u.port}/postgres"
            )
        elif not u.host and is_local_admin_dsn(env_url):
            # Unix-socket DSN (userspace pgserver holder): the socket dir
            # travels in the query string; is_local_admin_dsn has verified
            # every endpoint of the (possibly multi-host) list is local.
            urls.append(env_url)

    return urls


def _scratch_url(admin_url: str) -> tuple[str, str]:
    """(psycopg conninfo, sqlalchemy URL) for the scratch database.

    Shape-agnostic: works for TCP (postgres:pw@localhost:5432/postgres)
    and unix-socket (?host=/dir) admin DSNs alike.
    """
    u = make_url(admin_url)
    return (
        str(u.set(drivername="postgresql", database=SCRATCH_DB)),
        str(u.set(drivername="postgresql+psycopg", database=SCRATCH_DB)),
    )


def _preprovisioned_local_url() -> str | None:
    """A pre-provisioned LOCAL disposable DATABASE_URL (CI service pattern),
    or None. Local-only guard: TCP loopback hosts, or a unix-socket
    directory (host carried in the query string — filesystem-local)."""
    env_url = os.getenv("DATABASE_URL", "").strip()
    u = make_url(env_url) if env_url else None
    if u is None:
        return None
    # PR #3468 audit P1: "host" in u.query is not a locality proof — the
    # query host may be a remote endpoint or a comma-separated failover
    # list with a remote tail. Every possible endpoint must be local.
    # (render_as_string(hide_password=False) keeps the 648a3a6 contract:
    # str(URL) would mask the password as *** and break credentialed DSNs.)
    if not is_local_admin_dsn(env_url):
        return None
    return (
        env_url
        if env_url.startswith("postgresql+psycopg")
        else u.set(drivername="postgresql+psycopg").render_as_string(
            hide_password=False
        )
    )


def _drop_scratch_quietly(admin_url: str) -> None:
    """Best-effort DROP of this process's run-unique scratch database.

    PR #3468 audit P2: provisioning failure paths must not leak the scratch
    database (a run-unique name can no longer be swept by the next run).
    """
    try:
        with psycopg.connect(admin_url, autocommit=True) as c:
            # WITH (FORCE) clears lingering connections (PG 13+), falling
            # back to the plain form on older servers.
            try:
                c.execute(f'DROP DATABASE IF EXISTS "{SCRATCH_DB}" WITH (FORCE)')
            except psycopg.errors.SyntaxError:
                c.execute(f'DROP DATABASE IF EXISTS "{SCRATCH_DB}"')
    except Exception:  # noqa: BLE001
        pass


@pytest.fixture(scope="module")
def pg_engine():
    """Disposable PostgreSQL engine (or skip — NOT_RUN per plan P0).

    Two supported sources, in priority order:
    1. ``RQ08_PG_ADMIN_URL`` — an ADMIN dsn on a local disposable server;
       the module provisions its own scratch database (rq08_check), runs
       ``alembic upgrade head`` and drops the database at the end (the
       cloud/local pattern, e.g. userspace pgserver). If provisioning
       fails for any reason, the fixture FALLS BACK to source 2 instead
       of erroring — a half-provisioned admin path must never mask a
       perfectly usable pre-provisioned disposable database.
    2. A pre-provisioned local ``DATABASE_URL`` (localhost/127.0.0.1/::1
       or unix socket) whose schema is already at alembic head — the CI
       pattern: the job provisions a disposable PostgreSQL service and
       runs ``alembic upgrade head`` BEFORE the test step (gate_d
       reference contract: the fixture ASSERTS the schema, never creates
       it). The module never creates or drops anything here.
    """
    admin_url = None
    last_error: Exception | None = None
    for candidate in _candidate_admin_urls():
        try:
            with psycopg.connect(candidate, connect_timeout=5, autocommit=True) as c:
                c.execute("SELECT 1")
            admin_url = candidate
            break
        except Exception as exc:  # noqa: BLE001
            last_error = exc

    sa_url: str | None = None
    if admin_url is not None:
        _conn, scratch_sa_url = _scratch_url(admin_url)
        try:
            with psycopg.connect(admin_url, autocommit=True) as c:
                # No pre-drop: the run-unique name cannot pre-exist (a collision would
                # take 2**48 parallel runs), and dropping a fixed name unconditionally
                # is exactly the cross-run hazard this fixture used to carry.
                c.execute(f'CREATE DATABASE "{SCRATCH_DB}"')

            env = dict(os.environ, DATABASE_URL=scratch_sa_url, TESTING="1")
            import subprocess  # noqa: E402

            r = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "alembic",
                    "-c",
                    "alembic.ini",
                    "upgrade",
                    "head",
                ],
                capture_output=True,
                text=True,
                cwd=str(BACKEND_DIR),
                env=env,
            )
            if r.returncode != 0:
                # Provisioning failed — fall back to the pre-provisioned
                # local DATABASE_URL (source 2) instead of erroring.
                print(
                    f"[rq08] scratch provisioning failed "
                    f"(rc={r.returncode}); falling back to pre-provisioned "
                    f"DATABASE_URL",
                    file=sys.stderr,
                )
            else:
                sa_url = scratch_sa_url
        except Exception as exc:  # noqa: BLE001
            print(
                f"[rq08] scratch provisioning failed ({exc!r}); falling "
                f"back to pre-provisioned DATABASE_URL",
                file=sys.stderr,
            )
        finally:
            # PR #3468 audit P2: when the scratch path is abandoned (any
            # pre-success failure — alembic rc != 0, exception, connection
            # loss), the run-unique scratch database must not leak: the
            # next run can no longer sweep it (the old fixed-name pre-drop
            # used to), so the drop happens here, before the fallback.
            if sa_url is None:
                _drop_scratch_quietly(admin_url)

    if sa_url is None:
        sa_url = _preprovisioned_local_url()
        if sa_url is None:
            pytest.skip(
                "disposable PostgreSQL unavailable — RQ-08 PG acceptance "
                f"NOT_RUN (last error: {last_error})"
            )

    engine = create_engine(sa_url, future=True)
    try:
        with engine.connect() as conn:
            version = conn.execute(
                text("select version_num from alembic_version")
            ).scalar()
        if not version:
            pytest.skip(
                "DATABASE_URL points at a local PostgreSQL without an alembic "
                "schema — provision it with 'alembic upgrade head' first; the "
                "fixture never creates schemas on a pre-provisioned database"
            )

        yield engine
    finally:
        # PR #3468 audit P2: covers pre-yield exits too (the schema skip
        # above raises before the old post-yield teardown was reached).
        engine.dispose()
        if admin_url is not None and sa_url.split("?", 1)[0].endswith(SCRATCH_DB):
            _drop_scratch_quietly(admin_url)


@contextmanager
def _isolated_test_session(pg_engine):
    # mutmut repeats the suite against the same pre-provisioned database.
    # Fixture helpers and the endpoint commit through this shared session.
    with pg_engine.connect() as connection:
        outer = connection.begin()
        try:
            with sessionmaker(
                bind=connection, future=True, join_transaction_mode="create_savepoint"
            )() as session:
                yield session
        finally:
            if not outer.is_active:
                raise AssertionError("RQ-08 escaped the isolated test transaction")
            outer.rollback()


@pytest.fixture
def pg_session(pg_engine):
    with _isolated_test_session(pg_engine) as session:
        yield session


@pytest.fixture
def pg_client(pg_session):
    """TestClient wired to the disposable PostgreSQL session."""
    from app.api.deps import get_db
    from app.main import app

    def override_get_db():
        try:
            yield pg_session
        finally:
            pass

    app.dependency_overrides[get_db] = override_get_db
    with TestClient(app) as test_client:
        yield test_client
    app.dependency_overrides.clear()


def _headers_for(user) -> dict[str, str]:
    from tests.conftest import mint_access_token

    return {"Authorization": f"Bearer {mint_access_token(user)}"}


def _doctor_with_user(pg_session, *, specialty: str, label: str):
    """Synthetic doctor: own User account + own active Doctor profile."""
    from app.core.security import get_password_hash
    from app.models.clinic import Doctor
    from app.models.user import User

    user = pg_session.query(User).filter(User.username == f"rq08_{label}").first()
    if user is None:
        user = User(
            username=f"rq08_{label}",
            email=f"rq08-{label}@synthetic.test",
            full_name=f"RQ-08 Doctor {label}",
            hashed_password=get_password_hash("rq08-synthetic-pw"),
            role="Doctor",
            is_active=True,
        )
        pg_session.add(user)
        pg_session.flush()
    doctor = pg_session.query(Doctor).filter(Doctor.user_id == user.id).first()
    if doctor is None:
        doctor = Doctor(
            user_id=user.id,
            specialty=specialty,
            cabinet=f"RQ08-{label}",
            active=True,
        )
        pg_session.add(doctor)
        pg_session.commit()
    pg_session.refresh(user)
    pg_session.refresh(doctor)
    return user, doctor


def _patient(pg_session, label: str):
    from app.models.patient import Patient

    patient = Patient(
        first_name="RQ08",
        last_name=f"Synthetic{label}",
        phone=f"+9989000000{label}",
    )
    pg_session.add(patient)
    pg_session.commit()
    pg_session.refresh(patient)
    return patient


def _owned_queue(pg_session, doctor, *, queue_tag: str | None, number: int, label: str):
    """DailyQueue owned by this doctor (specialist_id match) + one entry."""
    from app.crud.clinic import clinic_today
    from app.models.online_queue import DailyQueue, OnlineQueueEntry

    queue = DailyQueue(
        day=clinic_today(pg_session),
        specialist_id=doctor.id,
        queue_tag=queue_tag,
        active=True,
    )
    pg_session.add(queue)
    pg_session.commit()
    pg_session.refresh(queue)
    patient = _patient(pg_session, label)
    entry = OnlineQueueEntry(
        queue_id=queue.id,
        number=number,
        patient_id=patient.id,
        patient_name=f"{patient.last_name} {patient.first_name}",
        phone=patient.phone,
        source="registrar",
        status="waiting",
    )
    pg_session.add(entry)
    pg_session.commit()
    pg_session.refresh(entry)
    return queue, entry


# ===================== fail-first: owned queues with
# ===================== profile/service tags (RED before the fix)


def test_committed_queue_does_not_survive_a_test_session(pg_engine):
    from app.models.online_queue import DailyQueue

    for _attempt in range(2):
        with _isolated_test_session(pg_engine) as session:
            _, doctor = _doctor_with_user(
                session, specialty="cardiology", label="isolated"
            )
            queue, _entry = _owned_queue(
                session,
                doctor,
                queue_tag="cardiology_diagnostics",
                number=11,
                label="Isolated",
            )
            queue_id = queue.id
        with pg_engine.connect() as check:
            assert (
                check.scalar(select(DailyQueue.id).where(DailyQueue.id == queue_id))
                is None
            )


def test_own_queue_with_profile_tag_visible(pg_client, pg_session):
    """cardiology_diagnostics is the seeded cardiology profile tag
    (characterization pins) yet it is NOT in DOCTOR_QUEUE_ALLOWED_TAGS —
    the doctor must still see their own queue."""
    user, doctor = _doctor_with_user(
        pg_session, specialty="cardiology", label="proftag"
    )
    queue, entry = _owned_queue(
        pg_session,
        doctor,
        queue_tag="cardiology_diagnostics",
        number=11,
        label="Proftag",
    )

    response = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["queue_exists"] is True, (
        "RQ-08 defect: the doctor's own queue is hidden because its "
        f"queue_tag is not in the hardcoded allow-list (tag={queue.queue_tag!r})"
    )
    assert queue.id in (body.get("queue_ids") or [body.get("queue_id")])
    numbers = [e["number"] for e in body["entries"]]
    assert entry.number in numbers


def test_own_queue_with_fully_custom_tag_visible(pg_client, pg_session):
    """An arbitrary custom tag (free string on the service) must not hide
    the queue the doctor owns."""
    user, doctor = _doctor_with_user(pg_session, specialty="cardiology", label="custom")
    queue, entry = _owned_queue(
        pg_session,
        doctor,
        queue_tag="cardio_echo",
        number=12,
        label="Custom",
    )

    response = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert (
        body["queue_exists"] is True
    ), f"RQ-08 defect: owned queue with custom tag {queue.queue_tag!r} hidden"
    numbers = [e["number"] for e in body["entries"]]
    assert entry.number in numbers


def test_new_specialty_own_custom_tag_visible(pg_client, pg_session):
    """A NEW supported specialty (neurology) with a profile tag 'neuro':
    the fallback allow-list is ['neurology'], the profile tag differs —
    the doctor must still see their own queue without code changes."""
    user, doctor = _doctor_with_user(pg_session, specialty="neurology", label="neuro")
    queue, entry = _owned_queue(
        pg_session,
        doctor,
        queue_tag="neuro",
        number=13,
        label="Neuro",
    )

    response = pg_client.get(
        "/api/v1/doctor/neurology/queue/today",
        headers=_headers_for(user),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert (
        body["queue_exists"] is True
    ), f"RQ-08 defect: new-specialty owned queue hidden (tag={queue.queue_tag!r})"
    numbers = [e["number"] for e in body["entries"]]
    assert entry.number in numbers


# ===================== regression pins (expected GREEN before AND after)


def test_own_queue_legacy_hardcoded_tag_still_visible(pg_client, pg_session):
    """The legacy allow-listed tag keeps working (no regression)."""
    user, doctor = _doctor_with_user(pg_session, specialty="cardiology", label="legacy")
    queue, entry = _owned_queue(
        pg_session, doctor, queue_tag="cardio", number=14, label="Legacy"
    )

    response = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["queue_exists"] is True
    numbers = [e["number"] for e in body["entries"]]
    assert entry.number in numbers


def test_own_queue_null_tag_still_visible(pg_client, pg_session):
    """NULL-tag owned queues were reachable via the legacy fallback — pin it."""
    user, doctor = _doctor_with_user(
        pg_session, specialty="cardiology", label="nulltag"
    )
    queue, entry = _owned_queue(
        pg_session, doctor, queue_tag=None, number=15, label="Nulltag"
    )

    response = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["queue_exists"] is True
    numbers = [e["number"] for e in body["entries"]]
    assert entry.number in numbers


def test_colleague_custom_tag_queue_not_leaked(pg_client, pg_session):
    """Ownership scoping is untouched: a same-specialty colleague's queue
    (custom tag) never appears in the caller's panel — D-5 contract."""
    _doctor_with_user(pg_session, specialty="cardiology", label="leakera")
    user_b, doctor_b = _doctor_with_user(
        pg_session, specialty="cardiology", label="leakerb"
    )
    queue_b, entry_b = _owned_queue(
        pg_session,
        doctor_b,
        queue_tag="cardio_echo",
        number=16,
        label="Leakb",
    )

    response = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user_b),
    )
    assert response.status_code == 200, response.text
    body = response.json()
    # doctor B DOES see their own custom-tag queue…
    assert body["queue_exists"] is True
    numbers = [e["number"] for e in body["entries"]]
    assert entry_b.number in numbers

    # …and doctor A (own profile, no queues) sees nothing of B's.
    from app.models.user import User

    user_a = pg_session.query(User).filter(User.username == "rq08_leakera").first()
    response_a = pg_client.get(
        "/api/v1/doctor/cardiology/queue/today",
        headers=_headers_for(user_a),
    )
    assert response_a.status_code == 200, response_a.text
    body_a = response_a.json()
    assert body_a["queue_exists"] is False, "colleague queue leaked into A's panel"
    assert body_a["entries"] == []
