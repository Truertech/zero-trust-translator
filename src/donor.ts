/**
 * The donor window (board Z4, RestoreMemberEngagement #4407). The admin
 * types the donor's name, address and electoral number here, never on the
 * platform page. Save adds the donor to the list on this computer, and the
 * page gets only the new donor code.
 */
import { FINANCE_PORT, type FinanceRequestView } from './messages';
import { RequestFailed, call, h, svg } from './ui';

function readRequestId(): string | null {
  return new URLSearchParams(location.search).get('requestId');
}

function renderError(root: HTMLElement, message: string): void {
  root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'body' }, h('p', { class: 'err', role: 'alert' }, message))));
}

function field(label: string, testid: string, attrs: Record<string, string> = {}): { box: HTMLElement; input: HTMLInputElement } {
  const input = h('input', { 'aria-label': label, testid, ...attrs });
  return { box: h('div', { class: 'f' }, h('label', {}, label), input), input };
}

function renderForm(root: HTMLElement, requestId: string, request: Extract<FinanceRequestView, { kind: 'donor' }>): void {
  const name = field('Full name', 'zt-donor-name', { autofocus: 'true', autocomplete: 'off' });
  const address = field('Address', 'zt-donor-address', { autocomplete: 'off' });
  const electoral = field('Electoral number (optional)', 'zt-donor-electoral', { autocomplete: 'off' });
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-donor-error', style: 'margin:0' });
  const cancel = h('button', { class: 'btn big', type: 'button', testid: 'zt-donor-cancel' }, 'Cancel');
  const save = h('button', { class: 'btn pri big', type: 'button', testid: 'zt-donor-save' }, 'Save donor');

  const decide = (decision: 'save' | 'cancel'): void => {
    cancel.disabled = true;
    save.disabled = true;
    error.textContent = '';
    // The worker closes this window when the request settles, so a reply that
    // never comes is expected. A reply with `ok: false` means the window
    // stays open, so it says why.
    call({ type: 'zt:resolveDonor', requestId, decision, name: name.input.value, address: address.input.value, electoralNumber: electoral.input.value }).catch(
      (caught: unknown) => {
        cancel.disabled = false;
        save.disabled = false;
        error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Try again, or close this window.';
      },
    );
  };
  cancel.addEventListener('click', () => decide('cancel'));
  save.addEventListener('click', () => decide('save'));

  root.replaceChildren(
    h(
      'div',
      { class: 'screen allow', testid: 'zt-donor' },
      h('div', { class: 'hd' }, h('div', { class: 'ttl' }, request.origin)),
      h(
        'div',
        { class: 'body' },
        h('p', { class: 'allow-lead' }, 'New donor'),
        name.box,
        address.box,
        electoral.box,
        h('div', { class: 'note ok' }, svg('lock', 18), h('span', {}, 'The details stay on this computer. The platform gets a donor code only, such as D-4M8QX.')),
        error,
      ),
      h('div', { class: 'actions' }, cancel, save),
    ),
  );
  name.input.focus();
}

async function render(): Promise<void> {
  const root = document.getElementById('app') as HTMLElement;
  const requestId = readRequestId();
  if (!requestId) {
    renderError(root, 'This window was opened without a request. Close it.');
    return;
  }
  chrome.runtime.connect({ name: FINANCE_PORT });
  try {
    const { request } = await call<{ request: FinanceRequestView }>({ type: 'zt:getFinanceRequest', requestId });
    if (request.kind !== 'donor') throw new Error('wrong window');
    renderForm(root, requestId, request);
  } catch (error) {
    renderError(root, error instanceof RequestFailed ? error.message : 'This request is no longer open. Close this window.');
  }
}

void render();
