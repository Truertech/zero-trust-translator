/**
 * The saved window (board F4, RestoreMemberEngagement #4407). The worker
 * decrypted one finance file; this window saves it to Downloads at once,
 * says so, and closes.
 */
import { saveBytes } from './finance-ui';
import { RequestFailed, call, h, svg } from './ui';

const CLOSE_AFTER_MS = 2000;

async function render(): Promise<void> {
  const root = document.getElementById('app') as HTMLElement;
  const requestId = new URLSearchParams(location.search).get('requestId');
  try {
    if (!requestId) throw new Error('no request');
    const { file } = await call<{ file: { name: string; type: string; data: string } }>({ type: 'zt:takeSavedFile', requestId });
    saveBytes(file.name, file.data, file.type);
    root.replaceChildren(
      h(
        'div',
        { class: 'screen fin-saved', testid: 'zt-saved' },
        h(
          'div',
          { class: 'done' },
          h('div', { class: 'c' }, svg('check', 18, 2.4)),
          h('div', {}, h('div', { class: 't' }, 'Saved to Downloads'), h('div', { class: 'mono fin-name', testid: 'zt-saved-name' }, file.name)),
        ),
      ),
    );
    setTimeout(() => window.close(), CLOSE_AFTER_MS);
  } catch (error) {
    root.replaceChildren(
      h('div', { class: 'screen fin-saved' }, h('p', { class: 'err', role: 'alert' }, error instanceof RequestFailed ? error.message : 'This file is no longer open. Close this window.')),
    );
  }
}

void render();
