<template>
  <div
    v-if="open"
    class="fixed inset-0 z-[120] flex items-center justify-center bg-slate-950/65 p-3 backdrop-blur-xs sm:p-5"
    @click.self="handleClose"
  >
    <section
      v-admission-dialog="{ close: handleClose, locked: Boolean(locked) }"
      role="dialog"
      aria-modal="true"
      :aria-label="title"
      class="card flex max-h-[90vh] w-full flex-col overflow-hidden bg-surface shadow-2xl"
      :class="maxWidthClass"
      :data-test="panelTestId || undefined"
    >
      <header class="flex flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
        <div class="min-w-0 flex-1">
          <h3 class="m-0 text-base font-semibold">{{ title }}</h3>
          <p v-if="subtitle" class="mt-1 mb-0 text-xs text-muted">{{ subtitle }}</p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <slot name="header-actions" />
          <button
            type="button"
            class="btn-ghost text-xs"
            :disabled="locked"
            :data-test="closeTestId || undefined"
            @click="handleClose"
          >
            关闭
          </button>
        </div>
      </header>
      <div class="flex-1 overflow-y-auto px-4 py-4 sm:px-5">
        <p
          v-if="error"
          class="mt-0 mb-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
          role="alert"
          data-test="modal-shell-error"
        >
          {{ error }}
        </p>
        <div
          v-if="notice"
          class="mb-3 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300"
          role="status"
          data-test="modal-shell-notice"
        >
          {{ notice }}
        </div>
        <slot />
      </div>
      <footer v-if="$slots.footer" class="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3 sm:px-5">
        <slot name="footer" />
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { vAdmissionDialog } from '../../utils/admission-dialog';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    subtitle?: string;
    error?: string;
    notice?: string;
    locked?: boolean;
    maxWidthClass?: string;
    panelTestId?: string;
    closeTestId?: string;
  }>(),
  {
    subtitle: '',
    error: '',
    notice: '',
    locked: false,
    maxWidthClass: 'max-w-5xl',
    panelTestId: '',
    closeTestId: ''
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
}>();

function handleClose() {
  if (props.locked) return;
  emit('close');
}
</script>
