// EMR v2 stores the generated change summary and the author's reason in
// one column. Keep legacy plain reasons and delimiters within the reason.
export function amendmentReason(summary?: string | null): string {
    if (typeof summary !== 'string') return '';
    const value = summary.trim();
    if (!/^(?:Changed:|No changes\b|Initial data\b)/.test(value)) return value;
    const marker = ' | Reason:';
    const index = value.indexOf(marker);
    return index < 0 ? '' : value.slice(index + marker.length).trim();
}
