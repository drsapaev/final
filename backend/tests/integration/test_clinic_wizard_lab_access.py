"""Only explicit individual laboratory grants from the wizard are reversible here."""

from app.models.role_permission import Permission, PermissionAuditLog
from app.models.user import User


def test_lab_setup_grant_revoke_and_reassign(client, db_session, auth_headers, admin_user):
    staff = User(
        username="lab_wizard", email="lab_wizard@example.org", role="Lab",
        full_name="Synthetic Lab", hashed_password="disabled", is_active=True,
    )
    qc = db_session.query(Permission).filter_by(codename="lab:qc").first()
    if not qc:
        qc = Permission(codename="lab:qc", name="Synthetic QC", is_active=True)
        db_session.add(qc)
    db_session.add(staff)
    db_session.commit()
    base = "/api/v1/admin/permissions/users"
    data = dict(user_id=staff.id, permission_id=qc.id, override_type="grant", reason="clinic_wizard_lab")

    def grant(**changes):
        return client.post(f"{base}/permission-override", headers=auth_headers, json=data | changes)

    def read():
        response = client.get(
            f"{base}/{staff.id}/permissions?use_cache=false", headers=auth_headers
        )
        assert response.status_code == 200, response.text
        return response.json()

    def revoke(identity, permission, user):
        return client.delete(
            f"{base}/{user}/permission-override/{identity}?permission_id={permission}",
            headers=auth_headers,
        )

    assert grant(user_id=admin_user.id).status_code == 409
    assert grant(override_type="deny").status_code == 409
    assert read()["lab_grants"] == []
    created = grant()
    assert created.status_code == 200, created.text
    identity = created.json()["override_id"]
    assert read()["lab_grants"] == [{"permission_id": qc.id, "override_id": identity}]
    assert "lab:qc" in read()["permissions"]
    assert grant().status_code == 409
    assert revoke(identity, qc.id, admin_user.id).status_code == 409
    assert revoke(identity, qc.id + 1, staff.id).status_code == 409
    assert revoke(identity, qc.id, staff.id).status_code == 200
    assert "lab:qc" not in read()["permissions"]
    assert read()["lab_grants"] == []
    second = grant()
    assert second.status_code == 200
    assert revoke(identity, qc.id, staff.id).status_code == 409
    assert "lab:qc" in read()["permissions"]
    assert revoke(second.json()["override_id"], qc.id, staff.id).status_code == 200
    older = grant(reason="manual")
    assert older.status_code == 200
    assert read()["lab_grants"] == []
    assert revoke(older.json()["override_id"], qc.id, staff.id).status_code == 409
    audit = db_session.query(PermissionAuditLog).filter_by(
        target_id=staff.id, permission_id=qc.id, user_id=admin_user.id,
        reason="clinic_wizard_lab",
    ).order_by(PermissionAuditLog.id)
    assert [row.action for row in audit] == ["grant", "revoke", "grant", "revoke"]
