"""OpenAPI contract checks for critical clinic API flows."""

import ast
import warnings
from pathlib import Path

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from app.main import app

HTTP_ROUTE_METHODS = {"get", "post", "put", "patch", "delete"}
ENDPOINTS_DIR = Path(__file__).resolve().parents[1] / "app" / "api" / "v1" / "endpoints"


def _get_openapi_schema(client: TestClient) -> dict:
    response = client.get("/openapi.json")
    assert response.status_code == 200
    return response.json()


def test_openapi_schema_not_fallback_and_has_paths(client: TestClient) -> None:
    schema = _get_openapi_schema(client)

    assert schema.get("openapi", "").startswith("3.")
    assert schema.get("info", {}).get("title")
    assert isinstance(schema.get("paths"), dict)
    # Protect against accidental minimal/fallback schema generation in CI.
    assert len(schema["paths"]) >= 100


def test_openapi_emr_workspace_exposes_lab_assessment_and_observation_date(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    workspace = schema["paths"]["/api/v1/v2/emr/{visit_id}/workspace"]["get"]
    response = workspace["responses"]["200"]["content"]["application/json"]["schema"]
    assert response["$ref"] == "#/components/schemas/WorkspaceOut"

    components = schema["components"]["schemas"]
    value = components["WorkspaceLabValue"]["properties"]
    assert "evaluation_status" in value
    assert {option["type"] for option in value["abnormal"]["anyOf"]} == {
        "boolean",
        "null",
    }
    assert {"$ref": "#/components/schemas/WorkspaceLabComparison"} in value[
        "comparison"
    ]["anyOf"]
    comparison = components["WorkspaceLabComparison"]
    assert "observed_on" in comparison["required"]
    assert comparison["properties"]["observed_on"]["format"] == "date"


def test_openapi_cashier_refund_requires_a_durable_operation_id(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/cashier/payments/{payment_id}/refund"]["post"]
    body_ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
    request = schema["components"]["schemas"][body_ref.rsplit("/", 1)[1]]
    assert "client_request_id" in request["required"]
    assert request["properties"]["client_request_id"]["format"] == "uuid"


def test_openapi_legacy_qr_service_cancellation_documents_conflict(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/queue/online-entry/{entry_id}/cancel-service"][
        "post"
    ]
    response = operation["responses"]["409"]["content"]["application/json"]["schema"]
    assert response["required"] == ["detail"]
    assert response["properties"]["detail"] == {"type": "string"}


def test_openapi_legacy_billing_payment_requires_a_durable_operation_id(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/billing/payments"]["post"]
    body_ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
    request = schema["components"]["schemas"][body_ref.rsplit("/", 1)[1]]
    assert "client_request_id" in request["required"]
    assert request["properties"]["client_request_id"]["format"] == "uuid"
    assert {value["type"] for value in request["properties"]["amount"]["anyOf"]} == {
        "number",
        "string",
    }
    assert "409" in operation["responses"]


@pytest.mark.parametrize("action", ("add", "use"))
def test_openapi_manual_deposit_requires_a_durable_operation_id(
    client: TestClient, action: str
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"][f"/api/v1/force-majeure/deposits/{action}"]["post"]
    body_ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"]
    request = schema["components"]["schemas"][body_ref.rsplit("/", 1)[1]]
    assert "client_request_id" in request["required"]
    assert request["properties"]["client_request_id"]["format"] == "uuid"
    assert "409" in operation["responses"]


def test_openapi_registrar_benefit_approval_takes_identifiers_and_returns_exact_money(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/discount-benefits/benefits/encounter/apply"][
        "post"
    ]
    components = schema["components"]["schemas"]
    request_ref = operation["requestBody"]["content"]["application/json"]["schema"][
        "$ref"
    ]
    request = components[request_ref.rsplit("/", 1)[1]]
    assert (
        set(request["required"])
        == set(request["properties"])
        == {"invoice_id", "patient_benefit_id"}
    )
    assert request["additionalProperties"] is False
    assert operation["security"]
    assert set(operation["responses"]) == {"200", "401", "403", "409", "422", "503"}
    response_ref = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]["$ref"]
    response = components[response_ref.rsplit("/", 1)[1]]
    for field in ("gross_total", "benefit_total", "total_amount"):
        assert response["properties"][field]["type"] == "string"


def test_openapi_notification_templates_document_error_and_update_contract(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]
    create = paths["/api/v1/notifications/templates"]["post"]
    update = paths["/api/v1/notifications/templates/{template_id}"]["put"]
    for operation in (create, update):
        responses = operation["responses"]
        assert {"200", "409", "422", "500", "503"} <= responses.keys()
        conflict = responses["409"]["content"]["application/json"]["schema"]
        assert conflict["properties"]["detail"]["type"] == "string"

    assert "404" in update["responses"]
    create_validation = create["responses"]["422"]["content"]["application/json"][
        "schema"
    ]
    assert create_validation["properties"]["detail"]["type"] == "array"
    update_validation = update["responses"]["422"]["content"]["application/json"][
        "schema"
    ]
    assert len(update_validation["oneOf"]) == 2

    update_schema = schema["components"]["schemas"]["NotificationTemplateUpdate"]
    assert not update_schema.get("required")
    for field in ("name", "type", "channel", "template", "is_active"):
        assert update_schema["properties"][field]["type"] != "null"
        assert "anyOf" not in update_schema["properties"][field]
        assert "default" not in update_schema["properties"][field]
    assert {
        option["type"] for option in update_schema["properties"]["subject"]["anyOf"]
    } == {
        "string",
        "null",
    }

    send_description = paths["/api/v1/notifications/send"]["post"]["description"]
    assert "не подтверждает доставку" in send_description
    assert "не отправляется" in send_description


def test_openapi_admin_public_booking_settings_contract(client: TestClient) -> None:
    schema = _get_openapi_schema(client)
    path = "/api/v1/admin/public-booking-settings"
    get_operation = schema["paths"][path]["get"]
    put_operation = schema["paths"][path]["put"]

    assert get_operation["operationId"] == "admin_get_public_booking_settings"
    assert put_operation["operationId"] == "admin_update_public_booking_settings"
    assert {"200", "503"}.issubset(get_operation["responses"])
    assert {"200", "409", "422", "503"}.issubset(put_operation["responses"])
    assert get_operation.get("security") or schema.get("security")

    components = schema["components"]["schemas"]
    assert set(components["PublicBookingMode"]["enum"]) == {
        "confirmed_appointment",
        "registrar_request",
    }
    update_schema = components["PublicBookingSettingsUpdate"]
    assert (
        update_schema["properties"]["booking_horizon_days"]["anyOf"][0]["maximum"]
        == 365
    )
    assert update_schema["properties"]["service_ids"]["maxItems"] == 500
    assert update_schema["properties"]["doctor_ids"]["maxItems"] == 500
    output_schema = components["PublicBookingSettingsOut"]
    assert {"is_enabled", "is_ready", "services", "doctors"}.issubset(
        output_schema["required"]
    )


def test_openapi_patient_booking_service_allowlist_contract(client: TestClient) -> None:
    schema = _get_openapi_schema(client)
    path = "/api/v1/telegram/mini-app/booking/services"
    operation = schema["paths"][path]["post"]

    assert operation["operationId"] == "telegram_mini_app_list_booking_services"
    assert {"200", "400", "403", "422", "503"}.issubset(operation["responses"])
    assert "requestBody" in operation

    components = schema["components"]["schemas"]
    success_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    assert success_schema["$ref"].rsplit("/", 1)[-1] == "PublicBookingServiceIdsOut"
    assert (
        components["PublicBookingServiceIdsOut"]["properties"]["service_ids"]["type"]
        == "array"
    )

    for status_code in ("400", "403", "503"):
        error_schema = operation["responses"][status_code]["content"][
            "application/json"
        ]["schema"]
        assert error_schema["$ref"].rsplit("/", 1)[-1] == "PublicBookingServiceErrorOut"


def test_openapi_patient_booking_preview_service_selection_errors(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = (
        "/api/v1/patients/booking/preview",
        "/api/v1/patients/booking",
        "/api/v1/telegram/mini-app/appointments/preview",
    )

    def refs(value: object) -> set[str]:
        if isinstance(value, dict):
            found = {value["$ref"]} if isinstance(value.get("$ref"), str) else set()
            return found.union(*(refs(item) for item in value.values()))
        if isinstance(value, list):
            return set().union(*(refs(item) for item in value))
        return set()

    for path in paths:
        response = schema["paths"][path]["post"]["responses"]["422"]
        response_refs = refs(response)
        assert (
            "#/components/schemas/PublicBookingServiceSelectionErrorOut"
            in response_refs
        )
        assert (
            "#/components/schemas/PublicBookingRequestValidationErrorOut"
            in response_refs
        )

    error_codes = schema["components"]["schemas"][
        "PublicBookingServiceSelectionErrorDetail"
    ]["properties"]["code"]["enum"]
    assert set(error_codes) == {
        "service_ids_invalid",
        "service_ids_duplicate",
        "service_not_found_or_inactive",
        "service_incompatible_with_doctor",
        "department_not_found",
        "service_incompatible_with_department",
    }


def test_openapi_telegram_mini_app_booking_requests_are_patient_scoped_and_private(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]
    create = paths["/api/v1/telegram/mini-app/booking-requests"]["post"]
    list_requests = paths["/api/v1/telegram/mini-app/booking-requests/list"]["post"]

    assert create["operationId"] == "telegram_mini_app_create_booking_request"
    assert {"201", "401", "403", "409", "422", "429"}.issubset(create["responses"])
    assert create.get("security")
    body_schema = create["requestBody"]["content"]["application/json"]["schema"]
    assert body_schema["$ref"].rsplit("/", 1)[-1] == "PublicBookingRequestCreate"
    idempotency = next(
        parameter
        for parameter in create["parameters"]
        if parameter.get("name") == "Idempotency-Key"
    )
    assert idempotency["in"] == "header"
    assert idempotency["required"] is True

    create_response = create["responses"]["201"]["content"]["application/json"][
        "schema"
    ]
    assert (
        create_response["$ref"].rsplit("/", 1)[-1] == "PublicBookingRequestMiniAppOut"
    )
    output_fields = schema["components"]["schemas"]["PublicBookingRequestMiniAppOut"][
        "properties"
    ]
    assert not {"id", "patient_id", "appointment_id"}.intersection(output_fields)

    assert list_requests["operationId"] == "telegram_mini_app_list_booking_requests"
    assert list_requests.get("security")
    list_response = list_requests["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    assert (
        list_response["$ref"].rsplit("/", 1)[-1] == "PublicBookingRequestMiniAppListOut"
    )


def test_doctor_experience_is_published_in_admin_and_doctor_info_contracts(
    client: TestClient,
) -> None:
    components = _get_openapi_schema(client)["components"]["schemas"]
    admin_doctor = components["app__schemas__clinic__DoctorOut"]["properties"]
    assert "experience_years" in admin_doctor
    assert "experience_years" in components["DoctorCreate"]["properties"]
    assert "experience_years" in components["DoctorUpdate"]["properties"]
    assert "experience_years" in components["DoctorInfoResponse"]["properties"]
    for schema_name in ("DoctorCreate", "DoctorUpdate"):
        experience_schema = components[schema_name]["properties"]["experience_years"]
        integer_variants = [
            variant
            for variant in experience_schema.get("anyOf", [])
            if variant.get("type") == "integer"
        ]
        assert len(integer_variants) == 1
        assert integer_variants[0]["maximum"] == 100


def test_doctor_professional_category_is_typed_in_admin_contracts(
    client: TestClient,
) -> None:
    components = _get_openapi_schema(client)["components"]["schemas"]
    admin_doctor = components["app__schemas__clinic__DoctorOut"]["properties"]
    assert "professional_category" in admin_doctor

    expected_values = {"third", "second", "first", "highest"}
    for schema_name in ("DoctorCreate", "DoctorUpdate"):
        schema = components[schema_name]
        assert "professional_category" in schema["properties"]
        assert "professional_category" not in schema.get("required", [])
        category_schema = schema["properties"]["professional_category"]
        enum_values = {
            value
            for branch in category_schema.get("anyOf", [category_schema])
            for value in branch.get("enum", [])
        }
        assert enum_values == expected_values


def test_openapi_admin_queue_directions_read_contract(client: TestClient) -> None:
    schema = _get_openapi_schema(client)
    path = "/api/v1/queue/admin/directions"
    operation = schema["paths"][path]["get"]

    assert operation["operationId"] == "getAdminQueueDirections"
    assert (
        operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"]
        == "#/components/schemas/AdminQueueDirectionsResponse"
    )

    components = schema["components"]["schemas"]
    booking_target = components["AdminDirectionBookingTarget"]["properties"]
    owner_type = booking_target["owner_type"]
    assert set(owner_type.get("enum", [])) == {"doctor", "resource"}
    assert "owner_id" in booking_target

    direction_properties = components["AdminQueueDirection"]["properties"]
    assert "public_availability" in direction_properties
    assert "permanent_address_exists" in direction_properties
    assert "precreate_by_tag" in direction_properties
    assert "allowed_next_actions" in direction_properties
    assert not {"patient_id", "patient_name", "phone"}.intersection(
        direction_properties
    )


def test_openapi_ai_v2_medical_responses_require_doctor_confirmation(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    response = schema["components"]["schemas"]["AIResponse"]
    assert {
        "requires_doctor_confirmation",
        "decision_boundary",
        "ai_notice",
    }.issubset(response["required"])
    assert response["properties"]["requires_doctor_confirmation"]["const"] is True
    assert response["properties"]["decision_boundary"]["const"] == "suggestion_only"
    assert response["properties"]["ai_notice"]["minLength"] == 1

    for path in (
        "analyze-complaints",
        "suggest-icd10",
        "differential-diagnosis",
        "interpret-lab",
        "analyze-skin",
        "analyze-ecg",
        "symptom-check",
        "analyze-document",
        "drug-interaction",
    ):
        operation = schema["paths"][f"/api/v1/ai/v2/{path}"]["post"]
        model_ref = operation["responses"]["200"]["content"]["application/json"][
            "schema"
        ]["$ref"]
        assert model_ref == "#/components/schemas/AIResponse"


@pytest.mark.parametrize(
    ("path", "method"),
    [
        ("/api/v1/auth/login", "post"),
        ("/api/v1/auth/me", "get"),
        ("/api/v1/queue/qr-tokens/{token}/info", "get"),
        ("/api/v1/queue/join/start", "post"),
        ("/api/v1/queue/join/complete", "post"),
        ("/api/v1/registrar/records/actions", "post"),
        ("/api/v1/payments/init", "post"),
        ("/api/v1/payments/invoice/create", "post"),
        ("/api/v1/payments/{payment_id}", "get"),
        ("/api/v1/telegram/mini-app/onboarding/requests", "post"),
        ("/api/v1/telegram/mini-app/onboarding/status", "post"),
        ("/api/v1/telegram/onboarding/requests", "get"),
        ("/api/v1/telegram/onboarding/analytics/summary", "get"),
        ("/api/v1/telegram/onboarding/requests/export", "get"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/search-patients", "post"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/link-existing", "post"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/create-patient", "post"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/request-more-info", "post"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/reject", "post"),
        ("/api/v1/public-site/clinic", "get"),
        ("/api/v1/public-site/services", "get"),
        ("/api/v1/public-site/services/{slug}", "get"),
        ("/api/v1/public-site/categories", "get"),
        ("/api/v1/public-site/doctors", "get"),
        ("/api/v1/public-site/doctors/{slug}", "get"),
        ("/api/v1/public-site/availability", "get"),
        ("/api/v1/health", "get"),
    ],
)
def test_openapi_contains_critical_routes(
    client: TestClient,
    path: str,
    method: str,
) -> None:
    schema = _get_openapi_schema(client)
    assert path in schema["paths"], f"Missing route in OpenAPI: {path}"
    method_message = f"Missing method in OpenAPI: {method.upper()} {path}"
    assert method in schema["paths"][path], method_message


def test_openapi_documents_public_site_detail_not_found_contract(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    components = schema["components"]["schemas"]

    for path in (
        "/api/v1/public-site/services/{slug}",
        "/api/v1/public-site/doctors/{slug}",
    ):
        operation = schema["paths"][path]["get"]
        assert (
            operation["responses"]["404"]["content"]["application/json"]["schema"][
                "$ref"
            ]
            == "#/components/schemas/PublicSiteNotFoundOut"
        )

    not_found = components["PublicSiteNotFoundOut"]
    assert not_found["required"] == ["detail"]
    detail_ref = not_found["properties"]["detail"]["$ref"]
    detail_name = detail_ref.rsplit("/", maxsplit=1)[-1]
    detail = components[detail_name]
    assert detail["required"] == ["code"]
    assert detail["properties"]["code"]["const"] == "public_content_not_found"


def test_openapi_public_booking_availability_contract_is_read_only_and_redacted(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    path = "/api/v1/public-site/availability"
    operation = schema["paths"][path]["get"]
    assert operation["operationId"] == "public_site_get_booking_availability"
    assert {"200", "404", "422", "503"}.issubset(operation["responses"])
    assert not operation.get("security")
    for status in ("200", "404", "503"):
        assert (
            operation["responses"][status]["headers"]["Cache-Control"]["schema"][
                "example"
            ]
            == "no-store"
        )

    parameters = {item["name"]: item for item in operation["parameters"]}
    assert set(parameters) == {"service_slug", "doctor_slug", "date"}
    assert all(
        item["in"] == "query" and item["required"] for item in parameters.values()
    )

    response_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    assert (
        response_schema["$ref"] == "#/components/schemas/PublicBookingAvailabilityOut"
    )
    output = schema["components"]["schemas"]["PublicBookingAvailabilityOut"]
    assert set(output["properties"]) == {
        "date",
        "timezone",
        "settings_version",
        "slots",
    }
    assert output["properties"]["timezone"]["const"] == "Asia/Tashkent"
    assert output["properties"]["settings_version"]["type"] == "integer"
    assert output["properties"]["slots"]["items"]["format"] == "time"
    assert not {"doctor_id", "service_id", "patient_id", "appointment_id"}.intersection(
        output["properties"]
    )


def test_openapi_documents_admin_media_preview_storage_and_doctor_options(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]

    preview = paths["/api/v1/admin/public-site/media/{media_id}/preview"]["get"]
    preview_content = preview["responses"]["200"]["content"]
    assert {"image/jpeg", "image/png", "image/webp"}.issubset(preview_content)
    assert "404" in preview["responses"]
    assert "503" in preview["responses"]

    storage_check = paths["/api/v1/admin/public-site/media/storage-check"]["post"]
    ready_ref = storage_check["responses"]["200"]["content"]["application/json"][
        "schema"
    ]["$ref"]
    assert ready_ref.endswith("/PublicSiteMediaStorageReadyOut")
    assert "503" in storage_check["responses"]

    doctor_options = paths["/api/v1/services/admin/doctors"]["get"]
    doctor_ref = doctor_options["responses"]["200"]["content"]["application/json"][
        "schema"
    ]["items"]["$ref"]
    doctor_schema = schema["components"]["schemas"][doctor_ref.rsplit("/", 1)[1]]
    assert "display_name" in doctor_schema["properties"]


def test_openapi_queue_join_contract_has_request_and_responses(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/queue/join/complete"]["post"]

    assert "requestBody" in operation
    assert operation["requestBody"].get("required") is True
    assert "responses" in operation
    assert any(code in operation["responses"] for code in ("200", "201", "400", "422"))


def test_openapi_documents_online_booking_policy_and_cutoff_contract(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    components = schema["components"]["schemas"]

    status_schema = schema["paths"]["/api/v1/online-queue/status"]["get"]["responses"][
        "200"
    ]["content"]["application/json"]["schema"]
    assert status_schema["$ref"].endswith("/QueueStatusCheck")
    status_contract = components["QueueStatusCheck"]
    assert {"queue_end_time", "policy_version"}.issubset(status_contract["required"])
    assert status_contract["properties"]["policy_version"]["enum"] == [
        "legacy",
        "daily_online_issuances_v1",
    ]
    assert any(
        branch.get("type") == "null"
        for branch in status_contract["properties"]["queue_end_time"]["anyOf"]
    )

    qr_schema = schema["paths"]["/api/v1/online-queue/qrcode"]["post"]["responses"][
        "200"
    ]["content"]["application/json"]["schema"]
    qr_contract = components[qr_schema["$ref"].rsplit("/", 1)[-1]]
    assert {"end_time", "policy_version"}.issubset(qr_contract["required"])

    settings_body = schema["paths"]["/api/v1/admin/queue/settings"]["put"][
        "requestBody"
    ]["content"]["application/json"]["schema"]
    settings_contract = components[settings_body["$ref"].rsplit("/", 1)[-1]]
    assert settings_contract["properties"]["auto_close_time"]["pattern"] == (
        r"^(?:[01]\d|2[0-3]):[0-5]\d$"
    )


def test_openapi_documents_separate_queue_length_and_online_quota_facts(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    components = schema["components"]["schemas"]

    status_ref = schema["paths"]["/api/v1/online-queue/status"]["get"]["responses"][
        "200"
    ]["content"]["application/json"]["schema"]["$ref"]
    status_contract = components[status_ref.rsplit("/", 1)[-1]]
    assert {
        "queue_length",
        "max_online_entries",
        "online_issued_count",
        "online_bookings_remaining",
        "policy_version",
    }.issubset(status_contract["required"])
    for nullable_field in (
        "max_online_entries",
        "online_issued_count",
        "online_bookings_remaining",
    ):
        assert any(
            branch.get("type") == "null"
            for branch in status_contract["properties"][nullable_field]["anyOf"]
        )

    qr_contract = components["QRTokenInfoResponse"]
    assert {
        "max_online_entries",
        "online_issued_count",
        "online_bookings_remaining",
    }.issubset(qr_contract["properties"])

    admin_ref = schema["paths"]["/api/v1/admin/queue-status"]["get"]["responses"][
        "200"
    ]["content"]["application/json"]["schema"]["items"]["$ref"]
    admin_contract = components[admin_ref.rsplit("/", 1)[-1]]
    assert {
        "queue_id",
        "queue_length",
        "policy_version",
        "online_issued_count",
        "online_bookings_remaining",
    }.issubset(admin_contract["required"])

    limits_ref = schema["paths"]["/api/v1/admin/queue-limits"]["get"]["responses"][
        "200"
    ]["content"]["application/json"]["schema"]["items"]["$ref"]
    limits_contract = components[limits_ref.rsplit("/", 1)[-1]]
    assert {
        "queue_length",
        "policy_version",
        "online_issued_count",
        "online_bookings_remaining",
    }.issubset(limits_contract["required"])
    assert limits_contract["properties"]["policy_version"]["enum"] == [
        "legacy",
        "daily_online_issuances_v1",
        "mixed",
    ]


def test_openapi_queue_cabinet_response_exposes_typed_owner_fields(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/admin/queues/cabinet-info"]["get"]
    response_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]["items"]
    response_name = response_schema["$ref"].rsplit("/", 1)[-1]
    cabinet_response = schema["components"]["schemas"][response_name]

    assert {
        "owner_type",
        "owner_id",
        "owner_name",
        "owner_default_cabinet",
        "queue_resource_id",
    }.issubset(cabinet_response["required"])
    assert cabinet_response["properties"]["owner_type"]["enum"] == [
        "doctor",
        "resource",
    ]

    single_operation = schema["paths"]["/api/v1/admin/queues/{queue_id}/cabinet-info"][
        "get"
    ]
    single_response = single_operation["responses"]["200"]["content"][
        "application/json"
    ]["schema"]
    assert single_response["$ref"] == f"#/components/schemas/{response_name}"


def test_openapi_queue_profile_binding_preview_and_conflict_are_typed(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]
    components = schema["components"]["schemas"]

    preview = paths["/api/v1/queues/profiles/{profile_key}/impact-preview"]["post"]
    request_schema = preview["requestBody"]["content"]["application/json"]["schema"]
    assert request_schema["$ref"] == "#/components/schemas/QueueProfileUpdate"
    preview_schema = preview["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    assert preview_schema["$ref"] == (
        "#/components/schemas/QueueProfileUpdateImpactPreview"
    )
    for status in ("401", "403", "404"):
        error_schema = preview["responses"][status]["content"]["application/json"][
            "schema"
        ]
        assert error_schema["$ref"] == "#/components/schemas/QueueProfileHttpError"
    preview_contract = components["QueueProfileUpdateImpactPreview"]
    assert {
        "current",
        "proposed",
        "links",
        "changed_binding_fields",
        "blocked_fields",
        "can_update",
    }.issubset(preview_contract["required"])
    links_ref = preview_contract["properties"]["links"]["$ref"]
    links_contract = components[links_ref.rsplit("/", 1)[-1]]
    assert {
        "active_public_addresses",
        "active_doctors",
        "active_queue_resources",
        "department_services",
    }.issubset(links_contract["required"])

    update = paths["/api/v1/queues/profiles/{profile_key}"]["put"]
    conflict_schema = update["responses"]["409"]["content"]["application/json"][
        "schema"
    ]
    conflict_refs = {
        branch["$ref"]
        for branch in conflict_schema.get("anyOf", conflict_schema.get("oneOf", []))
        if "$ref" in branch
    }
    assert "#/components/schemas/QueueProfileBindingConflictResponse" in conflict_refs
    conflict_contract = components["QueueProfileBindingConflictResponse"]
    assert "detail" in conflict_contract["required"]


def test_openapi_queue_profile_binding_409_variants_are_typed(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    components = schema["components"]["schemas"]

    profile_update = schema["paths"]["/api/v1/queues/profiles/{profile_key}"]["put"]
    response_schema = profile_update["responses"]["409"]["content"]["application/json"][
        "schema"
    ]
    conflict_refs = {
        branch["$ref"]
        for branch in response_schema.get("anyOf", response_schema.get("oneOf", []))
        if "$ref" in branch
    }
    assert conflict_refs == {
        "#/components/schemas/QueueProfileBindingConflictResponse",
        "#/components/schemas/QueueProfileBindingChangedResponse",
        "#/components/schemas/QueueProfilePublicationConflictResponse",
    }

    publication_detail_ref = components["QueueProfilePublicationConflictResponse"][
        "properties"
    ]["detail"]["$ref"]
    publication_detail = components[publication_detail_ref.rsplit("/", 1)[-1]]
    assert publication_detail["properties"]["reason"]["const"] == (
        "profile_publication_blocked"
    )
    assert publication_detail["properties"]["code"]["enum"] == [
        "profile_inactive",
        "profile_unpublished",
        "profile_unavailable",
        "mixed_direction_targets",
        "ambiguous_profile_target",
        "no_bookable_owner",
    ]
    assert set(publication_detail["required"]) == {"reason", "code", "message"}

    stale_detail = components["QueueProfileBindingChangedResponse"]["properties"][
        "detail"
    ]["$ref"]
    stale_contract = components[stale_detail.rsplit("/", 1)[-1]]
    assert stale_contract["properties"]["reason"]["const"] == "profile_binding_changed"
    assert "message" in stale_contract["required"]
    assert "stale_fields" in stale_contract["properties"]

    provision = schema["paths"][
        "/api/v1/queue/admin/directions/{profile_key}/public-address/provision"
    ]["post"]
    assert (
        provision["responses"]["409"]["content"]["application/json"]["schema"]["$ref"]
        == "#/components/schemas/QueueProfileBindingChangedResponse"
    )

    doctor_update = schema["paths"]["/api/v1/admin/doctors/{doctor_id}"]["put"]
    assert (
        doctor_update["responses"]["409"]["content"]["application/json"]["schema"][
            "$ref"
        ]
        == "#/components/schemas/QueueProfileBindingChangedResponse"
    )


def test_openapi_queue_profile_parent_repair_is_typed_and_admin_scoped(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]
    components = schema["components"]["schemas"]

    preview = paths["/api/v1/queues/profiles/{profile_key}/parent-repair-preview"][
        "get"
    ]
    preview_response = preview["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    assert preview_response["$ref"] == (
        "#/components/schemas/QueueProfileParentRepairPreview"
    )
    preview_model = components["QueueProfileParentRepairPreview"]
    assert {
        "current_availability_state",
        "parent_references",
        "target",
        "proposed_availability_state",
        "links",
        "service_scope_confirmation_required",
        "public_access_confirmation_required",
        "can_apply",
    }.issubset(preview_model["required"])
    assert "security" in preview

    apply = paths["/api/v1/queues/profiles/{profile_key}/parent-repair"]["post"]
    request_schema = apply["requestBody"]["content"]["application/json"]["schema"]
    assert request_schema["$ref"] == (
        "#/components/schemas/QueueProfileParentRepairApplyRequest"
    )
    request_model = components["QueueProfileParentRepairApplyRequest"]
    assert request_model["properties"]["reason_code"]["const"] == (
        "resolve_parent_conflict_to_own_key"
    )
    assert request_model["properties"]["confirm_target"]["const"] is True
    result_schema = apply["responses"]["200"]["content"]["application/json"]["schema"]
    assert result_schema["$ref"] == (
        "#/components/schemas/QueueProfileParentRepairResult"
    )
    for status_code in ("404", "409"):
        error_schema = apply["responses"][status_code]["content"]["application/json"][
            "schema"
        ]
        assert error_schema["$ref"] == (
            "#/components/schemas/QueueProfileParentRepairErrorResponse"
        )


def test_openapi_doctor_queue_workflow_exposes_canonical_ids(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    components = schema["components"]["schemas"]

    queue_response = schema["paths"]["/api/v1/doctor/{specialty}/queue/today"]["get"][
        "responses"
    ]["200"]["content"]["application/json"]["schema"]
    assert queue_response["$ref"].endswith("/DoctorQueueTodayResponse")
    queue_contract = components["DoctorQueueTodayResponse"]
    entry_ref = queue_contract["properties"]["entries"]["items"]["$ref"]
    entry_contract = components[entry_ref.rsplit("/", 1)[-1]]
    assert {"patient_id", "visit_id"}.issubset(entry_contract["properties"])
    assert {"patient_id", "visit_id"}.issubset(entry_contract["required"])

    start_response = schema["paths"]["/api/v1/doctor/queue/{entry_id}/start-visit"][
        "post"
    ]["responses"]["200"]["content"]["application/json"]["schema"]
    assert start_response["$ref"].endswith("/DoctorQueueStartVisitResponse")
    start_contract = components["DoctorQueueStartVisitResponse"]
    assert {"patient_id", "visit_id"}.issubset(start_contract["properties"])
    assert {"patient_id", "visit_id"}.issubset(start_contract["required"])


def test_openapi_payment_invoice_requires_positive_patient_reference(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/payments/invoice/create"]["post"]
    request_schema = operation["requestBody"]["content"]["application/json"]["schema"]
    request_name = request_schema["$ref"].rsplit("/", 1)[-1]
    request_contract = schema["components"]["schemas"][request_name]

    assert "patient_info" in request_contract["required"]
    patient_ref = request_contract["properties"]["patient_info"]["$ref"]
    patient_ref_name = patient_ref.rsplit("/", 1)[-1]
    patient_contract = schema["components"]["schemas"][patient_ref_name]

    assert patient_contract["required"] == ["patient_id"]
    assert set(patient_contract["properties"]) == {"patient_id"}
    assert patient_contract["properties"]["patient_id"]["exclusiveMinimum"] == 0


def test_openapi_pending_invoice_exposes_backend_owned_settlement_state(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/payments/invoices/pending"]["get"]
    response_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    response_name = response_schema["items"]["$ref"].rsplit("/", 1)[-1]
    response_contract = schema["components"]["schemas"][response_name]

    assert {
        "provider",
        "payment_method",
        "paid_amount",
        "remaining_amount",
        "available_actions",
        "online_payment_block_reason",
    }.issubset(response_contract["required"])
    provider_types = {
        item.get("type")
        for item in response_contract["properties"]["provider"]["anyOf"]
    }
    assert provider_types == {"string", "null"}
    action_ref = response_contract["properties"]["available_actions"]["items"]["$ref"]
    action_contract = schema["components"]["schemas"][action_ref.rsplit("/", 1)[-1]]
    assert action_contract["properties"]["action"]["const"] == ("start_online_payment")
    assert action_contract["required"] == ["action", "provider"]


def test_openapi_patient_appointment_history_is_an_explicit_list(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/patients/{patient_id}/appointments"]["get"]
    response_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]

    assert response_schema["type"] == "array"
    item_schema_name = response_schema["items"]["$ref"].rsplit("/", 1)[-1]
    item_schema = schema["components"]["schemas"][item_schema_name]
    assert set(item_schema["properties"]) == {
        "id",
        "appointment_date",
        "appointment_time",
        "department",
        "doctor_id",
        "status",
        "notes",
    }
    assert set(item_schema["required"]) == {"id", "appointment_date", "status"}


def test_openapi_qr_token_info_exposes_join_read_contract(client: TestClient) -> None:
    schema = _get_openapi_schema(client)
    operation = schema["paths"]["/api/v1/queue/qr-tokens/{token}/info"]["get"]
    response_schema = operation["responses"]["200"]["content"]["application/json"][
        "schema"
    ]
    schema_name = response_schema["$ref"].rsplit("/", 1)[-1]
    properties = schema["components"]["schemas"][schema_name]["properties"]

    for field_name in (
        "selectable_specialists",
        "queue_active",
        "allowed",
        "status",
        "message",
        "start_time",
        "end_time",
        "current_time",
        "policy_version",
        "minutes_until_open",
        "opens_at_datetime",
        "countdown_text",
    ):
        assert field_name in properties
    assert properties["policy_version"]["anyOf"][0]["enum"] == [
        "legacy",
        "daily_online_issuances_v1",
    ]
    assert properties["minutes_until_open"]["anyOf"][0]["type"] == "integer"


def test_openapi_telegram_onboarding_contract_has_stable_operation_ids(
    client: TestClient,
) -> None:
    schema = _get_openapi_schema(client)
    expected_operations = {
        ("/api/v1/telegram/mini-app/onboarding/requests", "post"): (
            "telegram_mini_app_submit_patient_onboarding_request"
        ),
        ("/api/v1/telegram/mini-app/onboarding/status", "post"): (
            "telegram_mini_app_read_patient_onboarding_status"
        ),
        ("/api/v1/telegram/onboarding/requests", "get"): (
            "telegram_registrar_list_patient_onboarding_requests"
        ),
        ("/api/v1/telegram/onboarding/analytics/summary", "get"): (
            "telegram_registrar_patient_onboarding_analytics_summary"
        ),
        ("/api/v1/telegram/onboarding/requests/export", "get"): (
            "telegram_registrar_export_patient_onboarding_requests_csv"
        ),
        ("/api/v1/telegram/onboarding/requests/{request_id}/search-patients", "post"): (
            "telegram_registrar_search_patient_onboarding_candidates"
        ),
        ("/api/v1/telegram/onboarding/requests/{request_id}/link-existing", "post"): (
            "telegram_registrar_link_existing_patient_onboarding_request"
        ),
        ("/api/v1/telegram/onboarding/requests/{request_id}/create-patient", "post"): (
            "telegram_registrar_create_patient_from_onboarding_request"
        ),
        (
            "/api/v1/telegram/onboarding/requests/{request_id}/request-more-info",
            "post",
        ): ("telegram_registrar_request_more_info_onboarding_request"),
        ("/api/v1/telegram/onboarding/requests/{request_id}/reject", "post"): (
            "telegram_registrar_reject_patient_onboarding_request"
        ),
    }

    for (path, method), operation_id in expected_operations.items():
        operation = schema["paths"][path][method]
        assert operation["operationId"] == operation_id
        assert "responses" in operation
        assert "payment_id" not in str(operation)
        assert "diagnosis" not in str(operation).lower()


def test_openapi_has_no_duplicate_operation_id_warnings() -> None:
    app.openapi_schema = None
    with warnings.catch_warnings(record=True) as captured:
        warnings.simplefilter("always")
        app.openapi()

    duplicate_messages = [
        str(item.message)
        for item in captured
        if "Duplicate Operation ID" in str(item.message)
    ]
    duplicate_message = "\n".join(
        ["Duplicate OpenAPI operation IDs found:", *duplicate_messages]
    )
    assert not duplicate_messages, duplicate_message


def _decorator_route(decorator: ast.expr) -> tuple[str, str] | None:
    if not isinstance(decorator, ast.Call):
        return None
    if not isinstance(decorator.func, ast.Attribute):
        return None
    if decorator.func.attr not in HTTP_ROUTE_METHODS:
        return None

    if decorator.args:
        first_arg = decorator.args[0]
        if isinstance(first_arg, ast.Constant) and isinstance(first_arg.value, str):
            return decorator.func.attr.upper(), first_arg.value

    for keyword in decorator.keywords:
        if keyword.arg != "path":
            continue
        if isinstance(keyword.value, ast.Constant) and isinstance(
            keyword.value.value, str
        ):
            return decorator.func.attr.upper(), keyword.value.value

    return None


def _route_parts(route: str) -> list[str]:
    stripped = route.strip("/")
    return stripped.split("/") if stripped else []


def _is_shadowed_static_route(previous_route: str, current_route: str) -> bool:
    previous_parts = _route_parts(previous_route)
    current_parts = _route_parts(current_route)
    if len(previous_parts) != len(current_parts):
        return False

    saw_previous_param = False
    for previous_part, current_part in zip(previous_parts, current_parts, strict=False):
        if previous_part == current_part:
            continue
        if (
            previous_part.startswith("{")
            and previous_part.endswith("}")
            and not current_part.startswith("{")
        ):
            saw_previous_param = True
            continue
        return False

    return saw_previous_param


def test_fastapi_static_routes_are_declared_before_same_shape_parameter_routes() -> (
    None
):
    """A later static route can be swallowed by an earlier same-shape path parameter."""

    shadow_messages: list[str] = []

    for endpoint_file in sorted(ENDPOINTS_DIR.glob("*.py")):
        tree = ast.parse(
            endpoint_file.read_text(encoding="utf-8"),
            filename=str(endpoint_file),
        )
        routes: list[tuple[int, str, str]] = []

        for node in ast.walk(tree):
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for decorator in node.decorator_list:
                route = _decorator_route(decorator)
                if route is not None:
                    method, route_path = route
                    routes.append((decorator.lineno, method, route_path))

        routes.sort()
        for index, (line_number, method, route_path) in enumerate(routes):
            for previous_line, previous_method, previous_route_path in routes[:index]:
                if method != previous_method:
                    continue
                if not _is_shadowed_static_route(previous_route_path, route_path):
                    continue
                shadow_messages.append(
                    f"{endpoint_file}:{line_number}: {method} {route_path} "
                    f"is shadowed by {previous_route_path} at {previous_line}"
                )

    shadow_message = "\n".join(
        ["Static routes declared after parameter routes:", *shadow_messages]
    )
    assert not shadow_messages, shadow_message


def test_published_fastapi_routes_do_not_shadow_static_paths_across_routers() -> None:
    """Router include order must not hide static paths behind earlier path parameters."""

    published_routes: list[tuple[int, str, str, str]] = []
    for route_index, route in enumerate(app.routes):
        if not isinstance(route, APIRoute):
            continue
        for method in sorted(route.methods or []):
            if method in {"HEAD", "OPTIONS"}:
                continue
            published_routes.append((route_index, method, route.path, route.name))

    shadow_messages: list[str] = []
    for index, method, route_path, route_name in published_routes:
        for (
            previous_index,
            previous_method,
            previous_route_path,
            previous_route_name,
        ) in published_routes:
            if previous_index >= index:
                break
            if method != previous_method:
                continue
            if not _is_shadowed_static_route(previous_route_path, route_path):
                continue
            shadow_messages.append(
                f"{index}: {method} {route_path} ({route_name}) is shadowed by "
                f"{previous_route_path} ({previous_route_name}) at {previous_index}"
            )

    shadow_message = "\n".join(
        ["Published static routes shadowed by app order:", *shadow_messages]
    )
    assert not shadow_messages, shadow_message


def test_openapi_user_create_publishes_catalog_503_and_price_bounds(
    client: TestClient,
) -> None:
    """Codex round-8 P2 evidence (user_management 503 + price bound/scale)."""
    schema = _get_openapi_schema(client)

    operation = schema["paths"]["/api/v1/users/users"]["post"]
    assert operation["operationId"] == "create_user_api_v1_users_users_post"

    # The Doctor-onboarding catalog guard returns 503 when the specialty
    # catalog is unavailable — generated consumers must be able to model
    # the configured failure via the shared ServiceUnavailableDetail.
    assert "503" in operation["responses"]
    response_schema = operation["responses"]["503"]["content"]["application/json"][
        "schema"
    ]
    assert response_schema["$ref"].rsplit("/", 1)[-1] == "ServiceUnavailableDetail"

    # doctors.price_default is Numeric(10, 2): the contract must publish
    # both the upper bound (le -> maximum) and the two-decimal scale
    # (validate_price_precision -> multipleOf).
    price_schema = schema["components"]["schemas"]["DoctorProfileCreate"]["properties"][
        "price_default"
    ]
    number_branch = next(
        branch for branch in price_schema["anyOf"] if branch.get("type") == "number"
    )
    assert number_branch["maximum"] == 99999999.99
    assert number_branch["minimum"] == 0.0
    assert price_schema["multipleOf"] == 0.01

    # Codex round-10 P2: `multipleOf` is ignored for string instances and
    # `maximum` only binds the number branch — the string branch must carry
    # its own pattern pinned to the Numeric(10, 2) precision so every
    # schema-valid payload survives Pydantic's range/scale validation.
    string_branch = next(
        branch for branch in price_schema["anyOf"] if branch.get("type") == "string"
    )
    assert string_branch["pattern"] == r"^[+]?[0-9]{1,8}(\.[0-9]{1,2})?$"


def test_openapi_nurse_workplace_assignments_publish_domain_errors(
    client: TestClient,
) -> None:
    """NURSE-V2 N2-2 review P2 (PR #3333): 400/404/409 are part of the
    canonical admin contract — the generated clients (backend/openapi.json
    -> frontend api.ts) must describe the responses the service actually
    returns instead of a bare 201/422 (or 200/422) surface.

    Review P2, round 2 (PR #3333): the FULL runtime surface is
    200/201 + 400/401/403/404/409/422 — 401 (no JWT) and 403 (not Admin /
    deactivated Admin with an unexpired JWT) are proven at runtime by
    test_nurse_workplace_endpoints.py, so the drift between the runtime
    auth-error contract and what openapi.json publishes is pinned here
    with exact status-code sets per operation."""

    schema = _get_openapi_schema(client)
    base = "/api/v1/admin/nurse-workplace-assignments"

    create_operation = schema["paths"][base]["post"]
    assert {"201", "400", "401", "403", "404", "409", "422"} <= set(
        create_operation["responses"]
    )

    list_operation = schema["paths"][base]["get"]
    assert {"200", "401", "403", "422"} <= set(list_operation["responses"])

    get_operation = schema["paths"][f"{base}/{{assignment_id}}"]["get"]
    assert {"200", "401", "403", "404", "422"} <= set(get_operation["responses"])

    deactivate_operation = schema["paths"][f"{base}/{{assignment_id}}/deactivate"][
        "post"
    ]
    assert {"200", "401", "403", "404", "409", "422"} <= set(
        deactivate_operation["responses"]
    )

    # Every published domain error carries the typed {"detail": ...} body
    # (NurseWorkplaceErrorDetail) — the same convention as the 503/409
    # detail models on the admin-doctors / user-management surfaces. The
    # round-2 401/403 publications reuse the same model (the auth failures
    # also surface as HTTPException {"detail": ...} bodies).
    for operation in (
        create_operation,
        list_operation,
        get_operation,
        deactivate_operation,
    ):
        for code in ("400", "401", "403", "404", "409"):
            if code not in operation["responses"]:
                continue
            error_schema = operation["responses"][code]["content"]["application/json"][
                "schema"
            ]
            assert error_schema["$ref"].rsplit("/", 1)[-1] == (
                "NurseWorkplaceErrorDetail"
            )

    detail_contract = schema["components"]["schemas"]["NurseWorkplaceErrorDetail"]
    assert set(detail_contract["required"]) == {"detail"}
    assert detail_contract["properties"]["detail"]["type"] == "string"


def test_openapi_nurse_serving_publishes_domain_and_auth_errors(
    client: TestClient,
) -> None:
    """NURSE-V2 N2-3: the serving plane's error contract is published.

    The runtime proves every code (test_nurse_serving_endpoints.py:
    401 anonymous / 403 wrong role + deactivated Nurse + no assignment /
    400 boundary / 404 entity / 409 claim conflicts); the published
    OpenAPI must describe them so generated consumers model the real
    surface — the N2-2 review-round-2/3 discipline.
    """
    schema = _get_openapi_schema(client)
    base = "/api/v1/nurse/serving"

    workplaces = schema["paths"][f"{base}/workplaces"]["get"]
    assert {"200", "401", "403"} <= set(workplaces["responses"])

    entries = schema["paths"][f"{base}/queue-resources/{{queue_resource_id}}/entries"][
        "get"
    ]
    assert {"200", "401", "403", "404"} <= set(entries["responses"])

    call_next = schema["paths"][
        f"{base}/queue-resources/{{queue_resource_id}}/call-next"
    ]["post"]
    assert {"200", "401", "403", "404"} <= set(call_next["responses"])

    start = schema["paths"][
        f"{base}/queue-resources/{{queue_resource_id}}/entries/{{entry_id}}/start"
    ]["post"]
    assert {"200", "400", "401", "403", "404"} <= set(start["responses"])

    create_execution = schema["paths"][
        f"{base}/queue-resources/{{queue_resource_id}}/executions"
    ]["post"]
    assert {"200", "201", "400", "401", "403", "404", "409"} <= set(
        create_execution["responses"]
    )

    complete = schema["paths"][f"{base}/executions/{{execution_id}}/complete"]["post"]
    assert {"200", "400", "401", "403", "404", "409"} <= set(complete["responses"])

    incomplete = schema["paths"][f"{base}/executions/{{execution_id}}/incomplete"][
        "post"
    ]
    assert {"200", "400", "401", "403", "404", "409"} <= set(incomplete["responses"])

    no_show = schema["paths"][
        f"{base}/queue-resources/{{queue_resource_id}}/entries/{{entry_id}}/no-show"
    ]["post"]
    assert {"200", "400", "401", "403", "404", "409"} <= set(no_show["responses"])

    entry_incomplete = schema["paths"][
        f"{base}/queue-resources/{{queue_resource_id}}/entries/{{entry_id}}/incomplete"
    ]["post"]
    assert {"200", "400", "401", "403", "404", "409"} <= set(
        entry_incomplete["responses"]
    )

    # N2-3 follow-up (N2-5 §8): the drain-recovery discovery read.
    draining = schema["paths"][f"{base}/draining-executions"]["get"]
    assert {"200", "401", "403"} <= set(draining["responses"])

    # Every published error on every operation carries the typed
    # {"detail": ...} body, including both station-read 404 variants.
    operations = (
        workplaces,
        entries,
        call_next,
        start,
        create_execution,
        complete,
        incomplete,
        no_show,
        entry_incomplete,
        draining,
    )
    for operation in operations:
        for code in ("400", "401", "403", "404", "409"):
            if code not in operation["responses"]:
                continue
            error_schema = operation["responses"][code]["content"]["application/json"][
                "schema"
            ]
            if operation is entries and code == "404":
                assert len(error_schema["anyOf"]) == 2
                assert {item["$ref"] for item in error_schema["anyOf"]} == {
                    "#/components/schemas/NurseInactiveQueueDetail",
                    "#/components/schemas/NurseServingErrorDetail",
                }
            else:
                assert error_schema["$ref"].rsplit("/", 1)[-1] == "NurseServingErrorDetail"

    inactive = schema["components"]["schemas"]["NurseInactiveQueueDetail"]
    assert set(inactive["required"]) == {"detail", "queue_resource_id"}
    assert inactive["properties"]["detail"]["type"] == "string"
    assert inactive["properties"]["queue_resource_id"]["type"] == "integer"
    assert inactive["properties"]["code"]["const"] == "station_queue_inactive"
    assert inactive["properties"]["code"]["default"] == "station_queue_inactive"

    detail_contract = schema["components"]["schemas"]["NurseServingErrorDetail"]
    assert set(detail_contract["required"]) == {"detail"}
    assert detail_contract["properties"]["detail"]["type"] == "string"


def test_openapi_lab_universal_integration_contract(client: TestClient) -> None:
    schema = _get_openapi_schema(client)
    paths = schema["paths"]
    components = schema["components"]["schemas"]

    analyzer_import = paths["/api/v1/lab/imports/analyzer"]["post"]
    analyzer_preview = paths["/api/v1/lab/imports/analyzer/preview"]["post"]
    for operation in (analyzer_import, analyzer_preview):
        assert {"200", "413", "422"} <= set(operation["responses"])
        request_body = operation["requestBody"]
        assert request_body["required"] is True
        request_schema = request_body["content"]["application/json"]["schema"]
        assert request_schema["additionalProperties"] is False
        assert request_schema["required"] == [
            "profile_version_id",
            "report_instance_id",
            "message",
        ]
        assert request_schema["properties"]["profile_version_id"]["minimum"] == 1
        assert request_schema["properties"]["report_instance_id"]["minimum"] == 1
        assert request_schema["properties"]["message"]["writeOnly"] is True
        assert request_schema["properties"]["message"]["maxLength"] == 1_000_000
        assert request_schema["properties"]["expected_updated_at"]["anyOf"][-1] == {
            "type": "null"
        }

        for status_code in ("413", "422"):
            error_schema = operation["responses"][status_code]["content"][
                "application/json"
            ]["schema"]
            assert error_schema["$ref"].rsplit("/", 1)[-1] == (
                "AnalyzerImportErrorResponse"
            )

        response = operation["responses"]["200"]["content"]["application/json"][
            "schema"
        ]
        assert response["$ref"].rsplit("/", 1)[-1] == "LabImportBatchOut"

    clinical_versions = paths["/api/v1/clinic/lab-clinical-configurations"]["get"][
        "responses"
    ]["200"]["content"]["application/json"]["schema"]
    assert clinical_versions["type"] == "array"
    assert (
        clinical_versions["items"]["$ref"].rsplit("/", 1)[-1]
        == "ConfigurationVersionOut"
    )

    approvals = paths["/api/v1/clinic/lab-equipment-integration-approvals"]["get"]
    approval_items = approvals["responses"]["200"]["content"]["application/json"][
        "schema"
    ]["items"]
    assert approval_items["$ref"].rsplit("/", 1)[-1] == "AnalyzerMappingApprovalOut"
    approval_properties = components["AnalyzerMappingApprovalOut"]["properties"]
    assert not {
        "patient_id",
        "patient_name",
        "date_of_birth",
        "phone",
    }.intersection(approval_properties)

    simulator = paths[
        "/api/v1/clinic/lab-equipment-integration-versions/{version_id}/simulator-check"
    ]["post"]
    request_schema = simulator["requestBody"]["content"]["application/json"]["schema"]
    assert request_schema["additionalProperties"] is False
    assert request_schema["properties"]["message"]["maxLength"] == 1_000_000
    response = simulator["responses"]["200"]["content"]["application/json"]["schema"]
    assert response["$ref"].rsplit("/", 1)[-1] == "SimulatorCheckOut"
    simulator_properties = components["SimulatorCheckOut"]["properties"]
    assert "message" not in simulator_properties
    assert simulator_properties["status"]["const"] == "PASS"
    assert simulator_properties["result_count"]["maximum"] == 100
    assert simulator_properties["evidence_ref"]["pattern"] == (
        r"^synthetic-test://sha256/[0-9a-f]{64}$"
    )

    operation_ids = [
        operation["operationId"]
        for route in paths.values()
        for method, operation in route.items()
        if method in HTTP_ROUTE_METHODS and "operationId" in operation
    ]
    assert len(operation_ids) == len(set(operation_ids))
