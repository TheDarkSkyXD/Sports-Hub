import {z} from 'zod';
import {nativeDomain} from '../../football/domain/native.ts';

const event = z.object({
  eventId: z.string(),
  teams: z.tuple([z.string(), z.string()]),
  kickoff: z.number().int(),
  goLiveAt: z.number().int(),
}).nullable();

export function swacProgramUrl(id: string) {
  return nativeDomain('swacProgramUrl', [id], z.string());
}

export function swacApiUrl(command: 'getVideo' | 'getVideoUrls', id: string) {
  return nativeDomain('swacApiUrl', [command, id], z.string());
}

export function parseSwacEvent(input: unknown) {
  return nativeDomain('swacEvent', [typeof input === 'string' ? input : JSON.stringify(input)], event);
}
