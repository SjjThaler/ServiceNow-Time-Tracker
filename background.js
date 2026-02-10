/**
 * Background service worker for ServiceNow Time Tracker.
 * Manages the timer via chrome.alarms (survives service worker suspension).
 * Persists timer state in chrome.storage.local.
 */

importScripts('servicenow-api.js');

const ALARM_NAME = 'sn-timer-tick';
const TICK_INTERVAL = 1; // minutes — alarms minimum is 1 min in MV3
const QUARTER = 15 * 60 * 1000; // 15 minutes in ms

/** Round a timestamp to the nearest quarter hour. */
function roundToNearestQuarter(ts) {
  return Math.round(ts / QUARTER) * QUARTER;
}

/** Round a timestamp UP to the next quarter hour. */
function roundUpToQuarter(ts) {
  return Math.ceil(ts / QUARTER) * QUARTER;
}

// ── Timer state helpers ─────────────────────────────────────────────

async function getTimerState() {
  const { timerState } = await chrome.storage.local.get('timerState');
  return timerState || null;
}

async function setTimerState(state) {
  await chrome.storage.local.set({ timerState: state });
}

async function clearTimerState() {
  await chrome.storage.local.remove('timerState');
}

// ── Badge helpers ───────────────────────────────────────────────────

function formatElapsed(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}`;
  return `${m}m`;
}

async function updateBadge() {
  const state = await getTimerState();
  if (state && state.status === 'running') {
    const elapsed = Date.now() - state.startTime;
    chrome.action.setBadgeText({ text: formatElapsed(elapsed) });
    chrome.action.setBadgeBackgroundColor({ color: '#e53935' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ── Alarm handler (updates badge every minute) ──────────────────────

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    updateBadge();
  }
});

// ── Message handler (popup <-> background) ──────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch(err => sendResponse({ error: err.message }));
  return true; // keep channel open for async response
});

let _cachedCompanies = null;

async function handleMessage(msg) {
  switch (msg.action) {
    case 'startTimer':
      return startTimer(msg);
    case 'stopTimer':
      return stopTimer();
    case 'getStatus':
      return getStatus();
    case 'submitTime':
      return submitTime(msg);
    case 'discardTimer':
      return discardTimer();
    case 'fetchTasks':
      return { tasks: await SnApi.getMyTasks() };
    case 'fetchCategories':
      return { categories: await SnApi.getCategories() };
    case 'fetchBillingTypes':
      return { billingTypes: await SnApi.getBillingTypes() };
    case 'fetchCompanies':
      if (!_cachedCompanies) _cachedCompanies = await SnApi.getCompanies();
      return { companies: _cachedCompanies };
    case 'fetchTodayEntries': {
      const { tableName } = await chrome.storage.sync.get({ tableName: 'task_time_worked' });
      return { entries: await SnApi.getTodayTimeEntries(tableName) };
    }
    default:
      throw new Error(`Unknown action: ${msg.action}`);
  }
}

async function startTimer({ task, category, billingType, comment, company }) {
  const existing = await getTimerState();
  if (existing && existing.status === 'running') {
    throw new Error('A timer is already running. Stop it first.');
  }

  const state = {
    status: 'running',
    startTime: Date.now(),
    task,         // { sys_id, number, short_description }
    category,     // { value, label }
    billingType,  // sys_id string or ''
    comment,
    company       // { sys_id, name } or null
  };

  await setTimerState(state);
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: TICK_INTERVAL });
  await updateBadge();
  return { ok: true };
}

async function stopTimer() {
  const state = await getTimerState();
  if (!state || state.status !== 'running') {
    throw new Error('No timer is running.');
  }

  state.status = 'stopped';
  state.startTime = roundToNearestQuarter(state.startTime);
  state.endTime = roundUpToQuarter(Date.now());
  // Ensure minimum 15 min when rounding causes start == end
  if (state.endTime <= state.startTime) {
    state.endTime = state.startTime + QUARTER;
  }
  await setTimerState(state);
  chrome.alarms.clear(ALARM_NAME);
  chrome.action.setBadgeText({ text: '' });
  return { ok: true, timerState: state };
}

async function getStatus() {
  const state = await getTimerState();
  if (!state) return { status: 'idle' };
  if (state.status === 'running') {
    return {
      status: 'running',
      elapsed: Date.now() - state.startTime,
      ...state
    };
  }
  return { status: 'stopped', ...state };
}

async function submitTime({ task, category, billingType, comment, startTime, endTime, company }) {
  const { tableName } = await chrome.storage.sync.get({ tableName: 'task_time_worked' });

  // Format dates for ServiceNow (YYYY-MM-DD HH:mm:ss)
  const fmtDate = (ts) => {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  };

  // Get the current user sys_id for the user field
  const userId = await SnApi.getCurrentUser();

  const result = await SnApi.submitTimeEntry({
    task: task,
    category: category,
    billingType: billingType || '',
    company: company || '',
    comments: comment,
    start: fmtDate(startTime),
    end: fmtDate(endTime),
    user: userId
  }, tableName);

  await clearTimerState();
  return { ok: true, result };
}

async function discardTimer() {
  await clearTimerState();
  chrome.alarms.clear(ALARM_NAME);
  chrome.action.setBadgeText({ text: '' });
  return { ok: true };
}

// ── On install / startup: restore badge if timer was running ────────

chrome.runtime.onInstalled.addListener(async () => {
  // Migrate: fix stale table name from earlier versions
  const { tableName } = await chrome.storage.sync.get('tableName');
  if (!tableName || tableName === 'time_card') {
    await chrome.storage.sync.set({ tableName: 'task_time_worked' });
    console.log('[BG] Migrated tableName to task_time_worked');
  }
  updateBadge();
});
chrome.runtime.onStartup.addListener(updateBadge);
