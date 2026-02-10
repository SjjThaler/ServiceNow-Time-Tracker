/**
 * Popup UI controller for ServiceNow Time Tracker.
 * Communicates with the background service worker via chrome.runtime.sendMessage.
 */

// ── DOM refs ────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const screens = {
  setupRequired: $('screen-setup-required'),
  setup: $('screen-setup'),
  running: $('screen-running'),
  review: $('screen-review')
};

const errorBanner = $('error-banner');
const successBanner = $('success-banner');

// Setup screen
const taskSearch = $('task-search');
const taskDropdown = $('task-dropdown');
const selectedTaskEl = $('selected-task');
const categorySelect = $('category-select');
const commentInput = $('comment-input');
const btnStart = $('btn-start');
const btnManual = $('btn-manual');

// Running screen
const runningTaskInfo = $('running-task-info');
const elapsedTime = $('elapsed-time');
const btnStop = $('btn-stop');

// Company
const companySection = $('company-section');
const companySearch = $('company-search');
const companyDropdown = $('company-dropdown');
const selectedCompanyEl = $('selected-company');
const reviewCompanySection = $('review-company-section');
const reviewCompanyInfo = $('review-company-info');

// Billing type
const billingSection = $('billing-section');
const billingSelect = $('billing-select');

// Review screen
const reviewTaskInfo = $('review-task-info');
const reviewCategory = $('review-category');
const reviewBillingSection = $('review-billing-section');
const reviewBilling = $('review-billing');
const reviewComment = $('review-comment');
const reviewStart = $('review-start');
const reviewEnd = $('review-end');
const reviewDuration = $('review-duration');
const btnDiscard = $('btn-discard');
const btnSubmit = $('btn-submit');

// Mode toggle & task section
const btnModeTask = $('btn-mode-task');
const btnModeNoTask = $('btn-mode-no-task');
const taskSection = $('task-section');

// ── State ───────────────────────────────────────────────────────────

let allTasks = [];
let allCategories = [];
let allBillingTypes = [];
let allCompanies = [];
let selectedTask = null;
let selectedCompany = null;
let noTaskMode = false;
let timerInterval = null;
let timelineEntries = [];

// Category labels for each mode
const TASK_CATEGORIES = ['task work', 'night work', 'travel time'];
const NO_TASK_CATEGORIES = ['internal work', 'presales', 'travel time', 'training', 'customer management'];

// Categories that show the company field (no-task mode only)
const COMPANY_CATEGORIES = ['customer management', 'presales', 'travel time'];
const MANDATORY_COMPANY_CATEGORY = 'customer management';

// ── Helpers ─────────────────────────────────────────────────────────

function showScreen(name) {
  Object.values(screens).forEach(s => s.classList.add('hidden'));
  screens[name]?.classList.remove('hidden');
  document.body.classList.toggle('wide', name === 'review');
}

function showError(msg) {
  errorBanner.textContent = msg;
  errorBanner.classList.remove('hidden');
  setTimeout(() => errorBanner.classList.add('hidden'), 6000);
}

function clearError() {
  errorBanner.classList.add('hidden');
}

function showSuccess(msg) {
  successBanner.textContent = msg;
  successBanner.classList.remove('hidden');
  setTimeout(() => successBanner.classList.add('hidden'), 5000);
}

async function sendMsg(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (resp?.error) return reject(new Error(resp.error));
      resolve(resp);
    });
  });
}

const QUARTER = 15 * 60 * 1000;

function roundToNearestQuarter(ts) {
  return Math.round(ts / QUARTER) * QUARTER;
}

function roundUpToQuarter(ts) {
  return Math.ceil(ts / QUARTER) * QUARTER;
}

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function toLocalDatetimeValue(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function taskInfoHtml(task) {
  if (!task) return '<span style="color:#718096">No task (general time)</span>';
  return `<span class="task-number">${task.number}</span> ${task.short_description || '(no description)'}`;
}

// ── Inline timeline helpers ──────────────────────────────────────────

const HOUR_HEIGHT = 60;
const TL_PAD_TOP = 8; // must match .timeline padding-top
let tlShiftStartMin = 7 * 60;
let tlShiftEndMin = 18 * 60;

function tlParseTime(str) {
  if (!str) return 7 * 60;
  const [h, m] = str.split(':').map(Number);
  return h * 60 + (m || 0);
}

function tlToMinSinceMidnight(dt) {
  if (!dt) return null;
  let d;
  if (typeof dt === 'number') {
    d = new Date(dt);
  } else {
    // SN internal .value is UTC "YYYY-MM-DD HH:mm:ss" — append Z so JS parses as UTC
    d = new Date(String(dt).replace(' ', 'T') + 'Z');
  }
  if (isNaN(d.getTime())) return null;
  return d.getHours() * 60 + d.getMinutes();
}

function tlFormatTime(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function tlMinutesToPx(minutes) {
  return TL_PAD_TOP + ((minutes - tlShiftStartMin) / 60) * HOUR_HEIGHT;
}

function tlEscapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

async function loadAndRenderTimeline() {
  const timelineEl = $('timeline');
  if (!timelineEl) return;

  // Load shift settings
  const settings = await chrome.storage.sync.get({ shiftStart: '07:00', shiftEnd: '18:00' });
  tlShiftStartMin = tlParseTime(settings.shiftStart);
  tlShiftEndMin = tlParseTime(settings.shiftEnd);

  // Fetch today's entries
  try {
    const resp = await sendMsg({ action: 'fetchTodayEntries' });
    timelineEntries = resp?.entries || [];
  } catch (e) {
    timelineEntries = [];
  }

  renderTimeline();
}

function renderTimeline() {
  const timelineEl = $('timeline');
  if (!timelineEl) return;

  timelineEl.innerHTML = '';
  const totalHours = (tlShiftEndMin - tlShiftStartMin) / 60;
  timelineEl.style.height = (totalHours * HOUR_HEIGHT) + 'px';

  // Hour slots
  for (let i = 0; i < totalHours; i++) {
    const slot = document.createElement('div');
    slot.className = 'hour-slot';

    const label = document.createElement('span');
    label.className = 'hour-label';
    label.textContent = tlFormatTime(tlShiftStartMin + i * 60);
    slot.appendChild(label);

    for (let q = 1; q <= 3; q++) {
      const line = document.createElement('div');
      line.className = 'quarter-line';
      slot.appendChild(line);
    }
    timelineEl.appendChild(slot);
  }

  // Sum recorded hours from time_worked (GlideDuration: value may be "1970-01-01 HH:mm:ss" or "HH:mm:ss")
  let totalMinutes = 0;
  for (const entry of timelineEntries) {
    const tw = entry.time_worked?.value || entry.time_worked || '';
    // Extract the time portion (after space if date prefix exists)
    const timePart = tw.includes(' ') ? tw.split(' ').pop() : tw;
    const parts = timePart.split(':').map(Number);
    if (parts.length >= 2) totalMinutes += (parts[0] || 0) * 60 + (parts[1] || 0);
  }
  const totalEl = $('timeline-total');
  if (totalEl) {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    totalEl.textContent = `(${h}h${m > 0 ? ' ' + m + 'm' : ''})`;
  }

  // Submitted entries
  for (const entry of timelineEntries) {
    const startStr = entry.u_start_time?.value || entry.u_start_time?.display_value || entry.u_start_time || '';
    const endStr = entry.u_end_time?.value || entry.u_end_time?.display_value || entry.u_end_time || '';
    const startMin = tlToMinSinceMidnight(startStr);
    const endMin = tlToMinSinceMidnight(endStr);
    if (startMin == null || endMin == null || endMin <= startMin) continue;

    const top = tlMinutesToPx(Math.max(startMin, tlShiftStartMin));
    const bottom = tlMinutesToPx(Math.min(endMin, tlShiftEndMin));
    if (bottom - top <= 0) continue;

    const block = document.createElement('div');
    block.className = 'entry-block';
    block.style.top = top + 'px';
    block.style.height = (bottom - top) + 'px';

    const taskDisplay = entry.task?.display_value || entry.task?.value || '';
    const comment = entry.comments?.display_value || entry.comments?.value || entry.comments || '';
    block.innerHTML = `<div class="entry-label">${tlEscapeHtml(taskDisplay || comment || 'Time entry')}</div>
      <div class="entry-time">${tlFormatTime(startMin)} – ${tlFormatTime(endMin)}</div>`;
    timelineEl.appendChild(block);
  }

  // Preview
  updateTimelinePreview();
}

function updateTimelinePreview() {
  const timelineEl = $('timeline');
  if (!timelineEl) return;

  const old = timelineEl.querySelector('.preview-block');
  if (old) old.remove();

  const startTs = new Date(reviewStart.value).getTime();
  const endTs = new Date(reviewEnd.value).getTime();
  if (!startTs || !endTs || endTs <= startTs) return;

  const startMin = tlToMinSinceMidnight(startTs);
  const endMin = tlToMinSinceMidnight(endTs);
  if (startMin == null || endMin == null || endMin <= startMin) return;

  const top = tlMinutesToPx(Math.max(startMin, tlShiftStartMin));
  const bottom = tlMinutesToPx(Math.min(endMin, tlShiftEndMin));
  if (bottom - top <= 0) return;

  const block = document.createElement('div');
  block.className = 'preview-block';
  block.style.top = top + 'px';
  block.style.height = (bottom - top) + 'px';

  const taskLabel = selectedTask
    ? `${selectedTask.number} ${selectedTask.short_description || ''}`
    : (reviewComment.value || 'Current entry');
  block.innerHTML = `<div class="entry-label">${tlEscapeHtml(taskLabel)}</div>
    <div class="entry-time">${tlFormatTime(startMin)} – ${tlFormatTime(endMin)}</div>`;
  timelineEl.appendChild(block);
}

// ── Task search / selection ─────────────────────────────────────────

function renderTaskDropdown(filter) {
  const q = filter.toLowerCase();
  const matches = q
    ? allTasks.filter(t =>
        t.number.toLowerCase().includes(q) ||
        (t.short_description || '').toLowerCase().includes(q)
      )
    : allTasks;

  if (matches.length === 0) {
    taskDropdown.innerHTML = '<div class="dropdown-item" style="color:#999">No tasks found</div>';
  } else {
    taskDropdown.innerHTML = matches.map(t =>
      `<div class="dropdown-item" data-sysid="${t.sys_id}">
        <span class="task-number">${t.number}</span>${t.short_description || ''}
      </div>`
    ).join('');
  }
  taskDropdown.classList.remove('hidden');
}

taskSearch.addEventListener('focus', () => renderTaskDropdown(taskSearch.value));
taskSearch.addEventListener('input', () => renderTaskDropdown(taskSearch.value));

taskDropdown.addEventListener('click', (e) => {
  const item = e.target.closest('.dropdown-item');
  if (!item || !item.dataset.sysid) return;

  selectedTask = allTasks.find(t => t.sys_id === item.dataset.sysid);
  selectedTaskEl.innerHTML = `${taskInfoHtml(selectedTask)} <span class="remove-tag">&times;</span>`;
  selectedTaskEl.classList.remove('hidden');
  taskSearch.value = '';
  taskDropdown.classList.add('hidden');
  updateStartButton();
});

selectedTaskEl.addEventListener('click', (e) => {
  if (e.target.classList.contains('remove-tag')) {
    selectedTask = null;
    selectedTaskEl.classList.add('hidden');
    updateStartButton();
  }
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('.search-wrap')) {
    taskDropdown.classList.add('hidden');
    companyDropdown.classList.add('hidden');
  }
});

// ── Company search / selection ──────────────────────────────────────

function renderCompanyDropdown(filter) {
  const q = filter.toLowerCase();
  const matches = q
    ? allCompanies.filter(c => c.name.toLowerCase().includes(q))
    : allCompanies;

  if (matches.length === 0) {
    companyDropdown.innerHTML = '<div class="dropdown-item" style="color:#999">No companies found</div>';
  } else {
    companyDropdown.innerHTML = matches.map(c =>
      `<div class="dropdown-item" data-sysid="${c.sys_id}">${c.name}</div>`
    ).join('');
  }
  companyDropdown.classList.remove('hidden');
}

companySearch.addEventListener('focus', () => renderCompanyDropdown(companySearch.value));
companySearch.addEventListener('input', () => renderCompanyDropdown(companySearch.value));

companyDropdown.addEventListener('click', (e) => {
  const item = e.target.closest('.dropdown-item');
  if (!item || !item.dataset.sysid) return;

  selectedCompany = allCompanies.find(c => c.sys_id === item.dataset.sysid);
  selectedCompanyEl.innerHTML = `${selectedCompany.name} <span class="remove-tag">&times;</span>`;
  selectedCompanyEl.classList.remove('hidden');
  companySearch.value = '';
  companyDropdown.classList.add('hidden');
  updateStartButton();
});

selectedCompanyEl.addEventListener('click', (e) => {
  if (e.target.classList.contains('remove-tag')) {
    selectedCompany = null;
    selectedCompanyEl.classList.add('hidden');
    updateStartButton();
  }
});

function getSelectedCategoryLabel() {
  const idx = categorySelect.selectedIndex;
  return (idx >= 0 ? categorySelect.options[idx]?.text : '').toLowerCase();
}

function updateCompanyVisibility() {
  const catLabel = getSelectedCategoryLabel();
  const show = noTaskMode && COMPANY_CATEGORIES.includes(catLabel);
  companySection.classList.toggle('hidden', !show);
  if (!show) {
    selectedCompany = null;
    selectedCompanyEl.classList.add('hidden');
    companySearch.value = '';
  }
  updateStartButton();
}

categorySelect.addEventListener('change', updateCompanyVisibility);

function updateStartButton() {
  const catLabel = getSelectedCategoryLabel();
  const companyMandatory = noTaskMode && catLabel === MANDATORY_COMPANY_CATEGORY;
  const needsCompany = companyMandatory && !selectedCompany;
  const noComment = !commentInput.value.trim();
  const disabled = (!noTaskMode && !selectedTask) || needsCompany || noComment;
  btnStart.disabled = disabled;
  btnManual.disabled = disabled;
}

commentInput.addEventListener('input', updateStartButton);

// ── Mode toggle ─────────────────────────────────────────────────────

function setMode(isNoTask) {
  noTaskMode = isNoTask;
  btnModeTask.classList.toggle('active', !isNoTask);
  btnModeNoTask.classList.toggle('active', isNoTask);
  taskSection.classList.toggle('hidden', isNoTask);
  billingSection.classList.toggle('hidden', isNoTask);

  if (isNoTask) {
    selectedTask = null;
    selectedTaskEl.classList.add('hidden');
    taskSearch.value = '';
  }

  filterCategories();
  updateCompanyVisibility();
}

function filterCategories() {
  const allowed = noTaskMode ? NO_TASK_CATEGORIES : TASK_CATEGORIES;
  const defaultLabel = noTaskMode ? 'internal work' : 'task work';
  const filtered = allCategories.filter(c => allowed.includes(c.label.toLowerCase()));
  populateCategorySelect(categorySelect, filtered);
  // Set default
  const def = filtered.find(c => c.label.toLowerCase() === defaultLabel);
  if (def) categorySelect.value = def.value;
}

btnModeTask.addEventListener('click', () => setMode(false));
btnModeNoTask.addEventListener('click', () => setMode(true));

// ── Load data ───────────────────────────────────────────────────────

const CONNECTION_ERRORS = ['No ServiceNow tab found', 'session expired', 'instance URL not configured'];

function isConnectionError(msg) {
  return CONNECTION_ERRORS.some(e => msg.toLowerCase().includes(e.toLowerCase()));
}

function showLoadError(context, err) {
  showError(isConnectionError(err.message) ? err.message : `Failed to load ${context}: ${err.message}`);
}

async function loadTasks() {
  try {
    const resp = await sendMsg({ action: 'fetchTasks' });
    allTasks = resp.tasks || [];
  } catch (err) {
    showLoadError('tasks', err);
  }
}

async function loadCategories() {
  try {
    const resp = await sendMsg({ action: 'fetchCategories' });
    allCategories = resp.categories || [];
    filterCategories();
    populateCategorySelect(reviewCategory, allCategories);
  } catch (err) {
    showLoadError('categories', err);
  }
}

async function loadCompanies() {
  if (allCompanies.length > 0) return;
  try {
    const resp = await sendMsg({ action: 'fetchCompanies' });
    allCompanies = resp.companies || [];
  } catch (err) {
    showLoadError('companies', err);
  }
}

async function loadBillingTypes() {
  try {
    const resp = await sendMsg({ action: 'fetchBillingTypes' });
    allBillingTypes = resp.billingTypes || [];
    populateSelect(billingSelect, allBillingTypes);
    populateSelect(reviewBilling, allBillingTypes);
    // Default to "Internal or all-inclusive"
    const def = allBillingTypes.find(b => b.label.toLowerCase() === 'internal or all-inclusive');
    if (def) billingSelect.value = def.value;
  } catch (err) {
    showLoadError('billing types', err);
  }
}

function populateSelect(selectEl, options) {
  selectEl.innerHTML = '<option value="">-- Select --</option>';
  options.forEach(o => {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label || o.value;
    selectEl.appendChild(opt);
  });
}

function populateCategorySelect(selectEl, categories) {
  selectEl.innerHTML = '<option value="">-- Select category --</option>';
  (categories || allCategories).forEach(c => {
    const opt = document.createElement('option');
    opt.value = c.value;
    opt.textContent = c.label || c.value;
    selectEl.appendChild(opt);
  });
}

// ── Timer tick (updates the display every second while popup is open) ──

function startElapsedTick(startTime) {
  stopElapsedTick();
  const tick = () => {
    elapsedTime.textContent = formatDuration(Date.now() - startTime);
  };
  tick();
  timerInterval = setInterval(tick, 1000);
}

function stopElapsedTick() {
  if (timerInterval) { clearInterval(timerInterval); timerInterval = null; }
}

// ── Button handlers ─────────────────────────────────────────────────

btnStart.addEventListener('click', async () => {
  if (!noTaskMode && !selectedTask) return;
  clearError();
  btnStart.disabled = true;

  try {
    const billingVal = noTaskMode ? '' : billingSelect.value;
    await sendMsg({
      action: 'startTimer',
      task: selectedTask || null,
      category: { value: categorySelect.value, label: categorySelect.options[categorySelect.selectedIndex]?.text || '' },
      billingType: billingVal,
      company: selectedCompany || null,
      comment: commentInput.value
    });
    await showCurrentState();
  } catch (err) {
    showError(err.message);
    btnStart.disabled = false;
  }
});

btnStop.addEventListener('click', async () => {
  clearError();
  try {
    await sendMsg({ action: 'stopTimer' });
    await showCurrentState();
  } catch (err) {
    showError(err.message);
  }
});

// ── Manual Entry ─────────────────────────────────────────────────

btnManual.addEventListener('click', async () => {
  if (!noTaskMode && !selectedTask) return;
  clearError();

  // Capture form state
  const task = selectedTask || null;
  const company = selectedCompany || null;
  const catValue = categorySelect.value;
  const catLabel = categorySelect.options[categorySelect.selectedIndex]?.text || '';
  const billingVal = noTaskMode ? '' : billingSelect.value;
  const comment = commentInput.value;

  // Populate review screen
  reviewTaskInfo.innerHTML = taskInfoHtml(task);
  reviewComment.value = comment;

  // Ensure category/billing selects are populated
  if (allCategories.length === 0) await loadCategories();
  populateCategorySelect(reviewCategory, allCategories);
  reviewCategory.value = catValue;

  if (allBillingTypes.length === 0) await loadBillingTypes();
  reviewBilling.value = billingVal;
  reviewBillingSection.classList.toggle('hidden', !task);

  // Company
  if (company && company.sys_id) {
    reviewCompanyInfo.textContent = company.name;
    reviewCompanySection.classList.remove('hidden');
  } else {
    reviewCompanySection.classList.add('hidden');
  }

  // Set start=now rounded to nearest quarter, end=same
  const now = Date.now();
  const roundedStart = roundToNearestQuarter(now);
  reviewStart.value = toLocalDatetimeValue(roundedStart);
  reviewEnd.value = toLocalDatetimeValue(roundedStart);
  updateReviewDuration();

  btnSubmit.disabled = false;
  showScreen('review');
  loadAndRenderTimeline();
});

// ── Quick-add duration buttons ───────────────────────────────────

document.querySelectorAll('[data-add-minutes]').forEach(btn => {
  btn.addEventListener('click', () => {
    const minutes = parseInt(btn.dataset.addMinutes, 10);
    let endMs = new Date(reviewEnd.value).getTime();
    if (!endMs || isNaN(endMs)) {
      endMs = new Date(reviewStart.value).getTime();
    }
    if (!endMs || isNaN(endMs)) return;
    endMs += minutes * 60 * 1000;
    reviewEnd.value = toLocalDatetimeValue(endMs);
    updateReviewDuration();
    updateTimelinePreview();
  });
});

btnDiscard.addEventListener('click', async () => {
  clearError();
  try {
    await sendMsg({ action: 'discardTimer' });
    selectedTask = null;
    selectedTaskEl.classList.add('hidden');
    selectedCompany = null;
    selectedCompanyEl.classList.add('hidden');
    commentInput.value = '';
    await showCurrentState();
  } catch (err) {
    showError(err.message);
  }
});

btnSubmit.addEventListener('click', async () => {
  clearError();
  btnSubmit.disabled = true;

  try {
    const startTs = new Date(reviewStart.value).getTime();
    const endTs = new Date(reviewEnd.value).getTime();

    if (endTs <= startTs) {
      showError('End time must be after start time.');
      btnSubmit.disabled = false;
      return;
    }

    if (!reviewComment.value.trim()) {
      showError('Comment is required.');
      btnSubmit.disabled = false;
      return;
    }

    const submitBilling = reviewBilling.value || '';
    await sendMsg({
      action: 'submitTime',
      task: selectedTask?.sys_id || '',
      category: reviewCategory.value,
      billingType: submitBilling,
      company: selectedCompany?.sys_id || '',
      comment: reviewComment.value,
      startTime: startTs,
      endTime: endTs
    });

    // Reset
    selectedTask = null;
    selectedTaskEl.classList.add('hidden');
    selectedCompany = null;
    selectedCompanyEl.classList.add('hidden');
    commentInput.value = '';
    showScreen('setup');
    showSuccess('Time entry submitted successfully.');
  } catch (err) {
    showError(err.message);
    btnSubmit.disabled = false;
  }
});

$('btn-open-settings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

$('btn-refresh').addEventListener('click', async () => {
  const btn = $('btn-refresh');
  btn.classList.add('spinning');
  btn.disabled = true;
  clearError();
  try {
    await showCurrentState();
  } finally {
    btn.classList.remove('spinning');
    btn.disabled = false;
  }
});

// Update duration display and timeline preview when review times change
reviewStart.addEventListener('change', () => { updateReviewDuration(); updateTimelinePreview(); });
reviewEnd.addEventListener('change', () => { updateReviewDuration(); updateTimelinePreview(); });

function updateReviewDuration() {
  const s = new Date(reviewStart.value).getTime();
  const e = new Date(reviewEnd.value).getTime();
  if (s && e && e > s) {
    reviewDuration.textContent = `Duration: ${formatDuration(e - s)}`;
  } else {
    reviewDuration.textContent = '';
  }
}

// ── Main: determine current state and show the right screen ─────────

async function showCurrentState() {
  stopElapsedTick();

  const { instanceUrl } = await chrome.storage.sync.get('instanceUrl');
  if (!instanceUrl) {
    showScreen('setupRequired');
    return;
  }

  try {
    const status = await sendMsg({ action: 'getStatus' });

    if (status.status === 'running') {
      runningTaskInfo.innerHTML = taskInfoHtml(status.task);
      startElapsedTick(status.startTime);
      selectedTask = status.task;
      showScreen('running');

    } else if (status.status === 'stopped') {
      reviewTaskInfo.innerHTML = taskInfoHtml(status.task);
      reviewComment.value = status.comment || '';
      reviewStart.value = toLocalDatetimeValue(status.startTime);
      reviewEnd.value = toLocalDatetimeValue(status.endTime);
      selectedTask = status.task;
      btnSubmit.disabled = false;

      // Populate review category and set the value
      if (allCategories.length === 0) await loadCategories();
      reviewCategory.value = status.category?.value || '';

      // Populate review billing type
      if (allBillingTypes.length === 0) await loadBillingTypes();
      reviewBilling.value = status.billingType || '';
      // Show billing section only if there's a task
      reviewBillingSection.classList.toggle('hidden', !status.task);

      // Show company in review if present
      if (status.company && status.company.sys_id) {
        selectedCompany = status.company;
        reviewCompanyInfo.textContent = status.company.name;
        reviewCompanySection.classList.remove('hidden');
      } else {
        selectedCompany = null;
        reviewCompanySection.classList.add('hidden');
      }

      updateReviewDuration();
      showScreen('review');
      loadAndRenderTimeline();

    } else {
      showScreen('setup');
      // Load data in parallel
      await Promise.all([loadTasks(), loadCategories(), loadBillingTypes(), loadCompanies()]);
    }
  } catch (err) {
    showError(err.message);
    showScreen('setup');
  }
}

// ── Init ────────────────────────────────────────────────────────────

showCurrentState();
