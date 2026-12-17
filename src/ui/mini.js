// Top bar of a mini window: shows where the page is and moves it into the sidebar.

const api = window.bend;
const address = document.getElementById('address');
let current = { url: '' };

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function show() {
  if (document.activeElement !== address) address.value = hostOf(current.url) || '';
}

api.on('mini-state', (next) => {
  current = next;
  document.body.classList.toggle('mac', next.platform === 'darwin');
  document.documentElement.style.setProperty('--space-color', next.spaceColor);
  document.getElementById('space-name').textContent = next.spaceName;
  document.title = next.title || 'Bend';
  show();
});

address.addEventListener('focus', () => {
  address.value = current.url && current.url !== 'about:blank' ? current.url : '';
  address.select();
});
address.addEventListener('blur', show);
document.getElementById('address-form').addEventListener('submit', (e) => {
  e.preventDefault();
  api.send('mini:navigate', address.value);
  address.blur();
});
address.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') address.blur();
});
document.getElementById('open-in').addEventListener('click', () => api.send('mini:open-in-space'));
document.getElementById('copy').addEventListener('click', () => api.send('mini:copy'));
