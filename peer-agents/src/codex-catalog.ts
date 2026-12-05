import { parseCodexCatalog, type CatalogModel } from './model-policy.js';
import { runCapture } from './process.js';
import { childEnvironment } from './security.js';

/** The bundled catalog belongs to the selected executable. Provider access is verified separately. */
export async function discoverCodexCatalog(command: string, capture = runCapture) {
  const source = 'codex debug models --bundled';
  let models: CatalogModel[] = [];
  try {
    const result = await capture(command, ['debug', 'models', '--bundled'], {
      env: childEnvironment(process.env, 'codex'), timeoutSeconds: 15, maxOutputBytes: 4 * 1024 * 1024,
    });
    if (result.code === 0 && !result.timedOut && !result.cancelled && !result.stdoutTruncated && !result.stderrTruncated) {
      models = parseCodexCatalog(JSON.parse(result.stdout));
    }
  } catch { /* Unsupported commands and malformed catalogs provide no eligible models. */ }
  return { models, source, fetchedAt: models.length ? new Date().toISOString() : null,
    availability: models.length
      ? 'Bundled CLI catalog; a successful invocation is required to confirm account access.'
      : 'Executable catalog unavailable. Check the configured Codex binary and its debug models --bundled command.' };
}
