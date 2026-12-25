import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { fetchAdmissionWorks, searchAdmissionCreators } from '../api/local-admission';
import AdmissionCreatorPicker from './AdmissionCreatorPicker.vue';
import AdmissionWorkPicker from './AdmissionWorkPicker.vue';

vi.mock('../api/local-admission', () => ({ searchAdmissionCreators: vi.fn(), fetchAdmissionWorks: vi.fn() }));

it('retires old creator choices and in-flight pagination when the search changes', async () => {
  const lookup = vi.mocked(searchAdmissionCreators);
  const old = { items: [{ id: 1, name: 'Alpha', aliases: [] }], page: 1, total: 21, pageSize: 20 };
  let finish!: (value: typeof old) => void;
  lookup.mockResolvedValueOnce(old).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const w = mount(AdmissionCreatorPicker);
  await w.get('input').setValue('Alpha');
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(w.get('.choices button').text()).toBe('Alpha');
  await w.get('.pages button:last-child').trigger('click');
  expect(lookup).toHaveBeenLastCalledWith('Alpha', 2);

  await w.get('input').setValue('Beta');
  expect(w.find('.choices button').exists()).toBe(false);
  expect(w.find('.pages').exists()).toBe(false);
  expect(w.get('form button').attributes('disabled')).toBeUndefined();
  expect(lookup).toHaveBeenCalledTimes(2);
  finish({ ...old, page: 2 });
  await flushPromises();
  expect(w.find('.choices button').exists()).toBe(false);
  const creator = { id: 2, name: 'Beta', aliases: [] };
  lookup.mockResolvedValueOnce({ ...old, items: [creator], total: 1 });
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(lookup).toHaveBeenLastCalledWith('Beta', 1);
  await w.get('.choices button').trigger('click');
  expect(w.emitted('select')).toEqual([[creator]]);
  w.unmount();
});

it('keeps stale works out of a changed query, including after a failed lookup', async () => {
  const lookup = vi.mocked(fetchAdmissionWorks);
  const work = { workId: 8, title: 'Test', catalogNo: 1, images: 3, videos: 0, thumbnailUrl: null,
    primaryLocalWorkId: 1, localState: 'indexed', originalDirectories: [], sources: [] };
  const page = { items: [work], total: 32, page: 1, pageSize: 20 };
  let finish!: (value: typeof page) => void;
  lookup.mockResolvedValueOnce(page).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const w = mount(AdmissionWorkPicker, { props: { creatorId: 1 } });
  await flushPromises();
  expect(w.get('.work-option').text()).toContain('Test');
  await w.get('.actions button:last-child').trigger('click');
  expect(lookup).toHaveBeenLastCalledWith(1, '', 2);
  await w.get('input').setValue('new');
  finish({ ...page, page: 2 });
  await flushPromises();
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(w.find('.work-option').exists()).toBe(false);
  expect(w.find('.actions').exists()).toBe(false);
  lookup.mockRejectedValueOnce(new Error('offline'));
  await w.get('form').trigger('submit');
  await flushPromises();
  expect(lookup).toHaveBeenLastCalledWith(1, 'new', 1);
  expect(w.get('[role=alert]').text()).toBe('offline');
  expect(w.find('.work-option').exists()).toBe(false);
  await w.get('input').setValue('Test');
  expect(w.find('[role=alert]').exists()).toBe(false);
  lookup.mockResolvedValueOnce(page);
  await w.get('form').trigger('submit');
  await flushPromises();
  await w.get('.work-option').trigger('click');
  expect(w.emitted('select')).toEqual([[work]]);
  await w.setProps({ creatorId: 2 });
  expect(w.find('.work-option').exists()).toBe(false);
  w.unmount();
});
