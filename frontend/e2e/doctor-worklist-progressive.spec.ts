import { expect, test } from '@playwright/test';
import { installAuthenticatedQaHarness } from './support/authenticatedQa';

const specialties = ['cardiology', 'dentistry'] as const;
const activeName = 'SYNTHETIC Active Worklist';
const completedName = 'SYNTHETIC Completed Worklist';
const doctorId = 91;
const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent' }).format(new Date());

for (const specialty of specialties) {
  test(`${specialty} opens the work surface before optional completed visits arrive`, async ({ page }) => {
    await installAuthenticatedQaHarness(page, { role: 'Doctor' });
    await page.route('**/api/v1/doctor/my-info', (route) =>
      route.fulfill({ json: { doctor: { id: doctorId } } }));
    await page.route('**/api/v1/registrar/queues/today**', (route) =>
      route.fulfill({ json: { date, queues: [{
        id: 31,
        specialist_id: doctorId,
        specialty,
        entries: [{
          id: 310, queue_entry_id: 310, visit_id: 401, patient_id: 501,
          patient_name: activeName, status: 'waiting', queue_status: 'waiting',
          queue_position: 1, queue_time: `${date}T09:00:00+05:00`, services: [],
        }],
      }] } }));

    let releaseCompleted!: () => void;
    const completedBarrier = new Promise<void>((resolve) => { releaseCompleted = resolve; });
    let requests = 0;
    await page.route(`**/api/v1/doctor/${specialty}/queue/today`, async (route) => {
      requests += 1;
      await completedBarrier;
      await route.fulfill({ json: {
        date,
        doctor: { id: doctorId, name: 'SYNTHETIC Doctor' },
        entries: [
          { id: 310, visit_id: 401, patient_id: 501, patient_name: activeName, status: 'served' },
          { id: 311, visit_id: 402, patient_id: 502, patient_name: completedName, status: 'served' },
          { id: 311, visit_id: 402, patient_id: 502, patient_name: completedName, status: 'served' },
        ],
      } });
    });

    try {
      const tab = specialty === 'dentistry' ? 'patients' : 'appointments';
      await page.goto(`/doctor/${specialty}?tab=${tab}`, { waitUntil: 'domcontentloaded' });
      await expect.poll(() => requests).toBeGreaterThan(0);
      if (specialty === 'cardiology') {
        await expect(page.getByText(activeName, { exact: true })).toBeVisible();
        await expect(page.getByText(completedName, { exact: true })).toHaveCount(0);
      } else {
        // The live dental Patients screen is search-first and does not render
        // these worklist rows. Its shell must still open before the supplement.
        await expect(page.getByRole('searchbox', { name: 'Поиск пациента' })).toBeVisible();
      }
    } finally {
      releaseCompleted();
    }
    if (specialty === 'cardiology') {
      await expect(page.getByText(completedName, { exact: true })).toBeVisible();
      await expect(page.getByText(completedName, { exact: true })).toHaveCount(1);
      await expect(page.getByText(activeName, { exact: true })).toHaveCount(1);
    }
  });
}
