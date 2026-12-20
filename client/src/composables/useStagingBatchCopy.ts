import { ref } from 'vue';

// The helper receives only an exact batch ID. Copying never starts a transfer.
export function useStagingBatchCopy() {
  const copying = ref(false);
  const copyFeedback = ref<{ id: string; message: string } | null>(null);

  async function copyBatchId(id: string) {
    if (!id || copying.value) return;
    copyFeedback.value = null;
    copying.value = true;
    try {
      await navigator.clipboard.writeText(id);
      copyFeedback.value = { id, message: '已复制批次号，请在助手中粘贴并核对整批待转存项和来源。' };
    } catch {
      copyFeedback.value = { id, message: '复制失败，请手动复制完整批次号。' };
    } finally {
      copying.value = false;
    }
  }

  return { copying, copyFeedback, copyBatchId };
}
