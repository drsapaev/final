import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../../../api/client';
import { ThemeProvider } from '@/contexts/ThemeContext';
import LabEquipmentIntegrationPanel from '../LabEquipmentIntegrationPanel';

vi.mock('../../../api/client', () => {
  const client = {
    get: vi.fn(),
    post: vi.fn(),
  };
  return { api: client, default: client };
});

const draftProfile = {
  id: 17,
  equipment_id: 31,
  device_role: 'label_printer' as const,
  versions: [
    {
      id: 42,
      version_no: 1,
      status: 'DRAFT' as const,
      adapter_key: 'manual',
      protocol_code: 'manual',
      transport_code: 'file_drop',
      mapping_profile: {},
      transport_settings: {},
      device_settings: {
        label_width_mm: 100,
        label_height_mm: 40,
        barcode_symbology: 'Code128',
      },
      simulator_validation_status: 'PASS' as const,
      simulator_evidence_ref: 'synthetic-test://sha256/fixture',
      physical_validation_status: 'NOT_RUN' as const,
      physical_evidence_ref: null,
    },
  ],
};

describe('LabEquipmentIntegrationPanel', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('keeps synthetic and physical validation separate before activation', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: draftProfile } as never);

    render(
      <ThemeProvider>
        <LabEquipmentIntegrationPanel
          equipmentId={31}
          equipmentName="Synthetic label device"
          t={(key) => key.replace('admin2.', '')}
          onClose={vi.fn()}
        />
      </ThemeProvider>,
    );

    expect(await screen.findByText('lab_int_synthetic_only')).toBeTruthy();
    expect(screen.getByLabelText('lab_int_synthetic_message')).toHaveAttribute(
      'placeholder',
      'lab_int_probe_label_printer_placeholder',
    );
    expect(screen.getByText(/lab_int_physical_status: lab_int_not_run/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /lab_int_activate/ })).toBeDisabled();
  });

  it('saves the selected label default in the version settings', async () => {
    vi.mocked(api.get).mockResolvedValue({
      data: { ...draftProfile, versions: [] },
    } as never);
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never);

    render(
      <ThemeProvider>
        <LabEquipmentIntegrationPanel
          equipmentId={31}
          equipmentName="Synthetic label device"
          t={(key) => key.replace('admin2.', '')}
          onClose={vi.fn()}
        />
      </ThemeProvider>,
    );

    const makeDefault = await screen.findByRole('checkbox', {
      name: 'lab_int_default_label_profile',
    });
    fireEvent.click(makeDefault);
    const deviceSettings = JSON.parse(
      (screen.getByLabelText('lab_int_device_settings') as HTMLTextAreaElement).value,
    ) as Record<string, unknown>;
    expect(deviceSettings.default_for_lab_labels).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /lab_int_create_version/ }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledWith(
        '/clinic/lab-equipment-integrations/17/versions',
        expect.objectContaining({
          device_settings: expect.objectContaining({
            label_width_mm: 100,
            default_for_lab_labels: true,
          }),
        }),
      );
    });
  });

  const renderPanel = () => render(
    <ThemeProvider>
      <LabEquipmentIntegrationPanel equipmentId={31} equipmentName="Synthetic device"
        t={(key) => key.replace('admin2.', '')} onClose={vi.fn()} />
    </ThemeProvider>,
  );

  const selectValue = async (name: string, option: string) => {
    fireEvent.click(await screen.findByRole('button', { name }));
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: option }));
  };

  it('registers the selected role (mock only)', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: null } as never);
    vi.mocked(api.post).mockResolvedValue({ data: { ...draftProfile, device_role: 'printer', versions: [] } } as never);
    renderPanel();
    await selectValue('lab_int_role', 'lab_int_role_printer');
    fireEvent.click(screen.getByRole('button', { name: 'lab_int_register' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/clinic/equipment/31/lab-integration', { device_role: 'printer' }));
  });

  it('captures selected analyzer protocol and adapter in a mock draft request', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { ...draftProfile, device_role: 'analyzer', versions: [] } } as never);
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never);
    renderPanel();
    await selectValue('lab_int_protocol', 'lab_int_protocol_astm_clsi');
    fireEvent.click(screen.getByRole('button', { name: 'lab_int_create_version' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/clinic/lab-equipment-integrations/17/versions', expect.objectContaining({ adapter_key: 'astm_clsi', protocol_code: 'astm_clsi', transport_code: 'local_agent' })));
  });

  it('captures the selected transport code rather than a Select event object (mock only)', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { ...draftProfile, versions: [] } } as never);
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never);
    renderPanel();
    await selectValue('lab_int_transport', 'lab_int_transport_tcp_ip');
    fireEvent.click(screen.getByRole('button', { name: 'lab_int_create_version' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/clinic/lab-equipment-integrations/17/versions', expect.objectContaining({ transport_code: 'tcp_ip' })));
  });

  it('captures selected FAIL evidence in a mocked request without activating anything', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: draftProfile } as never);
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never);
    renderPanel();
    await selectValue('lab_int_physical_status', 'lab_int_fail');
    fireEvent.change(screen.getByLabelText('lab_int_evidence_ref'), { target: { value: 'synthetic-test://fixture-only' } });
    fireEvent.click(screen.getByRole('button', { name: 'lab_int_save_physical' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/clinic/lab-equipment-integration-versions/42/physical-validation', { status: 'FAIL', evidence_ref: 'synthetic-test://fixture-only' }));
    expect(api.post).not.toHaveBeenCalledWith('/clinic/lab-equipment-integration-versions/42/activate');
    expect(screen.getByRole('button', { name: 'lab_int_activate' })).toBeDisabled();
  });

});
