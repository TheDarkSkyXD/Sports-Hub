'use client';

import {useState} from 'react';
import dynamic from 'next/dynamic';
import {Monitor,Radio,RefreshCw,Settings2,ShieldCheck,Volume2} from 'lucide-react';
import {Tabs,TabsContent,TabsList,TabsTrigger} from './ui/tabs';
import {Switch} from './ui/switch';
import {Slider} from './ui/slider';
import {Select,SelectContent,SelectItem,SelectTrigger,SelectValue} from './ui/select';
import {FinishedGameRetentionSetting} from './finished-game-retention-setting';
import {qualityPreferences,parseQualityPreference} from '@/lib/playback-quality';
import {SettingsTabSchema,type SettingsSnapshot,type SettingsAction} from '@/lib/desktop-settings';

const SourceInventory=dynamic(()=>import('./source-inventory').then(module=>module.SourceInventory),{loading:()=> <p role="status">Loading sources…</p>});
const UpdatePanel=dynamic(()=>import('./update-panel').then(module=>module.UpdatePanel),{loading:()=> <p role="status">Loading update settings…</p>});

function SettingsUpdates({active}:{active:boolean}){
  const [visited,setVisited]=useState(active);
  if(active&&!visited)setVisited(true);
  return visited?<UpdatePanel/>:null;
}

export function RoomSettingsContent({settings,desktop,onAction}:{settings:SettingsSnapshot;desktop:boolean;onAction:(action:SettingsAction)=>Promise<void>}){
  const [error,setError]=useState('');
  const act=(action:SettingsAction)=>{setError('');void onAction(action).catch(()=>setError('Could not apply that setting. Try again.'));};
  const tab=settings.tab;
  return <>
    <Tabs orientation="vertical" value={tab} onValueChange={value=>{const parsed=SettingsTabSchema.safeParse(value);if(parsed.success)act({kind:'set-tab',tab:parsed.data});}} className="settings-tabs">
      <TabsList aria-label="Settings sections" className="settings-sidebar">
        <TabsTrigger value="general"><Settings2 size={17}/>General</TabsTrigger>
        <TabsTrigger value="playback"><Volume2 size={17}/>Playback</TabsTrigger>
        <TabsTrigger value="sources"><Radio size={17}/>Sources</TabsTrigger>
        <TabsTrigger value="updates"><RefreshCw size={17}/>Updates</TabsTrigger>
        <TabsTrigger value="privacy"><ShieldCheck size={17}/>Privacy</TabsTrigger>
      </TabsList>
      <TabsContent forceMount value="general" className="settings-panel">
        <div className="settings-panel-heading"><h3>General</h3><p>Choose how game day appears in your room.</p></div>
        <div className="setting-row"><div><strong>Spoiler-free mode</strong><p>Hide scores and latest play updates.</p></div><Switch aria-label="Spoiler-free mode" checked={settings.spoilers} onCheckedChange={value=>act({kind:'set-spoilers',value})}/></div>
        <div className="setting-row"><div><strong>Show Game Day header</strong><p>Show the scoreboard above your room.</p></div><Switch aria-label="Show Game Day header" checked={settings.showGameDayHeader} onCheckedChange={value=>act({kind:'set-header',value})}/></div>
        <FinishedGameRetentionSetting minutes={settings.retention.minutes} disabled={!settings.retention.available} onChange={minutes=>onAction({kind:'set-retention',minutes})}/>
      </TabsContent>
      <TabsContent forceMount value="playback" className="settings-panel">
        <div className="settings-panel-heading"><h3>Playback</h3><p>Set your room&apos;s sound and preferred video quality.</p></div>
        <div className="setting-row"><div><strong>Room volume</strong><p>Only your selected feed plays audio.</p></div><span>{settings.volume}%</span></div>
        <Slider aria-label="Default room volume" value={[settings.volume]} onValueChange={value=>act({kind:'set-volume',volume:value[0]})} max={100}/>
        <div className="quality-setting"><strong>Default video quality</strong><p>Uses the closest available quality at or below your choice, or the lowest available if none are lower.</p><Select value={settings.defaultQuality} onValueChange={value=>act({kind:'set-quality',quality:parseQualityPreference(value)})}><SelectTrigger aria-label="Default video quality"><SelectValue/></SelectTrigger><SelectContent>{qualityPreferences.map(option=><SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectContent></Select></div>
      </TabsContent>
      <TabsContent forceMount value="sources" className="settings-panel">
        <div className="settings-panel-heading"><h3>Sources</h3><p>Review the game listings and available streams. Sources refresh automatically based on upcoming events and recent changes.</p></div>
        {tab==='sources'&&<SourceInventory gameIds={settings.selected} branding={{games:settings.games}} onWatch={(gameId,candidateId)=>act({kind:'watch-feed',gameId,candidateId})}/>}
      </TabsContent>
      <TabsContent forceMount value="updates" className="settings-panel">
        <div className="settings-panel-heading"><h3>Updates</h3><p>Manage updates to the Sunday Room desktop viewer.</p></div>
        {desktop?<SettingsUpdates active={tab==='updates'}/>:<div className="feed-note"><Monitor size={18}/><p>App updates are available in the desktop viewer. This browser version updates when you reload the page.</p></div>}
      </TabsContent>
      <TabsContent forceMount value="privacy" className="settings-panel">
        <div className="settings-panel-heading"><h3>Privacy</h3><p>Manage the room data saved on this device.</p></div>
        <div className="feed-note"><ShieldCheck size={18}/><p>Layouts, favorites, and feed URLs are stored only in this browser. Avoid saving links on a shared device.</p></div>
        <button className="button subtle" onClick={()=>act({kind:'reset'})}>Reset room and remove saved feeds</button>
      </TabsContent>
    </Tabs>
    {error&&<p className="form-error" role="alert">{error}</p>}
  </>;
}
