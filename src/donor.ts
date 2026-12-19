/**
 * The donor windows (RestoreMemberEngagement #4407).
 *
 * - Board Z4, "Enter the donor": the admin types the donor's name, address
 *   and electoral number here, never on the platform page. Save adds the
 *   donor to the list on this computer, and the page gets only the new code.
 * - "Select donor" (`zt:pickDonor`): the admin picks a donor who gave before
 *   from the list on this computer, and the page gets that donor's existing
 *   code only.
 */
import { mintNote, windowHeader, windowTitle } from './finance-ui';
import { FINANCE_PORT, type DonorChoice, type FinanceRequestView } from './messages';
import { RequestFailed, call, h, svg } from './ui';

function readRequestId(): string | null {
  return new URLSearchParams(location.search).get('requestId');
}

function renderError(root: HTMLElement, message: string): void {
  root.replaceChildren(h('div', { class: 'screen' }, h('div', { class: 'body' }, h('p', { class: 'err', role: 'alert' }, message))));
}

function field(label: string, control: HTMLInputElement | HTMLTextAreaElement): HTMLElement {
  return h('label', { class: 'wf' }, label, control);
}

function renderForm(root: HTMLElement, requestId: string, request: Extract<FinanceRequestView, { kind: 'donor' }>): void {
  const name = h('input', { 'aria-label': 'Full name', testid: 'zt-donor-name', autofocus: 'true', autocomplete: 'off' });
  const address = h('textarea', { 'aria-label': 'Address', testid: 'zt-donor-address', autocomplete: 'off', rows: 3 });
  const electoral = h('input', { 'aria-label': 'Electoral number', testid: 'zt-donor-electoral', autocomplete: 'off' });
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-donor-error', style: 'margin:0' });
  const cancel = h('button', { class: 'btn', type: 'button', testid: 'zt-donor-cancel' }, 'Cancel');
  const save = h('button', { class: 'btn pri', type: 'button', testid: 'zt-donor-save' }, 'Save');

  const decide = (decision: 'save' | 'cancel'): void => {
    cancel.disabled = true;
    save.disabled = true;
    error.textContent = '';
    // The worker closes this window when the request settles, so a reply that
    // never comes is expected. A reply with `ok: false` means the window
    // stays open, so it says why.
    call({ type: 'zt:resolveDonor', requestId, decision, name: name.value, address: address.value, electoralNumber: electoral.value }).catch((caught: unknown) => {
      cancel.disabled = false;
      save.disabled = false;
      error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Try again, or close this window.';
    });
  };
  cancel.addEventListener('click', () => decide('cancel'));
  save.addEventListener('click', () => decide('save'));

  root.replaceChildren(
    h(
      'div',
      { class: 'screen tint', testid: 'zt-donor' },
      windowHeader(),
      h(
        'div',
        { class: 'wbody' },
        windowTitle('Enter the donor', request.origin, request.operation),
        field('Full name', name),
        field('Address', address),
        field('Electoral number', electoral),
        error,
        mintNote('Saved in your list on this computer. The page gets the code only.'),
      ),
      h('div', { class: 'actions' }, cancel, save),
    ),
  );
  name.focus();
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  return (words.length >= 2 ? words[0]![0]! + words[words.length - 1]![0]! : words[0]!.slice(0, 2)).toUpperCase();
}

/** "Select donor": the donors of the list, with a search box. A click on a donor picks that donor. */
function renderPick(root: HTMLElement, requestId: string, request: Extract<FinanceRequestView, { kind: 'pickDonor' }>): void {
  document.title = 'Select donor · Zero Trust Translator';
  const error = h('p', { class: 'err', role: 'alert', testid: 'zt-pick-donor-error', style: 'margin:0 16px' });
  const list = h('div', { class: 'pick-list', testid: 'zt-pick-donor-list' });
  const count = h('div', { class: 'step', testid: 'zt-pick-donor-count' });
  const cancel = h('button', { class: 'btn', type: 'button', testid: 'zt-pick-donor-cancel' }, 'Cancel');
  const search = h('input', { 'aria-label': 'Search donors', placeholder: 'Search donors', testid: 'zt-pick-donor-search', autofocus: true, autocomplete: 'off' });
  let busy = false;

  const decide = (decision: 'pick' | 'cancel', code?: string): void => {
    if (busy) return;
    busy = true;
    cancel.disabled = true;
    error.textContent = '';
    // The worker closes this window when the request settles.
    call({ type: 'zt:resolvePickDonor', requestId, decision, code }).catch((caught: unknown) => {
      busy = false;
      cancel.disabled = false;
      error.textContent = caught instanceof RequestFailed ? caught.message : 'That did not work. Try again, or close this window.';
    });
  };

  const row = (donor: DonorChoice): HTMLElement =>
    h(
      'button',
      { class: 'person', type: 'button', testid: 'zt-pick-donor-row', onclick: () => decide('pick', donor.code) },
      h('div', { class: 'av', 'aria-hidden': 'true' }, initials(donor.name)),
      h('div', { class: 'pn' }, h('div', { class: donor.name ? 'n' : 'n none' }, donor.name || 'No name yet')),
      h('span', { class: 'kind' }, 'Donor'),
    );

  const draw = (): void => {
    const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = request.donors.filter((donor) => words.every((word) => donor.name.toLowerCase().includes(word)));
    count.textContent = shown.length === request.donors.length ? `${request.donors.length === 1 ? '1 donor' : `${request.donors.length} donors`}` : `${shown.length} of ${request.donors.length} donors`;
    list.replaceChildren(...shown.map(row));
    if (request.donors.length === 0) {
      list.append(h('div', { class: 'nomatch', testid: 'zt-pick-donor-empty' }, 'Your list has no donors yet. Cancel, then choose New donor.'));
    } else if (shown.length === 0) {
      list.append(h('div', { class: 'nomatch' }, `No donor matches “${search.value.trim()}”`));
    }
  };
  search.addEventListener('input', draw);
  cancel.addEventListener('click', () => decide('cancel'));

  root.replaceChildren(
    h(
      'div',
      { class: 'screen tint', testid: 'zt-pick-donor' },
      windowHeader(),
      h(
        'div',
        { class: 'pick-tools' },
        windowTitle('Select donor', request.origin, request.operation),
        h('label', { class: 'search' }, svg('search', 16, 2, '#57606A'), search),
        count,
      ),
      error,
      list,
      h('div', { class: 'actions' }, cancel),
    ),
  );
  draw();
  search.focus();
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
    if (request.kind === 'donor') renderForm(root, requestId, request);
    else if (request.kind === 'pickDonor') renderPick(root, requestId, request);
    else throw new Error('wrong window');
  } catch (error) {
    renderError(root, error instanceof RequestFailed ? error.message : 'This request is no longer open. Close this window.');
  }
}

void render();
