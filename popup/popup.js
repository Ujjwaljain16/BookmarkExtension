'use strict';
// The popup never calls the API itself: it asks the service worker, which owns the session.

const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);
const VIEWS = ['bookmark-form', 'saved', 'unsupported', 'auth-prompt'];
let currentTab = null;
let saveable = false;

// What the popup says while signed out, after the last hand-off from the website (if any).
const HANDOFF_TEXT = {
  default: 'Sign in on the Fuze website with Google or email. The extension connects by itself.',
  unreachable: "You're signed in on the Fuze website, but Fuze's server can't be reached right now. Try again in a few minutes.",
  rejected: 'Your session on the Fuze website has ended. Sign in there again and the extension will follow.',
};

function showView(id) {
  for (const view of VIEWS) $(view).hidden = view !== id;
}

function showStatus(message, isError = false) {
  $('status-message').textContent = message;
  $('status-message').classList.toggle('error', isError);
}

function showConnection(status) {
  const label = $('connection-status');
  if (status.signedIn) {
    const who = status.user && (status.user.username || status.user.email);
    label.textContent = status.offline ? 'Offline' : who || 'Connected';
    label.title = status.offline ? "Fuze's server can't be reached right now" : who ? `Connected as ${who}` : 'Connected to Fuze';
    label.className = `connection ${status.offline ? 'warn' : 'ok'}`;
  } else {
    label.textContent = 'Not connected';
    label.title = '';
    label.className = 'connection off';
  }
  if (!status.signedIn) {
    $('auth-prompt-text').textContent = HANDOFF_TEXT[status.handoff] || HANDOFF_TEXT.default;
    $('login-redirect-btn').textContent = status.handoff === 'unreachable' ? 'Try again' : 'Sign in to Fuze';
    showView('auth-prompt');
  } else if ($('saved').hidden) {
    showView(saveable ? 'bookmark-form' : 'unsupported');
  }
}

async function refreshStatus(verify) {
  showConnection(await send({ action: 'getStatus', verify }));
}

function openWeb(path) {
  chrome.tabs.create({ url: FuzeConfig.FUZE_WEB_ORIGIN + path, active: true });
  window.close();
}

function showPage(tab) {
  $('title').value = tab.title || '';
  try {
    $('page-host').textContent = new URL(tab.url).hostname.replace(/^www\./, '');
  } catch (e) {
    $('page-host').textContent = '';
  }
  $('page-host').title = tab.url || '';
  // Only icons the page serves itself; chrome:// icons do not load in the popup.
  if (tab.favIconUrl && /^(https?:|data:image\/)/.test(tab.favIconUrl)) {
    $('page-icon').src = tab.favIconUrl;
    $('page-icon').hidden = false;
    $('page-icon').addEventListener('error', () => { $('page-icon').hidden = true; }, { once: true });
  }
}

function showSaved(result) {
  $('saved-title').textContent = result.wasDuplicate ? 'Already in Fuze' : 'Saved to Fuze';
  $('saved-detail').textContent = result.wasDuplicate
    ? 'You saved this page before. What you entered here was added to it.'
    : result.contentCaptured
      ? "The page's text was saved too, so it's searchable even if the page needs a login."
      : 'Fuze reads the page in the background; it becomes searchable once that is done.';
  showView('saved');
  $('open-fuze').focus();
}

async function save() {
  if (!currentTab || !saveable || $('save-btn').disabled) return;
  $('save-btn').disabled = true;
  showStatus('Saving…');
  try {
    const result = await send({
      action: 'saveTab',
      tabId: currentTab.id,
      title: $('title').value.trim(),
      description: $('description').value.trim(),
      tags: $('tags').value,
    });
    if (result.error) {
      showStatus(result.error, true);
      if (result.authRequired) showConnection({ signedIn: false });
      return;
    }
    showStatus('');
    showSaved(result);
  } catch (e) {
    showStatus("Couldn't reach the extension's background worker. Close the popup and try again.", true);
  } finally {
    $('save-btn').disabled = false;
  }
}

// Only our own service worker may update the popup.
chrome.runtime.onMessage.addListener((message, sender) => {
  if (!sender || sender.id !== chrome.runtime.id || sender.tab) return;
  if (message.action === 'authChanged') refreshStatus(true);
});

document.addEventListener('DOMContentLoaded', async () => {
  // Opening the popup grants activeTab, which exposes this tab's URL and title.
  [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  saveable = Boolean(currentTab && FuzeConfig.isSaveableUrl(currentTab.url));
  if (currentTab) showPage(currentTab);
  if (/Mac/.test(navigator.platform)) $('save-key').textContent = '⌘';

  $('settings-link').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('extension-settings-link').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
  $('login-redirect-btn').addEventListener('click', () => openWeb('/login'));
  $('signup-link').addEventListener('click', (e) => { e.preventDefault(); openWeb('/signup'); });
  $('open-fuze').addEventListener('click', () => openWeb('/bookmarks'));
  $('done-btn').addEventListener('click', () => window.close());

  $('bookmark-form').addEventListener('submit', (e) => { e.preventDefault(); save(); });
  $('bookmark-form').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });

  // The stored session answers at once; the server check follows and corrects it if needed.
  await refreshStatus(false);
  if (!$('bookmark-form').hidden) $('description').focus();
  refreshStatus(true);
});
