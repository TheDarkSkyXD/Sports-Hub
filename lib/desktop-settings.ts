import type {z} from 'zod';
import {SettingsTabSchema,SettingsSnapshotSchema,SettingsActionSchema,SettingsEnvelopeSchema,SettingsReplySchema,SettingsHostEventSchema} from './desktop-settings-contract.cjs';

export {SettingsTabSchema,SettingsEnvelopeSchema,SettingsHostEventSchema};
export type SettingsTab=z.infer<typeof SettingsTabSchema>;
export type SettingsSnapshot=z.infer<typeof SettingsSnapshotSchema>;
export type SettingsAction=z.infer<typeof SettingsActionSchema>;
export type SettingsEnvelope=z.infer<typeof SettingsEnvelopeSchema>;
type SettingsReply=z.infer<typeof SettingsReplySchema>;
export type SettingsResult=SettingsReply['result'];
type SettingsHostBridge={
  publish:(settings:SettingsSnapshot|null)=>Promise<void>;
  subscribe:(listener:(value:unknown)=>void)=>()=>void;
  reply:(value:SettingsReply)=>Promise<void>;
};
type SettingsOverlayBridge={
  ready:()=>Promise<unknown>;
  subscribe:(listener:(value:unknown)=>void)=>()=>void;
  dispatch:(value:{binding:string;action:SettingsAction})=>Promise<SettingsReply['result']>;
};
declare global{interface Window{sundaySettingsHost?:SettingsHostBridge;sundaySettings?:SettingsOverlayBridge}}
