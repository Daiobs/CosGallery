import { flushPromises, mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { searchAdmissionCreators } from '../api/local-admission';
import AdmissionCreatorPicker from './AdmissionCreatorPicker.vue';

vi.mock('../api/local-admission', () => ({ searchAdmissionCreators: vi.fn() }));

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
