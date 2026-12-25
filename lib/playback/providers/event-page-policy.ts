import {z} from 'zod';
import {nativeDomain} from '../../football/domain/native.ts';

export function validEventPagePair(eventUrl:string,serverUrl:string,gameId=''):boolean {
  return nativeDomain('validEventPagePair',[eventUrl,serverUrl,gameId],z.boolean());
}
