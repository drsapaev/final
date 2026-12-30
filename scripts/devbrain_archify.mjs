// Only local repository citations. No rendering, URL publication or diagram generation.
import { readFileSync } from 'node:fs';
import { verifyRepositoryEvidence } from '../.agents/skills/archify/renderers/shared/repository-evidence.mjs';

try {
  const { revision, sources } = JSON.parse(readFileSync(0, 'utf8'));
  const repository = {
    url: 'https://github.com/drsapaev/final.git',
    revision,
    link_mode: 'local-only',
  };
  const diagram = {
    meta: { repository },
    participants: sources.map((source, i) => ({ id: 'source_' + i, sources: [source] })),
  };
  const result = verifyRepositoryEvidence('sequence', diagram, process.cwd());
  if (!result?.verified || result.referenceCount !== sources.length) throw new Error();
  process.stdout.write(JSON.stringify({ state: 'verified', count: result.referenceCount }));
} catch {
  process.stdout.write(JSON.stringify({ state: 'rejected', count: 0 }));
}
