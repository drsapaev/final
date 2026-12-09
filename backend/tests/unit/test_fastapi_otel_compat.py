from fastapi import FastAPI
from fastapi.testclient import TestClient


def test_fastapi_request_with_native_telemetry():
    app = FastAPI(telemetry={"auto_configure": False})

    @app.get("/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    with TestClient(app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
