import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import AdmissionItemEditor from './AdmissionItemEditor.vue';
import type { AdmissionAction, AdmissionItem } from '../types/local-admission';

function makeItem(withOrigin: boolean): AdmissionItem {
  return {
    key: 'item-291',
    sourceRelativePath: 'Alias NO.291 Synthetic Set',
    targetPath: 'R:/gallery/SynthAlpha/Alias NO.291 Synthetic Set',
    displayTitle: 'Alias NO.291 Synthetic Set',
    group: 'A',
    summary: { images: 24, videos: 0, other: 0, bytes: 102400 },
    candidates: [],
    conflicts: [],
    ads: [],
    state: 'planned',
    ...(withOrigin
      ? {
          upstreamOrigin: {
            unpackJobId: 42,
            stagingTaskId: 88,
            subscriptionId: 5,
            entryId: 291,
            source: 'ecytt',
            sourceOrder: 291,
            entryTitle: 'Original Snapshot Title'
          }
        }
      : {})
  };
}

function makeAction(): AdmissionAction {
  return {
    key: 'item-291',
    action: 'defer',
    approvedAds: [],
    acceptSourceIds: []
  };
}

describe('AdmissionItemEditor upstream origin badge', () => {
  it('renders upstreamOrigin provenance badge when item came from SafeArchiveUnpacker', () => {
    const wrapper = mount(AdmissionItemEditor, {
      props: {
        item: makeItem(true),
        creatorId: 11,
        peers: [],
        locked: false,
        acceptExistingVersion: true,
        modelValue: makeAction()
      }
    });

    const badge = wrapper.get('[data-test="admission-upstream-origin-badge"]');
    expect(badge.text()).toContain('ecytt');
    expect(badge.text()).toContain('NO.291');
    expect(badge.text()).toContain('入库后自动核销雷达');
  });

  it('omits upstreamOrigin badge for ordinary local admission items', () => {
    const wrapper = mount(AdmissionItemEditor, {
      props: {
        item: makeItem(false),
        creatorId: 11,
        peers: [],
        locked: false,
        acceptExistingVersion: true,
        modelValue: makeAction()
      }
    });

    expect(wrapper.find('[data-test="admission-upstream-origin-badge"]').exists()).toBe(false);
  });
});
