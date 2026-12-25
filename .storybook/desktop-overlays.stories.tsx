import type { Meta, StoryObj } from '@storybook/nextjs-vite';
import { userEvent, within } from 'storybook/test';
import { PlayerControlsOverlay } from '../components/player-controls-overlay';
import { RoomSettingsOverlay } from '../components/room-settings-overlay';
import type { PlayerControlsSnapshot } from '../lib/desktop-player';
import type { SettingsEnvelope } from '../lib/desktop-settings';
import { currentUpdate, sourcesSnapshot } from './fixtures';
import { MockApi, MockDesktop } from './story-runtime';

const meta = {
  title: 'Product/Desktop feeds',
  parameters: { layout: 'fullscreen', docs: { story: { inline: false, iframeHeight: 800 } } },
} satisfies Meta;
export default meta;

export const Sources: StoryObj = {
  beforeEach() {
    const prior = window.sundaySettings;
    const binding = crypto.randomUUID();
    const settings: SettingsEnvelope['settings'] = {
      tab: 'sources', spoilers: false, showGameDayHeader: true, volume: 70, defaultQuality: 'auto',
      retention: { minutes: 1440, available: true },
      selected: sourcesSnapshot.games.map(game => game.gameId),
      games: sourcesSnapshot.games.map(({ gameId, league }) => ({ id: gameId, league: league ?? 'nfl', status: 'in' })),
    };
    let notify: ((value: SettingsEnvelope | null) => void) | undefined;
    window.sundaySettings = {
      ready: async () => ({ binding, settings }),
      subscribe(listener) { notify = listener; return () => { notify = undefined; }; },
      async dispatch({ action }) {
        switch (action.kind) {
          case 'set-tab': settings.tab = action.tab; break;
          case 'set-quality': settings.defaultQuality = action.quality; break;
          case 'set-volume': settings.volume = action.volume; break;
          case 'set-spoilers': settings.spoilers = action.value; break;
          case 'set-header': settings.showGameDayHeader = action.value; break;
          case 'set-retention': settings.retention.minutes = action.minutes; break;
          case 'reset': return { kind: 'failed', message: 'Reset is unavailable in this preview.' };
          case 'watch-feed':
          case 'close': notify?.(null); return { kind: 'applied' };
        }
        notify?.({ binding, settings });
        return { kind: 'applied' };
      },
    };
    return () => { window.sundaySettings = prior; };
  },
  render: () => <MockDesktop status={currentUpdate}>
    <MockApi kind="sources" snapshot={sourcesSnapshot}><RoomSettingsOverlay /></MockApi>
  </MockDesktop>,
  async play({ canvasElement }) {
    const dialog = within(await within(canvasElement.ownerDocument.body).findByRole('dialog'));
    await dialog.findByRole('tab', { name: 'Sources', selected: true });
  },
};

export const Playback: StoryObj = {
  beforeEach() {
    const prior = window.sundayPlayerControls;
    const state: PlayerControlsSnapshot = {
      binding: crypto.randomUUID(), label: sourcesSnapshot.games[0].name,
      playing: true, audible: true, volume: 70, fullscreen: false,
      presentation: { playing: true, playback: 'live', quality: { kind: 'fixed', label: '720p' }, pip: { kind: 'unsupported' } },
    };
    let notify: ((value: PlayerControlsSnapshot) => void) | undefined;
    window.sundayPlayerControls = {
      ready: async () => state,
      subscribe(listener) { notify = listener; return () => { notify = undefined; }; },
      async dispatch({ action }) {
        switch (action.kind) {
          case 'set-playing': state.playing = action.playing; break;
          case 'set-volume': state.volume = action.volume; break;
          case 'set-audible': state.audible = action.audible; break;
          case 'set-fullscreen': state.fullscreen = action.fullscreen; break;
          case 'shortcut':
            if (action.shortcut === 'toggle-playing') state.playing = !state.playing;
            else if (action.shortcut === 'toggle-audible') state.audible = !state.audible;
            else return { kind: 'unavailable' };
            break;
          default: return { kind: 'unavailable' };
        }
        if (state.presentation) state.presentation.playing = state.playing;
        notify?.(state);
        return { kind: 'applied' };
      },
    };
    return () => { window.sundayPlayerControls = prior; };
  },
  render: () => <PlayerControlsOverlay />,
  async play({ canvasElement }) {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Pause stream' }));
    await canvas.findByRole('button', { name: 'Play stream' });
  },
};
