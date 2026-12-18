import { beforeEach, describe, expect, it } from 'vitest';
import { router, canAccessRoute } from './index';
import { useAuthStore } from '../stores/auth';
import { pinia } from '../stores/pinia';

describe('creator admission routing compatibility', () => {
  beforeEach(() => {
    const auth = useAuthStore(pinia);
    auth.$patch({ ready: true, capabilities: { ...auth.capabilities, canAccessSettings: true } });
  });

  it.each(['source', 'staging', 'ingest'])('smoothly redirects retired %s stage bookmarks to upstream-radar', async workspace => {
    await router.push(`/archive-catalog?workspace=${workspace}&creatorId=17&jobId=42&page=3#jobs`);
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.path).toBe('/creator-admission/radar');
    expect(router.currentRoute.value.query).toEqual({});
    expect(router.currentRoute.value.hash).toBe('');
    await router.push(`/creator-admission/costuan?workspace=${workspace}&jobId=42#jobs`);
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.path).toBe('/creator-admission/radar');
    expect(router.currentRoute.value.query).toEqual({});
    expect(router.currentRoute.value.hash).toBe('');
    await router.push(`/creator-admission?workspace=${workspace}&jobId=42#jobs`);
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.path).toBe('/creator-admission/radar');
    expect(router.currentRoute.value.query).toEqual({});
    expect(router.currentRoute.value.hash).toBe('');
  });

  it.each(['roster', 'resources'])('keeps %s inside the catalog', async workspace => {
    await router.push(`/archive-catalog?workspace=${workspace}&creatorId=17`);
    expect(router.currentRoute.value.name).toBe('archive-catalog');
    expect(router.currentRoute.value.query.creatorId).toBe('17');
  });

  it.each([
    ['/local-admission?collection=existing#results', 'local-admission-workspace', { collection: 'existing' }, '#results'],
    ['/local-admission/17?batch=original&sourceEvidenceId=9', 'local-admission', { batch: 'original', sourceEvidenceId: '9' }, ''],
    ['/local-review?kind=admission&planId=original&itemKey=one&creatorId=17', 'local-review', { kind: 'admission', planId: 'original', itemKey: 'one', creatorId: '17' }, '']
  ])('preserves old %s context', async (url, name, query, hash) => {
    await router.push(url as string);
    expect(router.currentRoute.value.name).toBe(name);
    expect(router.currentRoute.value.query).toEqual(query);
    expect(router.currentRoute.value.hash).toBe(hash);
    expect(router.currentRoute.value.meta.admission).toBe(true);
  });

  it('defaults to radar (D1-a) while preserving explicit context and legacy ?collection / ?from=unpack deep links', async () => {
    await router.push('/creator-admission');
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    await router.push('/creator-admission?collection=existing#results');
    expect(router.currentRoute.value.name).toBe('local-admission-workspace');
    expect(router.currentRoute.value.query).toEqual({ collection: 'existing' });
    expect(router.currentRoute.value.hash).toBe('#results');
    await router.push('/creator-admission?from=unpack');
    expect(router.currentRoute.value.name).toBe('local-admission-workspace');
    expect(router.currentRoute.value.query).toEqual({ from: 'unpack' });
    await router.push('/creator-admission?creatorId=17&sourceEvidenceId=9');
    expect(router.currentRoute.value.name).toBe('local-admission');
    expect(router.currentRoute.value.params.creatorId).toBe('17');
    await router.push('/creator-admission?kind=admission&planId=p1&itemKey=k1&creatorId=17');
    expect(router.currentRoute.value.name).toBe('local-review');
    await router.push('/creator-admission?kind=stage3&jobId=42');
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.query).toEqual({});
    await router.push('/creator-admission?kind=stage3&jobId=42&creatorId=17');
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.query).toEqual({});
    await router.push('/local-review?kind=stage3&jobId=42&creatorId=17#top');
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    expect(router.currentRoute.value.path).toBe('/creator-admission/radar');
    expect(router.currentRoute.value.query).toEqual({});
    expect(router.currentRoute.value.hash).toBe('');
    // Duplicate array query params containing retired stage3 or Costuan workspaces must degrade safely to upstream-radar
    for (const duplicateUrl of [
      '/local-review?kind=admission&kind=stage3&planId=p1&itemKey=k1&creatorId=17#frag',
      '/local-review?kind=stage3&kind=admission&planId=p1&itemKey=k1&creatorId=17',
      '/creator-admission?kind=admission&kind=stage3&planId=p1&creatorId=17#frag',
      '/creator-admission?workspace=ingest&workspace=other&creatorId=17',
      '/archive-catalog?workspace=other&workspace=source&creatorId=17#tab'
    ]) {
      await router.push(duplicateUrl);
      expect(router.currentRoute.value.name, duplicateUrl).toBe('upstream-radar');
      expect(router.currentRoute.value.path, duplicateUrl).toBe('/creator-admission/radar');
      expect(router.currentRoute.value.query, duplicateUrl).toEqual({});
      expect(router.currentRoute.value.hash, duplicateUrl).toBe('');
    }
    // Repeated planId array must not match local-review (aligns with LocalReviewView exact single-string target check)
    await router.push('/creator-admission?kind=admission&planId=p1&planId=p2');
    expect(router.currentRoute.value.name).toBe('upstream-radar');
    await router.push('/creator-admission/staging');
    expect(router.currentRoute.value.name).toBe('upstream-staging');
    expect(router.currentRoute.value.meta.admission).toBe(true);
  });

  it('retains admin protection for children and all compatibility links', async () => {
    const auth = useAuthStore(pinia);
    // Explicitly keep canUseLocalCollections=true to prove /smart-collections does NOT use requiresSavedItems!
    auth.$patch({
      capabilities: {
        ...auth.capabilities,
        canAccessSettings: false,
        canManageLibrary: false,
        canUseLocalCollections: true
      }
    });
    for (const url of [
      '/archive-catalog',
      '/work-tags',
      '/smart-collections',
      '/smart-collections/sample',
      '/local-admission',
      '/local-admission/17',
      '/local-review',
      '/creator-admission',
      '/creator-admission/radar',
      '/creator-admission/staging',
      '/creator-admission/local',
      '/creator-admission/local/17',
      '/creator-admission/review',
      '/creator-admission/costuan'
    ]) {
      expect(canAccessRoute(router.resolve(url)), url).toBe(false);
      await router.push(url);
      expect(router.currentRoute.value.name, url).toBe('home');
    }
    await router.push('/archive-catalog?workspace=ingest&jobId=42');
    expect(router.currentRoute.value.name).toBe('home');
  });
});
