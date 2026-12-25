import {z} from 'zod';
import {nativeDomain} from '../../football/domain/native.ts';
import type {CandidateLocator} from '../../football/shared.ts';

type CatalogSource=Extract<CandidateLocator,{provider:'catalog-stream'}>['source'];

export function validStreamTarget(catalog:CatalogSource,source:string,id:string,number:number,value:string):boolean {
  return nativeDomain('validStreamTarget',[catalog,source,id,number,value],z.boolean());
}

export function validLiveRelay(value:string,media:string):boolean {
  return nativeDomain('validLiveRelay',[value,media,Date.now()],z.boolean());
}
