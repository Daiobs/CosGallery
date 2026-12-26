import { nextTick, onDeactivated, ref, watch } from 'vue';

/** Keyboard handling for the two admission toolbar menus. Items may be disabled or hidden. */
export function useUpstreamActionMenu() {
  const open = ref(false);
  const container = ref<HTMLElement | null>(null);
  const items = () => Array.from(container.value?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? []);

  async function show(last = false) {
    open.value = true;
    await nextTick();
    if (open.value) items().at(last ? -1 : 0)?.focus();
  }

  function toggle() {
    if (open.value) open.value = false;
    else void show();
  }

  function onKeydown(event: KeyboardEvent) {
    const { key } = event;
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (key === 'Tab') {
      open.value = false;
      return;
    }
    if (key === ' ' && event.target instanceof HTMLAnchorElement) {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && !(open.value && (key === 'Home' || key === 'End'))) return;
    event.preventDefault();
    if (!open.value) {
      void show(key === 'ArrowUp');
      return;
    }
    const choices = items();
    const index = choices.findIndex(item => item === document.activeElement);
    if (key === 'Home' || (key === 'ArrowDown' && index === choices.length - 1)) choices[0]?.focus();
    else if (key === 'End' || (key === 'ArrowUp' && index < 1)) choices.at(-1)?.focus();
    else choices[index + (key === 'ArrowDown' ? 1 : -1)]?.focus();
  }

  function onOutsideClick(event: MouseEvent) {
    if (open.value && !(event.target instanceof Node && container.value?.contains(event.target))) open.value = false;
  }
  function onEscape(event: KeyboardEvent) {
    if (event.key === 'Escape' && !event.isComposing) open.value = false;
  }

  watch(open, (shown, _, onCleanup) => {
    if (!shown) {
      // The menu item disappears. Give the dialog a stable opener before Vue mounts it.
      if (container.value?.contains(document.activeElement)) {
        container.value.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus({ preventScroll: true });
      }
      return;
    }
    document.addEventListener('click', onOutsideClick);
    document.addEventListener('keydown', onEscape);
    onCleanup(() => {
      document.removeEventListener('click', onOutsideClick);
      document.removeEventListener('keydown', onEscape);
    });
  }, { flush: 'sync' });

  onDeactivated(() => { open.value = false; });
  return { open, container, toggle, onKeydown, onOutsideClick };
}
