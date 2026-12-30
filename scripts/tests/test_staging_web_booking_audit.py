"""Browser-only staging role. Run the DB case on a fresh disposable fixture."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1]), *sys.path]):
    import provision_staging_web_booking as booking


class BrowserAudit(unittest.TestCase):
    def test_audit_is_not_a_general_read_or_append_grant(self):
        for tables in (
            booking.READ,
            booking.READ_COLUMNS,
            booking.APPEND,
            booking.BROWSER_READ,
            booking.BROWSER_APPEND,
            booking.BROWSER_UPDATE,
            booking.BROWSER_EMPTY,
        ):
            self.assertNotIn("user_audit_logs", tables)

    def test_reject_missing_or_unexpected_sequence(self):
        for name in (None, "public.other_id_seq", "other.user_audit_logs_id_seq"):
            with self.subTest(name=name):
                db = MagicMock()
                db.scalar.return_value = name
                with self.assertRaises(ValueError):
                    booking.grant_browser_lab_denials(db)
                db.exec_driver_sql.assert_not_called()

    def test_insert_and_returning_are_scoped_to_lab_denials(self):
        db = MagicMock()
        db.scalar.return_value = "public.user_audit_logs_id_seq"
        booking.grant_browser_lab_denials(db)
        statements = [call.args[0] for call in db.exec_driver_sql.call_args_list]
        grants = [sql for sql in statements if sql.startswith("GRANT")]
        self.assertEqual(len(grants), 3)
        self.assertIn(
            "GRANT SELECT (id, created_at) ON public.user_audit_logs TO staging_web_booking",
            grants,
        )
        self.assertIn(
            "GRANT USAGE ON SEQUENCE public.user_audit_logs_id_seq TO staging_web_booking",
            grants,
        )
        insert = next(sql for sql in grants if sql.startswith("GRANT INSERT ("))
        self.assertNotRegex(insert, r"\b(id|created_at)\b")
        policies = [sql for sql in statements if sql.startswith("CREATE POLICY")]
        self.assertEqual(len(policies), 2)
        for sql in policies:
            self.assertIn("action = 'ACCESS_DENIED' AND resource_type = 'lab'", sql)
            self.assertIn("TO staging_web_booking", sql)

    @unittest.skipUnless(
        os.getenv("LAB_BROWSER_AUDIT_TEST_URL"),
        "requires isolated synthetic PostgreSQL",
    )
    def test_disposable_role_rejects_other_events_and_audit_access(self):
        from sqlalchemy import create_engine
        from sqlalchemy.exc import ProgrammingError

        url = booking.make_url(os.environ["LAB_BROWSER_AUDIT_TEST_URL"])
        if (
            url.drivername != "postgresql+psycopg"
            or url.host != "127.0.0.1"
            or not url.port
            or url.port < 10240
            or url.database != booking.DATABASE
            or url.username != booking.OWNER
            or url.query
        ):
            self.fail("Expected a local disposable synthetic database")
        engine = create_engine(url, hide_parameters=True)
        self.addCleanup(engine.dispose)
        with engine.connect() as db:
            booking.check_fixture(db)
            # All changes, including the temporary role and policies, roll back.
            db.exec_driver_sql("CREATE ROLE staging_web_booking NOLOGIN")
            db.exec_driver_sql("SET LOCAL search_path = pg_catalog")
            booking.grant_browser_lab_denials(db)
            actor = db.exec_driver_sql("SELECT min(id) FROM public.users").scalar_one()
            self.assertIsNotNone(actor)
            db.exec_driver_sql(
                "INSERT INTO public.user_audit_logs "
                "(user_id, action, resource_type, request_id, session_id, created_at) "
                "VALUES (%s, 'ACCESS_DENIED', 'lab', 'SYNTHETIC-old', 'SYNTHETIC-old', "
                "now() - interval '1 day')",
                (actor,),
            )
            db.exec_driver_sql("SET LOCAL ROLE staging_web_booking")
            self.assertFalse(
                db.exec_driver_sql("SELECT id FROM public.user_audit_logs").all()
            )
            insert = (
                "INSERT INTO public.user_audit_logs "
                "(user_id, action, resource_type, request_id, session_id) "
                "VALUES (%s, %s, %s, 'SYNTHETIC-test', 'SYNTHETIC-test') RETURNING id, created_at"
            )
            row = db.exec_driver_sql(insert, (actor, "ACCESS_DENIED", "lab")).one()
            self.assertTrue(row.id and row.created_at)
            for sql, args in (
                (insert, (actor, "LOGIN", "lab")),
                (insert, (actor, "ACCESS_DENIED", "patients")),
                (insert, (actor, "ACCESS_DENIED", None)),
                (insert, (None, "ACCESS_DENIED", "lab")),
                ("INSERT INTO public.user_audit_logs (id) VALUES (0)", ()),
                ("SELECT description FROM public.user_audit_logs", ()),
                ("SELECT new_values FROM public.user_audit_logs", ()),
                ("UPDATE public.user_audit_logs SET action = 'LOGIN'", ()),
                ("DELETE FROM public.user_audit_logs", ()),
            ):
                with self.subTest(statement=sql, action=args[1:]):
                    with (
                        self.assertRaises(ProgrammingError) as raised,
                        db.begin_nested(),
                    ):
                        db.exec_driver_sql(sql, args)
                    self.assertEqual(raised.exception.orig.sqlstate, "42501")
