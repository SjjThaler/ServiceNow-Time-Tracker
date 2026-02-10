/**
 * ServiceNow API layer.
 * Makes API calls by injecting fetch() into an open ServiceNow tab via
 * chrome.scripting.executeScript (world: 'MAIN'). This gives us full access
 * to the page's cookies and the g_ck CSRF token.
 */

const SnApi = (() => {
  const DEBUG = true;
  const log = (...args) => { if (DEBUG) console.log('[SN-API]', ...args); };
  const logErr = (...args) => { if (DEBUG) console.error('[SN-API]', ...args); };

  let _baseUrl = null;
  let _userSysId = null;

  /** Load the instance URL from extension settings. */
  async function _getBaseUrl() {
    if (_baseUrl) return _baseUrl;
    const { instanceUrl } = await chrome.storage.sync.get('instanceUrl');
    if (!instanceUrl) throw new Error('ServiceNow instance URL not configured. Open extension settings.');
    _baseUrl = instanceUrl.replace(/\/+$/, '');
    log('Base URL:', _baseUrl);
    return _baseUrl;
  }

  /** Find an open ServiceNow tab to inject scripts into. */
  async function _getSnTab() {
    const base = await _getBaseUrl();
    const tabs = await chrome.tabs.query({ url: `${base}/*`, status: 'complete' });
    log('Found SN tabs:', tabs.length);
    if (tabs.length === 0) {
      throw new Error('No ServiceNow tab found. Please open ServiceNow in a browser tab and try again.');
    }
    return tabs[0].id;
  }

  /**
   * Execute a fetch call inside a ServiceNow tab (MAIN world).
   * This runs in the page's JS context, so cookies and g_ck are available.
   */
  async function _apiFetch(path, options = {}) {
    const base = await _getBaseUrl();
    const url = `${base}${path}`;
    const tabId = await _getSnTab();
    const method = options.method || 'GET';
    const body = options.body || null;

    log(`FETCH (via tab ${tabId}) ${method} ${url}`);

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (fetchUrl, fetchMethod, fetchBody) => {
        try {
          const headers = {
            'Accept': 'application/json',
            'Content-Type': 'application/json'
          };
          // g_ck is the CSRF token global available in ServiceNow pages
          if (typeof g_ck !== 'undefined' && g_ck) {
            headers['X-UserToken'] = g_ck;
          }
          const resp = await fetch(fetchUrl, {
            method: fetchMethod,
            headers,
            body: fetchBody || undefined,
            credentials: 'same-origin'
          });
          const respHeaders = {};
          resp.headers.forEach((v, k) => { respHeaders[k] = v; });
          if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { ok: false, status: resp.status, headers: respHeaders, body: text };
          }
          const data = await resp.json();
          return { ok: true, status: resp.status, headers: respHeaders, data };
        } catch (e) {
          return { ok: false, status: 0, error: e.message };
        }
      },
      args: [url, method, body]
    });

    const result = results?.[0]?.result;
    if (!result) {
      throw new Error('Script injection failed. Make sure ServiceNow is fully loaded.');
    }

    log(`Response: ${result.status}`, result.ok ? '(ok)' : '(error)');
    if (result.headers) log('Response headers:', JSON.stringify(result.headers));

    if (result.error) {
      logErr('Fetch error:', result.error);
      throw new Error(result.error);
    }

    if (!result.ok) {
      logErr(`API error ${result.status}. Body:`, (result.body || '').substring(0, 500));
      if (result.status === 401 || result.status === 403) {
        throw new Error('ServiceNow session expired. Please log in to ServiceNow and try again.');
      }
      throw new Error(`ServiceNow API error ${result.status}: ${(result.body || '').substring(0, 200)}`);
    }

    return result.data;
  }

  /** Get the current logged-in user's sys_id. */
  async function getCurrentUser() {
    if (_userSysId) return _userSysId;
    const data = await _apiFetch('/api/now/table/sys_user?sysparm_query=user_name=javascript:gs.getUserName()&sysparm_fields=sys_id,user_name,name&sysparm_limit=1');
    const user = data.result?.[0];
    if (!user) throw new Error('Could not determine current ServiceNow user.');
    _userSysId = user.sys_id;
    log('Current user sys_id:', _userSysId);
    return _userSysId;
  }

  /** Fetch active tasks assigned to the current user (filtered by relevant states per task type). */
  async function getMyTasks() {
    const query = 'active=true^assigned_toDYNAMIC90d1921e5f510100a9ad2572f2b477fe'
      + '^ref_incident.stateIN1,2,3'
      + '^ORref_incident_task.stateIN-5,1,2'
      + '^ORref_change_request.stateIN-5,-4,-3,-2,-1,0'
      + '^ORref_change_task.stateIN-5,1,2'
      + '^ORref_sc_req_item.stateIN-5,1,2,8'
      + '^ORref_sc_task.stateIN-5,1,2,8'
      + '^ORref_u_recurring_task.stateIN-5,1,2,8'
      + '^ORref_sn_customerservice_case.stateIN1,2,18'
      + '^ORref_rm_story.stateIN-6,5,6,1,2,-7,-8,-9'
      + '^ORref_rm_defect.stateIN-5,1,2'
      + '^ORref_rm_enhancement.stateIN-5,-4,-3,2,8,10,11';
    const data = await _apiFetch(
      `/api/now/table/task?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=sys_id,number,short_description&sysparm_limit=100&sysparm_display_value=true`
    );
    log('Tasks fetched:', (data.result || []).length);
    return data.result || [];
  }

  /** Fetch categories from u_valued_options (the reference table for u_category). */
  async function getCategories() {
    // u_category on task_time_worked is a reference to u_valued_options
    try {
      const data = await _apiFetch(
        '/api/now/table/u_valued_options?sysparm_fields=sys_id,u_value,u_label,u_name&sysparm_limit=200&sysparm_display_value=true'
      );
      const results = data.result || [];
      log('u_valued_options raw count:', results.length);
      const allChoices = results.map(r => ({
        value: r.sys_id,
        label: r.u_label || r.u_name || r.u_value || r.sys_id
      }));
      // Only show relevant categories (union of task and no-task modes)
      const allowedLabels = ['task work', 'night work', 'internal work', 'training', 'presales', 'travel time', 'customer management'];
      const choices = allChoices.filter(c => allowedLabels.includes(c.label.toLowerCase()));
      log('Categories fetched from u_valued_options:', choices.length, '(filtered from', allChoices.length, ')');
      return choices;
    } catch (e) {
      logErr('u_valued_options fetch failed:', e.message);
    }

    // Fallback: use time_card metadata for the standard category field
    try {
      const data = await _apiFetch('/api/now/ui/meta/time_card');
      const columns = data.result?.columns || {};
      const categoryCol = columns.category;
      if (categoryCol?.choices) {
        const choices = categoryCol.choices.map(c => ({ value: c.value || c.name, label: c.label || c.value || c.name }));
        log('Categories fallback via time_card meta:', choices.length);
        return choices;
      }
    } catch (e) {
      logErr('time_card meta fallback failed:', e.message);
    }

    return [];
  }

  /** Fetch billing types from u_valued_options, using the reference qualifier from task_time_worked.u_billing_type. */
  async function getBillingTypes() {
    try {
      const data = await _apiFetch(
        '/api/now/table/u_valued_options?sysparm_query=u_active%3Dtrue%5Eu_type%3Doption%5Eu_target_field%3Du_billing_type%5Eu_target_table%3Dservice_offering%5Eu_text_2%3D1&sysparm_fields=sys_id,u_value,u_label,u_name&sysparm_limit=200&sysparm_display_value=true'
      );
      const results = data.result || [];
      const options = results.map(r => ({
        value: r.sys_id,
        label: r.u_label || r.u_name || r.u_value || r.sys_id
      }));
      log('Billing types fetched:', options.length, options.map(o => o.label));
      return options;
    } catch (e) {
      logErr('getBillingTypes failed:', e.message);
      return [];
    }
  }

  /**
   * Submit a time card entry.
   * @param {Object} entry
   * @param {string} entry.task - sys_id of the task
   * @param {string} entry.category - category value
   * @param {string} entry.comments - user comment
   * @param {string} entry.start - start datetime in SN format (YYYY-MM-DD HH:mm:ss)
   * @param {string} entry.end - end datetime in SN format
   * @param {string} entry.user - sys_id of the user
   */
  async function submitTimeEntry(entry, tableName = 'time_card') {
    // Calculate time_worked as a GlideDuration (HH:mm:ss)
    const startMs = new Date(entry.start.replace(' ', 'T')).getTime();
    const endMs = new Date(entry.end.replace(' ', 'T')).getTime();
    const diffSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
    const h = Math.floor(diffSec / 3600);
    const m = Math.floor((diffSec % 3600) / 60);
    const s = diffSec % 60;
    const timeWorked = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;

    // work_date is just the date portion
    const workDate = entry.end.split(' ')[0];

    const payload = {
      task: entry.task || '',
      category: entry.category,
      u_category: entry.category,
      u_billing_type: entry.billingType || '',
      u_company: entry.company || '',
      comments: entry.comments,
      u_start_time: entry.start,
      u_end_time: entry.end,
      work_date: workDate,
      time_worked: timeWorked,
      user: entry.user
    };
    log('Submitting time entry:', JSON.stringify(payload));
    const data = await _apiFetch(`/api/now/table/${tableName}`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    log('Created time card:', JSON.stringify(data.result));

    return data.result;
  }

  /** Fetch companies (customers) for the company field. Paginates to get all results. */
  async function getCompanies() {
    const PAGE_SIZE = 500;
    let offset = 0;
    let all = [];
    while (true) {
      const data = await _apiFetch(
        `/api/now/table/core_company?sysparm_query=customer=true%5EORDERBYname&sysparm_fields=sys_id,name&sysparm_limit=${PAGE_SIZE}&sysparm_offset=${offset}&sysparm_display_value=true`
      );
      const results = data.result || [];
      all = all.concat(results);
      log(`Companies page at offset ${offset}: ${results.length} records`);
      if (results.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
    log('Companies fetched total:', all.length);
    return all.map(r => ({ sys_id: r.sys_id, name: r.name }));
  }

  /** Fetch today's time entries for the current user. */
  async function getTodayTimeEntries(tableName = 'task_time_worked') {
    const userId = await getCurrentUser();
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD in UTC
    const query = `user=${userId}^work_date=${today}`;
    const fields = 'sys_id,task,u_start_time,u_end_time,comments,u_category,time_worked';
    const url = `/api/now/table/${tableName}?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=${fields}&sysparm_display_value=all&sysparm_limit=50`;
    const data = await _apiFetch(url);
    return data.result || [];
  }

  /** Clear cached data (e.g. when instance URL changes). */
  function clearCache() {
    _baseUrl = null;
    _userSysId = null;
    log('Cache cleared');
  }

  return {
    getCurrentUser,
    getMyTasks,
    getCategories,
    getBillingTypes,
    getCompanies,
    submitTimeEntry,
    getTodayTimeEntries,
    clearCache
  };
})();
