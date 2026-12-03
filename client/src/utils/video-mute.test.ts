import { describe, expect, it } from 'vitest';

import { applyVideoMutePreference, createVideoMuteStorage } from './video-mute';

describe('video-mute utilities', () => {
  it('applies muted state and restores volume from 0 when unmuting', () => {
    const player = { muted: true, volume: 0 };

    applyVideoMutePreference(player, false);
    expect(player).toEqual({ muted: false, volume: 1 });

    player.volume = 0.4;
    applyVideoMutePreference(player, true);
    expect(player).toEqual({ muted: true, volume: 0.4 });

    applyVideoMutePreference(player, false);
    expect(player).toEqual({ muted: false, volume: 0.4 });
  });

  it('reads the latest mute preference dynamically from storage without storing unrelated keys', async () => {
    let muted = true;
    const storage = createVideoMuteStorage(() => muted);

    expect(await storage.getMuted()).toBe(true);
    muted = false;
    expect(await storage.getMuted()).toBe(false);
    expect(await storage.getVolume()).toBeNull();
    expect(await storage.getTime()).toBeNull();
    expect(await storage.getPlaybackRate()).toBeNull();
  });
});
