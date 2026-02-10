const instanceUrlInput = document.getElementById('instance-url');
const tableNameInput = document.getElementById('table-name');
const defaultCategoryInput = document.getElementById('default-category');
const shiftStartInput = document.getElementById('shift-start');
const shiftEndInput = document.getElementById('shift-end');
const btnSave = document.getElementById('btn-save');
const statusEl = document.getElementById('status');

// Load saved settings
chrome.storage.sync.get({
  instanceUrl: '',
  tableName: 'task_time_worked',
  defaultCategory: '',
  shiftStart: '07:00',
  shiftEnd: '18:00'
}, (items) => {
  instanceUrlInput.value = items.instanceUrl;
  tableNameInput.value = items.tableName;
  defaultCategoryInput.value = items.defaultCategory;
  shiftStartInput.value = items.shiftStart;
  shiftEndInput.value = items.shiftEnd;
});

btnSave.addEventListener('click', () => {
  const instanceUrl = instanceUrlInput.value.trim().replace(/\/+$/, '');
  const tableName = tableNameInput.value.trim() || 'task_time_worked';
  const defaultCategory = defaultCategoryInput.value.trim();
  const shiftStart = shiftStartInput.value || '07:00';
  const shiftEnd = shiftEndInput.value || '18:00';

  if (instanceUrl && !instanceUrl.startsWith('https://')) {
    showStatus('Instance URL must start with https://', 'error');
    return;
  }

  chrome.storage.sync.set({ instanceUrl, tableName, defaultCategory, shiftStart, shiftEnd }, () => {
    showStatus('Settings saved.', 'success');
  });
});

function showStatus(msg, type) {
  statusEl.textContent = msg;
  statusEl.className = `status ${type}`;
  statusEl.classList.remove('hidden');
  setTimeout(() => statusEl.classList.add('hidden'), 3000);
}
