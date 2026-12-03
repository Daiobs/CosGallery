<template>
  <div v-if="canShow" class="flex flex-wrap items-center gap-2">
    <button
      v-if="showCancelButton"
      class="btn-ghost text-[#b64d36]"
      type="button"
      :disabled="busy"
      data-test="scan-cancel-button"
      @click="appStore.sendScanControl('cancel')"
    >
      {{ t('scanActivity.controls.cancel') }}
    </button>

    <p v-if="showCancelButton" class="m-0 w-full text-[0.8rem] text-muted">
      {{ t('scanActivity.controls.keepsWork') }}
    </p>
    <p v-if="appStore.scanControlError" class="m-0 w-full text-[0.8rem]" role="status">
      {{ t('scanActivity.controls.error') }}
    </p>
  </div>
  <p v-if="allowCancel && canManage && !controls.length && !stopping" class="m-0 text-[0.8rem] text-muted">
    {{ t('scanActivity.controls.unavailable') }}
  </p>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAppStore } from '../stores/app';
import { useAuthStore } from '../stores/auth';

const props = withDefaults(defineProps<{ allowCancel?: boolean }>(), { allowCancel: true });
const { t } = useI18n();
const appStore = useAppStore();
const authStore = useAuthStore();
const operation = computed(() => appStore.stats?.scan.operation);
const canManage = computed(() => authStore.canManageLibrary && appStore.isScanning);
const controls = computed(() => operation.value?.controls ?? []);
const stopping = computed(() => operation.value?.state === 'cancelling');
const showCancelButton = computed(() => props.allowCancel && controls.value.includes('cancel'));
const canShow = computed(() => canManage.value && (showCancelButton.value || appStore.scanControlError));
const busy = computed(() => appStore.scanControlPending || appStore.scanStatusUnavailable);
</script>
