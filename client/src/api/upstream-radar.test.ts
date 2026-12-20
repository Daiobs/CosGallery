import { beforeEach, describe, expect, it, vi } from 'vitest';
import { requestJson } from './http';
import { fetchUpstreamOverview, fetchUpstreamPendingFeed, fetchUpstreamRadarSummary, fetchUpstreamSources } from './upstream-radar';

vi.mock('./http', () => ({ requestJson: vi.fn() }));

describe('radar read order', () => {
  const http = vi.mocked(requestJson);
  beforeEach(() => http.mockReset().mockResolvedValue({}));

  it('lets the feed warm the overview and summary while independent sources still load', async () => {
    let release!: () => void;
    http.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ creators: [] }); }));
    const feed = fetchUpstreamPendingFeed({ excludeInFlight: true });
    const overview = fetchUpstreamOverview();
    const summary = fetchUpstreamRadarSummary();
    await fetchUpstreamSources();
    expect(http.mock.calls.map(([url]) => url)).toEqual([
      '/api/admin/upstream-radar/pending-feed?excludeInFlight=true', '/api/admin/upstream-radar/sources'
    ]);
    release();
    await Promise.all([feed, overview, summary]);
    expect(http).toHaveBeenCalledWith('/api/admin/upstream-radar/overview');
    expect(http).toHaveBeenCalledWith('/api/admin/upstream-radar/summary');
    await fetchUpstreamRadarSummary();
    expect(http).toHaveBeenCalledTimes(5);
  });

  it('opts into a forced local read explicitly and lets it warm the selected overview first', async () => {
    let release!: () => void;
    http.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ creators: [] }); }));
    const fresh = fetchUpstreamPendingFeed({ source: 'first', excludeInFlight: true, refresh: true });
    const overview = fetchUpstreamOverview('first');
    expect(http.mock.calls).toEqual([['/api/admin/upstream-radar/pending-feed?source=first&excludeInFlight=true&refresh=1']]);
    release();
    await Promise.all([fresh, overview]);
    await fetchUpstreamPendingFeed({ source: 'first' });
    expect(http.mock.calls.map(([url]) => url)).toEqual([
      '/api/admin/upstream-radar/pending-feed?source=first&excludeInFlight=true&refresh=1',
      '/api/admin/upstream-radar/overview?source=first',
      '/api/admin/upstream-radar/pending-feed?source=first'
    ]);
  });

  it('keeps failures local to the feed and does not serialize unrelated sources', async () => {
    let fail!: () => void;
    http.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('offline')); }));
    const feed = fetchUpstreamPendingFeed({ source: 'first' });
    const own = fetchUpstreamOverview('first');
    await fetchUpstreamOverview('other');
    await fetchUpstreamRadarSummary();
    expect(http).toHaveBeenCalledTimes(3);
    fail();
    await expect(feed).rejects.toThrow('offline');
    await own;
    expect(http).toHaveBeenLastCalledWith('/api/admin/upstream-radar/overview?source=first');
  });
});
