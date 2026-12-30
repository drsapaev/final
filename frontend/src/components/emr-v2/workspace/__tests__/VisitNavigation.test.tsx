import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { EMRSection } from '../../sections/EMRSection';
import { VisitNavigation } from '../VisitNavigation';

vi.mock('@/i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('Visit section navigation', () => {
  it('opens and focuses the requested section within this editor without touching a draft', () => {
    const preview = vi.fn();
    render(<>
      <EMRSection sectionKey="diagnosis" title="Elsewhere" defaultOpen={false} />
      <div className="emr-v2-main">
        <header><VisitNavigation missing={{ diagnosis: true }} preview={preview} /></header>
        <EMRSection sectionKey="complaints" title="First"><textarea aria-label="Synthetic input" defaultValue="SYNTHETIC-edit" /></EMRSection>
        <EMRSection sectionKey="diagnosis" title="Target" defaultOpen={false} />
      </div>
    </>);
    const target = screen.getByRole('button', { name: /Target/ });
    target.scrollIntoView = vi.fn();
    const link = screen.getByRole('button', { name: /emr_workspace.diagnosis/ });
    expect(link).toHaveAccessibleName(/field_missing/);
    fireEvent.click(link);
    expect(target).toHaveFocus();
    expect(target).toHaveAttribute('aria-expanded', 'true');
    expect(link).toHaveAttribute('aria-current', 'location');
    expect(screen.getByRole('button', { name: /Elsewhere/ })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(link);
    expect(target).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('textbox')).toHaveValue('SYNTHETIC-edit');
    expect(preview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.document_short' }));
    expect(preview).toHaveBeenCalledOnce();
  });

  it('keeps the document entry disabled when preview is unavailable', () => {
    render(<VisitNavigation missing={{}} />);
    expect(screen.getByRole('button', { name: 'emr_workspace.document_short' })).toBeDisabled();
  });
});
