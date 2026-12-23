import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const shellSource = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/TelegramMiniAppPatientShell.tsx'), 'utf8').replace(/\r\n/g, '\n');
const bookingPanelSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/patient/PatientBookingPanel.tsx'), 'utf8').replace(/\r\n/g, '\n');
const routeSource = fs.readFileSync(path.resolve(process.cwd(), '../backend/app/api/v1/endpoints/telegram_webhook/_routes.py'), 'utf8').replace(/\r\n/g, '\n');

describe('Telegram Mini App appointment create guardrails', () => {
  it('routes patient booking through the Registrar-reviewed request panel', () => {
    expect(shellSource).toContain('<PatientBookingPanel');
    expect(shellSource).not.toContain('/telegram/mini-app/appointments');
    expect(shellSource).not.toContain('/telegram/mini-app/appointments/preview');
    expect(bookingPanelSource).toContain('/telegram/mini-app/booking-requests');
    expect(bookingPanelSource).toContain('/telegram/mini-app/booking-requests/list');
    expect(bookingPanelSource).toContain('options.mode === \'registrar_request\'');
    expect(bookingPanelSource).toContain('Idempotency-Key');
    expect(bookingPanelSource).toContain('isSubmitting');
  });

  it('keeps the legacy appointment mutation endpoint permanently disabled', () => {
    expect(routeSource).toContain('status_code=status.HTTP_410_GONE');
    expect(routeSource).toContain('detail={"reason": "registrar_review_required"}');
    const legacyStart = routeSource.indexOf('def create_mini_app_appointment_booking');
    const legacyEnd = routeSource.indexOf('@router.post("/webhook"', legacyStart);
    expect(legacyStart).toBeGreaterThanOrEqual(0);
    expect(legacyEnd).toBeGreaterThan(legacyStart);
    const legacyRoute = routeSource.slice(legacyStart, legacyEnd);
    expect(legacyRoute).not.toContain('appointment_crud.create');
    expect(legacyRoute).not.toContain('db.commit');
  });
});
