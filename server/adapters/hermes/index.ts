import type { ProviderAdapter } from '../types.ts';
import { normalizeHermes } from './normalize.ts';

export { normalizeHermes, HERMES_EVENT_MAP, cleanString } from './normalize.ts';

export const hermesAdapter: ProviderAdapter = {
  id: 'hermes',
  displayName: 'Hermes Agent',
  implemented: true,
  normalize: normalizeHermes,
};
