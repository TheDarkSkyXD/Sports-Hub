import {z} from 'zod';
import {nativeDomain} from '../../football/domain/native.ts';

const identity = z.object({
  watchUrl: z.string(),
  title: z.string(),
  category: z.enum(['american-football', 'basketball', 'hockey', 'baseball']),
  teams: z.tuple([z.string(), z.string()]),
  kickoff: z.number().int(),
  sources: z.array(z.object({source: z.string(), id: z.string(), urls: z.array(z.string()).optional()})),
}).nullable();

export function tvappIdentity(value: unknown) {
  return nativeDomain('tvappIdentity', [value], identity);
}
