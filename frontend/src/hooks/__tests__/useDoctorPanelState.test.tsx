import { useMemo } from 'react';
import { screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../test/renderWithProviders';
import { DERMATOLOGY_PANEL_TABS, getDermatologyTabAliases } from '../../pages/dermatologyTabAliases';
import { useDoctorPanelState } from '../useDoctorPanelState';

const validTabs = ['queue', 'visit', 'patients', 'photos'];
const tabAliases = { visits: 'visit', appointments: 'patients', 'ai-assistant': 'visit' };

function PanelStateProbe() {
  const { activeTab, handleTabChange } = useDoctorPanelState({
    defaultTab: 'queue',
    visitDeepLinkTab: 'visit',
    patientDeepLinkTab: 'patients',
    validTabs,
    tabAliases,
  });
  const location = useLocation();

  return (
    <>
      <output data-testid="panel-state">{`${activeTab}|${location.search}`}</output>
      <button type="button" onClick={() => handleTabChange('photos')}>legacy photo action</button>
    </>
  );
}

function DermatologyPanelStateProbe() {
  const location = useLocation();
  const tabAliases = useMemo(
    () => getDermatologyTabAliases(location.search),
    [location.search]
  );
  const { activeTab } = useDoctorPanelState({
    defaultTab: 'queue',
    visitDeepLinkTab: 'visit',
    patientDeepLinkTab: 'patients',
    validTabs: [...DERMATOLOGY_PANEL_TABS],
    tabAliases,
  });

  return <output data-testid="dermatology-panel-state">{`${activeTab}|${location.search}`}</output>;
}

describe('useDoctorPanelState dentist legacy tabs', () => {
  it.each(['patientId=12x', 'patientId=42&patientId=43', 'patientId=12&visitId=77x',
    'visitId=77&visit_id=78', 'visitId=-2', 'patientId=9007199254740992'])(
    'does not resolve a partial or ambiguous identity in %s', (query) => {
      renderWithProviders(<PanelStateProbe />, {
        routerProps: { initialEntries: ['/doctor/dentistry?' + query] },
      });
      expect(screen.getByTestId('panel-state').textContent).toBe('queue|?' + query);
    },
  );

  it.each([
    ['/doctor/dentistry?tab=photos', 'photos'],
    ['/doctor/dentistry?tab=appointments', 'patients'],
    ['/doctor/dentistry?tab=visits', 'visit'],
    ['/doctor/dentistry?tab=ai-assistant', 'visit'],
    ['/doctor/dentistry?tab=unknown', 'queue'],
  ])('normalizes %s to %s and replaces the URL', async (entry, expectedTab) => {
    renderWithProviders(<PanelStateProbe />, {
      routerProps: { initialEntries: [entry] },
    });

    await waitFor(() => {
      expect(screen.getByTestId('panel-state')).toHaveTextContent(`${expectedTab}|?tab=${expectedTab}`);
    });
  });

  it('normalizes unsupported programmatic tab changes too', async () => {
    renderWithProviders(<PanelStateProbe />, {
      routerProps: { initialEntries: ['/doctor/dentistry?tab=queue'] },
    });

    screen.getByRole('button', { name: 'legacy photo action' }).click();

    await waitFor(() => expect(screen.getByTestId('panel-state')).toHaveTextContent('photos|?tab=photos'));
  });
});

describe('useDoctorPanelState dermatologist legacy tabs', () => {
  it.each([
    [
      '/doctor/dermatology?tab=history&patientId=41',
      'patients',
      '?tab=patients&patientId=41',
    ],
    [
      '/doctor/dermatology?tab=appointments&patientId=41',
      'queue',
      '?tab=queue&patientId=41',
    ],
    [
      '/doctor/dermatology?tab=appointments&patientId=41&visitId=72',
      'visit',
      '?tab=visit&patientId=41&visitId=72',
    ],
    [
      '/doctor/dermatology?tab=photos&patientId=41&visit_id=72',
      'visit',
      '?tab=visit&patientId=41&visit_id=72',
    ],
    ['/doctor/dermatology?tab=ai', 'visit', '?tab=visit'],
    ['/doctor/dermatology?tab=skin', 'visit', '?tab=visit'],
    ['/doctor/dermatology?tab=cosmetic', 'visit', '?tab=visit'],
    ['/doctor/dermatology?tab=services', 'visit', '?tab=visit'],
  ])('replaces %s with the visible tab and preserves the deep-link ids', async (entry, expectedTab, expectedSearch) => {
    renderWithProviders(<DermatologyPanelStateProbe />, {
      routerProps: { initialEntries: [entry] },
    });

    await waitFor(() => {
      expect(screen.getByTestId('dermatology-panel-state')).toHaveTextContent(
        `${expectedTab}|${expectedSearch}`
      );
    });
  });
});
