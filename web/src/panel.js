// The centre panel and the toolbar status: one description per connection
// state, written so a failure names the layer at fault and the next step.

import { ENGINE, LOCAL_ACCESS, MACHINE, SETTINGS, remoteCommand } from './settings.js';
import { byId, el, writeClipboard } from './dom.js';

const { gatewayUnit, vncUnit } = SETTINGS.machine;
const COMMAND = Object.freeze({
  tailscale: 'tailscale status',
  restartGateway: remoteCommand(`systemctl --user restart ${gatewayUnit}`),
  vncStatus: remoteCommand(`systemctl --user status ${vncUnit}`),
  gatewayLog: remoteCommand(`journalctl --user -u ${gatewayUnit} -n 30`),
});

function describeProblem(problem) {
  switch (problem.kind) {
    case 'unreachable':
      if (LOCAL_ACCESS) {
        return {
          status: 'Unreachable',
          title: `Can't reach ${MACHINE}`,
          lead: `This browser got no answer from ${MACHINE} at ${location.host}.`,
          layer: `Likely layer: the SSH tunnel. It may have closed, or ${MACHINE} is switched off, asleep or offline.`,
          next: 'Open the SSH tunnel again, then retry.',
        };
      }
      return {
        status: 'Unreachable',
        title: `Can't reach ${MACHINE}`,
        lead: `This browser got no answer from ${MACHINE} over Tailscale.`,
        layer: `Likely layer: the network. Tailscale may be disconnected on this computer, or ${MACHINE} is switched off, asleep or offline.`,
        next: 'Check Tailscale on this computer, then retry.',
        command: COMMAND.tailscale,
      };
    case 'gateway-down':
      return {
        status: 'Service unavailable',
        title: 'The remote gateway is not running',
        lead: `${MACHINE} answered${LOCAL_ACCESS ? '' : ' over Tailscale'} (HTTP ${problem.http}), so the network is fine.`,
        layer: `Likely layer: the gateway service on ${MACHINE}.`,
        next: 'Restart the gateway, then retry.',
        command: COMMAND.restartGateway,
      };
    case 'vnc-down':
      return {
        status: 'Service unavailable',
        title: 'The remote-desktop service is not available',
        lead: 'The gateway is running, but the desktop server is not accepting connections.',
        layer: ENGINE.vncDownLayer,
        next: ENGINE.vncDownNext,
        command: COMMAND.vncStatus,
      };
    case 'forbidden':
      return {
        status: 'Not authorized',
        title: 'This device is not authorized',
        lead: problem.message || (LOCAL_ACCESS ? 'The gateway refused this connection.' : 'The gateway refused this Tailscale account or device.'),
        layer: 'Layer: access control in the gateway. The network and the desktop are fine.',
        next: LOCAL_ACCESS
          ? `Open the page at the exact address in ${MACHINE}'s gateway configuration, directly or through an SSH tunnel, not through a proxy.`
          : `Add this account or device to the allowlist in ${MACHINE}'s gateway configuration, then retry.`,
      };
    case 'rate-limited':
      return {
        status: 'Paused',
        title: 'Too many connection attempts',
        lead: `The gateway limits how often a device may open the desktop. Try again in about ${problem.retryAfterSeconds} s.`,
      };
    case 'locked-out': {
      const minutes = Math.max(1, Math.ceil(problem.retryAfterSeconds / 60));
      return {
        status: 'Locked',
        title: 'Too many wrong passwords',
        lead: `This device is locked out for about ${minutes} minute${minutes === 1 ? '' : 's'} after repeated wrong desktop passwords.`,
        layer: 'Layer: the password lockout in the gateway. The network and the desktop are fine.',
        next: 'Retry after that. Each further lockout lasts twice as long; a correct password clears the count.',
        command: COMMAND.gatewayLog,
      };
    }
    case 'too-many-sessions':
      return {
        status: 'Busy',
        title: `${MACHINE} is open in other ChoppyRemote windows`,
        lead: 'The limit on simultaneous viewers is reached.',
        next: `Close another ChoppyRemote window showing ${MACHINE}, then retry.`,
      };
    case 'timeout':
      return {
        status: 'Timed out',
        title: 'The desktop did not answer in time',
        lead: 'The gateway accepted the connection, but the desktop session did not finish starting.',
        layer: `Likely layer: the desktop server on ${MACHINE}, possibly under heavy load.`,
        next: 'Retry. If it keeps happening, check the service.',
        command: COMMAND.vncStatus,
      };
    case 'retries-exhausted': {
      const last = describeProblem(problem.last);
      return {
        status: 'Connection lost',
        title: 'Connection lost',
        lead: `Reconnecting failed ${problem.attempts} times in a row, so it stopped trying.`,
        layer: last.layer,
        next: `Retry when ${MACHINE} is back.`,
        command: last.command,
      };
    }
    default:
      return {
        status: 'Connection failed',
        title: 'The connection could not be opened',
        lead: 'The connection closed during setup without a reason.',
        next: 'Retry. If it keeps failing, read the gateway log.',
        command: COMMAND.gatewayLog,
      };
  }
}

function secondsUntil(time) {
  return Math.max(0, Math.ceil((time - Date.now()) / 1000));
}

// Returns everything the interface shows for the current state.
function describe(session, chooser) {
  switch (session.state) {
    case 'idle':
      if (chooser?.hasChoice) {
        return {
          tone: 'idle',
          status: 'Disconnected',
          title: 'Choose a computer',
          lead: 'Connecting attaches this window to the desktop already running there. Each computer asks for its own password.',
          chooser: true,
          actions: [],
        };
      }
      return {
        tone: 'idle',
        status: 'Disconnected',
        title: 'Not connected',
        lead: `Connecting attaches this window to the desktop already running on ${MACHINE}.`,
        next: 'Disconnecting or closing the window leaves that desktop and its programs running.',
        actions: ['connect'],
      };
    case 'checking': {
      const again = session.checkRetry;
      return {
        tone: 'busy',
        status: 'Connecting',
        title: `Connecting to ${MACHINE}`,
        lead: again
          ? `No answer from ${MACHINE} yet. Trying again, attempt ${again.attempt} of ${again.max}.`
          : LOCAL_ACCESS ? 'Checking the gateway.' : 'Checking the gateway over Tailscale.',
        next: again ? 'This is normal for a few seconds after this computer wakes up.' : undefined,
        actions: ['cancel'],
      };
    }
    case 'connecting':
      return {
        tone: 'busy',
        status: 'Connecting',
        title: `Connecting to ${MACHINE}`,
        lead: 'Opening the desktop session.',
        actions: ['cancel'],
      };
    case 'auth':
      return {
        tone: 'busy',
        status: 'Password required',
        title: 'Password required',
        lead: `${MACHINE} is reachable. Enter the desktop password to continue.`,
        form: true,
        actions: ['submit', 'cancel'],
      };
    case 'connected':
      return { tone: 'ok', status: 'Connected', actions: [] };
    case 'reconnecting': {
      const { attempt, max, waiting, at, last } = session.retry ?? {};
      const progress = waiting
        ? `Trying again in ${secondsUntil(at)} s. Attempt ${attempt} of ${max}.`
        : `Reconnecting now. Attempt ${attempt ?? 1} of ${max ?? 1}.`;
      return {
        tone: 'busy',
        status: 'Reconnecting',
        title: 'Connection lost',
        lead: progress,
        layer: last && last.kind !== 'lost' ? describeProblem(last).layer : undefined,
        next: `The desktop on ${MACHINE} keeps running meanwhile.`,
        actions: waiting ? ['retry-now', 'cancel'] : ['cancel'],
      };
    }
    default: {
      const problem = describeProblem(session.problem ?? { kind: 'unexpected' });
      return { tone: 'danger', ...problem, actions: ['retry'] };
    }
  }
}

export function createPanel({ app, session, chooser, onConnect, onCancel }) {
  const statusText = byId('status-text');
  const title = byId('panel-title');
  const body = byId('panel-body');
  const actions = byId('panel-actions');
  const form = byId('password-form');
  const passwordInput = byId('password-input');
  const passwordError = byId('password-error');
  let renderedKey = '';
  let countdown = null;

  const ACTION_BUTTONS = {
    connect: () => button('Connect', true, onConnect),
    retry: () => button('Retry', true, () => session.retryNow()),
    'retry-now': () => button('Retry now', true, () => session.retryNow()),
    cancel: () => button('Cancel', false, onCancel),
    submit: () => {
      const submit = button('Connect', true);
      submit.type = 'submit';
      submit.setAttribute('form', form.id);
      return submit;
    },
  };

  function button(label, primary, onClick) {
    const element = el('button', {
      type: 'button',
      class: primary ? 'button button-primary' : 'button',
      text: label,
    });
    if (onClick) element.addEventListener('click', onClick);
    return element;
  }

  function commandRow(command) {
    const copy = el('button', { type: 'button', class: 'button', text: 'Copy' });
    copy.addEventListener('click', async () => {
      copy.textContent = (await writeClipboard(command)) ? 'Copied' : 'Select and copy';
    });
    return el('div', { class: 'command' }, [el('code', { text: command }), copy]);
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const password = passwordInput.value;
    if (password === '') return;
    passwordInput.value = '';
    session.submitPassword(password);
  });

  // force: redraw even if the state did not change, for the chooser's
  // status answers, which arrive after the state was drawn.
  function render({ force = false } = {}) {
    const view = describe(session, chooser);
    const key = JSON.stringify([view, session.authError]);
    if (key === renderedKey && !force) return;
    renderedKey = key;

    app.dataset.state = session.state;
    app.dataset.tone = view.tone;
    statusText.textContent = view.status;

    // Tick once a second only while a retry countdown is on screen.
    clearInterval(countdown);
    countdown = session.state === 'reconnecting' && session.retry?.waiting ? setInterval(render, 1000) : null;

    if (session.state === 'connected') return;

    title.textContent = view.title;
    const paragraphs = [];
    if (view.lead) paragraphs.push(el('p', { class: 'lead', text: view.lead }));
    if (view.layer) paragraphs.push(el('p', { class: 'layer', text: view.layer }));
    if (view.next) paragraphs.push(el('p', { text: view.next }));
    if (view.command) paragraphs.push(commandRow(view.command));
    if (view.chooser) paragraphs.push(el('ul', { class: 'computer-list', 'aria-label': 'Computers' }, chooser.list()));
    body.replaceChildren(...paragraphs);

    const formWasHidden = form.hidden;
    form.hidden = !view.form;
    passwordError.hidden = !session.authError;
    passwordError.textContent = session.authError
      ? 'That password was not accepted. Nothing was retried automatically.'
      : '';
    passwordInput.setAttribute('aria-invalid', String(session.authError));

    const hadFocusInside = actions.contains(document.activeElement);
    actions.replaceChildren(...view.actions.map((name) => ACTION_BUTTONS[name]()));

    if (view.form && (formWasHidden || session.authError)) {
      passwordInput.focus();
    } else if (hadFocusInside) {
      // Keep keyboard users on the panel when its buttons are rebuilt.
      actions.querySelector('button')?.focus();
    }
  }

  return { render };
}
