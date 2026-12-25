'use client';

import {useEffect,useState} from 'react';
import {Dialog,DialogContent,DialogDescription,DialogHeader,DialogTitle} from './ui/dialog';
import {RoomSettingsContent} from './room-settings-content';
import {SettingsEnvelopeSchema,type SettingsEnvelope,type SettingsAction} from '@/lib/desktop-settings';

export function RoomSettingsOverlay(){
  const [snapshot,setSnapshot]=useState<SettingsEnvelope|null>(null);
  useEffect(()=>{
    const bridge=window.sundaySettings;
    let active=true,received=false;
    const receive=(value:unknown)=>{
      received=true;
      const parsed=SettingsEnvelopeSchema.nullable().safeParse(value);
      if(active&&parsed.success)setSnapshot(parsed.data);
    };
    const unsubscribe=bridge?.subscribe(receive);
    void bridge?.ready().then(value=>{if(!received)receive(value);}).catch(()=>{});
    return()=>{active=false;unsubscribe?.();};
  },[]);
  const dispatch=async(action:SettingsAction)=>{
    const bridge=window.sundaySettings;
    if(!bridge||!snapshot)throw new Error('Room settings are unavailable.');
    const result=await bridge.dispatch({binding:snapshot.binding,action});
    if(result.kind==='failed')throw new Error(result.message);
  };
  return <Dialog open={snapshot!==null} onOpenChange={open=>{if(!open)void dispatch({kind:'close'}).catch(()=>{});}}>
    <DialogContent className="room-dialog settings-dialog">
      <DialogHeader><DialogTitle>Make it your room</DialogTitle><DialogDescription>Your preferences are saved on this device.</DialogDescription></DialogHeader>
      {snapshot&&<RoomSettingsContent key={snapshot.binding} settings={snapshot.settings} desktop onAction={dispatch}/>}
    </DialogContent>
  </Dialog>;
}
