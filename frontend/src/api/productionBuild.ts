// Vite supplies the resolved environment (including .env files) to the client.
// Use the same trim and trailing-slash handling as src/api/runtime.ts.
export function productionApiMarker(
  target: string | undefined,
  commit: string,
  configuredOrigin: string | undefined,
  override?: unknown,
): string {
  if (target !== 'production') return '';
  const origin = configuredOrigin?.trim().replace(/\/+$/, '');
  if (
    origin !== 'https://api.finalclinic.fyi' ||
    override !== undefined ||
    !/^[a-f0-9]{40}$/.test(commit)
  ) {
    throw new Error('Production requires a verified Vercel Git SHA and the clinic API origin');
  }
  return `// FinalClinic-API ${commit} ${origin}/api/v1\n`;
}
