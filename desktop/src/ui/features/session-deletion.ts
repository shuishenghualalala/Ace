import { notify } from '../state';

export const SESSION_DELETE_UNDO_WINDOW_MS = 5000;

export function scheduleSessionDeletion(message: string, commit: () => Promise<void>): void {
  let pending = true;
  const timer = window.setTimeout(() => {
    pending = false;
    void commit();
  }, SESSION_DELETE_UNDO_WINDOW_MS);
  notify(message, {
    actionLabel: '撤销',
    duration: SESSION_DELETE_UNDO_WINDOW_MS,
    onAction: () => {
      if (!pending) return;
      pending = false;
      window.clearTimeout(timer);
      notify('已取消删除');
    },
  });
}
