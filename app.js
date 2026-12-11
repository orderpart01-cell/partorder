/* ============================================================
   Siddheshwar Automobile — Complete App with Supabase
   ============================================================ */
// Account : https://supabase.com/dashboard/project/rtqplpwatfkqklhcqcyp
//this supabase account is from rutwikpatil1811@gmail.com
const SUPABASE_URL = 'https://rtqplpwatfkqklhcqcyp.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJ0cXBscHdhdGZrcWtsaGNxY3lwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzcyMDYzNjAsImV4cCI6MjA5Mjc4MjM2MH0.SlxADkjb_cPMJRfxHFN8wP1dRWUnQxh7k_vF2yJavxM';

// Logins are checked by the database (app_login function). Passwords are
// stored there as one-way hashes and are never kept in this app, in
// localStorage, or readable through the public key.
const ADMIN_SCREENS = ['sheets', 'admin', 'analytics']; // Add Part is open to every user
function isAdmin() { return S.role === 'admin'; }
function getLastUsername() { try { return localStorage.getItem('po_last_user') || ''; } catch(e) { return ''; } }

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY);

/* ── APP LOCK WRITE GUARD ─────────────────────────────────────
   Every change to orders / sheets / parts goes through sb.from(...).
   While the admin has locked the app, any such change by a normal user is
   stopped here (nothing reaches the database), the user is logged out and
   told why. Reads, logging and device heartbeats are not affected. ── */
const LOCK_GUARDED_TABLES = new Set(['orders', 'sheets', 'parts']);
function lockBlocksMe() { return !!(S && S.appLocked && S.user && !isAdmin()); }
function lockedResult() {
  const res = Promise.resolve({ data: null, error: { message: 'The app is locked by the admin', code: 'APP_LOCKED' } });
  const chain = new Proxy(function(){}, {
    get(_, prop) {
      if(prop === 'then') return res.then.bind(res);
      if(prop === 'catch') return res.catch.bind(res);
      if(prop === 'finally') return res.finally.bind(res);
      return () => chain; // .eq(), .select(), .single() … keep chaining
    },
  });
  return chain;
}
const _sbFrom = sb.from.bind(sb);
sb.from = (table) => {
  const qb = _sbFrom(table);
  if(!LOCK_GUARDED_TABLES.has(table)) return qb;
  ['insert', 'update', 'upsert', 'delete'].forEach(m => {
    const orig = qb[m].bind(qb);
    qb[m] = (...args) => {
      if(lockBlocksMe()) { setTimeout(handleLockedAttempt, 0); return lockedResult(); }
      return orig(...args);
    };
  });
  return qb;
};

/* ── DEVICE IDENTITY ───────────────────────────────────────────
   A UUID generated once per browser and stored in localStorage, so the
   same phone/laptop is recognised across logins. Used to attribute
   activity-log entries and to power the Devices list + remote sign-out. ── */
function getDeviceId() {
  let id = localStorage.getItem('po_device_id');
  if(!id) {
    id = (crypto.randomUUID ? crypto.randomUUID() : 'dev-' + Date.now() + '-' + Math.random().toString(36).slice(2));
    localStorage.setItem('po_device_id', id);
  }
  return id;
}
const DEVICE_ID = getDeviceId();

// Best-effort device name. Exact hardware model is only exposed by the
// browser on Android (it's embedded in the UA string itself). iOS/Windows/
// Mac browsers deliberately withhold it for privacy — no web app can read
// it there, so we fall back to platform + browser + screen size, which at
// least lets you tell two similar devices apart.
let DEVICE_NAME = detectDeviceNameSync();

function detectBrowserName(ua) {
  if(/Edg\//.test(ua)) return 'Edge';
  if(/OPR\//.test(ua)) return 'Opera';
  if(/Chrome\//.test(ua) && !/Chromium/.test(ua)) return 'Chrome';
  if(/CriOS\//.test(ua)) return 'Chrome';
  if(/FxiOS\//.test(ua)) return 'Firefox';
  if(/Firefox\//.test(ua)) return 'Firefox';
  if(/Safari\//.test(ua) && /Version\//.test(ua)) return 'Safari';
  return '';
}

function detectDeviceNameSync() {
  const ua = navigator.userAgent || '';
  const browser = detectBrowserName(ua);
  const suffix = browser ? ` · ${browser}` : '';

  // Android: the exact model is right there in the UA string, e.g.
  // "...Android 13; SM-A125F Build/..." — no special permission needed.
  const androidMatch = ua.match(/Android\s+[\d.]+;\s*([^;)]+?)(?:\s+Build\/[^)]*)?\)/);
  if(androidMatch && androidMatch[1] && !/^(K|wv)$/.test(androidMatch[1].trim())) {
    return androidMatch[1].trim() + suffix;
  }

  if(/iPad/.test(ua)) return 'iPad' + suffix;
  if(/iPhone/.test(ua)) return 'iPhone' + suffix;
  if(/Macintosh/.test(ua)) return `Mac${suffix} (${screen.width}×${screen.height})`;
  if(/Windows/.test(ua)) return `Windows PC${suffix} (${screen.width}×${screen.height})`;
  if(/Linux/.test(ua)) return `Linux PC${suffix} (${screen.width}×${screen.height})`;
  return `Unknown device${suffix}`;
}

// Progressive enhancement: Chromium browsers can reveal the precise model
// via User-Agent Client Hints (Android only — desktop/iOS return nothing
// here either). If it gives us something better than the UA-string guess,
// upgrade the stored device name and re-register the session.
async function refineDeviceNameAsync() {
  try {
    if(navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      const hints = await navigator.userAgentData.getHighEntropyValues(['model', 'platform']);
      if(hints.model && hints.model.trim()) {
        const browser = detectBrowserName(navigator.userAgent || '');
        const refined = hints.model.trim() + (browser ? ` · ${browser}` : '');
        if(refined !== DEVICE_NAME) {
          DEVICE_NAME = refined;
          if(S.user) await registerDeviceSession();
        }
      }
    }
  } catch(e) {}
}

/* ── CONNECTIVITY STATUS (network + database) ────────────────
   Shown as a small live dot-pair in the top-nav on every screen,
   and as a plain-language card on the Account screen.        ── */
let _netStatus = navigator.onLine ? 'online' : 'offline';
let _dbStatus  = 'checking'; // 'checking' | 'connected' | 'error'

function statusDotsHTML() {
  const netClass = _netStatus === 'online' ? 'dot-green' : 'dot-red';
  const dbClass = _dbStatus === 'connected' ? 'dot-green' : _dbStatus === 'checking' ? 'dot-amber' : 'dot-red';
  return `
  <button type="button" class="status-pill" title="Tap to see network &amp; database status" onclick="showConnStatusToast()">
    <span class="status-dot net-dot ${netClass}"></span>
    <span class="status-label">Network</span>
    <span class="status-sep">·</span>
    <span class="status-dot db-dot ${dbClass}"></span>
    <span class="status-label">Database</span>
  </button>`;
}

// Spells the status out in plain text — dots alone aren't enough on mobile
// where there's no hover to read a tooltip.
function showConnStatusToast() {
  const netTxt = _netStatus === 'online' ? 'Network: Online' : 'Network: Offline';
  const dbTxt  = _dbStatus === 'connected' ? 'Database: Connected' : _dbStatus === 'checking' ? 'Database: Checking…' : 'Database: Unreachable';
  const isProblem = _netStatus !== 'online' || _dbStatus === 'error';
  showToast(`${netTxt}  ·  ${dbTxt}`, isProblem ? 'error' : 'success');
}

// Update any status dots / labels already on the page in place — avoids a
// full screen re-render (which would interrupt typing) every time status changes.
function refreshStatusUI() {
  const netClass = _netStatus === 'online' ? 'dot-green' : 'dot-red';
  const netTitle  = _netStatus === 'online' ? 'Network: Online' : 'Network: Offline';
  document.querySelectorAll('.net-dot').forEach(d => {
    d.className = 'status-dot net-dot ' + netClass;
    d.title = netTitle;
  });
  const dbClass = _dbStatus === 'connected' ? 'dot-green' : _dbStatus === 'checking' ? 'dot-amber' : 'dot-red';
  const dbTitle  = _dbStatus === 'connected' ? 'Database: Connected' : _dbStatus === 'checking' ? 'Database: Checking…' : 'Database: Unreachable';
  document.querySelectorAll('.db-dot').forEach(d => {
    d.className = 'status-dot db-dot ' + dbClass;
    d.title = dbTitle;
  });
  const netLabel = document.getElementById('acc-net-label');
  if(netLabel) netLabel.textContent = _netStatus === 'online' ? 'Online' : 'Offline';
  const dbLabel = document.getElementById('acc-db-label');
  if(dbLabel) dbLabel.textContent = _dbStatus === 'connected' ? 'Connected' : _dbStatus === 'checking' ? 'Checking…' : 'Unreachable';
}

function setNetStatus(status) { _netStatus = status; refreshStatusUI(); }

// 'Database: Connected' means both plain REST reachability *and* the live
// realtime channel (used for cross-device sync) are actually up — not just
// one or the other. This keeps the dot honest about whether sync is live.
let _restOk = null;
let _realtimeOk = null;
function recomputeDbStatus() {
  if(_restOk === false || _realtimeOk === false) _dbStatus = 'error';
  else if(_restOk === true && _realtimeOk === true) _dbStatus = 'connected';
  else _dbStatus = 'checking';
  refreshStatusUI();
}

async function checkDbStatus() {
  try {
    const {error} = await sb.from('sheets').select('id').limit(1);
    _restOk = !error;
  } catch(e) {
    _restOk = false;
  }
  recomputeDbStatus();
}

window.addEventListener('online',  () => { setNetStatus('online'); checkDbStatus(); resyncAll(); });
window.addEventListener('offline', () => setNetStatus('offline'));
checkDbStatus();
setInterval(checkDbStatus, 20000); // re-check every 20s while the app is open

/* ── REALTIME MULTI-DEVICE SYNC ───────────────────────────────
   Subscribes to Postgres changes on orders / sheets / activity_log so
   that up to ~10 devices stay live-in-sync without manual refresh.
   'parts' is deliberately NOT streamed row-by-row (a sheet can hold
   1 lakh+ rows) — instead each device just re-fetches a sheet's parts
   once, next time it's opened, if that sheet's metadata changed.
   Chosen conflict policy: last save wins (no lock, no merge) — same
   behaviour as a single device today, just now visible everywhere. ── */
let _realtimeChannel = null;

function initRealtimeSync() {
  if(_realtimeChannel) return;
  _realtimeChannel = sb.channel('parts-order-sync')
    .on('postgres_changes', {event:'*', schema:'public', table:'orders'}, (payload) => { _orderEvents.push(payload); scheduleResync('orders'); })
    .on('postgres_changes', {event:'*', schema:'public', table:'sheets'}, (payload) => {
      // Remember exactly which sheets changed, so their cached parts get
      // refreshed even when the part count happens to stay the same.
      const changedId = (payload.new && payload.new.id) || (payload.old && payload.old.id);
      // A rename only changes the name: the parts are the same, so don't make
      // every device download a big sheet again just for that.
      const local = payload.eventType === 'UPDATE' && payload.new ? S.sheets.find(s => String(s.id) === String(payload.new.id)) : null;
      const ownRename = !!(payload.new && _ownSheetRenames.delete(String(payload.new.id))); // this device just renamed it
      const renameOnly = ownRename || !!(local && payload.new.name !== local.name && Number(payload.new.part_count) === Number(local.part_count));
      if(changedId != null && !renameOnly) _changedSheetIds.add(String(changedId));
      scheduleResync('sheets');
    })
    .on('postgres_changes', {event:'*', schema:'public', table:'app_settings'}, (payload) => {
      if(payload.new && payload.new.id === 1) applyLockState(payload.new);
    })
    .on('postgres_changes', {event:'INSERT', schema:'public', table:'activity_log'}, (payload) => {
      // An admin renamed / re-passworded / disabled a user → every device
      // re-checks its own login right away (instead of waiting up to 30s).
      if(payload.new && payload.new.entity_type === 'user' && S.user) {
        checkSession().then(st => { if(st === 'invalid' && S.user) handleSessionInvalid(); });
      }
      scheduleResync('log');
    })
    .on('postgres_changes', {event:'*', schema:'public', table:'device_sessions'}, (payload) => {
      if(payload.new && payload.new.device_id === DEVICE_ID && payload.new.revoked) {
        handleDeviceRevoked();
      }
      scheduleResync('devices');
    })
    .subscribe((status) => {
      const nowOk = (status === 'SUBSCRIBED');
      // After a dropped connection (phone sleep, network switch), any changes
      // made by other devices meanwhile were never pushed to us — re-fetch
      // everything once the live channel is back.
      if(nowOk && _realtimeEverConnected && _realtimeOk === false) resyncAll();
      if(nowOk) _realtimeEverConnected = true;
      _realtimeOk = nowOk;
      recomputeDbStatus();
    });
}

let _realtimeEverConnected = false;
let _orderEvents = []; // live order changes waiting to be applied
let _lastStorageLoad = 0;
const _changedSheetIds = new Set();

// Full refresh of every live-synced list — used after reconnecting, coming
// back online, or returning to the app after it was in the background.
function resyncAll() {
  if(!S.user) return;
  loadAppLock();
  ['orders','sheets','log','devices'].forEach(scheduleResync);
}

// Coalesce bursts of events (e.g. a colleague saving 4 quick edits) into a
// single re-fetch + re-render ~400ms later, instead of one round-trip per event.
const _resyncTimers = {};
function scheduleResync(kind) {
  clearTimeout(_resyncTimers[kind]);
  _resyncTimers[kind] = setTimeout(() => applyResync(kind), 250);
}

// Defensive guard: skip a disruptive full re-render if the user currently
// has focus inside that screen's own interactive elements (e.g. Analytics'
// date-range pickers) — same protection pattern as the Stock Management app.
function isFocusedWithin(selector) {
  const el = document.activeElement;
  if(!el || el === document.body) return false;
  const container = document.querySelector(selector);
  return !!(container && container.contains(el));
}

async function applyResync(kind) {
  if(kind === 'orders') {
    if(!S.user) { _orderEvents = []; return; }
    if(!isAdmin()) await checkSession(); // picks up a rename before re-reading "my" orders
    const events = _orderEvents; _orderEvents = [];
    if(!applyOrderEvents(events)) await loadOrders(); // fall back to a full refresh if an event was incomplete
    await reconcileEditingOrder();
    if(S.screen === 'home') quietRender(renderHome);
    else if(S.screen === 'history') updateHistoryResults(); // list only — doesn't touch the search input, so typing isn't interrupted
    else if(S.screen === 'analytics' && !isFocusedWithin('.screen')) renderAnalytics(); // skipped if you're mid-adjusting the date-range pickers
    else if(S.screen === 'admin') { refreshActivityLogUI(); refreshUsersCardUI(); } // log restorability + per-user order totals
  } else if(kind === 'sheets') {
    const prevCounts = {};
    S.sheets.forEach(s => { prevCounts[s.id] = s.part_count; });
    const changedIds = new Set(_changedSheetIds);
    _changedSheetIds.clear();
    await loadSheets();
    const nowIds = new Set(S.sheets.map(s=>String(s.id)));
    // Drop any cached parts for a sheet that no longer exists, whose
    // part_count changed, or that another device touched — the cached copy
    // is stale and must be re-fetched.
    const reloadIds = [];
    Object.keys(S.sheetsData).forEach(id => {
      const stillExists = nowIds.has(String(id));
      const sheetNow = S.sheets.find(s => String(s.id) === String(id));
      const countChanged = sheetNow && prevCounts[id] !== undefined && prevCounts[id] !== sheetNow.part_count;
      if(!stillExists || countChanged || changedIds.has(String(id))) {
        delete S.sheetsData[id];
        try { localStorage.removeItem('po_parts_' + id); } catch(e) {}
        if(stillExists) reloadIds.push(id);
      }
    });
    // Closed/removed sheets: clear any localStorage copy left from an earlier session
    try {
      Object.keys(localStorage).filter(k => k.startsWith('po_parts_')).forEach(k => {
        if(!nowIds.has(k.slice('po_parts_'.length))) localStorage.removeItem(k);
      });
    } catch(e) {}
    // If New Order is open, quietly re-fetch the invalidated sheets so search
    // keeps working with fresh data instead of suddenly finding nothing.
    if(S.screen === 'new') preloadOtherSheetsForSearch(); // sheets created just now (e.g. first manually added part)
    if(S.screen === 'new' && S.newStep === 'search') renderSheetFilter(); // a new sheet appears as a new chip, live
    if(S.screen === 'new' && reloadIds.length) {
      reloadIds.forEach(id => loadSheetParts(id, true).then(() => {
        if(S.screen === 'new' && S.newStep === 'search' && S.query) updateSuggestions();
      }));
    }
    if(S.screen === 'sheets') { if(!_uploadingSheet) quietRender(refreshSheetCards); } // cards only — keeps download progress
    else if(S.screen === 'home') quietRender(renderHome);
    else if(S.screen === 'new' && S.newStep === 'sheet') quietRender(renderNew);
    else if(S.screen === 'admin') refreshActivityLogUI();
    else if(S.screen === 'addpart') { await loadManualParts(); quietRender(renderManualPartsList); }
  } else if(kind === 'log') {
    if(!isAdmin()) return;
    await loadActivityLog();
    if(S.screen === 'admin') {
      refreshActivityLogUI(); // patches just the log card — never touches fields being typed
      // A user was added/changed on another admin device → refresh the users list too
      loadUsers().then(refreshUsersCardUI);
    }
  } else if(kind === 'devices') {
    if(!isAdmin()) return;
    await loadDeviceSessions();
    if(S.screen === 'admin') refreshDeviceListUI();
  }

  // Storage usage shifts with every one of the above (more rows = more
  // bytes) — keep the donut live too, whenever Account is the open screen.
  if(S.screen === 'admin' && Date.now() - _lastStorageLoad > 60000) {
    _lastStorageLoad = Date.now();
    loadStorageStats().then(refreshStorageCardUI);
  }
}

initRealtimeSync();

// Compares carts by content only (Postgres jsonb re-orders object keys, so a
// plain JSON string compare would report a difference that isn't real).
function cartSignature(parts) {
  return JSON.stringify((parts || []).map(p => [p.part_code, Number(p.qty)||0, Number(p.price)||0]));
}

// Keeps the order currently open for editing on THIS device consistent with
// what other devices did to it (rename / edit / delete).
let _warnedDeletedOrderId = null;
async function reconcileEditingOrder() {
  if(!S.editingOrder?.id) return;
  if(_draftCreating) return;
  const fresh = S.orders.find(o => o.id === S.editingOrder.id);

  if(!fresh) {
    // Not in this user's list — check it was really deleted, and not just
    // moved to a renamed username (admin renamed this user).
    try {
      const chk = await sb.from('orders').select('id').eq('id', S.editingOrder.id).limit(1);
      if(!chk.error && chk.data && chk.data.length) { await checkSession(); return; }
      if(chk.error) return; // can't tell right now — do nothing rather than guess
    } catch(e) { return; }
    if(!S.editingOrder?.id) return;
    if(S.screen === 'new') {
      // Deleted by someone else while open here → tell them who, go Home
      handleOrderDeletedElsewhere(S.editingOrder.id);
    } else {
      // Not actively editing it here — just let go of it.
      cancelPendingCartSave();
      S.editingOrder = null;
      S.cart = [];
      try { localStorage.removeItem('po_cart_session'); } catch(e) {}
    }
    return;
  }

  // Name may have been changed on another device — keep ours in step so a
  // later save on this device doesn't silently rename it back.
  S.editingOrder = { ...S.editingOrder, name: fresh.name, updated_at: fresh.updated_at };

  // If the parts were changed elsewhere and this device has no unsaved edits
  // of its own, show the other device's latest version here too.
  const remoteChanged = cartSignature(fresh.parts) !== cartSignature(S.editingOrder.parts);
  const localClean = !_pendingCartSave && cartSignature(S.cart) === cartSignature(S.editingOrder.parts);
  if(remoteChanged && localClean) {
    S.editingOrder = { ...S.editingOrder, parts: fresh.parts || [], total: fresh.total };
    S.cart = (fresh.parts || []).map(p => ({...p}));
    try {
      const raw = localStorage.getItem('po_cart_session');
      if(raw) {
        const session = JSON.parse(raw);
        if(session.editingOrderId === fresh.id) {
          session.cart = S.cart; session.savedAt = Date.now();
          localStorage.setItem('po_cart_session', JSON.stringify(session));
        }
      }
    } catch(e) {}
    if(S.screen === 'new') {
      if(S.newStep === 'cart' && !isFocusedWithin('#cart-list')) renderStepCart();
      else if(S.newStep === 'search') updateSuggestions();
    }
  }
}

/* ── PENDING CART SAVE (debounced auto-save of an order being edited) ──
   The save always uses a SNAPSHOT of the cart taken when the change was
   made — never whatever S.cart happens to hold 1.5s later. Previously a
   pending save could fire after Save/Logout/opening another order and
   overwrite the order with an empty cart or a different order's parts. */
let _saveDraftTimer = null;
let _pendingCartSave = null;

function cancelPendingCartSave() {
  if(_saveDraftTimer) clearTimeout(_saveDraftTimer);
  _saveDraftTimer = null;
  _pendingCartSave = null;
}

function flushPendingCartSave() {
  const run = _pendingCartSave;
  cancelPendingCartSave();
  return run ? run() : Promise.resolve();
}

// Writes parts to an existing order. If the order was deleted on another
// device in the meantime (0 rows updated), it's re-created instead of the
// changes silently vanishing.
async function persistOrderParts(orderId, orderName, parts, beforeSnapshot, label) {
  const grandTotal = parts.reduce((s,p)=>s+(Number(p.total)||0),0);
  try {
    const {data, error} = await sb.from('orders').update({
      parts,
      total: grandTotal,
      updated_at: new Date().toISOString(),
    }).eq('id', orderId).select('id,updated_at');
    if(error) { console.error('[PartOrder] cart auto-save failed:', error); return; }
    if(!data || data.length === 0) {
      // Deleted by someone else — don't bring it back
      if(S.editingOrder?.id === orderId) handleOrderDeletedElsewhere(orderId);
      return;
    }
    logActivity('order', 'updated', orderId, orderName,
      `${label} — ${parts.length} parts, ₹${fmt(grandTotal)}`,
      beforeSnapshot, { name: orderName, parts, total: grandTotal });
    // Keep S.editingOrder in sync with what's now actually in Supabase,
    // so the NEXT save's "before" snapshot is accurate.
    if(S.editingOrder?.id === orderId) {
      S.editingOrder = { ...S.editingOrder, parts, total: grandTotal, updated_at: data[0].updated_at };
    }
  } catch(e) { console.error('[PartOrder] cart auto-save failed:', e); }
}

async function recreateMissingOrder(oldId, orderName, parts, grandTotal) {
  const isOpen = S.editingOrder?.id === oldId;
  const {data, error} = await sb.from('orders').insert([{
    name: orderName,
    created_by: (isOpen && S.editingOrder.created_by) || S.user,
    sheet_id: (isOpen ? S.editingOrder.sheet_id : null) ?? S.selectedSheet?.id ?? null,
    sheet_name: (isOpen ? S.editingOrder.sheet_name : '') || S.selectedSheet?.name || '',
    parts,
    total: grandTotal,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }]).select().single();
  if(error) { console.error('[PartOrder] re-create order failed:', error); return null; }
  if(isOpen) {
    S.editingOrder = data;
    try {
      const raw = localStorage.getItem('po_cart_session');
      if(raw) {
        const session = JSON.parse(raw);
        session.editingOrderId = data.id;
        localStorage.setItem('po_cart_session', JSON.stringify(session));
      }
    } catch(e) {}
  }
  logActivity('order', 'created', data.id, orderName,
    `Re-saved "${orderName}" (it was deleted on another device while being edited) — ${parts.length} parts, ₹${fmt(grandTotal)}`,
    null, { name: orderName, parts, total: grandTotal });
  showToast(`Order "${orderName}" was deleted elsewhere — saved again`);
  return data;
}

// Apply live order changes straight to the list. Returns false if any
// event lacks the data needed (then the caller re-downloads instead).
function applyOrderEvents(events) {
  if(!events || events.length === 0) return false;
  const mine = (o) => isAdmin() || o.created_by === S.user;
  let list = S.orders.slice();
  for(const ev of events) {
    const type = ev.eventType || ev.type;
    if(type === 'DELETE') {
      const id = ev.old && ev.old.id;
      if(id == null) return false;
      list = list.filter(o => o.id !== id);
    } else if(type === 'INSERT' || type === 'UPDATE') {
      const row = ev.new;
      // Big unchanged values can be left out of live events — if anything is
      // missing, don't guess: re-download instead.
      if(!row || row.id == null || !Array.isArray(row.parts) || !row.created_at || !('created_by' in row)) return false;
      list = list.filter(o => o.id !== row.id);
      if(mine(row)) list.push(row);
    } else {
      return false;
    }
  }
  list.sort((a,b) => (b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 : (b.id - a.id)));
  S.orders = list;
  return true;
}

// Someone else deleted the order this device has open
let _deletedNoticeFor = null;
async function handleOrderDeletedElsewhere(orderId) {
  if(orderId == null || _deletedNoticeFor === orderId) return;
  _deletedNoticeFor = orderId;
  const orderName = (S.editingOrder?.id === orderId ? S.editingOrder.name : null) || 'this order';
  cancelPendingCartSave();
  try {
    const raw = localStorage.getItem('po_cart_session');
    if(raw && JSON.parse(raw).editingOrderId === orderId) localStorage.removeItem('po_cart_session');
  } catch(e) {}
  document.querySelectorAll('.overlay').forEach(o => o.remove()); // e.g. Save dialog that was open
  S.editingOrder = null;
  S.cart = [];
  if(S.screen === 'new') setScreen('home');

  // Who deleted it? The activity log entry lands a moment after the delete.
  let who = null;
  for(let i = 0; i < 8 && !who; i++) {
    try {
      const {data} = await sb.from('activity_log').select('user_name,device_name')
        .eq('entity_type', 'order').eq('action', 'deleted').eq('entity_id', orderId)
        .order('created_at', {ascending:false}).limit(1);
      if(data && data[0]) who = data[0];
    } catch(e) {}
    if(!who) await new Promise(r => setTimeout(r, 300));
  }
  if(!S.user) return; // signed out meanwhile
  const by = who?.user_name;
  const byText = !by ? 'Another user' : by === S.user ? `You (on ${escapeHtml(who.device_name || 'another device')})` : `<strong>${escapeHtml(by)}</strong>`;
  showNotice({
    tone: 'danger', icon: ICONS.trash, title: 'Order deleted',
    body: `${byText} deleted the order <strong>${escapeHtml(orderName)}</strong> while you had it open.<br/><br/>You've been taken back to Home. Changes not saved yet to this order were not kept.${isAdmin() ? '<br/><br/>You can restore it from Admin → Activity.' : '<br/><br/>If it was a mistake, ask the admin to restore it.'}`,
    button: 'OK',
  });
  setTimeout(() => { if(_deletedNoticeFor === orderId) _deletedNoticeFor = null; }, 5000);
}

/* ── DEVICE SESSIONS (who's logged in, and remote sign-out) ──────
   One row per device (see DEVICE_ID above). Admin can "Remove" a device
   from Account → Active Devices; that device gets signed out within
   seconds (realtime push, with a 30s poll as a fallback) and shown a
   clear lock screen instead of silently losing access.            ── */
async function registerDeviceSession() {
  try {
    const {error} = await sb.from('device_sessions').upsert({
      device_id: DEVICE_ID,
      device_name: DEVICE_NAME,
      user_name: S.user || '',
      last_seen_at: new Date().toISOString(),
      revoked: false,
      revoked_at: null,
    }, { onConflict: 'device_id' });
    warnIfSchemaIssue('registerDeviceSession', error);
  } catch(e) {
    warnIfSchemaIssue('registerDeviceSession', e);
  }
}

async function heartbeatDeviceSession() {
  try {
    const {error} = await sb.from('device_sessions').update({ last_seen_at: new Date().toISOString() }).eq('device_id', DEVICE_ID);
    if(error) console.error('[PartOrder] heartbeatDeviceSession failed:', error);
  } catch(e) {}
}

// Fail-open by design: a network hiccup should never lock someone out.
async function isThisDeviceRevoked() {
  try {
    const {data, error} = await sb.from('device_sessions').select('revoked').eq('device_id', DEVICE_ID).maybeSingle();
    if(error) { warnIfSchemaIssue('isThisDeviceRevoked', error); return false; }
    if(!data) return false;
    return !!data.revoked;
  } catch(e) {
    return false;
  }
}

function clearSession() {
  ['po_session_user','po_session_time','po_session_token','po_session_role'].forEach(k => {
    try { localStorage.removeItem(k); } catch(e) {}
  });
  S.user = null;
  S.role = null;
  S.token = null;
  S.users = [];
  S.usersLoaded = false;
}

function handleDeviceRevoked() {
  flushPendingCartSave(); // don't lose an edit that was about to be saved
  S.screen = 'revoked';   // stops live-sync from re-rendering a normal screen over the lock screen
  clearSession();
  localStorage.removeItem('po_cart_session');
  S.cart = [];
  S.editingOrder = null;
  renderRevokedScreen();
}

// The admin changed this user's password/username or disabled the account.
// Unsaved cart stays on this device (tagged with its owner) and is restored
// when the same user logs in again.
function handleSessionInvalid() {
  flushPendingCartSave();
  S.screen = 'revoked';
  clearSession();
  S.cart = [];
  S.editingOrder = null;
  renderRevokedScreen('Your login was changed or disabled by the admin. Please log in again, or contact your administrator.');
}

// Re-checks this device's login with the database.
// Returns 'valid' | 'invalid' | 'unknown' (network problem — never locks anyone out).
async function checkSession() {
  const token = S.token || localStorage.getItem('po_session_token');
  if(!token) return 'invalid';
  try {
    const {data, error} = await sb.rpc('app_session_check', { p_token: token });
    if(error) { warnIfSchemaIssue('checkSession', error); return 'unknown'; }
    if(!data || data.length === 0) return 'invalid';
    const row = data[0];
    if(S.user && (row.user_name !== S.user || row.user_role !== S.role)) {
      applyIdentityChange(row.user_name, row.user_role);
    }
    return 'valid';
  } catch(e) {
    return 'unknown';
  }
}

// Username or role changed by an admin while this device is logged in.
function applyIdentityChange(name, role) {
  const roleChanged = role !== S.role;
  S.user = name;
  S.role = role;
  try {
    localStorage.setItem('po_session_user', name);
    localStorage.setItem('po_session_role', role);
    localStorage.setItem('po_last_user', name);
  } catch(e) {}
  document.querySelectorAll('.sb-username').forEach(el => el.textContent = name);
  if(S.screen === 'login' || S.screen === 'revoked') return;
  loadOrders().then(() => {
    if(roleChanged && ADMIN_SCREENS.includes(S.screen) && !isAdmin()) setScreen('home');
    else if(roleChanged || ['home','history','account'].includes(S.screen)) render();
  });
}

function renderRevokedScreen(message) {
  const msg = message || 'This device was removed by an admin. Please log in again, or contact your administrator if you think this is a mistake.';
  app.innerHTML = `
  <div style="min-height:100vh;background:#1B1940;display:flex;align-items:center;justify-content:center;padding:24px;animation:fadeIn .3s both;">
    <div style="max-width:380px;width:100%;background:#fff;border-radius:20px;padding:38px 28px;text-align:center;box-shadow:0 24px 70px rgba(0,0,0,0.45);animation:fadeUp .35s both;">
      <div style="width:64px;height:64px;border-radius:50%;background:#FEF2F2;display:flex;align-items:center;justify-content:center;font-size:30px;margin:0 auto 20px;">🚫</div>
      <div style="font-family:var(--font-display);font-size:21px;font-weight:800;color:#1B1940;margin-bottom:10px;">You've been signed out</div>
      <div style="font-size:15px;color:#555A75;line-height:1.65;margin-bottom:28px;">${escapeHtml(msg)}</div>
      <button onclick="location.reload()" style="width:100%;background:#4B3FD1;color:#fff;border:none;border-radius:14px;padding:16px;font-size:16px;font-weight:700;font-family:var(--font-display);cursor:pointer;">Back to Login</button>
    </div>
  </div>`;
}

// Live check while the app is open — belt-and-braces alongside the realtime push below.
setInterval(() => {
  if(!S.user) return;
  // Live updates not connected right now? Re-fetch everything so this device
  // never shows stale orders/sheets while the realtime channel reconnects.
  if(_realtimeOk !== true) resyncAll();
  loadAppLock();
  heartbeatDeviceSession();
  isThisDeviceRevoked().then(revoked => {
    if(revoked) { handleDeviceRevoked(); return; }
    checkSession().then(st => { if(st === 'invalid' && S.user) handleSessionInvalid(); });
  });
}, 30000);


/* ── STATE ─────────────────────────────────────────────────── */
const S = {
  screen: 'login',       // login | home | new | history | sheets | addpart | account | admin | analytics
  user: null,
  role: null,            // 'admin' | 'user'
  token: null,           // login session token (checked by the database)
  users: [],             // admin only: [{id, username, role, active, created_at}]
  usersLoaded: false,
  usersError: null,
  historyUser: '',       // admin History filter ('' = all users)
  historyLimit: 50,      // History shows the newest 50, "Show more" adds 50
  adminTab: 'users',     // admin page tab: users | activity | devices | storage
  appLocked: false,      // admin has paused all changes by normal users
  appLockInfo: null,     // {locked_by, locked_at}
  userSearch: '',        // admin Users tab search
  logFilter: 'all',      // admin Activity tab filter
  analyticsUser: '',     // admin Analytics filter ('' = all users)
  sheets: [],            // [{id, name, part_count, created_at}]
  sheetFilterOff: [],    // sheet ids UNTICKED in the "Search in sheets" filter (new sheets are ON by default)
  sheetsData: {},        // {sheetId: [parts...]}
  orders: [],            // [{id, name, sheet_id, sheet_name, date, parts, total}]
  // New order flow
  newStep: 'sheet',      // sheet | search | cart
  selectedSheet: null,
  query: '',
  suggestions: [],
  cart: [],              // [{partCode, description, altCode, price, hsnNo, qty, total}]
  editingOrder: null,
  // UI
  toast: null,
  toastTimer: null,
  loading: false,
  activityLog: [],
  deviceSessions: [],
  devicesLoaded: false,
  logLoaded: false,
  manualParts: [],
};

/* ── SUPABASE SETUP ─────────────────────────────────────────── */
async function setupTables() {
  // Create sheets table if not exists via upsert pattern
  // Tables are created via Supabase dashboard or SQL - we'll handle gracefully
}

async function initDB() {
  // Check if tables exist by querying them
  try {
    await sb.from('sheets').select('id').limit(1);
    await sb.from('orders').select('id').limit(1);
  } catch(e) {
    // Tables may not exist yet - will be created on first use
  }
}

/* ── RENDER ENGINE ──────────────────────────────────────────── */
const app = document.getElementById('app');

function render() {
  switch(S.screen) {
    case 'login':   renderLogin(); break;
    case 'home':    renderHome(); break;
    case 'new':     renderNew(); break;
    case 'history': renderHistory(); break;
    case 'sheets':  renderSheets(); break;
    case 'account': renderAccount(); break;
    case 'admin': renderAdmin(); break;
    case 'analytics': renderAnalytics(); break;
    case 'addpart': renderAddPart(); break;
  }
}

function setScreen(screen) {
  // Management screens are for the admin only
  if(ADMIN_SCREENS.includes(screen) && !isAdmin()) screen = 'home';

  // If leaving with a pending Supabase update, flush it immediately
  flushPendingCartSave();

  // Leaving "New Order" with a brand-new (never-saved) cart that has items —
  // auto-save it as a Draft right now, so it shows up in History/Logs
  // immediately instead of only appearing after a tab-close + re-login.
  const leavingEditor = (S.screen === 'new' && screen !== 'new');
  const needsDraftSave = (leavingEditor && S.cart.length > 0 && !S.editingOrder?.id);

  S.screen = screen;
  if(screen === 'new' && !S.editingOrder) {
    S.newStep = 'sheet';
    S.cart = [];
    S.query = '';
    S.suggestions = [];
    S.selectedSheet = null;
  }

  if(needsDraftSave) {
    autoSaveNewCartAsDraft('Draft auto-saved while navigating away').finally(() => {
      closeOrderEditor();
      dispatchScreenLoad(screen);
    });
    return;
  }
  // Leaving New Order: the order is already saved (or its last change was
  // just flushed above), so close the editor. Leftover parts can then never
  // be mistaken for a new, unsaved order on a later navigation.
  if(leavingEditor) closeOrderEditor();
  dispatchScreenLoad(screen);
}

function closeOrderEditor() {
  if(S.screen === 'new') return; // came back to New Order meanwhile — keep it
  S.cart = [];
  S.editingOrder = null;
  S.newStep = 'sheet';
  S.query = '';
  S.suggestions = [];
  S.selectedSheet = null;
}

// Slim progress bar at the very top while a screen's data is loading, so a
// tap always gets instant feedback even on a slow connection.
let _topLoaderCount = 0;
function topLoader(on) {
  let bar = document.getElementById('top-loader');
  if(!bar) { bar = document.createElement('div'); bar.id = 'top-loader'; document.body.appendChild(bar); }
  _topLoaderCount = Math.max(0, _topLoaderCount + (on ? 1 : -1));
  bar.classList.toggle('on', _topLoaderCount > 0);
}

function loadThenRender(promise) {
  topLoader(true);
  Promise.resolve(promise)
    .catch(e => console.error('[PartOrder] screen load failed:', e))
    .then(() => { render(); window.scrollTo(0,0); })
    .finally(() => topLoader(false));
}

// Redraw for a live/background update without replaying entrance animations
function quietRender(fn) {
  const y = window.scrollY;
  document.body.classList.add('no-anim');
  fn();
  window.scrollTo(0, y);
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove('no-anim')));
}

// A short fingerprint of a list, so a background refresh only redraws the
// screen when something actually changed (no flicker, no lost scroll).
function listSig(arr) {
  let h = arr.length + ':';
  for(const x of arr) h += x.id + '@' + (x.updated_at || x.created_at || '') + (x.name || '') + (x.part_count ?? '') + (x.total ?? '') + '|';
  return h;
}

function dispatchScreenLoad(screen) {
  // Draw the screen right away with what this device already has (kept
  // up to date by live sync), then refresh quietly and update only if
  // something changed. A tap never waits for the network.
  if(screen === 'history') S.historyLimit = HISTORY_PAGE;
  render();
  window.scrollTo(0,0);

  const still = () => S.screen === screen;
  if(screen === 'history' || screen === 'home' || screen === 'analytics' || screen === 'account') {
    const before = listSig(S.orders);
    const needUsers = isAdmin() && (screen === 'history' || screen === 'analytics' || screen === 'account');
    topLoader(true);
    Promise.all([loadOrders(), needUsers ? loadUsers() : null])
      .catch(e => console.error('[PartOrder] refresh failed:', e))
      .then(() => {
        if(!still()) return;
        const changed = listSig(S.orders) !== before;
        if(screen === 'history') updateHistoryResults();            // list only — keeps the search box & scroll
        else if(screen === 'home' && changed) quietRender(renderHome);
        else if(screen === 'account' && changed) quietRender(renderAccount);
        else if(screen === 'analytics' && (changed || needUsers) && !isFocusedWithin('.screen')) renderAnalytics();
      })
      .finally(() => topLoader(false));
    return;
  }
  if(screen === 'sheets') {
    const before = listSig(S.sheets);
    topLoader(true);
    loadSheets().then(() => { if(still() && !_uploadingSheet && listSig(S.sheets) !== before) quietRender(renderSheets); })
      .finally(() => topLoader(false));
    return;
  }
  if(screen === 'admin') {
    topLoader(true);
    Promise.all([
      loadOrders().then(() => still() && refreshUsersCardUI()),
      loadUsers().then(() => still() && refreshUsersCardUI()),
      loadActivityLog().then(() => still() && refreshActivityLogUI()),
      loadDeviceSessions().then(() => still() && (refreshDeviceListUI(), refreshUsersCardUI())),
      loadStorageStats().then(() => still() && refreshStorageCardUI()),
      loadAppLock(),
      loadSheets(),
    ]).catch(e => console.error('[PartOrder] admin refresh failed:', e)).finally(() => topLoader(false));
    return;
  }
  if(screen === 'addpart') {
    topLoader(true);
    loadManualParts().then(() => {
      if(!still()) return;
      renderManualPartsList();
      const badge = document.querySelector('.ap-count-badge');
      if(badge) badge.textContent = (S.manualParts || []).length;
    }).finally(() => topLoader(false));
    return;
  }
}

// Mirrors the tab-close/logout draft-creation path (restoreCartSession /
// doLogout) so the *same* behaviour also happens on simple in-app navigation.
// Single source of truth for draft names — there used to be 3 slightly
// different implementations of this (this one, restoreCartSession's, and
// doLogout's), which is why some drafts looked different from others.
function makeDraftName() {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2,'0');
  const mm = String(now.getMonth()+1).padStart(2,'0');
  const yy = now.getFullYear();
  const hh = String(now.getHours()).padStart(2,'0');
  const mn = String(now.getMinutes()).padStart(2,'0');
  return `Draft-${dd}-${mm}-${yy}-${hh}-${mn}`;
}

// Only one draft insert may run at a time. Before this, adding the first part
// and navigating away quickly created TWO drafts for the same cart.
let _draftCreating = null;

function autoSaveNewCartAsDraft(reason, silent) {
  if(_draftCreating) return _draftCreating;
  if(S.editingOrder?.id) return Promise.resolve(S.editingOrder);
  _draftCreating = _autoSaveNewCartAsDraft(reason, silent).finally(() => { _draftCreating = null; });
  return _draftCreating;
}

async function _autoSaveNewCartAsDraft(reason, silent) {
  try {
    const cartRef = S.cart;
    const partsSnap = S.cart.map(p => ({...p}));
    const sheetSnap = S.selectedSheet;
    const grandTotal = partsSnap.reduce((s,p)=>s+(Number(p.total)||0),0);
    const draftName = makeDraftName();
    const {data, error} = await sb.from('orders').insert([{
      name: draftName,
      created_by: S.user,
      sheet_id: sheetSnap?.id || null,
      sheet_name: sheetSnap?.name || '',
      parts: partsSnap,
      total: grandTotal,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }]).select().single();
    if(error) { warnIfSchemaIssue('autoSaveNewCartAsDraft', error); return null; }
    if(data) {
      // Only attach the draft if this is still the same cart (the person
      // may have started a fresh New Order while the insert was in flight).
      if(S.cart !== cartRef || S.editingOrder?.id) return data;
      S.editingOrder = data;
      // Parts added while the insert was in flight — save them too.
      if(cartSignature(S.cart) !== cartSignature(partsSnap)) saveCartSession();
      try {
        const raw = localStorage.getItem('po_cart_session');
        const session = raw ? JSON.parse(raw) : {};
        session.owner = S.user;
        session.cart = S.cart;
        session.sheetId = S.selectedSheet?.id || null;
        session.sheetName = S.selectedSheet?.name || '';
        session.editingOrderId = data.id;
        session.savedAt = Date.now();
        localStorage.setItem('po_cart_session', JSON.stringify(session));
      } catch(e) {}
      logActivity('order', 'created', data.id, draftName,
        `${reason || 'Draft auto-saved'} — ${partsSnap.length} parts, ₹${fmt(grandTotal)}`,
        null, { name: draftName, parts: partsSnap, total: grandTotal });
      if(!silent) showToast(`Order auto-saved as "${draftName}"`);
      return data;
    }
    return null;
  } catch(e) { return null; }
}

/* ── ACTIVITY LOG (rolling 30-day change history, with restore) ─────
   Server-side: a Postgres trigger on activity_log prunes rows older
   than 30 days on every insert (see setup.sql) — so the retention
   window is enforced by the database itself, not just the client. ── */
// Surfaces schema/setup problems instead of silently doing nothing — shows
// a one-time toast (won't spam) and always logs the real error to the
// console so it's diagnosable via DevTools (F12) even if the toast is missed.
let _schemaWarned = false;
function warnIfSchemaIssue(context, error) {
  if(!error) return;
  if(error.code === 'APP_LOCKED') return; // expected while the admin has locked the app
  console.error(`[PartOrder] ${context} failed:`, error);
  const looksLikeSchemaIssue = error.code === '42703' || error.code === '42P01' || error.code === '42883' || error.code === 'PGRST202' || /does not exist|could not find the function/i.test(error.message||'');
  if(looksLikeSchemaIssue && !_schemaWarned) {
    _schemaWarned = true;
    showToast('⚠ Database needs updating — please re-run the latest setup.sql', 'error');
  }
}

const LOG_RETENTION_DAYS = 30;
const LOG_SHOW_LIMIT = 300; // newest entries shown in Admin (Export downloads all 30 days)

async function loadActivityLog() {
  try {
    const {data, error} = await sb.from('activity_log').select('*').order('created_at', {ascending:false}).limit(LOG_SHOW_LIMIT);
    if(!error && data) {
      // client-side safety filter in case the DB trigger hasn't run yet
      const cutoff = Date.now() - LOG_RETENTION_DAYS*24*60*60*1000;
      S.logLoaded = true;
      S.activityLog = data.filter(l => new Date(l.created_at).getTime() >= cutoff);
    } else {
      S.activityLog = [];
      warnIfSchemaIssue('loadActivityLog', error);
    }
  } catch(e) {
    S.activityLog = [];
    warnIfSchemaIssue('loadActivityLog', e);
  }
}

async function logActivity(entityType, action, entityId, entityName, description, beforeData, afterData) {
  // Logging must never break the primary action it's attached to — but a
  // failure here should still be visible (console + one-time toast) rather
  // than vanishing completely, or a schema issue could go unnoticed forever.
  try {
    const {error} = await sb.from('activity_log').insert([{
      entity_type: entityType,
      entity_id: entityId,
      entity_name: entityName,
      action,
      description,
      before_data: beforeData ?? null,
      after_data: afterData ?? null,
      device_id: DEVICE_ID,
      device_name: DEVICE_NAME,
      user_name: S.user || null,
      created_at: new Date().toISOString(),
    }]);
    warnIfSchemaIssue('logActivity', error);
  } catch(e) {
    warnIfSchemaIssue('logActivity', e);
  }
}

function timeAgo(iso) {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.max(0, Math.floor(diffMs/60000));
  if(mins < 1) return 'just now';
  if(mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins/60);
  const remMin = mins % 60;
  if(hrs < 24) return remMin ? `${hrs}h ${remMin}m ago` : `${hrs}h ago`;
  const days = Math.floor(hrs/24);
  if(days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  return new Date(iso).toLocaleDateString('en-IN', {day:'numeric', month:'short'});
}

const ACTIVITY_META = {
  created:    {icon:'➕', color:'#16A34A', bg:'#F0FDF4', label:'Created'},
  updated:    {icon:'✏️', color:'#4B3FD1', bg:'#EEEDFD', label:'Updated'},
  renamed:    {icon:'🏷️', color:'#D97706', bg:'#FFFBEB', label:'Renamed'},
  deleted:    {icon:'🗑️', color:'#DC2626', bg:'#FEF2F2', label:'Deleted'},
  uploaded:   {icon:'📤', color:'#0F9C8C', bg:'#E6F7F5', label:'Uploaded'},
  removed:    {icon:'📥', color:'#6B7090', bg:'#F6F7FC', label:'Removed'},
  signedout:  {icon:'🚪', color:'#DC2626', bg:'#FEF2F2', label:'Device signed out'},
  login:          {icon:'🔓', color:'#16A34A', bg:'#F0FDF4', label:'Logged in'},
  logout:         {icon:'🔒', color:'#6B7090', bg:'#F6F7FC', label:'Logged out'},
  exported:       {icon:'📤', color:'#0F9C8C', bg:'#ECFEFF', label:'Exported'},
  username_changed: {icon:'👤', color:'#4B3FD1', bg:'#EEEDFD', label:'Username changed'},
  password_changed: {icon:'🔑', color:'#D97706', bg:'#FFFBEB', label:'Password changed'},
  user_created:   {icon:'👤', color:'#16A34A', bg:'#F0FDF4', label:'User added'},
  user_updated:   {icon:'👤', color:'#4B3FD1', bg:'#EEEDFD', label:'User changed'},
  user_removed:   {icon:'🗑️', color:'#DC2626', bg:'#FEF2F2', label:'User removed'},
  app_locked:     {icon:'🔒', color:'#DC2626', bg:'#FEF2F2', label:'App locked'},
  app_unlocked:   {icon:'🔓', color:'#16A34A', bg:'#F0FDF4', label:'App unlocked'},
};

// Whether an entry can be safely restored. Bulk sheet-part data is never
// snapshotted (a sheet can hold 1 lakh+ rows), so a sheet *removal* can't
// be undone — only the metadata-light actions below are reversible.
function isRestorable(log) {
  // Never restorable — no meaningful "undo" exists for these
  if(log.entity_type === 'sheet' && log.action === 'removed') return false;
  if(log.action === 'login' || log.action === 'logout' || log.action === 'exported') return false;

  // 'created' and 'deleted' always work — they either bring the order back
  // or confirm it's already there. No dependency on current state.
  if(log.entity_type === 'order' && (log.action === 'created' || log.action === 'deleted')) return true;

  // 'updated' / 'renamed' only make sense while the order still exists —
  // if it's since been deleted, there's nothing left to update, and the
  // button would just fail every time. Hide it; the person should restore
  // from the order's "Deleted" entry instead, which always works.
  if(log.entity_type === 'order' && (log.action === 'updated' || log.action === 'renamed')) {
    return S.orders.some(o => o.id === log.entity_id);
  }

  // 'uploaded' sheet (undo-upload = delete) only makes sense if the sheet
  // hasn't already been removed some other way since.
  if(log.entity_type === 'sheet' && log.action === 'uploaded') {
    return S.sheets.some(s => s.id === log.entity_id);
  }

  // Sheet rename → can be put back while the sheet still exists
  if(log.entity_type === 'sheet' && log.action === 'renamed') {
    return !!log.before_data?.name && S.sheets.some(s => s.id === log.entity_id);
  }

  // device sign-out un-revoke is always safe/idempotent
  if(log.entity_type === 'device' && log.action === 'signedout') return true;

  // Manually-added catalog parts — always safe either direction (bring
  // back if missing, or confirm it's already there / already gone)
  if(log.entity_type === 'part') return true;

  // Username/password changes: username has a full snapshot, so it can be
  // restored safely. Password intentionally has no snapshot — the actual
  // password is never written to the log, so there's nothing to restore
  // and no way to add restore without logging real passwords in plaintext.
  if(log.entity_type === 'device' && log.action === 'username_changed') return false; // old single-login system — no longer used
  if(log.entity_type === 'user') return false; // user/password changes are never undone from the log
  if(log.entity_type === 'app') return false;  // lock/unlock is changed from the Admin page
  if(log.entity_type === 'device' && log.action === 'password_changed') return false;
  if(log.entity_type === 'device' && log.action === 'updated') return false; // legacy entries logged before username/password had their own action types

  return true;
}

async function restoreActivity(log) {
  if(!confirm(`Restore this change?\n\n${log.description}`)) return;
  try {
    let rowsAffected = null; // null = n/a for this op type, otherwise a count

    if(log.entity_type === 'order') {
      if(log.action === 'created') {
        // Restore = make sure the order exists in the state it was created
        // in. If it's still there, nothing to do. If it's since been
        // deleted, re-create it — "Restore" should always mean "bring
        // back," never "remove," to match every other entry's behaviour.
        const snap = log.after_data;
        if(!snap) throw new Error('No saved data for this entry — nothing to restore');
        let existing = null;
        if(log.entity_id) {
          const r = await sb.from('orders').select('id').eq('id', log.entity_id).maybeSingle();
          if(r.error) throw r.error;
          existing = r.data;
        }
        if(existing) {
          rowsAffected = 1; // already there — that counts as a successful restore
        } else {
          const {data, error} = await sb.from('orders').insert([{
            name: snap.name || log.entity_name,
            created_by: snap.created_by || log.user_name || S.user,
            sheet_id: snap.sheet_id || null,
            sheet_name: snap.sheet_name || '',
            parts: snap.parts || [],
            total: snap.total || 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }]).select();
          if(error) throw error;
          rowsAffected = data?.length || 0;
        }

      } else if(log.action === 'renamed') {
        if(!log.entity_id || !log.before_data) throw new Error('This entry is missing the data needed to restore it');
        const {data, error} = await sb.from('orders')
          .update({ name: log.before_data.name, updated_at: new Date().toISOString() })
          .eq('id', log.entity_id).select();
        if(error) throw error;
        rowsAffected = data?.length || 0;
        if(rowsAffected && S.editingOrder?.id === log.entity_id) {
          S.editingOrder = { ...S.editingOrder, name: log.before_data.name };
        }

      } else if(log.action === 'updated') {
        if(!log.entity_id || !log.before_data) throw new Error('This entry is missing the data needed to restore it');
        const {data, error} = await sb.from('orders').update({
          name: log.before_data.name,
          parts: log.before_data.parts,
          total: log.before_data.total,
          updated_at: new Date().toISOString(),
        }).eq('id', log.entity_id).select();
        if(error) throw error;
        rowsAffected = data?.length || 0;
        // If this order is the one currently open in the edit flow, sync
        // the live cart too — otherwise a pending auto-save could silently
        // overwrite the restore a moment later with the old in-memory cart.
        if(rowsAffected && S.editingOrder?.id === log.entity_id) {
          cancelPendingCartSave(); // a pending auto-save would otherwise overwrite the restore
          S.editingOrder = { ...S.editingOrder, name: log.before_data.name, parts: log.before_data.parts, total: log.before_data.total };
          S.cart = (log.before_data.parts || []).map(p => ({...p}));
        }

      } else if(log.action === 'deleted') {
        if(!log.before_data) throw new Error('This entry is missing the data needed to restore it');
        const {data, error} = await sb.from('orders').insert([{
          name: log.before_data.name,
          created_by: log.before_data.created_by || log.user_name || S.user,
          sheet_id: log.before_data.sheet_id,
          sheet_name: log.before_data.sheet_name,
          parts: log.before_data.parts,
          total: log.before_data.total,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }]).select();
        if(error) throw error;
        rowsAffected = data?.length || 0;
      }

    } else if(log.entity_type === 'sheet' && log.action === 'uploaded') {
      if(!log.entity_id) throw new Error('This entry is missing the data needed to undo it');
      const r1 = await sb.from('parts').delete().eq('sheet_id', log.entity_id);
      if(r1.error) throw r1.error;
      const r2 = await sb.from('sheets').delete().eq('id', log.entity_id).select();
      if(r2.error) throw r2.error;
      rowsAffected = r2.data?.length || 0;
      delete S.sheetsData[log.entity_id];
      try { localStorage.removeItem('po_parts_' + log.entity_id); } catch(e) {}

    } else if(log.entity_type === 'sheet' && log.action === 'renamed') {
      const oldName = log.before_data?.name;
      if(!log.entity_id || !oldName) throw new Error('This entry is missing the data needed to restore it');
      await loadSheets();
      const cur = S.sheets.find(s => s.id === log.entity_id);
      if(!cur) throw new Error('This sheet has been removed since');
      const clash = S.sheets.find(s => s.id !== log.entity_id && cleanSheetName(s.name).toLowerCase() === cleanSheetName(oldName).toLowerCase());
      if(clash) throw new Error(`Another sheet is already called "${clash.name}"`);
      if(cur.name === oldName) {
        rowsAffected = 1; // already has that name
      } else {
        _ownSheetRenames.add(String(log.entity_id));
        const {data, error} = await sb.from('sheets').update({ name: oldName }).eq('id', log.entity_id).select();
        if(error) { _ownSheetRenames.delete(String(log.entity_id)); throw error; }
        rowsAffected = data?.length || 0;
        if(rowsAffected) logActivity('sheet', 'renamed', log.entity_id, oldName,
          `Renamed sheet "${cur.name}" back to "${oldName}" (restored)`, { name: cur.name }, { name: oldName });
      }

    } else if(log.entity_type === 'device' && log.action === 'signedout') {
      if(!log.before_data?.device_id) throw new Error('This entry is missing the data needed to restore it');
      const {data, error} = await sb.from('device_sessions')
        .update({ revoked: false, revoked_at: null })
        .eq('device_id', log.before_data.device_id).select();
      if(error) throw error;
      rowsAffected = data?.length || 0;

    } else if(log.entity_type === 'part' && log.action === 'updated') {
      // Edited part → put back the values it had before that edit
      const snap = log.before_data;
      if(!snap || !log.entity_id) throw new Error('This entry is missing the data needed to restore it');
      const cur = await sb.from('parts').select('*').eq('id', log.entity_id).limit(1);
      if(cur.error) throw cur.error;
      const now = cur.data && cur.data[0];
      if(!now) throw new Error('This part has been removed since');
      if(snap.part_code !== now.part_code) {
        const dup = await sb.from('parts').select('id').eq('sheet_id', now.sheet_id).eq('part_code', snap.part_code).limit(5);
        if(dup.error) throw dup.error;
        if((dup.data || []).some(r => r.id !== log.entity_id)) throw new Error(`Another part already uses the code "${snap.part_code}"`);
      }
      const back = {
        part_code: snap.part_code, alt_code: snap.alt_code || '', description: snap.description || '',
        price: Number(snap.price) || 0, hsn_no: snap.hsn_no || '', is_blocked: snap.is_blocked === 'Y' ? 'Y' : 'N',
      };
      const {data, error} = await sb.from('parts').update(back).eq('id', log.entity_id).select();
      if(error) throw error;
      rowsAffected = data?.length || 0;
      if(rowsAffected) {
        replaceCachedPart(now.sheet_id, data[0]);
        await syncSheetPartCount(now.sheet_id); // tells every device
        logActivity('part', 'updated', log.entity_id, back.part_code,
          `Restored part "${back.part_code}" to its earlier details`, partSnapshot(now), partSnapshot(data[0]));
      }

    } else if(log.entity_type === 'part') {
      // 'created' → bring the part back if it's since been deleted.
      // 'deleted' → re-insert it from the saved snapshot.
      // Either way: check for an existing part with the same code in the
      // same sheet first, so restoring twice never creates a duplicate.
      const snap = log.action === 'created' ? log.after_data : log.before_data;
      if(!snap) throw new Error('This entry is missing the data needed to restore it');

      let existing = null;
      if(snap.sheet_id && snap.part_code) {
        const r = await sb.from('parts').select('id').eq('sheet_id', snap.sheet_id).eq('part_code', snap.part_code).limit(1);
        if(r.error) throw r.error;
        existing = (r.data && r.data[0]) || null;
      }

      if(existing) {
        rowsAffected = 1; // already there — successful no-op
      } else {
        const partRow = {
          sheet_id: snap.sheet_id,
          part_code: snap.part_code,
          alt_code: snap.alt_code || '',
          description: snap.description || '',
          price: snap.price || 0,
          hsn_no: snap.hsn_no || '',
          is_blocked: snap.is_blocked === 'Y' ? 'Y' : 'N',
          created_at: new Date().toISOString(),
        };
        let ins = await sb.from('parts').insert([snap.added_by ? { ...partRow, added_by: snap.added_by } : partRow]).select();
        if(ins.error && snap.added_by && /added_by/i.test(ins.error.message || '')) ins = await sb.from('parts').insert([partRow]).select();
        const {data, error} = ins;
        if(error) throw error;
        rowsAffected = data?.length || 0;
        if(rowsAffected && snap.sheet_id) {
          if(!S.sheetsData[snap.sheet_id]) S.sheetsData[snap.sheet_id] = [];
          S.sheetsData[snap.sheet_id].unshift(data[0]);
          try { localStorage.removeItem('po_parts_' + snap.sheet_id); } catch(e) {}
          const sh = S.sheets.find(s => s.id === snap.sheet_id);
          if(sh) await syncSheetPartCount(sh.id);
          if(sh && sh.name === MANUAL_SHEET_NAME) S.manualParts = S.sheetsData[snap.sheet_id];
        }
      }

    } else {
      showToast('This entry cannot be restored', 'error');
      return;
    }

    if(rowsAffected === 0) {
      throw new Error('Nothing to restore — the original record no longer exists');
    }

    showToast('✓ Restored');
    await Promise.all([loadOrders(), loadSheets(), loadActivityLog(), loadDeviceSessions()]);
    if(S.screen === 'new') { renderNew(); }
    else if(S.screen === 'addpart') { await loadManualParts(); renderAddPart(); }
    else { renderAccount(); }
  } catch(e) {
    warnIfSchemaIssue('restoreActivity', e);
    showToast('Restore failed: ' + (e.message||'Try again'), 'error');
  }
}

/* ── APP LOCK ───────────────────────────────────────────────── */
async function loadAppLock() {
  try {
    const {data, error} = await sb.from('app_settings').select('locked,locked_by,locked_at').eq('id', 1).maybeSingle();
    if(error) { if(!/does not exist|schema cache/i.test(error.message || '')) console.error('[PartOrder] loadAppLock:', error); return; }
    if(data) applyLockState(data);
  } catch(e) {}
}

function applyLockState(row) {
  const was = S.appLocked;
  S.appLocked = !!row.locked;
  S.appLockInfo = row.locked ? { locked_by: row.locked_by, locked_at: row.locked_at } : null;
  refreshLockUI();
  if(was !== S.appLocked && S.user && S.screen !== 'login' && S.screen !== 'revoked') {
    if(isAdmin()) return; // the admin who toggled it already got feedback
    showToast(S.appLocked ? '🔒 The admin locked the app — changes are paused' : '✓ The app is unlocked — you can make changes again', S.appLocked ? 'error' : 'success');
  }
}

function lockBannerHTML() {
  if(!S.appLocked || !S.user) return '';
  if(isAdmin()) return `
    <div class="lock-banner lock-banner-admin" role="status">
      ${ICONS.lock}<span><strong>App is locked.</strong> Users can't make changes until you unlock it.</span>
      <button type="button" class="lock-banner-btn" onclick="adminToggleLock(false)">Unlock</button>
    </div>`;
  return `
    <div class="lock-banner" role="status">
      ${ICONS.lock}<span><strong>The app is locked by the admin.</strong> You can look around, but changes are paused until it's unlocked.</span>
    </div>`;
}

function adminLockCardHTML() {
  const on = S.appLocked;
  const info = S.appLockInfo;
  const since = on && info?.locked_at ? new Date(info.locked_at).toLocaleString('en-IN', { day:'numeric', month:'short', hour:'numeric', minute:'2-digit' }) : '';
  return `
    <section class="lock-card ${on ? 'is-locked' : ''}">
      <div class="lock-icon">${ICONS.lock}</div>
      <div class="lock-text">
        <div class="lock-title">${on ? 'App is locked' : 'App lock'} <span class="ad-chip ${on ? 'ad-chip-red' : 'ad-chip-grey'}">${on ? 'On' : 'Off'}</span></div>
        <div class="lock-sub">${on
          ? `Since ${since}${info?.locked_by ? ` by ${escapeHtml(info.locked_by)}` : ''}. Users can view but can't save anything. Admins are not affected.`
          : `Pauses all changes by users. <strong>Use carefully</strong> — anyone who tries to save is logged out until you unlock.`}</div>
      </div>
      <button type="button" class="lock-switch" role="switch" aria-checked="${on}" aria-label="${on ? 'Unlock the app' : 'Lock the app'}" onclick="adminToggleLock(${!on})"><span class="lock-knob"></span></button>
    </section>`;
}

function refreshLockUI() {
  document.querySelectorAll('.lock-banner-slot').forEach(el => { el.innerHTML = lockBannerHTML(); });
  const card = document.getElementById('ad-lock-slot');
  if(card) card.innerHTML = adminLockCardHTML();
}

async function setLock(on) {
  const {error} = await sb.rpc('app_set_lock', { p_token: S.token, p_locked: on });
  if(error) throw error;
  applyLockState({ locked: on, locked_by: on ? S.user : null, locked_at: on ? new Date().toISOString() : null });
  logActivity('app', on ? 'app_locked' : 'app_unlocked', null, 'App lock',
    on ? `Locked the app — users can't make changes` : 'Unlocked the app — users can make changes again', null, null);
}

function adminToggleLock(on) {
  if(!isAdmin()) return;
  if(!on) {
    setLock(false).then(() => showToast('✓ App unlocked — users can make changes again'))
      .catch(e => showToast('Unlock failed: ' + (e.message || 'try again'), 'error'));
    return;
  }
  const sheet = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon ui-sheet-icon-danger">${ICONS.lock}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Lock the app?</div>
        <div class="ui-sheet-sub">Caution — this affects every user right away.</div>
      </div>
    </div>
    <ul class="ui-list">
      <li>${ICONS.users}<span>No user can save, edit or delete anything. Admins are not affected.</span></li>
      <li>${ICONS.logout}<span>Anyone who tries to make a change is <strong>logged out</strong> and told the app is locked.</span></li>
      <li>${ICONS.orders}<span>An order someone was building stays on their device and comes back after you unlock.</span></li>
    </ul>
    <div class="ui-err" id="lk-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-danger" id="lk-save">${ICONS.lock}<span>Lock app</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="lk-cancel">Cancel</button>
    </div>`);
  const save = document.getElementById('lk-save');
  document.getElementById('lk-cancel').onclick = () => sheet.close();
  save.onclick = async () => {
    if(sheet.busy) return;
    sheet.busy = true;
    setBtnLoading(save, true, 'Locking…');
    try {
      await setLock(true);
      sheet.busy = false;
      sheet.close();
      showToast('🔒 App locked — users can only view');
    } catch(e) {
      sheet.busy = false;
      document.getElementById('lk-err').textContent = e.message || 'Could not lock — try again.';
      setBtnLoading(save, false);
    }
  };
}

// A normal user tried to change something while the app is locked
let _lockKickInProgress = false;
function handleLockedAttempt() {
  if(_lockKickInProgress || !S.user || isAdmin()) return;
  _lockKickInProgress = true;
  cancelPendingCartSave();
  // Keep the order being built on this device — it's restored after unlock
  if(S.cart && S.cart.length) {
    try {
      localStorage.setItem('po_cart_session', JSON.stringify({
        owner: S.user, cart: S.cart,
        sheetId: S.selectedSheet?.id || null, sheetName: S.selectedSheet?.name || '',
        editingOrderId: S.editingOrder?.id || null, savedAt: Date.now(),
      }));
    } catch(e) {}
  }
  logActivity('device', 'logout', null, DEVICE_NAME, `"${S.user}" was logged out — tried to make a change while the app was locked`, null, null);
  if(S.token) sb.rpc('app_logout', { p_token: S.token }).then(() => {}, () => {});
  clearSession();
  S.cart = [];
  S.editingOrder = null;
  document.querySelectorAll('.overlay').forEach(o => o.remove());
  document.querySelectorAll('.toast').forEach(t => t.remove());
  if(S.toastTimer) clearTimeout(S.toastTimer);
  S.screen = 'login';
  render();
  showNotice({
    tone: 'danger', icon: ICONS.lock, title: 'The app is locked',
    body: `Your changes can't be saved right now because the app has been <strong>locked by the admin</strong>. Please wait until it's unlocked, then log in again.<br/><br/>Any order you were working on is kept on this device.`,
    button: 'OK',
  });
  setTimeout(() => { _lockKickInProgress = false; }, 1500);
}

// Simple message dialog (same look as the other dialogs)
function showNotice({ tone, icon, title, body, button, extraHTML }) {
  const sheet = openSheet(`
    <div class="ui-notice ${tone === 'danger' ? 'is-danger' : tone === 'warn' ? 'is-warn' : ''}">
      <div class="ui-notice-icon">${icon || ICONS.check}</div>
      <div class="ui-sheet-title">${title}</div>
      <div class="ui-notice-body">${body}</div>
      ${extraHTML || ''}
      <div class="ui-actions" style="grid-template-columns:1fr;">
        <button type="button" class="ui-btn ui-btn-primary" id="notice-ok">${button || 'OK'}</button>
      </div>
    </div>`);
  const ok = document.getElementById('notice-ok');
  ok.onclick = () => sheet.close();
  setTimeout(() => ok.focus(), 50);
  return sheet;
}

/* ── TOAST ──────────────────────────────────────────────────── */
function showToast(msg, type='success') {
  if(S.toastTimer) clearTimeout(S.toastTimer);
  const existing = document.querySelector('.toast');
  if(existing) existing.remove();
  const t = el('div', `toast ${type}${document.querySelector('.overlay') ? ' toast-top' : ''}`, msg);
  document.body.appendChild(t);
  S.toastTimer = setTimeout(() => t.remove(), 3000);
}

/* ── HELPERS ────────────────────────────────────────────────── */
function el(tag, cls='', html='') {
  const e = document.createElement(tag);
  if(cls) e.className = cls;
  if(html) e.innerHTML = html;
  return e;
}
function fmt(n) { return Number(n||0).toLocaleString('en-IN', {maximumFractionDigits:2}); } // money never shows 3+ decimals
function fmtDate(d) {
  return new Date(d).toLocaleDateString('en-IN', {day:'numeric',month:'short',year:'numeric'});
}


/* ── LOGOUT ─────────────────────────────────────────────────── */
async function doLogout() {
  const hasUnsavedCart = S.cart.length > 0 && S.screen !== 'login';
  const confirmMsg = hasUnsavedCart
    ? `You have ${S.cart.length} unsaved part${S.cart.length===1?'':'s'} in your cart. It'll be saved as a draft in History when you log out.\n\nLog out now?`
    : 'Are you sure you want to logout?';
  if(!confirm(confirmMsg)) return;
  const outgoingUser = S.user;

  // Wait for an in-flight draft insert so logout doesn't create a duplicate,
  // and drop any pending debounced save — the save below covers it.
  if(_draftCreating) { try { await _draftCreating; } catch(e) {} }
  cancelPendingCartSave();

  // Auto-save if there are unsaved parts in cart
  if(hasUnsavedCart) {
    // An order already being edited keeps its own name (previously logout
    // renamed a properly-named order to "Draft-…" and reset its date).
    const autoName = S.editingOrder?.id ? S.editingOrder.name : makeDraftName();
    const grandTotal = S.cart.reduce((s,p)=>s+(Number(p.total)||0),0);
    const partsSnap = S.cart.map(p => ({...p}));
    const orderData = {
      name: autoName,
      created_by: S.editingOrder?.created_by || S.user,
      sheet_id: S.selectedSheet?.id || null,
      sheet_name: S.selectedSheet?.name || '',
      parts: partsSnap,
      total: grandTotal,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    try {
      if(S.editingOrder?.id) {
        const beforeSnapshot = { name: S.editingOrder.name, parts: S.editingOrder.parts, total: S.editingOrder.total };
        const {created_at, created_by, ...updateData} = orderData; // never overwrite the original creation date or owner
        const {data: upd, error} = await sb.from('orders').update(updateData).eq('id', S.editingOrder.id).select('id');
        if(error) throw error;
        if(!upd || upd.length === 0) {
          // deleted by someone else meanwhile — respect the delete
        } else {
          logActivity('order', 'updated', S.editingOrder.id, autoName,
            `Auto-saved on logout — ${partsSnap.length} parts, ₹${fmt(grandTotal)}`,
            beforeSnapshot, { name: autoName, parts: partsSnap, total: grandTotal });
        }
      } else {
        const {data, error} = await sb.from('orders').insert([orderData]).select().single();
        if(error) throw error;
        logActivity('order', 'created', data?.id||null, autoName,
          `Auto-saved as draft on logout — ${S.cart.length} parts, ₹${fmt(grandTotal)}`,
          null, { name: autoName, parts: S.cart, total: grandTotal });
      }
      showToast('Order auto-saved as "' + autoName + '"');
    } catch(e) {
      console.error('[PartOrder] logout auto-save failed:', e);
    }
  }
  logActivity('device', 'logout', null, DEVICE_NAME, `Logged out as "${outgoingUser}" on ${DEVICE_NAME}`, null, null);
  const outgoingToken = S.token;
  if(outgoingToken) sb.rpc('app_logout', { p_token: outgoingToken }).then(()=>{}, ()=>{});
  clearSession();
  S.historyUser = '';
  S.analyticsUser = '';
  S.orders = [];
  S.sheets = [];
  S.sheetsData = {};
  S.cart = [];
  S.editingOrder = null;
  localStorage.removeItem('po_cart_session');
  setScreen('login');
}

/* ── LOGIN ──────────────────────────────────────────────────── */
function renderLogin() {
  app.innerHTML = `
  <div style="min-height:100vh;display:flex;background:#F6F7FC;">

    <!-- LEFT PANEL (hidden on mobile) -->
    <div style="display:none;" class="login-left-panel" id="login-left">
      <div style="position:relative;width:420px;min-height:100vh;background:#1B1940;display:flex;flex-direction:column;justify-content:space-between;padding:40px;flex-shrink:0;">
        <div>
          <div style="display:flex;align-items:center;gap:12px;margin-bottom:60px;">
            <div style="width:42px;height:42px;border-radius:12px;background:#14B8A6;display:flex;align-items:center;justify-content:center;font-size:22px;color:#fff;">${ICONS.logo}</div>
            <span style="font-family:var(--font-display);font-size:18px;font-weight:800;color:#fff;">Siddheshwar Automobile</span>
          </div>
          <div style="font-size:12px;font-weight:700;color:#14B8A6;letter-spacing:2px;margin-bottom:14px;">PARTS ORDER MANAGEMENT</div>
          <div style="font-family:var(--font-display);font-size:36px;font-weight:800;color:#fff;line-height:1.2;letter-spacing:-0.5px;">Manage Parts<br/>Orders Simply</div>
          <div style="font-size:15px;color:#9A9EB8;margin-top:16px;line-height:1.7;">Search 1 lakh+ parts instantly.<br/>Export Excel & PDF instantly.</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;">
          ${['Search 1 lakh+ parts','Export Excel & PDF','Full order history','Works on all devices'].map(f=>`
            <div style="display:flex;align-items:center;gap:12px;">
              <div style="width:22px;height:22px;border-radius:50%;background:#4B3FD1;display:flex;align-items:center;justify-content:center;font-size:11px;color:#fff;flex-shrink:0;">✓</div>
              <span style="font-size:14px;color:#CFD2E3;">${f}</span>
            </div>`).join('')}
        </div>
      </div>
    </div>

    <!-- RIGHT PANEL - Login Form -->
    <div style="flex:1;display:flex;align-items:center;justify-content:center;padding:24px;">
      <div style="width:100%;max-width:400px;">

        <!-- Mobile brand -->
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:40px;">
          <div style="width:44px;height:44px;border-radius:13px;background:#1B1940;display:flex;align-items:center;justify-content:center;font-size:22px;color:#fff;">${ICONS.logo}</div>
          <div>
            <div style="font-family:var(--font-display);font-size:16px;font-weight:800;color:#1B1940;line-height:1.2;">Siddheshwar Automobile</div>
            <div style="font-size:12px;color:#6B7090;font-weight:500;">Parts Order System</div>
          </div>
        </div>

        <!-- Card -->
        <div style="background:#fff;border-radius:20px;padding:32px 28px;border:1.5px solid #E4E6F0;box-shadow:0 4px 24px rgba(27,25,64,0.07);">
          <div style="font-family:var(--font-display);font-size:24px;font-weight:700;color:#1B1940;margin-bottom:4px;">Sign in</div>
          <div style="font-size:14px;color:#6B7090;margin-bottom:28px;">Enter your credentials to continue</div>

          <div style="margin-bottom:16px;">
            <label style="font-size:12px;font-weight:600;color:#3D4163;letter-spacing:.7px;display:block;margin-bottom:7px;">USERNAME</label>
            <div style="display:flex;align-items:center;background:#F6F7FC;border:1.5px solid #E4E6F0;border-radius:12px;overflow:hidden;transition:all .2s;" id="wrap-user">
              <span class="lg-icon" aria-hidden="true">${ICONS.user}</span>
              <input id="inp-user" type="text" value="${escapeHtml(getLastUsername())}" placeholder="Enter your username" autocapitalize="none" autocomplete="username"
                style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:15px;padding:13px 14px 13px 0;font-family:var(--font-body);"
                onfocus="document.getElementById('wrap-user').style.borderColor='#4B3FD1';document.getElementById('wrap-user').style.boxShadow='0 0 0 3px rgba(75,63,209,0.12)'"
                onblur="document.getElementById('wrap-user').style.borderColor='#E4E6F0';document.getElementById('wrap-user').style.boxShadow='none'"/>
            </div>
          </div>

          <div style="margin-bottom:6px;">
            <label style="font-size:12px;font-weight:600;color:#3D4163;letter-spacing:.7px;display:block;margin-bottom:7px;">PASSWORD</label>
            <div style="display:flex;align-items:center;background:#F6F7FC;border:1.5px solid #E4E6F0;border-radius:12px;overflow:hidden;transition:all .2s;" id="wrap-pass">
              <span class="lg-icon" aria-hidden="true">${ICONS.lock}</span>
              <input id="inp-pass" type="password" placeholder="Enter your password" autocomplete="current-password" autocapitalize="none"
                style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:15px;padding:13px 14px 13px 0;font-family:var(--font-body);"
                onfocus="document.getElementById('wrap-pass').style.borderColor='#4B3FD1';document.getElementById('wrap-pass').style.boxShadow='0 0 0 3px rgba(75,63,209,0.12)'"
                onblur="document.getElementById('wrap-pass').style.borderColor='#E4E6F0';document.getElementById('wrap-pass').style.boxShadow='none'"/>
              <button type="button" class="lg-eye" id="login-eye" aria-label="Show password" title="Show password">${ICONS.eye}</button>
            </div>
          </div>

          <div id="login-err" style="color:#DC2626;font-size:13px;min-height:18px;margin-bottom:4px;"></div>

          <button id="btn-login" style="width:100%;margin-top:16px;background:#4B3FD1;border:none;border-radius:13px;padding:15px 0;color:#fff;font-size:16px;font-weight:700;font-family:var(--font-display);cursor:pointer;display:flex;align-items:center;justify-content:center;gap:10px;box-shadow:0 4px 16px rgba(75,63,209,0.25);transition:all .2s;"
            onmouseover="this.style.background='#382EA8'"
            onmouseout="this.style.background='#4B3FD1'">
            Sign In →
          </button>
        </div>

        <div style="text-align:center;margin-top:20px;font-size:12px;color:#9A9EB8;">
          Siddheshwar Automobile · Parts Network
        </div>
      </div>
    </div>
  </div>`;

  // Show left panel on wider screens
  const leftPanel = document.getElementById('login-left');
  if(leftPanel && window.innerWidth >= 900) leftPanel.style.display = 'flex';

  document.getElementById('btn-login').onclick = doLogin;
  const eye = document.getElementById('login-eye');
  eye.onclick = () => {
    const pi = document.getElementById('inp-pass');
    const show = pi.type === 'password';
    pi.type = show ? 'text' : 'password';
    eye.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
    eye.title = eye.ariaLabel = show ? 'Hide password' : 'Show password';
    pi.focus();
  };
  document.getElementById('inp-pass').onkeydown = e => { if(e.key==='Enter') doLogin(); };
  document.getElementById('inp-user').onkeydown = e => { if(e.key==='Enter') document.getElementById('inp-pass').focus(); };
}

function setSession(user, role, token) {
  S.user = user;
  S.role = role;
  S.token = token;
  try {
    localStorage.setItem('po_session_user', user);
    localStorage.setItem('po_session_role', role);
    localStorage.setItem('po_session_token', token);
    localStorage.setItem('po_session_time', Date.now().toString());
    localStorage.setItem('po_last_user', user);
  } catch(e) {}
}

function doLogin() {
  const u = document.getElementById('inp-user').value.trim();
  const p = document.getElementById('inp-pass').value;
  const err = document.getElementById('login-err');
  const btn = document.getElementById('btn-login');
  if(!u||!p) { err.textContent='⚠ Please enter username and password'; return; }
  if(btn.disabled) return;
  btn.innerHTML = '<div class="spinner"></div> Signing in...';
  btn.style.background='#3D4163';
  btn.disabled = true;
  const reset = (msg) => {
    err.textContent = msg || '';
    btn.innerHTML = 'Sign In →';
    btn.style.background='#4B3FD1';
    btn.disabled = false;
  };
  (async () => {
    try {
      let row = null;
      let r = await sb.rpc('app_login2', { p_username: u, p_password: p, p_device_id: DEVICE_ID });
      if(r.error && (r.error.code === 'PGRST202' || /could not find the function/i.test(r.error.message || ''))) {
        // database not updated yet — fall back to the basic login
        r = await sb.rpc('app_login', { p_username: u, p_password: p, p_device_id: DEVICE_ID });
        if(r.error) throw r.error;
        if(!r.data || !r.data.length) { reset('⚠ Incorrect username or password'); return; }
        row = { status: 'ok', ...r.data[0] };
      } else {
        if(r.error) throw r.error;
        row = (r.data && r.data[0]) || { status: 'no_user' };
      }

      if(row.status === 'no_user') {
        reset('');
        showNotice({
          tone: 'warn', icon: ICONS.users, title: 'User not found',
          body: `There's no user named <strong>${escapeHtml(u)}</strong> in the system.<br/><br/>Please contact the admin to add you and get your username and password.`,
          button: 'OK',
        });
        return;
      }
      if(row.status === 'disabled') {
        reset('');
        showNotice({
          tone: 'danger', icon: ICONS.power, title: 'Account disabled',
          body: `The account <strong>${escapeHtml(u)}</strong> has been disabled.<br/><br/>Please contact the admin.`,
          button: 'OK',
        });
        return;
      }
      if(row.status === 'wrong_password') {
        const n = row.failed_today || 1;
        if(n >= 3) {
          reset('⚠ Incorrect password');
          document.getElementById('inp-pass').value = '';
          showNotice({
            tone: 'warn', icon: ICONS.key, title: 'Forgot your password?',
            body: `A wrong password has been entered <strong>${n} times today</strong> for <strong>${escapeHtml(u)}</strong>.<br/><br/>Please <strong>call the admin</strong> to know your password or to change it.`,
            button: 'OK',
          });
        } else {
          reset(`⚠ Incorrect password — ${3 - n} ${3 - n === 1 ? 'try' : 'tries'} left before you're asked to call the admin`);
          const pi = document.getElementById('inp-pass'); pi.value = ''; pi.focus();
        }
        return;
      }

      setSession(row.user_name, row.user_role, row.session_token);
      registerDeviceSession();
      logActivity('device', 'login', null, DEVICE_NAME, `Logged in as "${row.user_name}" on ${DEVICE_NAME}`, null, null);
      await Promise.all([loadSheets(), loadOrders(), loadAppLock()]);
      await restoreCartSession();
      setScreen('home');
      if(S.appLocked && !isAdmin()) setTimeout(() => showToast('🔒 The app is locked by the admin — you can view, but changes are paused', 'error'), 600);
    } catch(e) {
      warnIfSchemaIssue('doLogin', e);
      reset(navigator.onLine
        ? '⚠ Could not sign in — please try again (database may need the latest setup.sql)'
        : '⚠ No internet connection');
    }
  })();
}

/* ── TOP NAV ────────────────────────────────────────────────── */
function renderTopNav(title, subtitle='', showBack=false, backFn=null, actionHTML='') {
  return `
  <div class="top-nav">
    <button class="sb-toggle" id="sb-toggle-btn">☰</button>
    ${showBack
      ? `<button class="nav-back" id="nav-back">‹</button>`
      : `<div class="nav-logo">${ICONS.logo}</div>`}
    <div style="flex:1;min-width:0;">
      <div class="nav-title">${title}</div>
      ${subtitle ? `<div class="nav-subtitle">${subtitle}</div>` : ''}
    </div>
    ${statusDotsHTML()}
    ${actionHTML}
  </div>
  <div class="lock-banner-slot">${lockBannerHTML()}</div>`;
}


/* ── ICONS (one consistent line-icon set for navigation) ───── */
const ICONS = {
  logo: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5"/></svg>',
  new: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 8v8M8 12h8"/></svg>',
  history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
  sheets: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18M3 15h18M9 3v18"/></svg>',
  addpart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M12 12v6M9 15h6"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M16 7l3 3M14 9l2 2"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/></svg>',
  power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/><path d="M12 2v10"/></svg>',
  eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.2 3.2M6.6 6.6A17.4 17.4 0 0 0 2 12s3.6 7 10 7a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
  barcode: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 8v8M12 8v8M16 8v8"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  swap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3l4 4-4 4"/><path d="M3 7h18"/><path d="M7 21l-4-4 4-4"/><path d="M21 17H3"/></svg>',
  hash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.3a6.5 6.5 0 0 1 3.5 5.7"/></svg>',
  device: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2" width="12" height="20" rx="2.5"/><path d="M11 18h2"/></svg>',
  database: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/></svg>',
  orders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1z"/><path d="M8 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2"/><path d="M8 12h8M8 16h5"/></svg>',
  logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/></svg>',
  wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M2 9a15 15 0 0 1 20 0"/><circle cx="12" cy="19.5" r="1"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2.5"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  admin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 4 6v6c0 5 3.4 8.3 8 9 4.6-.7 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/></svg>',
};

/* ── SIDEBAR (replaces bottom tab bar; renderTabBar/bindTabs kept as names
      so every existing screen's call site works unchanged) ──────────── */
function renderTabBar() {
  const items = [
    {id:'home', icon:'⌂', label:'Home'},
    {id:'new', icon:'＋', label:'New Order'},
    {id:'history', icon:'◷', label:'History'},
    {id:'addpart', icon:'📝', label:'Add Part'},
    ...(isAdmin() ? [
      {id:'sheets', icon:'⊞', label:'Sheets'},
      {id:'admin', icon:'🛡️', label:'Admin'},
    ] : []),
  ];
  const uname = S.user || 'User';
  return `
  <div class="sb-overlay" id="sb-overlay"></div>
  <aside class="sidebar" id="sidebar">
    <div class="sb-brand">
      <div class="sb-brand-icon">${ICONS.logo}</div>
      <div>
        <div class="sb-brand-name">Siddheshwar Automobile</div>
        <div class="sb-brand-sub">PARTS ORDER SYSTEM</div>
      </div>
    </div>
    <nav class="sb-nav">
      <div class="sb-section-label">MENU</div>
      ${items.map(t=>`
        <button class="sb-item ${S.screen===t.id?'active':''}" data-screen="${t.id}">
          <span class="sb-icon">${ICONS[t.id] || t.icon}</span>
          <span class="sb-item-label">${t.label}</span>
        </button>`).join('')}
    </nav>
    <div class="sb-footer">
      <button class="sb-profile ${S.screen==='account'?'active':''}" id="sb-account-btn">
        <div class="sb-avatar">${escapeHtml(uname.charAt(0).toUpperCase())}</div>
        <div class="sb-profile-text">
          <div class="sb-username">${escapeHtml(uname)}</div>
          <div class="sb-role">${isAdmin() ? 'Administrator' : 'Parts Manager'}</div>
        </div>
      </button>
      <button class="sb-logout-btn" id="sb-logout-btn" title="Logout">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
          <polyline points="16 17 21 12 16 7"/>
          <line x1="21" y1="12" x2="9" y2="12"/>
        </svg>
      </button>
    </div>
  </aside>`;
}

function bindTabs() {
  document.querySelectorAll('.sb-item').forEach(b => {
    b.onclick = () => {
      const sc = b.dataset.screen;
      if(sc === 'new') { S.editingOrder=null; }
      closeSidebar();
      setScreen(sc);
    };
  });
  const toggleBtn = document.getElementById('sb-toggle-btn');
  if(toggleBtn) toggleBtn.onclick = openSidebar;
  const overlay = document.getElementById('sb-overlay');
  if(overlay) overlay.onclick = closeSidebar;
  const accountBtn = document.getElementById('sb-account-btn');
  if(accountBtn) accountBtn.onclick = () => { closeSidebar(); setScreen('account'); };
  const logoutBtn = document.getElementById('sb-logout-btn');
  if(logoutBtn) logoutBtn.onclick = (e) => { e.stopPropagation(); doLogout(); };
}

function openSidebar() {
  document.getElementById('sidebar')?.classList.add('open');
  document.getElementById('sb-overlay')?.classList.add('visible');
}
function closeSidebar() {
  document.getElementById('sidebar')?.classList.remove('open');
  document.getElementById('sb-overlay')?.classList.remove('visible');
}

/* ── HOME ───────────────────────────────────────────────────── */
async function loadOrders() {
  if(!S.user) { S.orders = []; return; }
  try {
    // Page through results — a plain select is capped at 1000 rows by Supabase,
    // which would silently hide older orders once there are more than that.
    let all = [];
    let from = 0;
    const CHUNK = 1000;
    while(true) {
      let q = sb.from('orders').select('*').order('created_at',{ascending:false}).order('id',{ascending:false});
      if(!isAdmin()) q = q.eq('created_by', S.user); // normal users see only their own orders
      const {data, error} = await q.range(from, from + CHUNK - 1);
      if(error) { warnIfSchemaIssue('loadOrders', error); return; } // keep what we had
      all = all.concat(data || []);
      if(!data || data.length < CHUNK) break;
      from += CHUNK;
    }
    S.orders = all;
  } catch(e) { /* network error — keep the last list */ }
}

async function loadSheets() {
  try {
    const {data,error} = await sb.from('sheets').select('*').order('created_at',{ascending:false});
    if(!error && data) {
      S.sheets = data;
      // Sheet renamed by the admin → the order being built shows the new name
      if(S.selectedSheet && S.selectedSheet.id != null) {
        const now = data.find(s => String(s.id) === String(S.selectedSheet.id));
        if(now && now.name !== S.selectedSheet.name) S.selectedSheet = { ...S.selectedSheet, name: now.name };
      }
    }
  } catch(e) { S.sheets = []; }
}

function renderHome() {
  const totalBilled = S.orders.reduce((s,o)=>s+(o.total||0),0);
  const thisMonth = S.orders.filter(o=>{
    const d = new Date(o.created_at);
    const n = new Date();
    return d.getMonth()===n.getMonth() && d.getFullYear()===n.getFullYear();
  }).reduce((s,o)=>s+(o.total||0),0);

  const recent = S.orders.slice(0,5);

  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('Siddheshwar','Automobile')}

    <div class="hero-banner">
      <img src="https://upload.wikimedia.org/wikipedia/commons/thumb/5/5a/Sonalika_Tractor.jpg/640px-Sonalika_Tractor.jpg"
           alt="Sonalika Tractor"
           onerror="this.style.display='none';this.parentElement.style.background='linear-gradient(135deg,#2A2850,#1B1940)'"/>
      <div class="hero-overlay"></div>
      <div class="hero-content">
        <div><span class="hero-tag">SIDDHESHWAR AUTOMOBILE</span></div>
        <div>
          <div class="hero-title">Parts Order<br/>Made Easy</div>
          <button class="btn btn-primary btn-sm" id="btn-new-order">+ New Order</button>
        </div>
      </div>
    </div>

    <div class="stats-grid fade-up-1">
      <div class="stat-card">
        <div class="stat-icon">📋</div>
        <div class="stat-label">Total Orders</div>
        <div class="stat-value" style="color:#4B3FD1;font-size:28px;font-weight:800;">${S.orders.length}</div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">💰</div>
        <div class="stat-label">This Month</div>
        <div class="stat-value" style="color:#0D8A7C;font-size:28px;font-weight:800;">₹${fmt(thisMonth)}</div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">📊</div>
        <div class="stat-label">Parts Sheets</div>
        <div class="stat-value" style="color:#D97706;font-size:28px;font-weight:800;">${S.sheets.length}</div>
      </div>
      <div class="stat-card">
        <div class="stat-icon">🧾</div>
        <div class="stat-label">Total Billed</div>
        <div class="stat-value" style="color:#0F9C8C;font-size:28px;font-weight:800;">₹${fmt(totalBilled)}</div>
      </div>
    </div>

    <div class="px-16 mt-20 fade-up-2" id="home-orders-section">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;">
        <div style="font-size:21px;font-weight:800;color:#1B1940;">Recent Orders</div>
        <button id="btn-view-all" style="background:none;border:none;color:#4B3FD1;font-size:14px;cursor:pointer;font-weight:600;font-family:var(--font-body);">View all →</button>
      </div>
      <div class="flex-col gap-10" id="order-list">
        ${recent.length===0
          ? `<div class="empty-state"><div style="font-size:60px;margin-bottom:16px;">📋</div><div class="empty-title">No orders yet</div><div class="empty-sub">Create your first parts order</div></div>`
          : recent.map(o=>`
            <div class="order-card" data-id="${o.id}">
              <div class="order-icon">📋</div>
              <div style="flex:1;min-width:0">
                <div class="order-name">${escapeHtml(o.name)}</div>
                <div class="order-meta">${isAdmin() && o.created_by ? `👤 ${escapeHtml(o.created_by)} · ` : ''}${escapeHtml(o.sheet_name||'')} · ${o.parts?.length||0} parts · ${fmtDate(o.created_at)}</div>
              </div>
              <div class="order-total">₹${fmt(o.total)}</div>
            </div>`).join('')}
      </div>
    </div>
    ${renderTabBar()}
  </div>`;

  document.getElementById('btn-new-order').onclick = () => { S.editingOrder=null; setScreen('new'); };
  document.getElementById('btn-view-all').onclick = () => setScreen('history');
  document.querySelectorAll('.order-card').forEach(c => {
    c.onclick = () => {
      const order = S.orders.find(o=>o.id==c.dataset.id);
      if(order) editOrder(order);
    };
  });
  bindTabs();
}

/* ── NEW ORDER ──────────────────────────────────────────────── */
function renderNew() {
  const steps = ['sheet','search','cart'];
  const curIdx = steps.indexOf(S.newStep);

  const stepsHTML = `
  <div class="steps">
    ${[['1','Select Sheet','sheet'],['2','Search','search'],['3','Review','cart']].map(([n,label,id],i)=>`
      <div class="step-item ${i<curIdx?'done':i===curIdx?'active':''}">
        ${i<curIdx?'✓':n+'.'} ${label}
      </div>`).join('')}
  </div>`;

  const subtitle = S.selectedSheet ? `📊 ${escapeHtml(S.selectedSheet.name)}` : '';
  const saveBtn = (S.newStep!=='sheet' && S.cart.length>0)
    ? `<button class="btn btn-primary btn-sm" id="btn-save-top">Save</button>`
    : '';

  app.innerHTML = `
  <div class="screen">
    ${renderTopNav(
      S.editingOrder ? `Editing: ${escapeHtml(S.editingOrder.name)}` : 'New Order',
      subtitle, true, null, saveBtn
    )}
    ${stepsHTML}
    <div class="px-16 mt-20" id="step-content"></div>
    ${renderTabBar()}
  </div>`;

  document.getElementById('nav-back').onclick = () => {
    if(S.newStep==='search') S.newStep='sheet';
    else if(S.newStep==='cart') S.newStep='search';
    // Leave via setScreen WITHOUT dropping the open order first — dropping it
    // here made the parts look like a brand-new cart and created a duplicate draft.
    else { setScreen('home'); return; }
    renderNew();
  };

  const saveTopBtn = document.getElementById('btn-save-top');
  if(saveTopBtn) saveTopBtn.onclick = showSaveModal;

  bindTabs();

  if(S.newStep==='sheet') renderStepSheet();
  else if(S.newStep==='search') renderStepSearch();
  else renderStepCart();
}

function renderStepSheet() {
  const content = document.getElementById('step-content');
  content.innerHTML = `
    <div class="fade-up">
      <div style="font-family:var(--font-display);font-size:24px;font-weight:700;margin-bottom:8px;">Choose Catalogue</div>
      <div style="color:var(--text-second);font-size:15px;margin-bottom:24px;">Select the parts sheet to search from</div>
      <div class="flex-col gap-10" id="sheet-list">
        ${S.sheets.length===0
          ? `<div class="empty-state">
               <div style="font-size:60px;margin-bottom:16px;">📊</div>
               <div class="empty-title">No sheets uploaded</div>
               ${isAdmin()
                 ? `<div class="empty-sub">Go to Sheets tab to upload your Excel parts file first</div>
               <button class="btn btn-primary btn-sm" style="margin-top:16px;" id="goto-sheets">Upload Sheet</button>`
                 : `<div class="empty-sub">Please ask the admin to upload a parts sheet</div>`}
             </div>`
          : S.sheets.map(s=>`
            <div class="sheet-card ${S.selectedSheet?.id===s.id?'active-sheet':''}" data-id="${s.id}">
              <div class="sheet-icon-wrap" style="background:${S.selectedSheet?.id===s.id?'rgba(20,184,166,0.2)':'var(--surface-up)'};">📊</div>
              <div style="flex:1">
                <div class="sheet-name">${escapeHtml(s.name)}</div>
                <div class="sheet-meta">${fmt(s.part_count||0)} parts available</div>
              </div>
              <span style="color:var(--text-muted);font-size:20px;">›</span>
            </div>`).join('')}
      </div>
    </div>`;

  document.querySelectorAll('.sheet-card').forEach(c => {
    c.onclick = async () => {
      const sheet = S.sheets.find(s=>s.id==c.dataset.id);
      S.selectedSheet = sheet;
      S.newStep = 'search';
      renderNew();
      // Load parts data for this sheet if not cached
      if(!S.sheetsData[sheet.id]) {
        // Modern loading screen
        const content = document.getElementById('step-content');
        if(content) content.innerHTML = partsLoaderHTML('Connecting to database…', true);
        await loadSheetParts(sheet.id);
        renderNew();
      }
    };
  });
  const gs = document.getElementById('goto-sheets');
  if(gs) gs.onclick = () => setScreen('sheets');
}

async function loadSheetParts(sheetId, silent) {
  try {
    // Try localStorage cache first
    const cacheKey = 'po_parts_' + sheetId;
    try {
      const cached = localStorage.getItem(cacheKey);
      if(cached) {
        const obj = JSON.parse(cached);
        const hoursAgo = (Date.now() - obj.savedAt) / (1000 * 60 * 60);
        // Cache is only trusted if the sheet hasn't changed since it was saved
        // (another device may have added/removed parts while this one was closed).
        const meta = S.sheets.find(s => String(s.id) === String(sheetId));
        const stillCurrent = meta ? (obj.sheetCount === meta.part_count) : true;
        if(hoursAgo < 24 && stillCurrent && obj.parts && obj.parts.length > 0) {
          S.sheetsData[sheetId] = obj.parts;
          if(!silent) {
            const prog = document.getElementById('load-progress');
            if(prog) prog.textContent = `Loaded ${obj.parts.length.toLocaleString()} parts (cached)`;
            showToast(`✓ ${obj.parts.length.toLocaleString()} parts ready`);
          }
          return;
        }
      }
    } catch(e) {}

    // Fetch from Supabase
    let allParts = [];
    let from = 0;
    const CHUNK = 1000;
    const metaAtStart = S.sheets.find(s => String(s.id) === String(sheetId));
    const sheetCountAtStart = metaAtStart ? metaAtStart.part_count : null;

    // Big sheets: fetch up to 6 pages at once instead of one after another
    // (a 67-page sheet now takes ~12 round-trips, not 67). Pages are joined in
    // order; a short or empty page means the end, exactly as before.
    const PARALLEL = 6;
    const expected = Number(sheetCountAtStart) || 0;
    const fetchPage = (start) => sb
      .from('parts')
      .select('*')
      .eq('sheet_id', sheetId)
      .order('id', {ascending: true})
      .range(start, start + CHUNK - 1);

    while(true) {
      const pagesLeft = expected > from ? Math.ceil((expected - from) / CHUNK) : 1;
      const starts = [];
      for(let k = 0; k < Math.min(PARALLEL, pagesLeft); k++) starts.push(from + k * CHUNK);
      const pages = await Promise.all(starts.map(fetchPage));

      let reachedEnd = false;
      for(const {data, error} of pages) {
        if(error) throw error;
        if(!data || data.length === 0) { reachedEnd = true; break; }
        allParts = allParts.concat(data);
        if(data.length < CHUNK) { reachedEnd = true; break; }
      }

      if(!silent) {
        const prog = document.getElementById('load-progress');
        if(prog) prog.textContent = `Loaded ${allParts.length.toLocaleString()} parts...`;
        const bar = document.getElementById('load-bar');
        if(bar) bar.style.width = Math.min(95, (allParts.length / 50000) * 100) + '%';
      }

      if(reachedEnd) break;
      from += starts.length * CHUNK;
    }

    S.sheetsData[sheetId] = allParts;

    // Persist to localStorage only for the sheet the user actually selected.
    // Background preloads of OTHER sheets (for cross-sheet search) stay
    // memory-only for this session — with several large catalogs, letting
    // every one of them fight for the same small localStorage quota would
    // just evict each other's cache in turn, defeating the point of caching.
    if(!silent) {
      // Saving a big catalogue to the device takes a moment — do it when the
      // phone is idle so the screen stays responsive right after loading.
      const writeCache = () => {
        try {
          localStorage.setItem(cacheKey, JSON.stringify({ parts: allParts, savedAt: Date.now(), sheetCount: sheetCountAtStart }));
        } catch(e) {
          // Storage full — clear other sheet caches
          Object.keys(localStorage).filter(k=>k.startsWith('po_parts_')&&k!==cacheKey).forEach(k=>localStorage.removeItem(k));
          try { localStorage.setItem(cacheKey, JSON.stringify({parts: allParts, savedAt: Date.now(), sheetCount: sheetCountAtStart})); } catch(e){}
        }
      };
      if(window.requestIdleCallback) requestIdleCallback(writeCache, { timeout: 4000 }); else setTimeout(writeCache, 600);
    }

    if(!silent) showToast(`✓ ${allParts.length.toLocaleString()} parts ready`);
  } catch(e) {
    console.error('loadSheetParts error:', e);
    S.sheetsData[sheetId] = [];
    if(!silent) showToast('Failed to load parts: ' + (e.message||''), 'error');
  }
}

// Loads every OTHER uploaded sheet's parts in the background (if not
// already cached) so search can span every catalog, not just the one
// picked in step 1. Silent — no spinner, no toast spam. Results simply
// expand live as each additional sheet's cache lands.
let _preloadingSheets = false;
async function preloadOtherSheetsForSearch() {
  if(_preloadingSheets) return;
  const others = S.sheets.filter(s => (!S.selectedSheet || s.id !== S.selectedSheet.id) && !S.sheetsData[s.id]);
  if(others.length === 0) return;
  _preloadingSheets = true;
  try {
    await Promise.all(others.map(async (s) => {
      await loadSheetPartsOnce(s.id, true);
      if(S.screen === 'new' && S.newStep === 'search') {
        renderSheetFilter(); // drops the "loading" dot on this sheet's chip
        if(S.query) updateSuggestions();
      }
    }));
  } finally {
    _preloadingSheets = false;
  }
}

function partsLoaderHTML(message, firstTimeNote) {
  return `
    <div class="ui-loader" role="status" aria-live="polite">
      <div class="ui-loader-mark"><span class="ui-loader-ring"></span><span class="ui-loader-icon">${ICONS.box}</span></div>
      <div class="ui-loader-title">Loading parts</div>
      <div class="ui-loader-text" id="load-progress">${message}</div>
      <div class="ui-loader-track"><div id="load-bar" class="ui-loader-bar" style="width:0%;"></div></div>
      ${firstTimeNote ? `<div class="ui-loader-note">The first load of a big catalogue can take up to a minute. After that it opens instantly.</div>` : ''}
    </div>`;
}

// Each part gets a small lowercase search key the first time it's searched,
// so typing doesn't re-lowercase 1 lakh parts on every letter.
function partSearchKey(p) {
  if(p._sk === undefined) {
    const code = (p.part_code||'').toLowerCase();
    const alt  = (p.alt_code||'').toLowerCase();
    const desc = (p.description||'').toLowerCase();
    Object.defineProperty(p, '_sk', { value: code + '\u0001' + alt + '\u0001' + desc, enumerable: false, writable: true });
    Object.defineProperty(p, '_skc', { value: code.replace(/[-\s]/g,'') + '\u0001' + alt.replace(/[-\s]/g,''), enumerable: false, writable: true });
  }
  return p;
}

const SEARCH_LIMIT = 10;
function getFilteredParts(query) {
  if(!query.trim()) return [];
  const q = query.toLowerCase().trim();
  const qClean = q.replace(/[-\s]/g,'');

  // Selected sheet first, then the other loaded sheets — stop as soon as we
  // have the 10 results the list shows (same order as before, far less work).
  const selId = S.selectedSheet?.id != null ? String(S.selectedSheet.id) : null;
  // Sheets the user unticked in the filter are skipped entirely
  const off = new Set(S.sheetFilterOff);
  const ids = Object.keys(S.sheetsData).filter(id => !off.has(String(id)));
  const ordered = selId && ids.includes(selId) ? [selId, ...ids.filter(id => id !== selId)] : ids;

  // Every ticked sheet gets its OWN share of up to 10 matches, so one big
  // sheet can never fill the list and hide the others. Each sheet's scan
  // still stops at 10, so this stays fast on 1 lakh+ parts.
  const results = [];
  ordered.forEach((sid, rank) => {
    const list = S.sheetsData[sid] || [];
    const sheetMeta = S.sheets.find(s => String(s.id) === String(sid));
    let found = 0;
    for(let i = 0; i < list.length && found < SEARCH_LIMIT; i++) {
      const p = partSearchKey(list[i]);
      if(p._sk.includes(q) || (qClean && p._skc.includes(qClean))) {
        results.push({ ...p, _sheetId: sid, _sheetName: sheetMeta?.name || 'Other sheet', _rank: rank, _pos: results.length });
        found++;
      }
    }
  });

  // Codes that START with what was typed come first, then by part code, so
  // the same part from two pricelists sits side by side.
  const starts = p => {
    const c = (p.part_code||'').toLowerCase(), a = (p.alt_code||'').toLowerCase();
    return (c.startsWith(q) || a.startsWith(q) || (qClean && c.replace(/[-\s]/g,'').startsWith(qClean))) ? 0 : 1;
  };
  results.sort((a, b) =>
    (starts(a) - starts(b)) ||
    String(a.part_code||'').localeCompare(String(b.part_code||''), undefined, {numeric:true, sensitivity:'base'}) ||
    (a._rank - b._rank) || (a._pos - b._pos));
  return results;
}

// Ticked sheets whose parts haven't finished loading yet
function tickedSheetsLoading() {
  const off = new Set(S.sheetFilterOff.map(String));
  return S.sheets.filter(s => !off.has(String(s.id)) && !S.sheetsData[s.id]);
}

// One fetch per sheet at a time, even if several places ask for it together
const _sheetLoadsInFlight = {};
function loadSheetPartsOnce(sheetId, silent) {
  const k = String(sheetId);
  if(!_sheetLoadsInFlight[k]) {
    _sheetLoadsInFlight[k] = loadSheetParts(sheetId, silent).finally(() => { delete _sheetLoadsInFlight[k]; });
  }
  return _sheetLoadsInFlight[k];
}

// ── "Search in sheets" filter (shown above the search bar in New Order) ──
// Stores the sheets the user UNTICKED, so a sheet uploaded later is searched
// automatically, with no change needed here. Sheet names come from the DB.
// Chips while they fit on ONE line; as soon as they would wrap (or, on a
// phone, run off the side) it becomes one compact dropdown, so the box never
// grows taller as sheets are added. Above this many sheets: always dropdown.
const SHEET_CHIP_MAX = 6;
let _sfOpen = false;   // dropdown open?
let _sfQuery = '';     // text typed in the dropdown's "Find a sheet" box

function renderSheetFilter(popSid) {
  const wrap = document.getElementById('sheet-filter');
  if(!wrap) return;
  if(!S.sheets.length) { wrap.innerHTML = ''; return; }

  // Forget sheets that were deleted meanwhile
  const known = new Set(S.sheets.map(s => String(s.id)));
  S.sheetFilterOff = S.sheetFilterOff.filter(id => known.has(String(id)));
  const off = new Set(S.sheetFilterOff);
  const onCount = S.sheets.filter(s => !off.has(String(s.id))).length;
  const sheets = [...S.sheets].sort((a,b) => String(a.name).localeCompare(String(b.name), undefined, {numeric:true, sensitivity:'base'}));

  // Keep keyboard focus on the same chip after the in-place rebuild
  const focusedSid = document.activeElement?.classList?.contains('sf-input') ? document.activeElement.dataset.sid : null;

  if(_sfOpen || sheets.length > SHEET_CHIP_MAX) {
    renderSheetFilterDropdown(wrap, sheets, off, onCount, popSid, focusedSid);
    return;
  }

  wrap.innerHTML = `
    <div class="sf-card">
      <div class="sf-head">
        <div class="sf-title">
          <span class="sf-icon">${ICONS.sheets}</span>
          <div style="min-width:0;">
            <div class="sf-heading">Search in sheets</div>
            <div class="sf-sub">${onCount} of ${S.sheets.length} selected</div>
          </div>
        </div>
        ${off.size ? `<button type="button" class="sf-all" id="sf-all">Select all</button>` : ''}
      </div>
      <div class="sf-chips" role="group" aria-label="Sheets to search">
        ${sheets.map(s => {
          const id = String(s.id);
          const on = !off.has(id);
          const loading = !S.sheetsData[s.id];
          return `
          <label class="sf-chip ${on ? 'is-on' : ''} ${popSid === id ? 'sf-pop' : ''}">
            <input type="checkbox" class="sf-input" data-sid="${escapeHtml(id)}" ${on ? 'checked' : ''}/>
            <span class="sf-box" aria-hidden="true">${ICONS.check}</span>
            <span class="sf-label">${escapeHtml(s.name)}</span>
            <span class="sf-count">${fmt(s.part_count||0)}</span>
            ${loading ? `<span class="sf-loading" title="Loading parts…"></span>` : ''}
          </label>`;
        }).join('')}
      </div>
    </div>`;

  wrap.querySelectorAll('.sf-input').forEach(inp => {
    inp.onchange = () => setSheetFilter(inp.dataset.sid, inp.checked);
  });
  const all = document.getElementById('sf-all');
  if(all) all.onclick = () => { S.sheetFilterOff = []; renderSheetFilter(); updateSuggestions(); };

  // Do the chips fit on one line? (measured before the browser paints, so no flicker)
  const row = wrap.querySelector('.sf-chips');
  const chips = row ? row.querySelectorAll('.sf-chip') : [];
  if(row && chips.length > 1 && row.offsetParent !== null) {
    const wrapped = chips[chips.length - 1].offsetTop > chips[0].offsetTop + 2;
    const clipped = row.scrollWidth > row.clientWidth + 1; // phone: single swipe row
    if(wrapped || clipped) {
      renderSheetFilterDropdown(wrap, sheets, off, onCount, popSid, focusedSid);
      return;
    }
  }
  ensureSheetFilterResize();

  if(focusedSid) {
    const back = wrap.querySelector(`.sf-input[data-sid="${CSS.escape(focusedSid)}"]`);
    if(back) back.focus({preventScroll:true});
  }
}

// Screen turned or window resized → pick chips or dropdown again
let _sfResizeBound = false, _sfResizeT = 0;
function ensureSheetFilterResize() {
  if(_sfResizeBound) return;
  _sfResizeBound = true;
  window.addEventListener('resize', () => {
    clearTimeout(_sfResizeT);
    _sfResizeT = setTimeout(() => {
      if(S.screen === 'new' && S.newStep === 'search' && !_sfOpen) renderSheetFilter();
    }, 150);
  });
}

function sheetFilterSummary(sheets, off, onCount) {
  if(onCount === sheets.length) return `All ${sheets.length} sheets`;
  if(onCount === 0) return 'No sheet selected';
  const names = sheets.filter(s => !off.has(String(s.id))).map(s => s.name);
  const left = sheets.length - onCount;
  if(onCount >= 3 && left <= 2) // most ticked → name the ones left out, it's shorter
    return 'All except ' + sheets.filter(s => off.has(String(s.id))).map(s => s.name).join(', ');
  if(names.length <= 2) return names.join(', ');
  return `${names[0]}, ${names[1]} +${names.length - 2} more`;
}

function sheetFilterOptionsHTML(sheets, off, popSid) {
  const q = _sfQuery.trim().toLowerCase();
  const shown = q ? sheets.filter(s => String(s.name).toLowerCase().includes(q)) : sheets;
  if(!shown.length) return `<div class="sf-empty">No sheet matches "${escapeHtml(_sfQuery.trim())}"</div>`;
  return shown.map(s => {
    const id = String(s.id);
    const on = !off.has(id);
    return `
    <label class="sf-opt ${on ? 'is-on' : ''} ${popSid === id ? 'sf-pop' : ''}" role="option" aria-selected="${on}">
      <input type="checkbox" class="sf-input" data-sid="${escapeHtml(id)}" ${on ? 'checked' : ''}/>
      <span class="sf-box" aria-hidden="true">${ICONS.check}</span>
      <span class="sf-opt-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</span>
      ${!S.sheetsData[s.id] ? `<span class="sf-loading" title="Loading parts…"></span>` : ''}
      <span class="sf-count">${fmt(s.part_count||0)}</span>
    </label>`;
  }).join('');
}

function renderSheetFilterDropdown(wrap, sheets, off, onCount, popSid, focusedSid) {
  // keep scroll position / typing in the search box across the rebuild
  const prevList = document.getElementById('sf-list');
  const prevScroll = prevList ? prevList.scrollTop : 0;
  const qFocused = document.activeElement?.id === 'sf-q';
  const caret = qFocused ? document.activeElement.selectionStart : null;
  const total = sheets.length;
  const partial = onCount !== total;

  wrap.innerHTML = `
    <div class="sf-card sf-card-dd ${_sfOpen ? 'is-open' : ''}">
      <div class="sf-dd-row">
        <div class="sf-title">
          <span class="sf-icon">${ICONS.sheets}</span>
          <div style="min-width:0;">
            <div class="sf-heading">Search in sheets</div>
            <div class="sf-sub">${onCount} of ${total} selected</div>
          </div>
        </div>
        <div class="sf-dd">
          <button type="button" class="sf-trigger ${partial ? 'is-partial' : ''} ${onCount === 0 ? 'is-none' : ''}" id="sf-trigger" aria-haspopup="listbox" aria-expanded="${_sfOpen}">
            <span class="sf-trigger-text">${escapeHtml(sheetFilterSummary(sheets, off, onCount))}</span>
            <span class="sf-trigger-n">${onCount}/${total}</span>
            <span class="sf-chev">${ICONS.chevron}</span>
          </button>
          ${_sfOpen ? `
          <div class="sf-panel" role="listbox" aria-multiselectable="true" aria-label="Sheets to search">
            ${total > 6 ? `
            <div class="sf-find">${ICONS.search}<input id="sf-q" type="text" placeholder="Find a sheet" autocomplete="off" spellcheck="false" value="${escapeHtml(_sfQuery)}"/></div>` : ''}
            <div class="sf-panel-actions">
              <button type="button" class="sf-pa" id="sf-pa-all" ${onCount === total ? 'disabled' : ''}>Select all</button>
              <button type="button" class="sf-pa" id="sf-pa-none" ${onCount === 0 ? 'disabled' : ''}>Clear all</button>
            </div>
            <div class="sf-list" id="sf-list">${sheetFilterOptionsHTML(sheets, off, popSid)}</div>
            <div class="sf-panel-foot"><button type="button" class="sf-done" id="sf-done">Done</button></div>
          </div>` : ''}
        </div>
      </div>
    </div>`;

  const bindOptions = () => {
    wrap.querySelectorAll('.sf-input').forEach(inp => {
      inp.onchange = () => setSheetFilter(inp.dataset.sid, inp.checked);
    });
  };
  bindOptions();

  document.getElementById('sf-trigger').onclick = () => {
    _sfOpen = !_sfOpen;
    if(!_sfOpen) _sfQuery = '';
    renderSheetFilter();
    if(_sfOpen) {
      const first = document.getElementById('sf-q') || wrap.querySelector('.sf-opt .sf-input');
      first?.focus({preventScroll:true});
    }
  };
  if(_sfOpen) {
    const list = document.getElementById('sf-list');
    if(list) list.scrollTop = prevScroll;
    document.getElementById('sf-pa-all').onclick = () => { S.sheetFilterOff = []; afterBulkFilterChange(); };
    document.getElementById('sf-pa-none').onclick = () => { S.sheetFilterOff = S.sheets.map(s => String(s.id)); afterBulkFilterChange(); };
    document.getElementById('sf-done').onclick = () => closeSheetFilterDropdown(true);
    const q = document.getElementById('sf-q');
    if(q) {
      q.oninput = () => {
        _sfQuery = q.value;
        const offNow = new Set(S.sheetFilterOff.map(String));
        list.innerHTML = sheetFilterOptionsHTML(sheets, offNow);
        bindOptions();
      };
      if(qFocused) { q.focus({preventScroll:true}); try { q.setSelectionRange(caret, caret); } catch(e) {} }
    }
  }
  if(focusedSid) {
    const back = wrap.querySelector(`.sf-input[data-sid="${CSS.escape(focusedSid)}"]`);
    if(back) back.focus({preventScroll:true});
  }
  ensureSheetFilterOutsideClose();
  ensureSheetFilterResize();
}

function afterBulkFilterChange() {
  renderSheetFilter();
  updateSuggestions();
  // load any newly ticked sheet that isn't on this device yet
  const off = new Set(S.sheetFilterOff.map(String));
  S.sheets.filter(s => !off.has(String(s.id)) && !S.sheetsData[s.id]).forEach(s => {
    loadSheetPartsOnce(s.id, true).then(() => {
      if(S.screen === 'new' && S.newStep === 'search') { renderSheetFilter(); updateSuggestions(); }
    });
  });
}

function closeSheetFilterDropdown(focusTrigger) {
  if(!_sfOpen) return;
  _sfOpen = false;
  _sfQuery = '';
  renderSheetFilter();
  if(focusTrigger) document.getElementById('sf-trigger')?.focus({preventScroll:true});
}

// One document-level listener: click outside or press Esc → close the dropdown
let _sfOutsideBound = false;
function ensureSheetFilterOutsideClose() {
  if(_sfOutsideBound) return;
  _sfOutsideBound = true;
  document.addEventListener('pointerdown', (e) => {
    if(_sfOpen && !e.target.closest('.sf-dd')) closeSheetFilterDropdown(false);
  });
  document.addEventListener('keydown', (e) => {
    if(e.key === 'Escape' && _sfOpen) { e.stopPropagation(); closeSheetFilterDropdown(true); }
  }, true);
}

function setSheetFilter(sid, on) {
  const set = new Set(S.sheetFilterOff.map(String));
  if(on) set.delete(String(sid)); else set.add(String(sid));
  S.sheetFilterOff = [...set];
  renderSheetFilter(String(sid));
  updateSuggestions(); // results change at once, the query is kept
  // Ticked a sheet that isn't loaded yet → fetch it now; its parts join the
  // results the moment it lands (a "loading" note shows meanwhile).
  if(on && !S.sheetsData[sid]) {
    loadSheetPartsOnce(sid, true).then(() => {
      if(S.screen === 'new' && S.newStep === 'search') { renderSheetFilter(); updateSuggestions(); }
    });
  }
}

// Builds a single suggestion row's HTML, highlighting whatever part of it matched the query
function renderSuggestionRow(p, query) {
  const isBlocked = String(p.is_blocked||'N').toUpperCase().trim() === 'Y';
  const added = S.cart.some(c=>c.part_code===p.part_code||c.partCode===p.part_code);
  const bgStyle = isBlocked ? 'background:#FFF5F5;border-left:5px solid #EF4444;' : 'background:#F0FFF4;border-left:5px solid #22C55E;';
  const isOtherSheet = p._sheetId != null && String(p._sheetId) !== String(S.selectedSheet?.id);
  return `
    <div class="suggestion-row ${added?'in-cart':''}" data-code="${escapeHtml(p.part_code)}" data-sheet-id="${escapeHtml(String(p._sheetId||''))}" style="${bgStyle}">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px;">
          <span class="sugg-code">${highlightText(p.part_code, query)}</span>
          ${isBlocked
            ? `<span style="font-size:13px;background:#FEE2E2;color:#DC2626;padding:4px 12px;border-radius:20px;font-weight:700;">⚠ Blocked</span>`
            : `<span style="font-size:13px;background:#DCFCE7;color:#16A34A;padding:4px 12px;border-radius:20px;font-weight:700;">✓ Available</span>`}
          ${p._sheetName ? `<span class="sheet-badge ${isOtherSheet?'':'sheet-badge-current'}">📊 ${escapeHtml(p._sheetName)}</span>` : ''}
        </div>
        ${p.alt_code ? `<div style="font-size:15px;color:#15803D;font-weight:700;margin-bottom:6px;background:#DCFCE7;padding:5px 12px;border-radius:8px;display:inline-block;">🔄 Alt Part: ${highlightText(p.alt_code, query)}</div>` : ''}
        <div class="sugg-desc" style="margin-top:4px;">${highlightText(p.description||'-', query)}</div>
        <div class="sugg-hsn">HSN: ${highlightText(p.hsn_no||'-', query)}</div>
      </div>
      <div style="text-align:right;margin-left:12px;flex-shrink:0;">
        <div class="sugg-price">₹${fmt(p.price)}</div>
        ${added ? `<span class="badge badge-green">✓ Added</span>` : `<span class="sugg-add">+ Add</span>`}
      </div>
    </div>`;
}

// Coalesce fast typing into one search per animation frame
let _suggestRaf = 0;
function scheduleSuggestions() {
  if(_suggestRaf) return;
  _suggestRaf = requestAnimationFrame(() => { _suggestRaf = 0; updateSuggestions(); });
}

// Single source of truth for the live suggestions box + "no results" message +
// cart chip. Rebuilds them in place inside .search-wrap — no second/duplicate
// dropdown is created anymore.
// The results list uses the screen space below it: it reaches down to 16px
// above the bottom edge (or above the phone keyboard) instead of a fixed
// 380px, and is never shorter than the old 380px.
const SUGG_BOTTOM_GAP = 16, SUGG_MIN_HEIGHT = 380;
let _suggFitBound = false, _suggFitRaf = 0;
function fitSuggestionsBox() {
  const box = document.getElementById('suggestions-box');
  if(!box) return;
  const viewH = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
  // Position without the slide-in animation (it starts a few px lower)
  const parent = box.offsetParent || box.parentElement;
  const top = parent.getBoundingClientRect().top + box.offsetTop;
  const room = Math.floor(viewH - top - SUGG_BOTTOM_GAP);
  box.style.maxHeight = Math.max(SUGG_MIN_HEIGHT, room) + 'px';
  if(!_suggFitBound) {
    _suggFitBound = true;
    const again = () => {
      if(_suggFitRaf) return;
      _suggFitRaf = requestAnimationFrame(() => { _suggFitRaf = 0; fitSuggestionsBox(); });
    };
    window.addEventListener('resize', again);
    window.addEventListener('scroll', again, { passive: true });
    document.addEventListener('scroll', again, { passive: true, capture: true }); // inner scrolling areas too
    if(window.visualViewport) window.visualViewport.addEventListener('resize', again); // phone keyboard
  }
}

function updateSuggestions() {
  const suggs = getFilteredParts(S.query);
  const cartTotal = S.cart.reduce((s,p)=>s+p.total,0);
  const searchWrap = document.querySelector('.search-wrap');

  // Clear button + border state on the search bar
  const searchBar = document.getElementById('search-bar');
  if(searchBar) {
    let clearBtn = document.getElementById('clear-search');
    if(S.query && !clearBtn) {
      const btn = document.createElement('button');
      btn.id = 'clear-search';
      btn.style.cssText = 'background:none;border:none;cursor:pointer;padding:0 10px;height:100%;display:flex;align-items:center;flex-shrink:0;';
      btn.innerHTML = '<span style="width:26px;height:26px;border-radius:50%;background:#E4E6F0;display:flex;align-items:center;justify-content:center;font-size:14px;color:#6B7090;font-weight:700;line-height:1;">✕</span>';
      btn.onclick = () => {
        S.query = '';
        const inp = document.getElementById('search-input');
        if(inp) { inp.value = ''; inp.focus(); }
        updateSuggestions();
      };
      searchBar.appendChild(btn);
    } else if(!S.query && clearBtn) {
      clearBtn.remove();
    }
    searchBar.style.borderColor = S.query ? '#4B3FD1' : '#E4E6F0';
    searchBar.style.boxShadow = S.query ? '0 0 0 3px rgba(75,63,209,0.12)' : '0 2px 8px rgba(27,25,64,0.06)';
  }

  // Suggestions box
  let box = document.getElementById('suggestions-box');
  if(suggs.length > 0) {
    if(!box) {
      box = document.createElement('div');
      box.className = 'suggestions';
      box.id = 'suggestions-box';
      if(searchWrap) searchWrap.appendChild(box);
    }
    const stillLoading = tickedSheetsLoading();
    box.innerHTML = `
      <div class="suggestions-header">${suggs.length} PARTS FOUND</div>
      ${stillLoading.length ? `<div class="sugg-loading"><span class="sf-loading"></span>Still loading ${stillLoading.map(s => escapeHtml(s.name)).join(', ')}… its parts will appear here</div>` : ''}
      ${suggs.map(p => renderSuggestionRow(p, S.query)).join('')}`;
    box.querySelectorAll('.suggestion-row:not(.in-cart)').forEach(r => {
      r.onclick = () => {
        const code = r.dataset.code;
        const sid = r.dataset.sheetId || S.selectedSheet?.id;
        const part = (S.sheetsData[sid]||[]).find(p=>p.part_code===code);
        if(part) addToCart(part);
      };
    });
    fitSuggestionsBox();
  } else if(box) {
    box.remove();
  }

  // No-results message
  let noRes = document.getElementById('no-results-box');
  const offSet = new Set(S.sheetFilterOff.map(String));
  const noSheetTicked = S.sheets.length > 0 && S.sheets.every(s => offSet.has(String(s.id)));
  if((S.query || noSheetTicked) && suggs.length === 0) {
    if(!noRes) {
      noRes = document.createElement('div');
      noRes.className = 'no-results';
      noRes.id = 'no-results-box';
      if(searchWrap) searchWrap.appendChild(noRes);
    }
    const loadingNow = noSheetTicked ? [] : tickedSheetsLoading();
    noRes.innerHTML = noSheetTicked
      ? `Tick at least one sheet above to search it`
      : loadingNow.length
        ? `<span class="sf-loading" style="display:inline-block;margin-right:8px;"></span>Loading ${loadingNow.map(s => escapeHtml(s.name)).join(', ')}… results will appear here`
        : `No parts found for "<strong>${escapeHtml(S.query)}</strong>"`;
  } else if(noRes) {
    noRes.remove();
  }

  // Cart chip
  let cartChip = document.getElementById('cart-chip');
  if(S.cart.length > 0) {
    if(!cartChip) {
      cartChip = document.createElement('button');
      cartChip.id = 'cart-chip';
      cartChip.style.cssText = 'width:100%;margin-top:12px;background:#fff;border:1px solid rgba(75,63,209,0.4);border-radius:16px;padding:14px 20px;display:flex;justify-content:space-between;align-items:center;cursor:pointer;';
      cartChip.onclick = () => { S.newStep='cart'; renderNew(); };
      document.getElementById('step-content').appendChild(cartChip);
    }
    cartChip.innerHTML = `
      <div style="display:flex;align-items:center;gap:12px;">
        <div style="background:#4B3FD1;border-radius:8px;width:30px;height:30px;display:flex;align-items:center;justify-content:center;color:white;font-weight:700;font-size:14px;">${S.cart.length}</div>
        <span style="color:#1B1940;font-size:17px;font-weight:600;">parts in order</span>
      </div>
      <span style="font-family:var(--font-mono);font-weight:700;color:#0D8A7C;font-size:18px;">₹${fmt(cartTotal)} ›</span>`;
  } else if(cartChip) {
    cartChip.remove();
  }
}

function renderStepSearch() {
  const content = document.getElementById('step-content');
  const inCart = (code) => S.cart.some(c=>c.part_code===code||c.partCode===code);

  preloadOtherSheetsForSearch(); // fire-and-forget: search results expand live as each sheet lands

  // If sheet data not loaded yet (e.g. when editing draft), load it first
  if(S.selectedSheet?.id && !S.sheetsData[S.selectedSheet.id]) {
    content.innerHTML = partsLoaderHTML('Fetching parts from sheet…', false);
    loadSheetParts(S.selectedSheet.id).then(() => renderStepSearch());
    return;
  }

  content.innerHTML = `
    <div class="fade-up" style="max-width:700px;margin:0 auto;">
      <div id="sheet-filter"></div>
      <div class="search-wrap">
        <div style="display:flex;align-items:center;background:#fff;border:2px solid ${S.query?'#4B3FD1':'#E4E6F0'};border-radius:14px;box-shadow:${S.query?'0 0 0 3px rgba(75,63,209,0.12)':'0 2px 8px rgba(27,25,64,0.06)'};overflow:hidden;transition:all .2s;" id="search-bar">
          <span style="padding:0 14px;font-size:20px;color:#9A9EB8;flex-shrink:0;">🔍</span>
          <input class="search-input" id="search-input" value="${escapeHtml(S.query)}" placeholder="Type part code or description..." autocomplete="off" inputmode="text" enterkeyhint="search" style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:17px;font-weight:500;padding:16px 4px;font-family:var(--font-body);"/>
          ${S.query ? `
          <button id="clear-search" style="background:none;border:none;cursor:pointer;padding:0 10px;height:100%;display:flex;align-items:center;flex-shrink:0;">
            <span style="width:26px;height:26px;border-radius:50%;background:#E4E6F0;display:flex;align-items:center;justify-content:center;font-size:14px;color:#6B7090;font-weight:700;line-height:1;">✕</span>
          </button>` : ''}
        </div>
      </div>

      ${!S.query ? `
        <div class="hint-box">
          <p>💡 Type part code like <code>SON-723</code> or description like <code>filter</code></p>
        </div>` : ''}
    </div>`;

  renderSheetFilter();

  // Search input - update suggestions only, don't re-render whole screen
  const si = document.getElementById('search-input');
  si.focus();
  si.setSelectionRange(si.value.length, si.value.length);
  si.oninput = e => {
    S.query = e.target.value;
    scheduleSuggestions(); // update the dropdown once per frame, never a full re-render
  };

  // Clear button
  const clearBtn = document.getElementById('clear-search');
  if(clearBtn) {
    clearBtn.onclick = () => {
      S.query = '';
      si.value = '';
      si.focus();
      updateSuggestions();
    };
  }

  // Initial render of suggestions and chip
  updateSuggestions();
}

function addToCart(part) {
  if(S.cart.some(c=>c.part_code===part.part_code)) return;
  const isFirstItem = S.cart.length === 0 && !S.editingOrder?.id;
  S.cart.unshift({ ...part, qty:1, total: part.price }); // latest at top
  saveCartSession();
  S.query = '';
  showToast(`Added: ${part.part_code}`);
  renderStepSearch();
  setTimeout(()=>{ const i=document.getElementById('search-input'); if(i) i.focus(); },50);

  // First item in a brand-new order — save it as a Draft right away (with a
  // real name + timestamp) so it's never lost, and gently prompt to save it
  // properly once parts are all added.
  if(isFirstItem) {
    autoSaveNewCartAsDraft('Draft auto-created on first item added', true).then(order => {
      if(order) showDraftCreatedPrompt(order);
    });
  }
}

function showDraftCreatedPrompt(order) {
  const overlay = el('div','overlay');
  overlay.innerHTML = `
    <div class="bottom-sheet draft-prompt">
      <div class="sheet-handle"></div>
      <div class="draft-prompt-icon">📝</div>
      <div class="draft-prompt-title">Draft created</div>
      <div class="draft-prompt-body">This order is being saved automatically as you go, so nothing gets lost.</div>
      <div class="draft-prompt-chip">
        <span class="draft-prompt-name">${escapeHtml(order.name)}</span>
        <span class="draft-prompt-time">${fmtDate(order.created_at)}</span>
      </div>
      <div class="draft-prompt-hint">Once you're done adding parts, remember to tap <strong>Save Order</strong> and give it a proper name.</div>
      <button class="btn btn-primary btn-lg" id="btn-draft-ok" style="border-radius:var(--radius-md);font-size:16px;padding:14px 0;width:100%;margin-top:18px;">OK, got it</button>
    </div>`;
  document.body.appendChild(overlay);
  const dismiss = () => overlay.remove();
  document.getElementById('btn-draft-ok').onclick = dismiss;
  overlay.onclick = (e) => { if(e.target === overlay) dismiss(); };
}

/* ── CART SESSION (auto-save to localStorage) ───────────────── */

function saveCartSession() {
  if(!S.cart || S.cart.length === 0) {
    localStorage.removeItem('po_cart_session');
    // An existing order whose last part was removed must still be updated in
    // the database, otherwise other devices keep showing the removed parts.
    if(S.editingOrder?.id) scheduleOrderAutoSave();
    return;
  }
  // Always save to localStorage immediately (instant, can't fail)
  try {
    localStorage.setItem('po_cart_session', JSON.stringify({
      owner: S.user,
      cart: S.cart,
      sheetId: S.selectedSheet?.id || null,
      sheetName: S.selectedSheet?.name || '',
      editingOrderId: S.editingOrder?.id || null,
      savedAt: Date.now(),
    }));
  } catch(e) {}

  // Also debounce-save to Supabase if editing existing order
  // (keeps history in sync — bug fix for 5 vs 8 parts mismatch)
  if(S.editingOrder?.id) scheduleOrderAutoSave();
}

function scheduleOrderAutoSave() {
  if(_saveDraftTimer) clearTimeout(_saveDraftTimer);
  const orderId = S.editingOrder.id;
  const orderName = S.editingOrder.name;
  const beforeSnapshot = { name: S.editingOrder.name, parts: S.editingOrder.parts, total: S.editingOrder.total };
  const partsSnap = S.cart.map(p => ({...p})); // snapshot NOW — not whatever S.cart holds later
  const run = () => persistOrderParts(orderId, orderName, partsSnap, beforeSnapshot, 'Auto-saved');
  _pendingCartSave = run;
  _saveDraftTimer = setTimeout(() => {
    _saveDraftTimer = null;
    _pendingCartSave = null;
    run();
  }, 800); // short debounce — saves as soon as the user pauses, and other devices see it within ~1-2s
}

async function restoreCartSession() {
  try {
    const raw = localStorage.getItem('po_cart_session');
    if(!raw) return false;
    const session = JSON.parse(raw);
    const hoursAgo = (Date.now() - session.savedAt) / (1000 * 60 * 60);
    if(hoursAgo > 24) { localStorage.removeItem('po_cart_session'); return false; }
    if(!session.cart || session.cart.length === 0) return false;
    if(lockBlocksMe()) return false; // app locked — keep it on this device until unlock
    // Only the user who built this cart gets it back (carts saved by the
    // previous single-login version have no owner — they belong to the
    // original normal user, never to the admin).
    if(session.owner ? session.owner !== S.user : isAdmin()) return false;

    S.cart = session.cart;
    if(session.sheetId) {
      const sheetMatch = S.sheets.find(s=>s.id===session.sheetId);
      S.selectedSheet = sheetMatch || {id:session.sheetId, name:session.sheetName};
    }

    const orderMatch = session.editingOrderId ? S.orders.find(o=>o.id===session.editingOrderId) : null;
    if(orderMatch) {
      // Was editing existing order — link back to it
      S.editingOrder = orderMatch;
      // Edits made just before the app was closed may not have reached the
      // database yet. Push them — but only if no other device has saved
      // this order more recently (otherwise their newer version wins).
      const dbTime = new Date(orderMatch.updated_at || orderMatch.created_at).getTime();
      if(session.savedAt > dbTime && cartSignature(S.cart) !== cartSignature(orderMatch.parts)) {
        await persistOrderParts(orderMatch.id, orderMatch.name, S.cart.map(p=>({...p})),
          { name: orderMatch.name, parts: orderMatch.parts, total: orderMatch.total },
          'Auto-saved after reopening the app');
        await loadOrders();
      } else {
        S.cart = (orderMatch.parts || []).map(p => ({...p}));
      }
    } else if(session.editingOrderId) {
      // Its order was deleted (here or on another device) — that was a
      // deliberate delete, so don't bring it back as a draft.
      S.cart = [];
      localStorage.removeItem('po_cart_session');
      return false;
    } else {
      // Was a NEW order — auto-save as Draft in Supabase so it appears in history
      try {
        const grandTotal = S.cart.reduce((s,p)=>s+p.total,0);
        const draftName = makeDraftName();
        const {data, error} = await sb.from('orders').insert([{
          name: draftName,
          created_by: S.user,
          sheet_id: session.sheetId,
          sheet_name: session.sheetName,
          parts: S.cart,
          total: grandTotal,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }]).select().single();
        if(!error && data) {
          S.editingOrder = data;
          // Update localStorage with new editingOrderId so future saves update this draft
          session.editingOrderId = data.id;
          localStorage.setItem('po_cart_session', JSON.stringify(session));
          await loadOrders();
          logActivity('order', 'created', data.id, draftName,
            `Draft auto-saved after leaving the app — ${S.cart.length} parts, ₹${fmt(grandTotal)}`,
            null, { name: draftName, parts: S.cart, total: grandTotal });
        }
      } catch(e) {}
    }

    setTimeout(() => {
      showToast(`✓ Restored ${session.cart.length} parts — saved as draft`);
    }, 800);
    return true;
  } catch(e) {
    localStorage.removeItem('po_cart_session');
    return false;
  }
}

function renderStepCart() {
  const content = document.getElementById('step-content');
  const grandTotal = S.cart.reduce((s,p)=>s+p.total,0);

  content.innerHTML = `
    <div class="fade-up">
      <div class="section-header">
        <div class="section-title">Order Review</div>
        <button class="btn btn-ghost btn-sm" id="btn-add-more">+ Add More</button>
      </div>
      <div class="flex-col gap-10" id="cart-list">
        ${S.cart.length===0
          ? `<div class="empty-state"><div style="font-size:60px;margin-bottom:16px;">🛒</div><div class="empty-title">Cart is empty</div></div>`
          : S.cart.map((p,i)=>{
            const isBlocked = String(p.is_blocked||'N').toUpperCase().trim() === 'Y';
            return `
            <div class="cart-item" data-idx="${i}"
              style="${isBlocked
                ? 'border-left:5px solid #EF4444;background:#FFF5F5;'
                : 'border-left:5px solid #22C55E;background:#F0FFF4;'}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                <div style="flex:1">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:5px;">
                    <span class="cart-code">${escapeHtml(p.part_code)}</span>
                    ${isBlocked
                      ? `<span style="font-size:13px;background:#FEE2E2;color:#DC2626;padding:4px 12px;border-radius:20px;font-weight:700;">⚠ Blocked</span>`
                      : `<span style="font-size:13px;background:#DCFCE7;color:#16A34A;padding:4px 12px;border-radius:20px;font-weight:700;">✓ Available</span>`}
                  </div>
                  ${p.alt_code ? `<div style="font-size:14px;color:#15803D;font-weight:700;margin-bottom:5px;background:#DCFCE7;padding:4px 10px;border-radius:8px;display:inline-block;">🔄 Alt Part: ${escapeHtml(p.alt_code)}</div>` : ''}
                  <div class="cart-desc">${escapeHtml(p.description||'-')}</div>
                  <div class="cart-hsn">HSN: ${escapeHtml(p.hsn_no||'-')}</div>
                </div>
                <button class="remove-btn" data-idx="${i}">✕</button>
              </div>
              <div class="cart-divider"></div>
              <div class="cart-row-bottom">
                <span class="cart-unit-price">₹${fmt(p.price)} each</span>
                <div class="qty-controls">
                  <button class="qty-btn qty-minus" data-idx="${i}" data-action="minus">−</button>
                  <input
                    class="qty-input"
                    type="number"
                    min="1"
                    value="${p.qty}"
                    data-idx="${i}"
                    style="width:62px;text-align:center;background:#fff;border:2px solid #CFD2E3;border-radius:10px;color:#1B1940;font-family:var(--font-mono);font-size:20px;font-weight:700;padding:6px 4px;outline:none;"
                  />
                  <button class="qty-btn qty-plus" data-idx="${i}" data-action="plus">+</button>
                  <span class="cart-total" id="cart-total-${i}">₹${fmt(p.total)}</span>
                </div>
              </div>
            </div>`;}).join('')}
      </div>

      ${S.cart.length>0 ? `
        <div style="background:#1B1940;border-radius:16px;padding:18px 20px;display:flex;justify-content:space-between;align-items:center;margin-top:16px;">
          <div>
            <div style="font-size:12px;color:rgba(255,255,255,0.5);margin-bottom:4px;letter-spacing:1px;">GRAND TOTAL</div>
            <div id="grand-total-amt" style="font-family:var(--font-mono);font-size:30px;font-weight:700;color:#fff;">₹${fmt(grandTotal)}</div>
          </div>
          <div style="text-align:right;">
            <div style="font-size:22px;margin-bottom:4px;">🧾</div>
            <div style="font-size:15px;color:rgba(255,255,255,0.7);font-weight:500;">${S.cart.length} parts</div>
          </div>
        </div>
        <button class="btn btn-primary btn-lg mt-16" id="btn-save-order">💾 Save Order</button>
      ` : ''}
    </div>`;

  document.getElementById('btn-add-more').onclick = () => { S.newStep='search'; renderNew(); };

  document.querySelectorAll('.remove-btn').forEach(b => {
    b.onclick = () => { S.cart.splice(Number(b.dataset.idx),1); saveCartSession(); renderStepCart(); };
  });

  document.querySelectorAll('.qty-btn').forEach(b => {
    b.onclick = () => {
      const idx = Number(b.dataset.idx);
      const action = b.dataset.action;
      if(action==='plus') S.cart[idx].qty++;
      else if(action==='minus' && S.cart[idx].qty>1) S.cart[idx].qty--;
      S.cart[idx].total = S.cart[idx].price * S.cart[idx].qty;
      saveCartSession();
      // update input and total without full re-render
      const inp = document.querySelector(`.qty-input[data-idx="${idx}"]`);
      const tot = document.getElementById(`cart-total-${idx}`);
      if(inp) inp.value = S.cart[idx].qty;
      if(tot) tot.textContent = '₹' + fmt(S.cart[idx].total);
      // update grand total
      const gt = document.getElementById('grand-total-amt');
      if(gt) gt.textContent = '₹' + fmt(S.cart.reduce((s,p)=>s+p.total,0));
    };
  });

  // Qty input: user can type directly
  document.querySelectorAll('.qty-input').forEach(inp => {
    inp.oninput = () => {
      const idx = Number(inp.dataset.idx);
      const val = Math.max(1, parseInt(inp.value) || 1);
      S.cart[idx].qty = val;
      S.cart[idx].total = S.cart[idx].price * val;
      saveCartSession();
      const tot = document.getElementById(`cart-total-${idx}`);
      if(tot) tot.textContent = '₹' + fmt(S.cart[idx].total);
      const gt = document.getElementById('grand-total-amt');
      if(gt) gt.textContent = '₹' + fmt(S.cart.reduce((s,p)=>s+p.total,0));
    };
    inp.onblur = () => {
      // enforce minimum of 1 on blur
      if(!inp.value || parseInt(inp.value) < 1) {
        inp.value = 1;
        inp.oninput();
      }
    };
    // focus input border on focus
    inp.onfocus = () => { inp.style.borderColor = 'var(--primary)'; inp.style.boxShadow = `0 0 0 3px var(--primary-glow)`; };
    inp.onblur = () => {
      inp.style.borderColor = 'var(--border)';
      inp.style.boxShadow = 'none';
      if(!inp.value || parseInt(inp.value) < 1) { inp.value = 1; inp.oninput(); } // also saves + updates totals
    };
  });

  const saveBtn = document.getElementById('btn-save-order');
  if(saveBtn) saveBtn.onclick = showSaveModal;
}

/* ── SAVE MODAL ─────────────────────────────────────────────── */
function showSaveModal() {
  if(S.cart.length===0) { showToast('Add parts first','error'); return; }
  const overlay = el('div','overlay');
  overlay.innerHTML = `
    <div class="bottom-sheet">
      <div class="sheet-handle"></div>
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:14px;">
        <div style="font-family:var(--font-display);font-size:20px;font-weight:700;color:var(--text-primary);">Save Order</div>
      </div>
      <div class="input-wrap" style="margin-bottom:14px;">
        <span class="input-icon">📝</span>
        <input id="save-name-input" type="text" placeholder="Order name or customer name" value="${S.editingOrder?escapeHtml(S.editingOrder.name):''}"/>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <button class="btn btn-primary btn-lg" id="btn-confirm-save" style="border-radius:var(--radius-md);font-size:15px;padding:13px 0;">Save</button>
        <button class="btn btn-ghost btn-lg" id="btn-cancel-save" style="border-radius:var(--radius-md);font-size:15px;padding:13px 0;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const ni = document.getElementById('save-name-input');
  ni.focus();
  document.getElementById('btn-cancel-save').onclick = () => overlay.remove();
  document.getElementById('btn-confirm-save').onclick = () => saveOrder(ni.value.trim(), overlay);
  ni.onkeydown = e => { if(e.key==='Enter') saveOrder(ni.value.trim(), overlay); };
}

async function saveOrder(name, overlay) {
  if(!name) { showToast('Please enter a name','error'); return; }
  const btn = document.getElementById('btn-confirm-save');
  btn.innerHTML = '<div class="spinner"></div>';
  btn.disabled = true;

  // This save writes the full cart — a pending auto-save must not fire
  // afterwards (it used to wipe the order to 0 parts after Save).
  if(_draftCreating) { try { await _draftCreating; } catch(e) {} }
  cancelPendingCartSave();

  const grandTotal = S.cart.reduce((s,p)=>s+(Number(p.total)||0),0);
  const orderData = {
    name,
    sheet_id: S.selectedSheet?.id,
    sheet_name: S.selectedSheet?.name || '',
    parts: S.cart,
    total: grandTotal,
    updated_at: new Date().toISOString(),
  };

  try {
    let updatedExisting = false;
    if(S.editingOrder?.id) {
      const beforeSnapshot = { name: S.editingOrder.name, parts: S.editingOrder.parts, total: S.editingOrder.total };
      const {data: upd, error} = await sb.from('orders').update(orderData).eq('id', S.editingOrder.id).select('id');
      if(error) throw error;
      if(upd && upd.length > 0) {
        updatedExisting = true;
        logActivity('order', 'updated', S.editingOrder.id, name,
          `Updated order "${name}" — ${S.cart.length} parts, ₹${fmt(grandTotal)}`,
          beforeSnapshot, { name, parts: S.cart, total: grandTotal });
        S.editingOrder = { ...S.editingOrder, name, parts: S.cart, total: grandTotal };
        showToast('Order updated! ✓');
      }
      else {
        // Deleted by someone else while it was open here — respect the delete
        const goneId = S.editingOrder.id;
        overlay.remove();
        handleOrderDeletedElsewhere(goneId);
        return;
      }
    }
    if(!updatedExisting) {
      orderData.created_at = new Date().toISOString();
      orderData.created_by = S.editingOrder?.created_by || S.user; // admin re-saving a user's order keeps that user as owner
      const {data, error} = await sb.from('orders').insert([orderData]).select().single();
      if(error) throw error;
      logActivity('order', 'created', data?.id||null, name,
        `Created order "${name}" — ${S.cart.length} parts, ₹${fmt(grandTotal)}`,
        null, { name, parts: S.cart, total: grandTotal });
      showToast('Order saved! ✓');
    }
    overlay.remove();
    S.editingOrder = null;
    S.cart = [];
    localStorage.removeItem('po_cart_session');
    await loadOrders();
    setScreen('home');
  } catch(e) {
    showToast('Save failed: ' + (e.message||'Try again'), 'error');
    btn.innerHTML = 'Save';
    btn.disabled = false;
  }
}

/* ── HISTORY ────────────────────────────────────────────────── */
function historyUserOptions() {
  const names = new Set((S.users || []).map(u => u.username));
  S.orders.forEach(o => { if(o.created_by) names.add(o.created_by); });
  return [...names].sort((a,b) => a.localeCompare(b));
}

function getHistoryFiltered() {
  const q = (S.historySearch || '').trim().toLowerCase();
  const userF = isAdmin() ? (S.historyUser || '') : '';
  const base = userF ? S.orders.filter(o => (o.created_by || '') === userF) : S.orders;
  const filtered = q ? base.filter(o => {
    if((o.name||'').toLowerCase().includes(q)) return true;
    if((o.sheet_name||'').toLowerCase().includes(q)) return true;
    if(isAdmin() && (o.created_by||'').toLowerCase().includes(q)) return true;
    // Match part code or description inside the order
    if(o.parts && Array.isArray(o.parts)) {
      return o.parts.some(p =>
        (p.part_code||'').toLowerCase().includes(q) ||
        (p.description||'').toLowerCase().includes(q) ||
        (p.alt_code||'').toLowerCase().includes(q)
      );
    }
    return false;
  }) : base;
  return { q, userF, filtered };
}

function historyCountHTML(q, userF, filtered) {
  if(!q && !userF) return '';
  const what = `${filtered.length} ${filtered.length===1?'order':'orders'}`;
  const parts = [];
  if(q) parts.push(`for "<strong style="color:#4B3FD1;">${escapeHtml(S.historySearch)}</strong>"`);
  if(userF) parts.push(`by <strong style="color:#0F766E;">${escapeHtml(userF)}</strong>`);
  return `<div id="hist-count" style="font-size:13px;color:#6B7090;margin-bottom:12px;padding:0 4px;">${what} found ${parts.join(' ')}</div>`;
}

function historyCardHTML(o, q, i, animate) {
  return `
          <div class="card" style="padding:16px;${animate ? `animation:fadeUp 0.3s ${Math.min(i*0.04, 0.4)}s both;` : ''}">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:12px;">
              <div style="flex:1;min-width:0;">
                <div style="font-weight:700;font-size:18px;color:#1B1940;margin-bottom:6px;">${highlightText(o.name, q)}</div>
                <div style="font-size:13px;color:#555A75;font-weight:500;">${isAdmin() && o.created_by ? `👤 ${highlightText(o.created_by, q)} · ` : ''}${highlightText(o.sheet_name||'', q)} · ${fmtDate(o.created_at)} · ${o.parts?.length||0} parts</div>
                ${q && o.parts ? renderMatchingParts(o.parts, q) : ''}
              </div>
              <div style="font-family:var(--font-mono);font-weight:700;color:#0D8A7C;font-size:20px;flex-shrink:0;margin-left:12px;">₹${fmt(o.total)}</div>
            </div>
            <div class="hist-actions">
              <button type="button" class="hist-action-btn ha ha-edit" data-action="edit" data-id="${o.id}" aria-label="Edit order">
                <span class="ha-badge">${HA_ICONS.edit}</span><span class="btn-text">Edit</span>
              </button>
              <button type="button" class="hist-action-btn ha ha-rename" data-action="rename" data-id="${o.id}" aria-label="Rename order">
                <span class="ha-badge">${HA_ICONS.rename}</span><span class="btn-text">Rename</span>
              </button>
              <button type="button" class="hist-action-btn ha ha-excel" data-action="excel" data-id="${o.id}" aria-label="Download Excel">
                <span class="ha-badge">${HA_ICONS.excel}</span><span class="btn-text">Excel</span>
              </button>
              <button type="button" class="hist-action-btn ha ha-pdf" data-action="pdf" data-id="${o.id}" aria-label="Download PDF">
                <span class="ha-badge">${HA_ICONS.pdf}</span><span class="btn-text">PDF</span>
              </button>
              <button type="button" class="hist-action-btn ha ha-delete" data-action="delete" data-id="${o.id}" aria-label="Delete order">
                <span class="ha-badge">${HA_ICONS.delete}</span><span class="btn-text">Delete</span>
              </button>
            </div>
          </div>`;
}


/* ── ORDER ACTION ICONS (History) — each has parts that animate on hover / tap ── */
const HA_SVG = (inner) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const HA_ICONS = {
  edit: HA_SVG(`<path class="ha-line" d="M4 21h10"/><g class="ha-pencil"><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4z"/><path d="m14.5 5.5 3 3"/></g>`),
  rename: HA_SVG(`<g class="ha-tag"><path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.6" fill="currentColor" stroke="none"/></g>`),
  excel: HA_SVG(`<rect x="3" y="3.5" width="14" height="14" rx="2.5"/><path d="M3 8.5h14M3 13h14M8.5 3.5v14" opacity=".5"/><g class="ha-arrow"><circle class="ha-arrow-bg" cx="18" cy="18" r="4.6" fill="currentColor" stroke="none"/><path class="ha-arrow-fg" d="M18 15.9v4M16.3 18.4l1.7 1.7 1.7-1.7" stroke-width="1.7"/></g>`),
  pdf: HA_SVG(`<g class="ha-doc"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path class="ha-l1" d="M8 13h8"/><path class="ha-l2" d="M8 17h5"/></g>`),
  delete: HA_SVG(`<g class="ha-lid"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/></g><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path class="ha-bars" d="M10 11v6M14 11v6"/>`),
};

const HISTORY_PAGE = 50;
function historyListHTML(q, filtered, animate) {
  if(filtered.length === 0) {
    return (q || (isAdmin() && S.historyUser))
      ? `<div class="empty-state"><div style="font-size:50px;margin-bottom:14px;">🔍</div><div class="empty-title">No orders found</div><div class="empty-sub">Try a different search term${isAdmin() && S.historyUser ? ' or user' : ''}</div></div>`
      : `<div class="empty-state"><div style="font-size:60px;margin-bottom:16px;">📋</div><div class="empty-title">No orders yet</div><div class="empty-sub">Create and save a parts order first</div></div>`;
  }
  const limit = S.historyLimit || HISTORY_PAGE;
  const shown = filtered.slice(0, limit);
  const rest = filtered.length - shown.length;
  return shown.map((o,i) => historyCardHTML(o, q, i, animate && i < 12)).join('') +
    (rest > 0 ? `<button type="button" class="hist-more" id="hist-more">Show ${Math.min(rest, HISTORY_PAGE)} more <span>${rest} older ${rest === 1 ? 'order' : 'orders'}</span></button>` : '');
}

function bindHistoryMore(root) {
  const more = (root || document).querySelector('#hist-more');
  if(!more) return;
  more.onclick = () => {
    S.historyLimit = (S.historyLimit || HISTORY_PAGE) + HISTORY_PAGE;
    const { q, filtered } = getHistoryFiltered();
    const listEl = document.getElementById('history-list');
    if(!listEl) return;
    const y = window.scrollY;
    listEl.innerHTML = historyListHTML(q, filtered, false);
    bindHistoryActionButtons(listEl);
    bindHistoryMore(listEl);
    window.scrollTo(0, y);
  };
}

function bindHistoryActionButtons(root) {
  root.querySelectorAll('.hist-action-btn').forEach(b => {
    // Phones have no hover: play the icon's animation on touch
    b.onpointerdown = () => {
      b.classList.remove('is-anim'); void b.offsetWidth; b.classList.add('is-anim');
      clearTimeout(b._animT); b._animT = setTimeout(() => b.classList.remove('is-anim'), 750);
    };
    b.onclick = () => {
      const order = S.orders.find(o=>o.id==b.dataset.id);
      if(!order) return;
      const action = b.dataset.action;
      if(action==='edit') editOrder(order);
      else if(action==='rename') renameOrder(order);
      else if(action==='excel') exportExcel(order);
      else if(action==='pdf') exportPDF(order);
      else if(action==='delete') deleteOrder(order);
    };
  });
}

function renderHistory() {
  if(!S.historySearch) S.historySearch = '';
  if(isAdmin() && S.historyUser && !historyUserOptions().includes(S.historyUser)) S.historyUser = '';

  const { q, userF, filtered } = getHistoryFiltered();

  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('Order History', S.orders.length + ' total')}
    <div class="px-16 mt-16 fade-up">
      ${isAdmin() ? `
      <!-- User filter (admin) -->
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
        <span style="font-size:12px;font-weight:700;color:#555A75;letter-spacing:.8px;white-space:nowrap;">👤 USER</span>
        <select id="hist-user" style="flex:1;min-width:0;border:2px solid ${userF?'#0F766E':'#E4E6F0'};border-radius:12px;padding:11px 12px;font-size:15px;font-weight:600;color:#1B1940;background:#fff;outline:none;font-family:var(--font-body);">
          <option value="">All users</option>
          ${historyUserOptions().map(u => `<option value="${escapeHtml(u)}" ${u===userF?'selected':''}>${escapeHtml(u)}</option>`).join('')}
        </select>
      </div>` : ''}
      <!-- Search bar -->
      <div style="display:flex;align-items:center;background:#fff;border:2px solid ${q?'#4B3FD1':'#E4E6F0'};border-radius:14px;box-shadow:${q?'0 0 0 3px rgba(75,63,209,0.12)':'0 2px 8px rgba(27,25,64,0.06)'};overflow:hidden;transition:all .2s;margin-bottom:14px;">
        <span style="padding:0 14px;font-size:20px;color:#9A9EB8;flex-shrink:0;">🔍</span>
        <input id="hist-search" value="${escapeHtml(S.historySearch)}" placeholder="${isAdmin() ? 'Search orders, users, parts…' : 'Search orders or part codes…'}" autocomplete="off" inputmode="text"
          style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:16px;font-weight:500;padding:14px 4px;font-family:var(--font-body);"/>
        ${q ? `<button id="hist-clear" style="background:none;border:none;cursor:pointer;padding:0 14px;height:100%;display:flex;align-items:center;flex-shrink:0;">
          <span style="width:26px;height:26px;border-radius:50%;background:#E4E6F0;display:flex;align-items:center;justify-content:center;font-size:14px;color:#6B7090;font-weight:700;">✕</span>
        </button>` : ''}
      </div>
      ${historyCountHTML(q, userF, filtered)}
    </div>

    <div class="px-16 flex-col gap-10 fade-up" id="history-list">
      ${historyListHTML(q, filtered, true)}
    </div>
    ${renderTabBar()}
  </div>`;

  // Search handlers
  const si = document.getElementById('hist-search');
  if(si) {
    let t = 0;
    si.oninput = e => {
      S.historySearch = e.target.value;
      S.historyLimit = HISTORY_PAGE;
      clearTimeout(t);
      t = setTimeout(updateHistoryResults, 140); // wait for a pause in typing; only the list updates
    };
  }
  const cb = document.getElementById('hist-clear');
  if(cb) cb.onclick = () => {
    S.historySearch = '';
    if(si) { si.value = ''; si.focus(); }
    updateHistoryResults();
  };
  const us = document.getElementById('hist-user');
  if(us) us.onchange = () => {
    S.historyUser = us.value;
    S.historyLimit = HISTORY_PAGE;
    us.style.borderColor = us.value ? '#0F766E' : '#E4E6F0';
    updateHistoryResults();
  };

  bindHistoryActionButtons(document);
  bindHistoryMore(document);
  bindTabs();
}

// Update only the search results list without touching the input (prevents keyboard reset on mobile)
function updateHistoryResults() {
  const { q, userF, filtered } = getHistoryFiltered();

  // Update search bar visual state (border, clear button)
  const wrap = document.querySelector('#hist-search')?.parentElement;
  if(wrap) {
    wrap.style.borderColor = q ? '#4B3FD1' : '#E4E6F0';
    wrap.style.boxShadow = q ? '0 0 0 3px rgba(75,63,209,0.12)' : '0 2px 8px rgba(27,25,64,0.06)';
    let cb = document.getElementById('hist-clear');
    if(q && !cb) {
      const btn = document.createElement('button');
      btn.id = 'hist-clear';
      btn.style.cssText = 'background:none;border:none;cursor:pointer;padding:0 14px;height:100%;display:flex;align-items:center;flex-shrink:0;';
      btn.innerHTML = '<span style="width:26px;height:26px;border-radius:50%;background:#E4E6F0;display:flex;align-items:center;justify-content:center;font-size:14px;color:#6B7090;font-weight:700;">✕</span>';
      btn.onclick = () => {
        S.historySearch = '';
        const si = document.getElementById('hist-search');
        if(si) { si.value = ''; si.focus(); }
        updateHistoryResults();
      };
      wrap.appendChild(btn);
    } else if(!q && cb) {
      cb.remove();
    }
  }

  // Keep the admin's user filter list current (new users / renamed users)
  const us = document.getElementById('hist-user');
  if(us && document.activeElement !== us) {
    const opts = historyUserOptions();
    if(S.historyUser && !opts.includes(S.historyUser)) S.historyUser = '';
    us.innerHTML = `<option value="">All users</option>` + opts.map(u => `<option value="${escapeHtml(u)}" ${u===S.historyUser?'selected':''}>${escapeHtml(u)}</option>`).join('');
  }

  // Update result count line
  const countEl = document.getElementById('hist-count');
  const countHtml = historyCountHTML(q, userF, filtered);
  if(countEl) countEl.outerHTML = countHtml;
  else if(countHtml) {
    const wrapParent = document.querySelector('#hist-search')?.closest('.fade-up');
    if(wrapParent) wrapParent.insertAdjacentHTML('beforeend', countHtml);
  }

  // Update results list
  const listEl = document.getElementById('history-list');
  if(!listEl) return;
  listEl.innerHTML = historyListHTML(q, filtered, false);
  bindHistoryActionButtons(listEl);
  bindHistoryMore(listEl);
}

// Helper: escape HTML to prevent XSS in search rendering
function escapeHtml(s) {
  return String(s||'').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// Helper: highlight search term in text
function highlightText(text, query) {
  if(!query) return escapeHtml(text);
  const safe = escapeHtml(text);
  const safeQ = escapeHtml(query);
  const re = new RegExp('(' + safeQ.replace(/[.*+?^${}()|[\]\\]/g,'\\$&') + ')', 'gi');
  return safe.replace(re, '<mark style="background:#FEF08A;color:#1B1940;padding:1px 3px;border-radius:3px;">$1</mark>');
}

// Helper: show matching parts inside the order card when searching
function renderMatchingParts(parts, query) {
  if(!query) return '';
  const matches = parts.filter(p =>
    (p.part_code||'').toLowerCase().includes(query) ||
    (p.description||'').toLowerCase().includes(query) ||
    (p.alt_code||'').toLowerCase().includes(query)
  );
  if(matches.length === 0) return '';
  return `<div style="margin-top:10px;padding:8px 10px;background:#F3F2FE;border-left:3px solid #4B3FD1;border-radius:6px;">
    <div style="font-size:11px;color:#4B3FD1;font-weight:700;letter-spacing:0.5px;margin-bottom:4px;">📍 MATCHING PARTS (${matches.length})</div>
    ${matches.slice(0,3).map(p => `
      <div style="font-size:13px;color:#3D4163;margin-top:3px;">
        <span style="font-family:var(--font-mono);font-weight:700;color:#4B3FD1;">${highlightText(p.part_code, query)}</span>
        ${p.description ? ` · ${highlightText(p.description, query)}` : ''}
        <span style="color:#6B7090;"> × ${p.qty||1}</span>
      </div>`).join('')}
    ${matches.length > 3 ? `<div style="font-size:12px;color:#6B7090;margin-top:4px;">+ ${matches.length - 3} more</div>` : ''}
  </div>`;
}

async function editOrder(order) {
  flushPendingCartSave(); // finish saving the previously open order first (uses its own snapshot)
  S.editingOrder = order;
  S.selectedSheet = S.sheets.find(s=>s.id===order.sheet_id) || {id:order.sheet_id, name:order.sheet_name};
  S.cart = (order.parts||[]).map(p=>({...p}));
  S.newStep = 'cart';
  setScreen('new');
  // Load sheet parts in background so search works when user taps + Add More
  if(S.selectedSheet?.id && !S.sheetsData[S.selectedSheet.id]) {
    loadSheetParts(S.selectedSheet.id);
  }
}

async function renameOrder(order) {
  // Show rename modal
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="bottom-sheet">
      <div class="sheet-handle"></div>
      <div style="font-size:20px;font-weight:700;color:#1B1940;margin-bottom:4px;">🏷️ Rename Order</div>
      <div style="font-size:13px;color:#6B7090;margin-bottom:16px;">Current name: <strong>${escapeHtml(order.name)}</strong></div>
      <div style="display:flex;align-items:center;background:#F6F7FC;border:2px solid #4B3FD1;border-radius:12px;overflow:hidden;margin-bottom:16px;box-shadow:0 0 0 3px rgba(75,63,209,0.12);">
        <span style="padding:0 14px;font-size:17px;color:#9A9EB8;">🏷️</span>
        <input id="rename-input" type="text" value="${escapeHtml(order.name)}" placeholder="Enter new name"
          style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:16px;padding:14px 14px 14px 0;font-family:var(--font-body);font-weight:500;"/>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <button id="confirm-rename" style="background:#4B3FD1;border:none;border-radius:12px;padding:14px 0;color:white;font-size:15px;font-weight:700;cursor:pointer;">Save Name</button>
        <button id="cancel-rename" style="background:#F0F1F8;border:1.5px solid #E4E6F0;border-radius:12px;padding:14px 0;color:#555A75;font-size:15px;font-weight:600;cursor:pointer;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const inp = document.getElementById('rename-input');
  inp.focus();
  inp.select();

  document.getElementById('cancel-rename').onclick = () => overlay.remove();
  document.getElementById('confirm-rename').onclick = () => doRename();
  inp.onkeydown = e => { if(e.key === 'Enter') doRename(); };

  async function doRename() {
    const newName = inp.value.trim();
    if(!newName) { showToast('Name cannot be empty','error'); return; }
    if(newName === order.name) { overlay.remove(); return; }
    const btn = document.getElementById('confirm-rename');
    btn.textContent = 'Saving...'; btn.disabled = true;
    try {
      const {error} = await sb.from('orders').update({name: newName, updated_at: new Date().toISOString()}).eq('id', order.id);
      if(error) throw error;
      logActivity('order', 'renamed', order.id, newName,
        `Renamed "${order.name}" → "${newName}"`,
        { name: order.name }, { name: newName });
      showToast(`✓ Renamed to "${newName}"`);
      overlay.remove();
      await loadOrders();
      renderHistory();
    } catch(e) {
      showToast('Rename failed','error');
      btn.textContent = 'Save Name'; btn.disabled = false;
    }
  }
}

async function deleteOrder(order) {
  if(!confirm(`Delete "${order.name}"?`)) return;
  try {
    if(S.editingOrder?.id === order.id) cancelPendingCartSave();
    const {error} = await sb.from('orders').delete().eq('id', order.id);
    if(error) throw error;
    // If this order was still linked as "being edited", let go of it so a
    // later logout/auto-save doesn't bring it back.
    if(S.editingOrder?.id === order.id) {
      S.editingOrder = null;
      S.cart = [];
      try { localStorage.removeItem('po_cart_session'); } catch(e) {}
    }
    logActivity('order', 'deleted', order.id, order.name,
      `Deleted "${order.name}" — ${order.parts?.length||0} parts, ₹${fmt(order.total)}`,
      { name: order.name, created_by: order.created_by, sheet_id: order.sheet_id, sheet_name: order.sheet_name, parts: order.parts, total: order.total }, null);
    showToast('Order deleted');
    await loadOrders();
    renderHistory();
  } catch(e) {
    showToast('Delete failed','error');
  }
}

// Helper: strip characters that are illegal in filenames on Windows/macOS/Android
function safeFileName(name) {
  const cleaned = String(name||'').replace(/[\\/:*?"<>|]+/g, '-').trim();
  return cleaned || 'order';
}

/* ── EXCEL EXPORT ───────────────────────────────────────────── */
function exportExcel(order) {
  const parts = order.parts || [];
  const total = order.total || 0;
  const rows = [
    ['Siddheshwar Automobile — Parts Record'],
    ['Order Name:', order.name],
    ['Sheet:', order.sheet_name],
    ['Date:', fmtDate(order.created_at)],
    ['Total:', `₹${fmt(total)}`],
    [],
    ['#','Part Code','Description','Alt Code','HSN No','Unit Price','Qty','Total'],
    ...parts.map((p,i)=>[
      i+1,
      p.part_code, p.description||'', p.alt_code||'',
      p.hsn_no||'', p.price, p.qty, p.total
    ]),
    [],
    ['','','','','','','Grand Total', total],
  ];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [{wch:4},{wch:14},{wch:30},{wch:14},{wch:12},{wch:12},{wch:6},{wch:14}];
  XLSX.utils.book_append_sheet(wb, ws, 'Parts Order');
  XLSX.writeFile(wb, `${safeFileName(order.name)}.xlsx`);
  logActivity('order', 'exported', order.id, order.name,
    `Exported "${order.name}" to Excel — ${parts.length} parts, ₹${fmt(total)}`, null, null);
  showToast('Excel downloaded!');
}

/* ── PDF EXPORT ─────────────────────────────────────────────── */
function exportPDF(order) {
  const parts = order.parts || [];
  const total = order.total || 0;
  const rows = parts.map((p,i)=>`
    <tr>
      <td>${i+1}</td>
      <td><strong>${escapeHtml(p.part_code)}</strong>${p.alt_code?`<br><span style="font-size:11px;color:#888">Alt: ${escapeHtml(p.alt_code)}</span>`:''}</td>
      <td>${escapeHtml(p.description)||'-'}</td>
      <td>${escapeHtml(p.hsn_no)||'-'}</td>
      <td>₹${fmt(p.price)}</td>
      <td style="text-align:center;">${p.qty}</td>
      <td style="text-align:right;font-weight:700;">₹${fmt(p.total)}</td>
    </tr>`).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
  <title>${escapeHtml(order.name)}</title>
  <style>
    body{font-family:'Segoe UI',sans-serif;margin:0;padding:40px;color:#1a1a1a;background:#fff;}
    .header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:32px;padding-bottom:20px;border-bottom:3px solid #4B3FD1;}
    .brand{font-size:28px;font-weight:800;color:#4B3FD1;letter-spacing:-0.5px;}
    .brand-sub{font-size:12px;color:#888;margin-top:2px;letter-spacing:2px;}
    .meta{text-align:right;font-size:13px;color:#555;}
    .meta strong{color:#1a1a1a;}
    .order-title{font-size:22px;font-weight:700;color:#1a1a1a;margin-bottom:4px;}
    table{width:100%;border-collapse:collapse;font-size:13px;margin-top:20px;}
    th{background:#1B1940;color:#fff;padding:11px 10px;text-align:left;font-size:11px;letter-spacing:0.5px;}
    td{padding:10px;border-bottom:1px solid #f0f0f0;vertical-align:top;}
    tr:nth-child(even) td{background:#fafafa;}
    .total-row td{font-weight:700;border-top:2px solid #4B3FD1;font-size:14px;background:#F3F2FE;}
    .footer{margin-top:36px;font-size:11px;color:#aaa;text-align:center;border-top:1px solid #eee;padding-top:16px;}
    @media print{body{padding:20px;}}
  </style></head><body>
  <div class="header">
    <div>
      <div class="brand">⚙ Siddheshwar Automobile</div>
      <div class="brand-sub">PARTS ORDER MANAGEMENT</div>
      <div style="margin-top:16px;">
        <div class="order-title">${escapeHtml(order.name)}</div>
      </div>
    </div>
    <div class="meta">
      <div>Date: <strong>${fmtDate(order.created_at)}</strong></div>
      <div style="margin-top:4px;">Parts: <strong>${parts.length}</strong></div>
      <div style="margin-top:12px;font-size:18px;font-weight:800;color:#4B3FD1;">₹${fmt(total)}</div>
    </div>
  </div>
  <table>
    <thead><tr>
      <th style="width:32px;">#</th>
      <th>Part Code</th>
      <th>Description</th>
      <th>HSN No</th>
      <th>Unit Price</th>
      <th style="text-align:center;">Qty</th>
      <th style="text-align:right;">Total</th>
    </tr></thead>
    <tbody>
      ${rows}
      <tr class="total-row">
        <td colspan="6" style="text-align:right;">GRAND TOTAL</td>
        <td style="text-align:right;">₹${fmt(total)}</td>
      </tr>
    </tbody>
  </table>
  <div class="footer">Generated by Siddheshwar Automobile · ${fmtDate(new Date())}</div>
  </body></html>`;

  const w = window.open('','_blank');
  if(!w) { showToast('Allow popups to download PDF','error'); return; }
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(()=>{ w.print(); }, 600);
  logActivity('order', 'exported', order.id, order.name,
    `Exported "${order.name}" to PDF — ${parts.length} parts, ₹${fmt(total)}`, null, null);
  showToast('PDF ready to print/save!');
}

/* ── SHEETS ─────────────────────────────────────────────────── */
const _sheetDownloads = {}; // sheetId → true while its Excel is being prepared

function sheetCardsHTML() {
  if(S.sheets.length === 0) return '';
  return S.sheets.map((s,i) => {
    const isManual = s.name === MANUAL_SHEET_NAME;
    const busy = !!_sheetDownloads[s.id];
    return `
    <div class="shc" style="animation:fadeUp 0.4s ${Math.min(i*0.06,0.36)}s both;">
      <div class="shc-main">
        <div class="shc-icon ${isManual ? 'shc-icon-manual' : ''}">${isManual ? ICONS.addpart : ICONS.sheets}</div>
        <div class="shc-info">
          <div class="shc-name" title="${escapeHtml(s.name)}">${escapeHtml(s.name)}</div>
          <div class="shc-meta">
            <span class="shc-count">${fmt(s.part_count||0)} parts</span>
            <span class="shc-when">${isManual ? 'Added by users' : 'Uploaded ' + fmtDate(s.created_at)}</span>
          </div>
        </div>
      </div>
      <div class="shc-actions">
        <button type="button" class="shc-btn shc-btn-dl" data-act="download" data-id="${s.id}" ${busy || !(s.part_count > 0) ? 'disabled' : ''} title="${s.part_count > 0 ? 'Download every part of this sheet as Excel' : 'This sheet has no parts yet'}">
          ${busy ? `<span class="ui-spin"></span><span class="shc-dl-label">Preparing…</span>` : `${ICONS.download}<span class="shc-dl-label">Download Excel</span>`}
        </button>
        ${isManual ? '' : `<button type="button" class="shc-btn shc-btn-ghost" data-act="rename" data-id="${s.id}" title="Rename this sheet">${ICONS.pencil}<span>Rename</span></button>`}
        <button type="button" class="shc-btn shc-btn-danger" data-act="remove" data-id="${s.id}" title="Remove this sheet and all its parts">${ICONS.trash}<span>Remove</span></button>
      </div>
    </div>`;
  }).join('');
}

function bindSheetCards() {
  document.querySelectorAll('#sheets-list .shc-btn').forEach(b => {
    b.onclick = () => {
      const id = b.dataset.id;
      if(b.dataset.act === 'download') downloadSheetExcel(id);
      else if(b.dataset.act === 'rename') renameSheet(id);
      else if(b.dataset.act === 'remove') removeSheet(id);
    };
  });
}

function refreshSheetCards() {
  const el = document.getElementById('sheets-list');
  if(!el) return;
  el.innerHTML = sheetCardsHTML();
  bindSheetCards();
}

function renderSheets() {
  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('Parts Sheets','','',null,`
      <label class="btn btn-primary btn-sm" id="upload-label" style="cursor:pointer;">
        + Upload
        <input type="file" id="file-input" accept=".xlsx,.xls" style="display:none;"/>
      </label>`)}
    <div class="px-16 mt-20 flex-col gap-10 fade-up" id="sheets-list">
      ${sheetCardsHTML()}
    </div>
    <div class="px-16 mt-16 fade-up-2">
      <label class="upload-zone" for="file-input2">
        <input type="file" id="file-input2" accept=".xlsx,.xls" style="display:none;"/>
        <div class="upload-icon">📂</div>
        <div class="upload-title">Upload Parts Sheet</div>
        <div class="upload-sub">Supports .xlsx, .xls — handles 1 lakh+ records</div>
        <div style="margin-top:12px;" class="badge badge-primary" style="font-size:14px;padding:6px 16px;">Tap to browse</div>
      </label>
      <div id="upload-progress" style="display:none;margin-top:12px;text-align:center;color:var(--text-second);font-size:13px;"></div>
    </div>
    ${renderTabBar()}
  </div>`;

  bindSheetCards(); // Download / Rename / Remove

  // File inputs
  ['file-input','file-input2'].forEach(id => {
    const fi = document.getElementById(id);
    if(fi) fi.onchange = e => handleFileUpload(e.target.files[0]);
  });

  bindTabs();
}

let _uploadingSheet = false;

async function handleFileUpload(file) {
  if(!file) return;
  if(_uploadingSheet) { showToast('Please wait — another sheet is still uploading', 'error'); return; }
  _uploadingSheet = true;
  let sheetId = null;
  let uploadDone = false;
  const prog = document.getElementById('upload-progress');
  if(prog) { prog.style.display='block'; prog.textContent='Reading file...'; }
  showToast('Uploading sheet...');

  try {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, {type:'array'});
    const wsName = wb.SheetNames[0];
    const ws = wb.Sheets[wsName];
    const raw = XLSX.utils.sheet_to_json(ws, {defval:''});

    if(raw.length===0) { showToast('File is empty','error'); return; }

    // Detect columns flexibly — supports actual Sonalika Excel format
    const norm = s => String(s).toLowerCase().replace(/[\s_\-\/\.]/g,'');
    const keys = Object.keys(raw[0]);
    const colMap = {};
    keys.forEach(k => {
      const n = norm(k);
      // Part code / Part No
      if(!colMap.partCode && (n.includes('partno')||n.includes('partcode')||(n.includes('part')&&n.includes('no'))||(n.includes('part')&&n.includes('code'))||n==='code')) colMap.partCode=k;
      // Alternate part
      if(!colMap.altCode && (n.includes('alternate')||n.includes('altpart')||n.includes('alt')||n.includes('updated')||n.includes('newcode')||n.includes('replacedby'))) colMap.altCode=k;
      // Description
      if(!colMap.description && (n.includes('desc')||n.includes('name')||n.includes('particulars')||n.includes('partdesc'))) colMap.description=k;
      // Price / MRP
      if(!colMap.price && (n.includes('mrp')||n.includes('price')||n.includes('rate')||n.includes('amount'))) colMap.price=k;
      // HSN
      if(!colMap.hsnNo && (n.includes('hsn')||n.includes('hsncode'))) colMap.hsnNo=k;
      // Is Blocked / Is Modified
      if(!colMap.isBlocked && (n.includes('isblocked')||n.includes('blocked')||n.includes('ismodified')||n.includes('modified')||n.includes('status'))) colMap.isBlocked=k;
    });

    if(!colMap.partCode) {
      showToast('Could not find Part Code column','error');
      if(prog) prog.textContent='Error: Part Code column not found. Check your Excel headers.';
      return;
    }

    const sheetName = file.name.replace(/\.[^.]+$/,'');
    if(prog) prog.textContent=`Processing ${raw.length.toLocaleString()} rows...`;

    // Prices like "1,250.00" or "₹ 450" used to be read as 1 / 0 — strip
    // everything except digits, dot and minus before parsing.
    const toPrice = v => typeof v === 'number' ? v : (parseFloat(String(v||'').replace(/[^0-9.\-]/g,''))||0);

    // Build rows first so the stored part count matches what's really saved
    // (blank part codes are skipped, so raw.length used to over-count).
    const rows = raw.map(row=>({
      part_code: String(row[colMap.partCode]||'').trim().toUpperCase(),
      alt_code: String(row[colMap.altCode]||'').trim().toUpperCase(),
      description: String(row[colMap.description]||'').trim(),
      price: toPrice(row[colMap.price]),
      hsn_no: String(row[colMap.hsnNo]||'').trim(),
      is_blocked: String(row[colMap.isBlocked]||'N').trim().toUpperCase() === 'Y' ? 'Y' : 'N',
    })).filter(p=>p.part_code);
    if(rows.length===0) { showToast('No part codes found in this file','error'); return; }

    // Insert sheet record with count 0 while uploading — the real count is
    // set at the end, which also tells other devices to re-fetch it fully
    // (a device that opened it mid-upload won't keep a half-loaded copy).
    const {data: sheetData, error: sheetErr} = await sb.from('sheets').insert([{
      name: sheetName,
      part_count: 0,
      created_at: new Date().toISOString(),
    }]).select();
    if(sheetErr) throw sheetErr;
    sheetId = sheetData[0].id;

    // Batch insert parts (chunks of 500 for performance)
    const parts = rows.map(r => ({ sheet_id: sheetId, ...r }));

    const CHUNK = 500;
    for(let i=0; i<parts.length; i+=CHUNK) {
      const chunk = parts.slice(i, i+CHUNK);
      const {error} = await sb.from('parts').insert(chunk);
      if(error) throw error;
      if(prog) prog.textContent=`Uploaded ${Math.min(i+CHUNK,parts.length).toLocaleString()} / ${parts.length.toLocaleString()} parts...`;
    }

    const {error: cntErr} = await sb.from('sheets').update({ part_count: parts.length }).eq('id', sheetId);
    if(cntErr) throw cntErr;
    uploadDone = true;

    showToast(`✓ ${parts.length.toLocaleString()} parts uploaded!`);
    logActivity('sheet', 'uploaded', sheetId, sheetName,
      `Uploaded "${sheetName}" — ${parts.length.toLocaleString()} parts`,
      null, { name: sheetName, part_count: parts.length });
    _uploadingSheet = false;
    await loadSheets();
    if(S.screen === 'sheets') renderSheets();
  } catch(e) {
    // Don't leave a half-uploaded sheet behind for other devices to use
    if(sheetId && !uploadDone) {
      try {
        await sb.from('parts').delete().eq('sheet_id', sheetId);
        await sb.from('sheets').delete().eq('id', sheetId);
      } catch(_) {}
    }
    showToast('Upload failed: '+(e.message||'Try again'),'error');
    if(prog) prog.textContent='Upload failed. '+(e.message||'');
    await loadSheets();
  } finally {
    _uploadingSheet = false;
  }
}

function removeSheet(id) {
  if(!isAdmin()) return;
  const sheet = S.sheets.find(s => String(s.id) === String(id));
  if(!sheet) { showToast('This sheet no longer exists', 'error'); return; }
  const dlg = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon ui-sheet-icon-danger">${ICONS.trash}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Remove this sheet?</div>
        <div class="ui-sheet-sub">${escapeHtml(sheet.name)} · ${fmt(sheet.part_count||0)} parts</div>
      </div>
    </div>
    <ul class="ui-list">
      <li>${ICONS.trash}<span>The sheet and <strong>all ${fmt(sheet.part_count||0)} parts</strong> in it are deleted.</span></li>
      <li>${ICONS.users}<span>It disappears from every device and from New Order search.</span></li>
      <li>${ICONS.orders}<span>Orders that already have its parts keep them.</span></li>
      <li>${ICONS.download}<span>Tip: download it as Excel first if you may need it later.</span></li>
    </ul>
    <div class="ui-err" id="rs-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-danger" id="rs-yes">${ICONS.trash}<span>Remove sheet</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="rs-no">Cancel</button>
    </div>`);
  document.getElementById('rs-no').onclick = () => dlg.close();
  const yes = document.getElementById('rs-yes');
  yes.onclick = async () => {
    if(dlg.busy) return;
    dlg.busy = true;
    setBtnLoading(yes, true, 'Removing…');
    const ok = await doRemoveSheet(sheet.id);
    dlg.busy = false;
    if(ok) dlg.close();
    else { setBtnLoading(yes, false); document.getElementById('rs-err').textContent = 'Could not remove — check your connection and try again.'; }
  };
}

async function doRemoveSheet(id) {
  const sheet = S.sheets.find(s=>s.id==id);
  try {
    const r1 = await sb.from('parts').delete().eq('sheet_id', id);
    const r2 = await sb.from('sheets').delete().eq('id', id);
    if(r1.error || r2.error) { warnIfSchemaIssue('removeSheet', r1.error || r2.error); throw (r1.error || r2.error); }
    delete S.sheetsData[id];
    try { localStorage.removeItem('po_parts_' + id); } catch(e) {} // clear this device's cached copy too — no stale data left behind
    logActivity('sheet', 'removed', id, sheet?.name||'Sheet',
      `Removed "${sheet?.name||'sheet'}" — ${sheet?.part_count||0} parts`,
      { name: sheet?.name, part_count: sheet?.part_count }, null);
    showToast('Sheet removed');
    await loadSheets();
    if(S.screen === 'sheets') renderSheets();
    return true;
  } catch(e) {
    return false;
  }
}

/* ── DOWNLOAD A SHEET AS EXCEL (admin) ─────────────────────────
   Always reads the parts fresh from the database (never the device's
   cached copy), checks the row count against the database, and only then
   writes the file. If the numbers don't match, no file is made. The
   columns are the ones the uploader understands, so the file can be
   uploaded again as it is. */
async function fetchAllSheetParts(sheetId, onProgress) {
  const countNow = async () => {
    const r = await sb.from('parts').select('id', {count:'exact', head:true}).eq('sheet_id', sheetId);
    if(r.error) throw r.error;
    return r.count || 0;
  };
  const page = (start, size) => sb.from('parts').select('*').eq('sheet_id', sheetId)
    .order('id', {ascending:true}).range(start, start + size - 1);

  const expected = await countNow();
  if(expected === 0) return { parts: [], expected: 0 };

  // First page alone: also tells us the server's real page limit
  let pageSize = 1000;
  const first = await page(0, pageSize);
  if(first.error) throw first.error;
  let all = first.data || [];
  if(all.length > 0 && all.length < pageSize && all.length < expected) pageSize = all.length; // server returns fewer per page
  onProgress && onProgress(all.length, expected);

  let from = all.length;
  let done = all.length === 0 || all.length >= expected;
  const PARALLEL = 6;
  while(!done) {
    const left = Math.max(1, Math.ceil((expected - from) / pageSize));
    const starts = [];
    for(let k = 0; k < Math.min(PARALLEL, left); k++) starts.push(from + k * pageSize);
    const pages = await Promise.all(starts.map(st => page(st, pageSize)));
    for(const {data, error} of pages) {
      if(error) throw error;
      if(!data || data.length === 0) { done = true; break; }
      for(const row of data) all.push(row);
      if(data.length < pageSize) { done = true; break; }
    }
    from += starts.length * pageSize;
    onProgress && onProgress(Math.min(all.length, expected), expected);
  }

  // A part added/removed during the download can shift pages: keep each id once
  const seen = new Set();
  all = all.filter(p => (seen.has(p.id) ? false : (seen.add(p.id), true)));
  all.sort((a, b) => Number(a.id) - Number(b.id));
  return { parts: all, expected: await countNow() };
}

function excelTabName(name) {
  const t = String(name || '').replace(/[\\/?*\[\]:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31).trim();
  return t || 'Parts';
}

function buildSheetWorkbook(sheet, parts) {
  const isManual = sheet.name === MANUAL_SHEET_NAME;
  const header = ['Part No', 'Alternate Part No', 'Description', 'MRP', 'HSN Code', 'Is Blocked'];
  if(isManual) header.push('Added By', 'Added On');
  const rows = [header];
  for(const p of parts) {
    const r = [
      String(p.part_code ?? ''),            // kept as text, so codes like 000123 keep their zeros
      String(p.alt_code ?? ''),
      String(p.description ?? ''),
      Number(p.price) || 0,
      String(p.hsn_no ?? ''),
      String(p.is_blocked || 'N').toUpperCase() === 'Y' ? 'Y' : 'N',
    ];
    if(isManual) r.push(String(p.added_by || ''), p.created_at ? fmtDate(p.created_at) : '');
    rows.push(r);
  }
  const ws = XLSX.utils.aoa_to_sheet(rows);
  // Column widths from the content (capped so long descriptions don't run off)
  ws['!cols'] = header.map((h, c) => {
    let w = h.length;
    for(let i = 1; i < rows.length && i < 3000; i++) w = Math.max(w, String(rows[i][c] ?? '').length);
    return { wch: Math.min(Math.max(w + 2, 10), c === 2 ? 60 : 28) };
  });
  // Price column shown with 2 decimals; the value itself is unchanged
  for(let i = 1; i < rows.length; i++) {
    const cell = ws[XLSX.utils.encode_cell({ r: i, c: 3 })];
    if(cell) cell.z = '#,##0.00';
  }
  ws['!autofilter'] = { ref: ws['!ref'] };
  const wb = XLSX.utils.book_new();
  wb.Props = { Title: sheet.name, Author: 'Siddheshwar Automobile' };
  XLSX.utils.book_append_sheet(wb, ws, excelTabName(sheet.name));
  return wb;
}

async function downloadSheetExcel(id) {
  if(!isAdmin()) return;
  const sheet = S.sheets.find(s => String(s.id) === String(id));
  if(!sheet) { showToast('This sheet no longer exists', 'error'); return; }
  if(_sheetDownloads[sheet.id]) return;
  if(typeof XLSX === 'undefined') { showToast('Excel tools not loaded — check your connection and reload', 'error'); return; }
  _sheetDownloads[sheet.id] = true;
  refreshSheetCards();
  const label = () => document.querySelector(`#sheets-list .shc-btn-dl[data-id="${sheet.id}"] .shc-dl-label`);
  try {
    let res = await fetchAllSheetParts(sheet.id, (got, total) => {
      const l = label(); if(l) l.textContent = `Preparing ${fmt(got)} / ${fmt(total)}`;
    });
    // Someone changed this sheet while it downloaded → read it once more
    if(res.parts.length !== res.expected) {
      res = await fetchAllSheetParts(sheet.id, (got, total) => {
        const l = label(); if(l) l.textContent = `Re-checking ${fmt(got)} / ${fmt(total)}`;
      });
    }
    if(res.parts.length !== res.expected) {
      showNotice({ tone:'danger', icon: ICONS.download, title:'Download stopped',
        body:`Only <strong>${fmt(res.parts.length)}</strong> of <strong>${fmt(res.expected)}</strong> parts could be read, so no file was made (an incomplete file could cause wrong orders).<br/><br/>Check the connection and try again.`,
        button:'OK' });
      return;
    }
    const l = label(); if(l) l.textContent = 'Saving file…';
    await new Promise(r => setTimeout(r, 30)); // let the label paint before the heavy step
    const wb = buildSheetWorkbook(sheet, res.parts);
    const fileName = `${safeFileName(sheet.name)}.xlsx`;
    XLSX.writeFile(wb, fileName, { compression: true });
    logActivity('sheet', 'exported', sheet.id, sheet.name,
      `Downloaded "${sheet.name}" as Excel — ${fmt(res.parts.length)} parts`, null, null);
    showToast(`✓ ${fileName} downloaded — ${fmt(res.parts.length)} parts`);
  } catch(e) {
    if(e && e.code === 'APP_LOCKED') return;
    showToast('Download failed: ' + (e.message || 'check your connection'), 'error');
  } finally {
    delete _sheetDownloads[sheet.id];
    if(S.screen === 'sheets') refreshSheetCards();
  }
}

/* ── RENAME A SHEET (admin) ───────────────────────────────────── */
const _ownSheetRenames = new Set(); // sheet ids this device renamed, until their live event arrives
function cleanSheetName(v) { return String(v || '').replace(/\s+/g, ' ').trim(); }

function renameSheet(id) {
  if(!isAdmin()) return;
  const sheet = S.sheets.find(s => String(s.id) === String(id));
  if(!sheet) { showToast('This sheet no longer exists', 'error'); return; }
  if(sheet.name === MANUAL_SHEET_NAME) { showToast('This sheet holds the manually added parts and keeps its name', 'error'); return; }
  const dlg = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon">${ICONS.pencil}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Rename sheet</div>
        <div class="ui-sheet-sub">${fmt(sheet.part_count||0)} parts · the new name shows on every device</div>
      </div>
    </div>
    <label class="ui-label" for="rn-input">Sheet name</label>
    <div class="ui-field">
      <input id="rn-input" type="text" maxlength="80" autocomplete="off" spellcheck="false" value="${escapeHtml(sheet.name)}" style="font-family:var(--font-body);letter-spacing:0;font-weight:600;"/>
    </div>
    <div class="ui-hint" id="rn-hint" style="margin-top:8px;font-weight:600;">Downloads of this sheet will use this name too.</div>
    <div class="ui-err" id="rn-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-primary" id="rn-save" disabled>${ICONS.check}<span>Save name</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="rn-cancel">Cancel</button>
    </div>`);
  const inp = document.getElementById('rn-input');
  const save = document.getElementById('rn-save');
  const err = document.getElementById('rn-err');
  const problem = (name) => {
    if(!name) return 'Enter a name';
    if(name.toLowerCase() === MANUAL_SHEET_NAME.toLowerCase()) return `"${MANUAL_SHEET_NAME}" is reserved for parts added by hand`;
    const clash = S.sheets.find(s => String(s.id) !== String(sheet.id) && cleanSheetName(s.name).toLowerCase() === name.toLowerCase());
    if(clash) return `Another sheet is already called "${clash.name}"`;
    return '';
  };
  const check = () => {
    const name = cleanSheetName(inp.value);
    const p = name === sheet.name ? '' : problem(name);
    err.textContent = p;
    save.disabled = !!p || name === sheet.name;
    save.querySelector('span').textContent = name === sheet.name ? 'No changes' : 'Save name';
  };
  inp.oninput = check;
  check();
  document.getElementById('rn-cancel').onclick = () => dlg.close();
  const doSave = async () => {
    if(dlg.busy || save.disabled) return;
    const newName = cleanSheetName(inp.value);
    const oldName = sheet.name;
    dlg.busy = true;
    setBtnLoading(save, true, 'Saving…');
    try {
      await loadSheets(); // another admin may have added or renamed a sheet meanwhile
      const p = problem(newName);
      if(p) throw new Error(p);
      if(!S.sheets.some(s => String(s.id) === String(sheet.id))) throw new Error('This sheet was removed on another device');
      _ownSheetRenames.add(String(sheet.id));
      const {data, error} = await sb.from('sheets').update({ name: newName }).eq('id', sheet.id).select();
      if(error) { _ownSheetRenames.delete(String(sheet.id)); throw error; }
      if(!data || data.length !== 1) throw new Error('The sheet could not be found — it may have been removed');
      logActivity('sheet', 'renamed', sheet.id, newName,
        `Renamed sheet "${oldName}" to "${newName}"`, { name: oldName }, { name: newName });
      await loadSheets();
      dlg.busy = false;
      dlg.close();
      if(S.screen === 'sheets') refreshSheetCards();
      showToast(`✓ Renamed to "${newName}"`);
    } catch(e) {
      dlg.busy = false;
      setBtnLoading(save, false);
      if(e && e.code === 'APP_LOCKED') { dlg.close(); return; }
      err.textContent = e.message || 'Could not rename — check your connection and try again.';
    }
  };
  save.onclick = doSave;
  inp.onkeydown = (e) => { if(e.key === 'Enter') doSave(); };
  setTimeout(() => { inp.focus(); inp.select(); }, 50);
}


/* ── ADD PART (manually add a single part to the catalog) ─────
   Manually-added parts are stored as regular rows in the 'parts' table,
   under one auto-created virtual sheet ("Manually Added Parts"). Because
   New Order's search already spans every sheet in S.sheets, anything
   added here becomes searchable/orderable immediately — no extra wiring. */
const MANUAL_SHEET_NAME = 'Manually Added Parts';

// Counts the real number of parts in the database and stores it — instead
// of "old count + 1", which went wrong when two devices added parts at once.
async function syncSheetPartCount(sheetId) {
  try {
    const {count, error} = await sb.from('parts').select('id', {count:'exact', head:true}).eq('sheet_id', sheetId);
    if(error || count == null) return null;
    await sb.from('sheets').update({ part_count: count }).eq('id', sheetId);
    return count;
  } catch(e) { return null; }
}

async function getOrCreateManualSheet() {
  let sheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
  if(sheet) return sheet;
  await loadSheets(); // another device may have created it already
  sheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
  if(sheet) return sheet;
  const {data, error} = await sb.from('sheets').insert([{
    name: MANUAL_SHEET_NAME, part_count: 0, created_at: new Date().toISOString(),
  }]).select().single();
  if(error) { warnIfSchemaIssue('getOrCreateManualSheet', error); throw error; }
  await loadSheets();
  return data;
}

async function loadManualParts() {
  const sheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
  if(!sheet) { S.manualParts = []; return; }
  await loadSheetParts(sheet.id, true); // silent — this is routine background loading, not a user-triggered upload
  S.manualParts = S.sheetsData[sheet.id] || [];
}

// ── Part status: Available / Blocked (same meaning as "Is Blocked" Y/N in Excel) ──
const BAN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/></svg>';

function isPartBlocked(p) { return String(p?.is_blocked || 'N').toUpperCase().trim() === 'Y'; }

function partStatusToggleHTML(id, blocked) {
  return `
  <div class="ps-wrap">
    <div class="ps-toggle ${blocked ? 'is-blocked' : ''}" id="${id}" role="radiogroup" aria-label="Part status" data-blocked="${blocked ? 'Y' : 'N'}">
      <span class="ps-thumb" aria-hidden="true"></span>
      <button type="button" class="ps-opt" role="radio" data-v="N" aria-checked="${!blocked}" tabindex="${blocked ? -1 : 0}">${ICONS.check}<span>Available</span></button>
      <button type="button" class="ps-opt" role="radio" data-v="Y" aria-checked="${blocked}" tabindex="${blocked ? 0 : -1}">${BAN_ICON}<span>Blocked</span></button>
    </div>
    <div class="ps-hint" id="${id}-hint">${partStatusHint(blocked)}</div>
  </div>`;
}

function partStatusHint(blocked) {
  return blocked
    ? 'Shows in <strong class="ps-red">red as Blocked</strong> in search · Excel "Is Blocked" = Y'
    : 'Shows in <strong class="ps-green">green as Available</strong> in search · Excel "Is Blocked" = N';
}

function setPartStatusToggle(id, blocked) {
  const el = document.getElementById(id);
  if(!el) return;
  el.dataset.blocked = blocked ? 'Y' : 'N';
  el.classList.toggle('is-blocked', blocked);
  el.querySelectorAll('.ps-opt').forEach(b => {
    const on = (b.dataset.v === 'Y') === blocked;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
  });
  const hint = document.getElementById(id + '-hint');
  if(hint) hint.innerHTML = partStatusHint(blocked);
}

function bindPartStatusToggle(id, onChange) {
  const el = document.getElementById(id);
  if(!el) return;
  el.querySelectorAll('.ps-opt').forEach(b => {
    b.onclick = () => { setPartStatusToggle(id, b.dataset.v === 'Y'); onChange && onChange(); };
  });
  el.onkeydown = (e) => {
    if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown',' '].includes(e.key)) {
      e.preventDefault();
      const next = e.key === ' ' ? el.dataset.blocked !== 'Y' : (e.key === 'ArrowRight' || e.key === 'ArrowDown');
      setPartStatusToggle(id, next);
      el.querySelector(`.ps-opt[data-v="${next ? 'Y' : 'N'}"]`)?.focus();
      onChange && onChange();
    }
  };
}

function partStatusValue(id) { return document.getElementById(id)?.dataset.blocked === 'Y' ? 'Y' : 'N'; }

// Everything about a part that is saved in the activity log (used to restore it)
function partSnapshot(p) {
  return {
    part_code: p?.part_code || '', alt_code: p?.alt_code || '', description: p?.description || '',
    price: Number(p?.price) || 0, hsn_no: p?.hsn_no || '', is_blocked: isPartBlocked(p) ? 'Y' : 'N',
    sheet_id: p?.sheet_id ?? null, added_by: p?.added_by || '',
  };
}

// Swap one part in this device's copy of a sheet (and its saved cache)
function replaceCachedPart(sheetId, fresh) {
  const list = S.sheetsData[sheetId];
  if(list) {
    const i = list.findIndex(p => p.id === fresh.id);
    if(i >= 0) list[i] = fresh; // new object → its search key is rebuilt too
  }
  try { localStorage.removeItem('po_parts_' + sheetId); } catch(e) {}
  const sh = S.sheets.find(s => s.id === sheetId);
  if(sh && sh.name === MANUAL_SHEET_NAME) S.manualParts = S.sheetsData[sheetId] || [];
}

async function saveNewPart() {
  const code = document.getElementById('np-code').value.trim().toUpperCase();
  const desc = document.getElementById('np-desc').value.trim();
  const price = parseFloat(document.getElementById('np-price').value);
  const alt = document.getElementById('np-alt').value.trim().toUpperCase();
  const hsn = document.getElementById('np-hsn').value.trim();
  const blocked = partStatusValue('np-status');
  const errEl = document.getElementById('np-err');

  if(!code) { errEl.textContent = '⚠ Part code is required'; return; }
  if(!desc) { errEl.textContent = '⚠ Description is required'; return; }
  if(isNaN(price) || price < 0) { errEl.textContent = '⚠ Enter a valid price'; return; }
  errEl.textContent = '';

  const btn = document.getElementById('btn-save-part');
  btn.innerHTML = '<div class="spinner"></div>';
  btn.disabled = true;

  try {
    const manualSheet = await getOrCreateManualSheet();

    // Avoid an accidental duplicate part code within the manual catalog —
    // checked against the database, since another device may have added it.
    const dup = await sb.from('parts').select('id').eq('sheet_id', manualSheet.id).eq('part_code', code).limit(1);
    if((dup.data && dup.data.length) || (S.sheetsData[manualSheet.id]||[]).some(p => p.part_code === code)) {
      errEl.textContent = `⚠ "${code}" is already in Manually Added Parts`;
      btn.innerHTML = '+ Add Part';
      btn.disabled = false;
      return;
    }

    const row = {
      sheet_id: manualSheet.id,
      part_code: code,
      alt_code: alt,
      description: desc,
      price: price,
      hsn_no: hsn,
      is_blocked: blocked,
      created_at: new Date().toISOString(),
    };
    // Who added it is shown to everyone. If the database hasn't got the
    // added_by column yet (setup.sql not re-run), save without it.
    let res = await sb.from('parts').insert([{ ...row, added_by: S.user }]).select().single();
    if(res.error && /added_by/i.test(res.error.message || '')) res = await sb.from('parts').insert([row]).select().single();
    const {data: inserted, error} = res;
    if(error) throw error;

    // Update in-memory + cache immediately so it's searchable this instant
    if(!S.sheetsData[manualSheet.id]) S.sheetsData[manualSheet.id] = [];
    S.sheetsData[manualSheet.id].unshift(inserted);
    try { localStorage.removeItem('po_parts_' + manualSheet.id); } catch(e) {}
    S.manualParts = S.sheetsData[manualSheet.id];

    await syncSheetPartCount(manualSheet.id);
    await loadSheets();

    logActivity('part', 'created', inserted.id, code,
      `Added part "${code}" to catalog — ₹${fmt(price)}${blocked === 'Y' ? ' · Blocked' : ''}`,
      null, partSnapshot({ ...inserted, added_by: inserted.added_by || S.user }));

    showToast(`✓ "${code}" added${blocked === 'Y' ? ' as Blocked' : ''}`);

    // Clear the form for the next entry, keep the screen open
    ['np-code','np-desc','np-alt','np-hsn'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('np-price').value = '';
    setPartStatusToggle('np-status', false); // next part starts as Available
    document.getElementById('np-code').focus();
    renderManualPartsList();
  } catch(e) {
    if(e && e.code === 'APP_LOCKED') return; // the lock popup explains it
    errEl.textContent = '⚠ Save failed: ' + (e.message||'try again');
  } finally {
    btn.innerHTML = '+ Add Part';
    btn.disabled = false;
  }
}

function deleteManualPart(id, code) {
  const manualSheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
  const part = manualSheet ? (S.sheetsData[manualSheet.id]||[]).find(p => p.id === id) : null;
  const by = part && part.added_by ? (part.added_by === S.user ? 'you' : part.added_by) : '';
  const dlg = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon ui-sheet-icon-danger">${ICONS.trash}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Remove ${escapeHtml(code)}?</div>
        <div class="ui-sheet-sub">${escapeHtml(part?.description || 'Manually added part')}${by ? ` · added by ${escapeHtml(by)}` : ''}</div>
      </div>
    </div>
    <ul class="ui-list">
      <li>${ICONS.users}<span>It disappears from <strong>Manually Added Parts</strong> on every device.</span></li>
      <li>${ICONS.search}<span>It can't be found in New Order search any more.</span></li>
      <li>${ICONS.orders}<span>Orders that already have this part keep it.</span></li>
    </ul>
    <div class="ui-err" id="dp-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-danger" id="dp-yes">${ICONS.trash}<span>Remove part</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="dp-no">Cancel</button>
    </div>`);
  document.getElementById('dp-no').onclick = () => dlg.close();
  const yes = document.getElementById('dp-yes');
  yes.onclick = async () => {
    if(dlg.busy) return;
    dlg.busy = true;
    setBtnLoading(yes, true, 'Removing…');
    const ok = await removeManualPart(id, code);
    dlg.busy = false;
    if(ok) dlg.close();
    else { setBtnLoading(yes, false); document.getElementById('dp-err').textContent = 'Could not remove — check your connection and try again.'; }
  };
}

async function removeManualPart(id, code) {
  try {
    const manualSheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
    const fullPart = manualSheet ? (S.sheetsData[manualSheet.id]||[]).find(p => p.id === id) : null;
    const {error} = await sb.from('parts').delete().eq('id', id);
    if(error) throw error;

    if(manualSheet) {
      S.sheetsData[manualSheet.id] = (S.sheetsData[manualSheet.id]||[]).filter(p => p.id !== id);
      S.manualParts = S.sheetsData[manualSheet.id];
      try { localStorage.removeItem('po_parts_' + manualSheet.id); } catch(e) {}
      await syncSheetPartCount(manualSheet.id);
      await loadSheets();
      logActivity('part', 'deleted', id, code,
        `Removed part "${code}" from catalog`,
        partSnapshot({ ...(fullPart || {}), part_code: fullPart?.part_code || code, sheet_id: manualSheet.id }), null);
    }

    showToast(`Removed "${code}"`);
    renderManualPartsList();
    return true;
  } catch(e) {
    if(e && e.code === 'APP_LOCKED') return true; // the lock popup explains it
    return false;
  }
}

function manualPartsListHTML() {
  const parts = S.manualParts || [];
  if(parts.length === 0) {
    return `<div class="empty-state" style="padding:28px 16px;">
      <div style="font-size:38px;margin-bottom:8px;">📭</div>
      <div class="empty-sub">No parts added manually yet</div>
    </div>`;
  }
  // Newest first, the same on every device (ids grow with each new part)
  const sorted = [...parts].sort((a, b) => (Number(b.id) || 0) - (Number(a.id) || 0));
  return sorted.map((p,i) => {
    const blocked = isPartBlocked(p);
    return `
    <div class="manual-part-row mp-row ${blocked ? 'mp-blocked' : 'mp-ok'}" data-id="${p.id}" style="animation:fadeUp .3s ${Math.min(i*0.03,0.3)}s both;">
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
          <span class="sugg-code" style="font-size:15px;">${escapeHtml(p.part_code)}</span>
          <span class="mp-status ${blocked ? 'is-blocked' : ''}">${blocked ? BAN_ICON + 'Blocked' : ICONS.check + 'Available'}</span>
          ${p.alt_code ? `<span style="font-size:11px;color:#15803D;font-weight:700;background:#DCFCE7;padding:2px 9px;border-radius:20px;">🔄 ${escapeHtml(p.alt_code)}</span>` : ''}
        </div>
        <div style="font-size:13.5px;color:#555A75;">${escapeHtml(p.description||'-')}${p.hsn_no ? ` <span class="mp-hsn">· HSN ${escapeHtml(p.hsn_no)}</span>` : ''}</div>
        ${(p.added_by || p.created_at) ? `<div class="mp-by">${ICONS.user}<span>${p.added_by ? (p.added_by === S.user ? 'Added by you' : `Added by <strong>${escapeHtml(p.added_by)}</strong>`) : 'Added'}${p.created_at ? ` · ${timeAgo(p.created_at)}` : ''}</span></div>` : ''}
      </div>
      <div class="mp-side">
        <div style="font-family:var(--font-mono);font-weight:700;color:#0D8A7C;font-size:15px;">₹${fmt(p.price)}</div>
        <div class="mp-actions">
          <button type="button" class="mp-btn mp-edit" data-id="${p.id}" title="Edit this part">${ICONS.pencil}<span>Edit</span></button>
          <button type="button" class="mp-btn mp-del manual-part-del" data-id="${p.id}" data-code="${escapeHtml(p.part_code)}" title="Remove this part">${ICONS.trash}<span>Remove</span></button>
        </div>
      </div>
    </div>`;
  }).join('');
}

function renderManualPartsList() {
  const el = document.getElementById('manual-parts-list');
  if(!el) return;
  el.innerHTML = manualPartsListHTML();
  const badge = document.querySelector('.ap-count-badge');
  if(badge) badge.textContent = (S.manualParts || []).length;
  el.querySelectorAll('.manual-part-del').forEach(b => {
    b.onclick = () => deleteManualPart(Number(b.dataset.id), b.dataset.code);
  });
  el.querySelectorAll('.mp-edit').forEach(b => {
    b.onclick = () => editManualPart(Number(b.dataset.id));
  });
}

// ── EDIT A MANUALLY ADDED PART ─────────────────────────────────
function editManualPart(id) {
  const sheet = S.sheets.find(s => s.name === MANUAL_SHEET_NAME);
  const part = sheet ? (S.sheetsData[sheet.id] || []).find(p => p.id === id) : null;
  if(!sheet || !part) { showToast('This part no longer exists', 'error'); renderManualPartsList(); return; }
  const before = partSnapshot(part);
  const priceStr = String(Number(part.price) || 0);

  const dlg = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon">${ICONS.pencil}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Edit part</div>
        <div class="ui-sheet-sub">${escapeHtml(part.part_code)} · changes show on every device</div>
      </div>
    </div>
    <div class="ep-grid">
      <div class="ep-full">
        <label class="ui-label" for="ep-code">Part code <span class="ap-req">*</span></label>
        <div class="ui-field"><input id="ep-code" type="text" autocomplete="off" spellcheck="false" maxlength="60" value="${escapeHtml(part.part_code)}"/></div>
      </div>
      <div class="ep-full">
        <label class="ui-label" for="ep-desc">Description <span class="ap-req">*</span></label>
        <div class="ui-field"><input id="ep-desc" type="text" autocomplete="off" maxlength="200" value="${escapeHtml(part.description || '')}" class="ep-text"/></div>
      </div>
      <div>
        <label class="ui-label" for="ep-price">Price (₹) <span class="ap-req">*</span></label>
        <div class="ui-field"><input id="ep-price" type="number" inputmode="decimal" min="0" step="any" value="${escapeHtml(priceStr)}"/></div>
      </div>
      <div>
        <label class="ui-label" for="ep-hsn">HSN code</label>
        <div class="ui-field"><input id="ep-hsn" type="text" autocomplete="off" maxlength="20" placeholder="Optional" value="${escapeHtml(part.hsn_no || '')}"/></div>
      </div>
      <div class="ep-full">
        <label class="ui-label" for="ep-alt">Alt part code</label>
        <div class="ui-field"><input id="ep-alt" type="text" autocomplete="off" spellcheck="false" maxlength="60" placeholder="Optional" value="${escapeHtml(part.alt_code || '')}"/></div>
      </div>
      <div class="ep-full">
        <label class="ui-label">Status</label>
        ${partStatusToggleHTML('ep-status', isPartBlocked(part))}
      </div>
    </div>
    <div class="ui-err" id="ep-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-primary" id="ep-save" disabled>${ICONS.check}<span>No changes</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="ep-cancel">Cancel</button>
    </div>`);

  const $ = (x) => document.getElementById(x);
  const read = () => ({
    part_code: $('ep-code').value.trim().toUpperCase(),
    description: $('ep-desc').value.trim(),
    priceRaw: $('ep-price').value.trim(),
    price: parseFloat($('ep-price').value),
    hsn_no: $('ep-hsn').value.trim(),
    alt_code: $('ep-alt').value.trim().toUpperCase(),
    is_blocked: partStatusValue('ep-status'),
  });
  const changedKeys = (v) => ['part_code','description','price','hsn_no','alt_code','is_blocked']
    .filter(k => k === 'price' ? Number(v.price) !== Number(before.price) : String(v[k]) !== String(before[k]));
  const problem = (v) => {
    if(!v.part_code) return 'Part code is required';
    if(!v.description) return 'Description is required';
    if(v.priceRaw === '' || isNaN(v.price) || v.price < 0) return 'Enter a valid price';
    if(v.part_code !== before.part_code && (S.sheetsData[sheet.id] || []).some(p => p.id !== id && p.part_code === v.part_code))
      return `"${v.part_code}" is already in Manually Added Parts`;
    return '';
  };
  const save = $('ep-save');
  const check = () => {
    const v = read();
    const p = problem(v);
    const n = changedKeys(v).length;
    $('ep-err').textContent = p;
    save.disabled = !!p || n === 0;
    save.querySelector('span').textContent = n === 0 ? 'No changes' : 'Save changes';
  };
  ['ep-code','ep-desc','ep-price','ep-hsn','ep-alt'].forEach(x => { $(x).oninput = check; });
  bindPartStatusToggle('ep-status', check);
  $('ep-cancel').onclick = () => dlg.close();

  const doSave = async () => {
    if(dlg.busy || save.disabled) return;
    const v = read();
    const keys = changedKeys(v);
    if(problem(v) || !keys.length) return;
    dlg.busy = true;
    setBtnLoading(save, true, 'Saving…');
    try {
      if(v.part_code !== before.part_code) {
        // checked in the database too — another device may have added that code
        const dup = await sb.from('parts').select('id').eq('sheet_id', sheet.id).eq('part_code', v.part_code).limit(5);
        if(dup.error) throw dup.error;
        if((dup.data || []).some(r => r.id !== id)) throw new Error(`"${v.part_code}" is already in Manually Added Parts`);
      }
      const patch = {
        part_code: v.part_code, description: v.description, price: v.price,
        hsn_no: v.hsn_no, alt_code: v.alt_code, is_blocked: v.is_blocked,
      };
      const {data, error} = await sb.from('parts').update(patch).eq('id', id).select();
      if(error) throw error;
      if(!data || data.length !== 1) throw new Error('This part was removed on another device');
      const fresh = data[0];
      replaceCachedPart(sheet.id, fresh);
      await syncSheetPartCount(sheet.id); // tells every device to refresh this sheet
      await loadSheets();

      const label = { part_code:'code', description:'description', price:'price', hsn_no:'HSN', alt_code:'alt code', is_blocked:'status' };
      const show = (k, x) => k === 'price' ? '₹' + fmt(x) : k === 'is_blocked' ? (x === 'Y' ? 'Blocked' : 'Available') : (x ? String(x) : '—');
      logActivity('part', 'updated', id, fresh.part_code,
        `Edited part "${fresh.part_code}": ` + keys.map(k => `${label[k]} ${show(k, before[k])} → ${show(k, k === 'price' ? v.price : v[k])}`).join(', '),
        before, partSnapshot(fresh));

      dlg.busy = false;
      dlg.close();
      renderManualPartsList();
      const row = document.querySelector(`#manual-parts-list .mp-row[data-id="${id}"]`);
      if(row) { row.classList.add('mp-flash'); setTimeout(() => row.classList.remove('mp-flash'), 1200); }
      showToast(`✓ "${fresh.part_code}" updated`);
    } catch(e) {
      dlg.busy = false;
      setBtnLoading(save, false);
      if(e && e.code === 'APP_LOCKED') { dlg.close(); return; }
      $('ep-err').textContent = e.message || 'Could not save — check your connection and try again.';
    }
  };
  save.onclick = doSave;
  dlg.overlay.addEventListener('keydown', (e) => { if(e.key === 'Enter' && e.target.tagName === 'INPUT') doSave(); });
  setTimeout(() => $('ep-desc').focus(), 60);
}

function renderAddPart() {
  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('📝 Add Part', 'Add a part directly to the catalog — no Excel needed')}
    <div class="px-16 mt-16 fade-up addpart-wrap">

      <div class="addpart-grid">

        <div class="ap-card">
          <div class="ap-card-head">
            <div class="ap-card-icon" style="background:linear-gradient(135deg,#4B3FD1,#382EA8);">${ICONS.barcode}</div>
            <div>
              <div class="ap-card-title">Part Details</div>
              <div class="ap-card-sub">Fields marked <span class="ap-req">*</span> are required</div>
            </div>
          </div>

          <label class="ap-label">PART CODE <span class="ap-req">*</span></label>
          <div class="input-wrap ap-input" style="margin-bottom:16px;">
            <span class="ap-icon-badge" style="background:#EEEDFD;color:#4B3FD1;">${ICONS.barcode}</span>
            <input id="np-code" type="text" placeholder="e.g. 300123281A" autocomplete="off"/>
          </div>

          <label class="ap-label">DESCRIPTION <span class="ap-req">*</span></label>
          <div class="input-wrap ap-input" style="margin-bottom:16px;">
            <span class="ap-icon-badge" style="background:#F0FDF4;color:#16A34A;">${ICONS.text}</span>
            <input id="np-desc" type="text" placeholder="e.g. Oil Filter Element" autocomplete="off"/>
          </div>

          <label class="ap-label">PRICE (₹) <span class="ap-req">*</span></label>
          <div class="input-wrap ap-input" style="margin-bottom:16px;">
            <span class="ap-icon-badge" style="background:#FFFBEB;color:#B45309;">₹</span>
            <input id="np-price" type="number" inputmode="decimal" placeholder="e.g. 450" autocomplete="off"/>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:6px;">
            <div>
              <label class="ap-label">ALT PART CODE</label>
              <div class="input-wrap ap-input">
                <span class="ap-icon-badge" style="background:#E6F7F5;color:#0F9C8C;">${ICONS.swap}</span>
                <input id="np-alt" type="text" placeholder="Optional" autocomplete="off"/>
              </div>
            </div>
            <div>
              <label class="ap-label">HSN CODE</label>
              <div class="input-wrap ap-input">
                <span class="ap-icon-badge" style="background:#F6F7FC;color:#6B7090;">${ICONS.hash}</span>
                <input id="np-hsn" type="text" placeholder="Optional" autocomplete="off"/>
              </div>
            </div>
          </div>

          <label class="ap-label" style="margin-top:14px;">STATUS</label>
          ${partStatusToggleHTML('np-status', false)}

          <div id="np-err" style="color:#DC2626;font-size:13px;min-height:18px;margin:10px 0 4px;font-weight:600;"></div>
          <button id="btn-save-part" class="ap-save-btn">
            <span style="font-size:18px;">＋</span> Add Part
          </button>
        </div>

        <div class="ap-card ap-list-card">
          <div class="ap-card-head" style="margin-bottom:14px;">
            <div class="ap-card-icon" style="background:linear-gradient(135deg,#0F9C8C,#0B7A6E);">${ICONS.list}</div>
            <div style="flex:1;min-width:0;">
              <div class="ap-card-title">Manually Added Parts</div>
              <div class="ap-card-sub">Shared with everyone · searchable in New Order</div>
            </div>
            <span class="ap-count-badge">${(S.manualParts||[]).length}</span>
          </div>
          <div class="flex-col gap-10 scroll-panel" id="manual-parts-list">
            ${manualPartsListHTML()}
          </div>
        </div>

      </div>
    </div>
    ${renderTabBar()}
  </div>`;

  document.getElementById('btn-save-part').onclick = saveNewPart;
  bindPartStatusToggle('np-status');
  document.getElementById('np-code').focus();
  renderManualPartsList();
  bindTabs();
}




/* ── ACCOUNT ────────────────────────────────────────────────── */
// Builds just the inner rows of the activity log list — shared by the full
// Account render and by the live realtime patch below, so they never drift.
const LOG_FILTERS = [
  ['all', 'All'], ['order', 'Orders'], ['user', 'Users'], ['sheet', 'Sheets & parts'], ['device', 'Logins & devices'],
];
function filteredActivityLog() {
  const f = S.logFilter || 'all';
  const list = S.activityLog || [];
  if(f === 'all') return list;
  if(f === 'sheet') return list.filter(l => l.entity_type === 'sheet' || l.entity_type === 'part');
  return list.filter(l => l.entity_type === f);
}

function skeletonRowsHTML(count) {
  return Array.from({length: count}, () => `
    <div class="dv-row" aria-hidden="true">
      <div class="skel" style="width:42px;height:42px;border-radius:12px;flex-shrink:0;"></div>
      <div style="flex:1;"><div class="skel skel-line" style="width:55%;"></div><div class="skel skel-line" style="width:35%;margin-top:8px;"></div></div>
    </div>`).join('');
}

function activityLogListHTML() {
  if(!S.logLoaded && !(S.activityLog || []).length) return skeletonRowsHTML(4);
  const list = filteredActivityLog();
  if(list.length === 0) {
    return `<div class="ad-empty">
               <div class="ad-empty-icon">${ICONS.history}</div>
               <div class="ad-empty-title">${(S.logFilter||'all') === 'all' ? 'No activity yet' : 'Nothing here yet'}</div>
               <div class="ad-empty-sub">${(S.logFilter||'all') === 'all' ? 'Changes from the last 30 days appear here.' : 'No changes of this type in the last 30 days.'}</div>
             </div>`;
  }
  return list.map((l,i) => {
    const meta = ACTIVITY_META[l.action] || {icon:'•',color:'#6B7090',bg:'#F6F7FC',label:l.action};
    const restorable = isRestorable(l);
    const noRestoreReason =
      (l.entity_type==='order' && (l.action==='updated'||l.action==='renamed')) ? 'order deleted since' :
      (l.entity_type==='sheet' && l.action==='uploaded') ? 'sheet removed since' :
      (l.entity_type==='sheet' && l.action==='removed') ? 'bulk data — no restore' :
      (l.entity_type==='device' && l.action==='password_changed') ? 'not stored, for security' :
      (l.entity_type==='device' && l.action==='username_changed') ? 'old login system' :
      (l.entity_type==='user') ? 'manage in Users' :
      'no restore';
    return `
    <div class="log-row" style="animation:fadeUp .3s ${Math.min(i*0.03,0.3)}s both;">
      <div class="log-icon" style="background:${meta.bg};color:${meta.color};">${meta.icon}</div>
      <div style="flex:1;min-width:0;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span style="font-size:11px;font-weight:700;color:${meta.color};background:${meta.bg};padding:2px 9px;border-radius:20px;">${meta.label}</span>
          <span style="font-size:11px;color:#9A9EB8;font-weight:500;">${timeAgo(l.created_at)}</span>
          ${l.user_name ? `<span style="font-size:10.5px;font-weight:700;color:#0F766E;background:#F0FDFA;padding:2px 9px;border-radius:20px;white-space:nowrap;">👤 ${escapeHtml(l.user_name)}</span>` : ''}
          ${l.device_name ? `<span style="font-size:10.5px;font-weight:700;color:#0F9C8C;background:#E6F7F5;padding:2px 9px;border-radius:20px;white-space:nowrap;">📱 ${escapeHtml(l.device_name)}</span>` : ''}
        </div>
        <div style="font-size:14px;color:#2A2850;font-weight:500;margin-top:6px;line-height:1.5;">${escapeHtml(l.description||l.entity_name||'')}</div>
      </div>
      ${restorable
        ? `<button class="log-restore-btn" data-id="${l.id}">${l.entity_type==='sheet'&&l.action==='uploaded' ? '↺ Undo Upload' : '↺ Restore'}</button>`
        : `<span style="font-size:11px;color:#CFD2E3;font-style:italic;flex-shrink:0;white-space:nowrap;">${noRestoreReason}</span>`}
    </div>`;
  }).join('');
}

function bindActivityLogButtons() {
  // Scoped to the log list — other sections reuse this button style and must
  // keep their own click handlers (this used to break Admin → Users buttons).
  document.querySelectorAll('#activity-log-list .log-restore-btn').forEach(b => {
    b.onclick = () => {
      const log = S.activityLog.find(l => l.id == b.dataset.id);
      if(log) restoreActivity(log);
    };
  });
}

// Live-sync patch: rewrites only the log list when a change arrives from
// another device. Never touches the rest of the Account screen, so an
// in-progress username/password edit on this device is never disturbed.
function refreshActivityLogUI() {
  const list = document.getElementById('activity-log-list');
  if(!list) return; // Account screen isn't open on this device right now
  list.innerHTML = activityLogListHTML();
  bindActivityLogButtons();
}

async function loadDeviceSessions() {
  try {
    const {data, error} = await sb.from('device_sessions').select('*').order('last_seen_at', {ascending:false});
    if(!error && data) {
      S.deviceSessions = data;
      S.devicesLoaded = true;
    } else {
      S.deviceSessions = [];
      warnIfSchemaIssue('loadDeviceSessions', error);
    }
  } catch(e) {
    S.deviceSessions = [];
    warnIfSchemaIssue('loadDeviceSessions', e);
  }
}

async function revokeDevice(deviceId, deviceName) {
  if(!confirm(`Sign out "${deviceName}"?\n\nThey'll be signed out within moments and will need to log in again.`)) return;
  try {
    const {error} = await sb.from('device_sessions').update({ revoked: true, revoked_at: new Date().toISOString() }).eq('device_id', deviceId);
    if(error) throw error;
    logActivity('device', 'signedout', null, deviceName,
      `Signed out device "${deviceName}"`, { device_id: deviceId }, null);
    showToast(`✓ "${deviceName}" signed out`);
    await Promise.all([loadDeviceSessions(), loadActivityLog()]);
    refreshDeviceListUI();
    refreshActivityLogUI();
  } catch(e) {
    showToast('Failed to sign out device', 'error');
  }
}

// A device counts as "online" if it's heartbeated in the last 90s (heartbeat
// interval is 30s, so 90s comfortably covers one missed beat before we call it stale).
function deviceListHTML() {
  if(!S.devicesLoaded && !(S.deviceSessions || []).length) return skeletonRowsHTML(3);
  const list = (S.deviceSessions||[]).filter(d => !d.revoked);
  if(list.length === 0) {
    return `<div class="ad-empty"><div class="ad-empty-icon">${ICONS.device}</div><div class="ad-empty-title">No devices signed in</div><div class="ad-empty-sub">Phones and computers appear here after they log in.</div></div>`;
  }
  const sorted = list.slice().sort((a,b) => new Date(b.last_seen_at) - new Date(a.last_seen_at));
  return sorted.map(d => {
    const isThisDevice = d.device_id === DEVICE_ID;
    const online = (Date.now() - new Date(d.last_seen_at).getTime()) < 90000;
    return `
    <div class="dv-row ${online ? 'is-online' : ''}">
      <div class="dv-icon">${ICONS.device}<span class="dv-dot"></span></div>
      <div class="dv-main">
        <div class="dv-name">${escapeHtml(d.device_name)}${isThisDevice ? ` <span class="ad-chip ad-chip-indigo">This device</span>` : ''}</div>
        <div class="dv-meta">${online ? '<strong class="dv-online">Online now</strong>' : 'Last seen ' + timeAgo(d.last_seen_at)}${d.user_name ? ` · ${escapeHtml(d.user_name)}` : ''}</div>
      </div>
      ${!isThisDevice ? `<button type="button" class="device-remove-btn" data-id="${escapeHtml(d.device_id)}" data-name="${escapeHtml(d.device_name)}">Sign out</button>` : ''}
    </div>`;
  }).join('');
}

function bindDeviceListButtons() {
  document.querySelectorAll('#device-list .device-remove-btn').forEach(b => {
    b.onclick = () => revokeDevice(b.dataset.id, b.dataset.name);
  });
}

function refreshDeviceListUI() {
  refreshAdminMetrics();
  const list = document.getElementById('device-list');
  if(!list) return;
  list.innerHTML = deviceListHTML();
  bindDeviceListButtons();
}

async function exportActivityLogExcel() {
  topLoader(true);
  let all = [];
  try {
    let from = 0;
    while(true) {
      const {data, error} = await sb.from('activity_log')
        .select('created_at,action,entity_type,entity_name,description,user_name,device_name')
        .order('created_at', {ascending:false}).range(from, from + 999);
      if(error) throw error;
      all = all.concat(data || []);
      if(!data || data.length < 1000) break;
      from += 1000;
    }
  } catch(e) {
    all = S.activityLog || []; // fall back to what's on screen
  } finally {
    topLoader(false);
  }
  if(all.length === 0) { showToast('No activity to export'); return; }
  const rows = all.map(l => ({
    'Timestamp': new Date(l.created_at).toLocaleString('en-IN'),
    'Action': (ACTIVITY_META[l.action]||{label:l.action}).label,
    'Entity Type': l.entity_type,
    'Entity Name': l.entity_name || '',
    'Description': l.description || '',
    'User': l.user_name || '',
    'Device': l.device_name || 'Unknown device',
  }));
  const ws = XLSX.utils.json_to_sheet(rows);
  ws['!cols'] = [{wch:20},{wch:16},{wch:12},{wch:24},{wch:52},{wch:16},{wch:26}];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Activity Log');
  XLSX.writeFile(wb, `${safeFileName('activity-log-' + new Date().toISOString().slice(0,10))}.xlsx`);
  showToast('✓ Activity log exported');
}

/* ── STORAGE USAGE (live, from Supabase) ──────────────────────
   Requires the get_table_sizes()/get_db_size() RPC functions — run the
   latest setup.sql once. Real on-disk bytes, not an estimate: pg_database_size
   and pg_total_relation_size are exact Postgres system figures.        ── */
const SUPABASE_FREE_CAP_MB = 500; // Supabase Free plan database storage cap

let _storageStats = null; // { totalBytes, tables: [{table_name, size_bytes}] }

async function loadStorageStats() {
  _storageTried = true;
  try {
    const [dbRes, tablesRes] = await Promise.all([
      sb.rpc('get_db_size'),
      sb.rpc('get_table_sizes'),
    ]);
    if(dbRes.error || tablesRes.error) {
      warnIfSchemaIssue('loadStorageStats', dbRes.error || tablesRes.error);
      _storageStats = null;
      return;
    }
    _storageStats = {
      totalBytes: dbRes.data || 0,
      tables: (tablesRes.data || []).slice().sort((a,b) => b.size_bytes - a.size_bytes),
    };
  } catch(e) {
    _storageStats = null;
  }
}

function fmtBytes(bytes) {
  const mb = bytes / (1024*1024);
  if(mb >= 1024) return (mb/1024).toFixed(2) + ' GB';
  if(mb < 1) return (bytes/1024).toFixed(0) + ' KB';
  return mb.toFixed(mb < 10 ? 2 : 1) + ' MB';
}

const STORAGE_TABLE_META = {
  sheets:          {label:'Sheets',       color:'#7468F0', icon:'📄'},
  parts:           {label:'Parts',        color:'#0F9C8C', icon:'🔩'},
  orders:          {label:'Orders',       color:'#F59E0B', icon:'📦'},
  activity_log:    {label:'Activity Log', color:'#4B3FD1', icon:'🕐'},
  device_sessions: {label:'Devices',      color:'#EC4899', icon:'📱'},
};

// Donut chart: a drop-shadow filter + gradient fill on the used arc gives it
// a subtle layered/3D pop without needing a canvas or chart library.
function storageDonutSVG(pct) {
  const cx=60, cy=60, r=50, donut=32;
  const clamped = Math.max(0, Math.min(100, pct));
  const defs = `<defs>
      <filter id="dshadow" x="-40%" y="-40%" width="180%" height="180%">
        <feDropShadow dx="0" dy="3" stdDeviation="4" flood-color="#2A2850" flood-opacity="0.22"/>
      </filter>
      <linearGradient id="usedGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#7468F0"/>
        <stop offset="100%" stop-color="#382EA8"/>
      </linearGradient>
    </defs>`;
  const label = `<text x="${cx}" y="${cy-1}" text-anchor="middle" font-family="var(--font-display)" font-size="18" font-weight="800" fill="#1B1940">${clamped<1?'<1':Math.round(clamped)}%</text>
    <text x="${cx}" y="${cy+15}" text-anchor="middle" font-size="8" font-weight="700" fill="#9A9EB8" letter-spacing="1.5">USED</text>`;

  if(clamped <= 0.05 || clamped >= 99.95) {
    const fill = clamped >= 99.95 ? 'url(#usedGrad)' : '#E0DDFB';
    return `<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%;">
      ${defs}
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" filter="url(#dshadow)"/>
      <circle cx="${cx}" cy="${cy}" r="${donut}" fill="#fff"/>
      ${label}
    </svg>`;
  }

  const large = clamped > 50 ? 1 : 0;
  const rad = (clamped/100) * 2*Math.PI;
  const x = cx + r*Math.sin(rad);
  const y = cy - r*Math.cos(rad);

  return `<svg viewBox="0 0 120 120" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%;">
    ${defs}
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="#E0DDFB" filter="url(#dshadow)"/>
    <path d="M${cx},${cy-r} A${r},${r} 0 ${large},1 ${x},${y} L${cx},${cy} Z" fill="url(#usedGrad)"/>
    <circle cx="${cx}" cy="${cy}" r="${donut}" fill="#fff"/>
    ${label}
  </svg>`;
}

let _storageTried = false;
function storageCardBodyHTML() {
  if(!_storageStats && !_storageTried) {
    return `<div style="display:flex;gap:22px;align-items:center;" aria-hidden="true"><div class="skel" style="width:120px;height:120px;border-radius:50%;"></div><div style="flex:1;"><div class="skel skel-line" style="width:70%;"></div><div class="skel skel-line" style="width:50%;margin-top:10px;"></div></div></div>`;
  }
  if(!_storageStats) {
    return `<div class="empty-state" style="padding:20px 16px;">
      <div style="font-size:32px;margin-bottom:6px;">💾</div>
      <div class="empty-sub">Couldn't load live storage stats — re-run the latest setup.sql for this feature</div>
    </div>`;
  }
  const capBytes = SUPABASE_FREE_CAP_MB * 1024 * 1024;
  const usedPct = (_storageStats.totalBytes / capBytes) * 100;
  const freeBytes = Math.max(0, capBytes - _storageStats.totalBytes);

  const tableRows = _storageStats.tables.map(t => {
    const meta = STORAGE_TABLE_META[t.table_name] || {label:t.table_name, color:'#9A9EB8', icon:'📦'};
    const pctOfTotal = _storageStats.totalBytes > 0 ? (t.size_bytes / _storageStats.totalBytes) * 100 : 0;
    return `
    <div style="display:flex;align-items:center;gap:10px;padding:8px 0;">
      <span style="width:9px;height:9px;border-radius:50%;background:${meta.color};flex-shrink:0;"></span>
      <span style="flex:1;font-size:13px;color:#3D4163;font-weight:600;">${meta.icon} ${meta.label}</span>
      <span style="font-size:12px;color:#9A9EB8;font-weight:600;">${pctOfTotal.toFixed(1)}%</span>
      <span style="font-size:13px;color:#1B1940;font-weight:700;min-width:64px;text-align:right;">${fmtBytes(t.size_bytes)}</span>
    </div>`;
  }).join('');

  const level = usedPct >= 90 ? 'critical' : usedPct >= 70 ? 'warning' : 'ok';
  const levelStyle = {
    ok:       {bg:'#F0FDF4', border:'#BBF7D0', text:'#16A34A', msg:'✓ Plenty of space available.'},
    warning:  {bg:'#FFFBEB', border:'#FEF3C7', text:'#B45309', msg:'⚠️ Storage is filling up — keep an eye on it.'},
    critical: {bg:'#FEF2F2', border:'#FECACA', text:'#DC2626', msg:'⚠️ Storage is almost full — clear old sheets/orders or upgrade your plan.'},
  }[level];

  return `
    <div style="display:flex;gap:22px;align-items:center;flex-wrap:wrap;">
      <div style="width:120px;height:120px;flex-shrink:0;">${storageDonutSVG(usedPct)}</div>
      <div style="flex:1;min-width:170px;">
        <div style="display:flex;justify-content:space-between;margin-bottom:6px;">
          <span style="font-size:13px;color:#6B7090;font-weight:600;">Used</span>
          <span style="font-size:13px;color:#1B1940;font-weight:700;">${fmtBytes(_storageStats.totalBytes)}</span>
        </div>
        <div style="display:flex;justify-content:space-between;">
          <span style="font-size:13px;color:#6B7090;font-weight:600;">Free</span>
          <span style="font-size:13px;color:#1B1940;font-weight:700;">${fmtBytes(freeBytes)}</span>
        </div>
      </div>
    </div>
    <div style="margin-top:16px;padding:10px 14px;background:${levelStyle.bg};border:1.5px solid ${levelStyle.border};border-radius:10px;font-size:12.5px;color:${levelStyle.text};font-weight:600;">
      ${levelStyle.msg}
    </div>
    <div style="margin-top:16px;border-top:1px solid #F0F1F8;padding-top:12px;">
      <div style="font-size:11px;font-weight:700;color:#9A9EB8;letter-spacing:1.2px;margin-bottom:2px;">BREAKDOWN BY TABLE</div>
      ${tableRows}
    </div>`;
}

// Live-sync patch: called whenever orders/sheets/log/devices change while
// Account is open, so the chart updates within seconds without a full re-render.
function refreshStorageCardUI() {
  refreshAdminMetrics();
  const el = document.getElementById('storage-card-body');
  if(!el) return;
  el.innerHTML = storageCardBodyHTML();
}

function renderAccount() {
  const name = S.user || 'User';
  const now = new Date();
  const mine = isAdmin() ? S.orders.filter(o => o.created_by === S.user) : S.orders;
  const month = mine.filter(o => { const d = new Date(o.created_at); return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); });
  const sum = arr => arr.reduce((s,o) => s + (parseFloat(o.total) || 0), 0);
  const since = parseInt(localStorage.getItem('po_session_time') || '0');
  const sinceTxt = since ? new Date(since).toLocaleString('en-IN', { day:'numeric', month:'short', hour:'numeric', minute:'2-digit' }) : '—';
  const netOk = _netStatus === 'online';
  const dbTxt = _dbStatus === 'connected' ? 'Connected' : _dbStatus === 'checking' ? 'Checking…' : 'Unreachable';

  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('Profile', 'Your account')}
    <div class="pf-wrap">

      <section class="pf-hero">
        <div class="pf-avatar">${escapeHtml(name.charAt(0).toUpperCase())}</div>
        <div class="pf-hero-text">
          <h1 class="pf-name">${escapeHtml(name)}</h1>
          <div class="pf-role">
            <span class="ad-chip ${isAdmin() ? 'ad-chip-on-dark-indigo' : 'ad-chip-on-dark'}">${isAdmin() ? ICONS.admin + 'Administrator' : ICONS.user + 'Parts Manager'}</span>
            <span class="pf-org">Siddheshwar Automobile</span>
          </div>
        </div>
      </section>

      <section class="pf-stats">
        <button type="button" class="pf-stat" onclick="S.historyUser='${isAdmin() ? escapeHtml(S.user) : ''}';S.historySearch='';setScreen('history')">
          <span class="pf-stat-v">${mine.length}</span><span class="pf-stat-l">${isAdmin() ? 'My orders' : 'Orders'}</span>
        </button>
        <div class="pf-stat"><span class="pf-stat-v pf-money">₹${fmt(sum(month))}</span><span class="pf-stat-l">This month</span></div>
        <div class="pf-stat"><span class="pf-stat-v pf-money">₹${fmt(sum(mine))}</span><span class="pf-stat-l">All time</span></div>
      </section>

      ${isAdmin() ? `
      <button type="button" class="pf-admin-link" onclick="setScreen('admin')">
        <span class="pf-admin-icon">${ICONS.admin}</span>
        <span class="pf-admin-text"><strong>Admin panel</strong><em>${(S.users||[]).length || ''} ${(S.users||[]).length ? 'users · ' : ''}devices, activity and storage</em></span>
        <span class="pf-chev">${ICONS.chevron}</span>
      </button>` : ''}

      <section class="pf-card">
        <h2 class="pf-card-title">This device</h2>
        <div class="pf-row"><span class="pf-row-icon">${ICONS.device}</span><span class="pf-row-l">Device</span><span class="pf-row-v">${escapeHtml(DEVICE_NAME)}</span></div>
        <div class="pf-row"><span class="pf-row-icon">${ICONS.wifi}</span><span class="pf-row-l">Network</span>
          <span class="pf-row-v"><span class="status-dot net-dot ${netOk ? 'dot-green' : 'dot-red'}"></span><span id="acc-net-label">${netOk ? 'Online' : 'Offline'}</span></span></div>
        <div class="pf-row"><span class="pf-row-icon">${ICONS.database}</span><span class="pf-row-l">Database</span>
          <span class="pf-row-v"><span class="status-dot db-dot ${_dbStatus==='connected'?'dot-green':_dbStatus==='checking'?'dot-amber':'dot-red'}"></span><span id="acc-db-label">${dbTxt}</span></span></div>
        <div class="pf-row"><span class="pf-row-icon">${ICONS.history}</span><span class="pf-row-l">Signed in</span><span class="pf-row-v">${sinceTxt}</span></div>
      </section>

      <section class="pf-card">
        <h2 class="pf-card-title">Login & security</h2>
        ${isAdmin() ? `
        <button type="button" class="pf-action" onclick="adminSetPassword(S.user)">
          <span class="pf-row-icon">${ICONS.key}</span><span class="pf-action-text"><strong>Change my password</strong><em>Your other devices will need to log in again</em></span><span class="pf-chev">${ICONS.chevron}</span>
        </button>
        <button type="button" class="pf-action" onclick="S.adminTab='users';setScreen('admin')">
          <span class="pf-row-icon">${ICONS.users}</span><span class="pf-action-text"><strong>Manage users</strong><em>Add staff, reset passwords, rename or disable</em></span><span class="pf-chev">${ICONS.chevron}</span>
        </button>` : `
        <div class="pf-info"><span class="pf-row-icon">${ICONS.lock}</span><span>Your username and password are managed by the admin. Ask them if you need to change either.</span></div>`}
      </section>

      <button type="button" class="pf-logout" onclick="doLogout()">${ICONS.logout}<span>Log out</span></button>
    </div>
    ${renderTabBar()}
  </div>`;

  bindTabs();
}

/* ── ADMIN ──────────────────────────────────────────────────── */
async function loadUsers() {
  if(!isAdmin() || !S.token) { S.users = []; return; }
  try {
    const {data, error} = await sb.rpc('app_list_users', { p_token: S.token });
    if(error) {
      S.usersError = error.message || 'Could not load users';
      warnIfSchemaIssue('loadUsers', error);
    } else {
      S.users = data || [];
      S.usersError = null;
    }
  } catch(e) {
    S.usersError = 'Network error — could not load users';
  }
  S.usersLoaded = true;
}

function userOnline(username) {
  return (S.deviceSessions || []).some(d => !d.revoked && d.user_name === username && (Date.now() - new Date(d.last_seen_at).getTime()) < 90000);
}

function usersListHTML() {
  if(!S.usersLoaded) {
    return [0,1,2,3].map(() => `
    <div class="uc" aria-hidden="true">
      <div class="uc-head"><div class="skel skel-circle" style="width:44px;height:44px;"></div>
        <div style="flex:1;"><div class="skel skel-line" style="width:45%;"></div><div class="skel skel-line" style="width:30%;margin-top:8px;"></div></div></div>
      <div class="skel" style="height:54px;border-radius:12px;margin-top:14px;"></div>
    </div>`).join('');
  }
  if(S.usersError && (!S.users || S.users.length === 0)) {
    return `<div class="ad-empty"><div class="ad-empty-icon">${ICONS.users}</div><div class="ad-empty-title">Couldn't load users</div><div class="ad-empty-sub">${escapeHtml(S.usersError)}</div></div>`;
  }
  const stats = {};
  S.orders.forEach(o => {
    const k = o.created_by || '';
    if(!stats[k]) stats[k] = { count: 0, total: 0, last: null };
    stats[k].count++;
    stats[k].total += parseFloat(o.total) || 0;
    if(!stats[k].last || o.created_at > stats[k].last) stats[k].last = o.created_at;
  });
  const q = (S.userSearch || '').trim().toLowerCase();
  const list = (S.users || []).filter(u => !q || u.username.toLowerCase().includes(q));
  if(list.length === 0) {
    return `<div class="ad-empty"><div class="ad-empty-icon">${ICONS.search}</div><div class="ad-empty-title">${q ? 'No matching users' : 'No users yet'}</div><div class="ad-empty-sub">${q ? 'Try another name.' : 'Add your first staff member with “Add user”.'}</div></div>`;
  }
  return list.map(u => {
    const st = stats[u.username] || { count: 0, total: 0, last: null };
    const isMe = u.username === S.user;
    const online = u.active && userOnline(u.username);
    return `
    <article class="uc ${u.active ? '' : 'is-disabled'}">
      <div class="uc-head">
        <div class="uc-avatar ${u.role === 'admin' ? 'is-admin' : ''}">${escapeHtml(u.username.charAt(0).toUpperCase())}${online ? '<span class="uc-online" title="Online now"></span>' : ''}</div>
        <div class="uc-id">
          <div class="uc-name">${escapeHtml(u.username)}</div>
          <div class="uc-tags">
            <span class="ad-chip ${u.role === 'admin' ? 'ad-chip-indigo' : 'ad-chip-grey'}">${u.role === 'admin' ? 'Admin' : 'User'}</span>
            ${isMe ? `<span class="ad-chip ad-chip-teal">You</span>` : ''}
            ${u.active ? (online ? `<span class="ad-chip ad-chip-green">Online</span>` : '') : `<span class="ad-chip ad-chip-red">Disabled</span>`}
          </div>
        </div>
      </div>
      <div class="uc-stats">
        <div><div class="uc-stat-v">${st.count}</div><div class="uc-stat-l">${st.count === 1 ? 'order' : 'orders'}</div></div>
        <div><div class="uc-stat-v uc-money">₹${fmt(st.total)}</div><div class="uc-stat-l">total value</div></div>
        <div><div class="uc-stat-v uc-small">${st.last ? fmtDate(st.last) : '—'}</div><div class="uc-stat-l">last order</div></div>
      </div>
      <div class="user-actions">
        <button type="button" class="ua-btn" data-uact="orders" data-u="${escapeHtml(u.username)}">${ICONS.list}<span>Orders</span></button>
        <button type="button" class="ua-btn" data-uact="password" data-u="${escapeHtml(u.username)}">${ICONS.key}<span>Password</span></button>
        <button type="button" class="ua-btn" data-uact="rename" data-u="${escapeHtml(u.username)}">${ICONS.pencil}<span>Rename</span></button>
        ${isMe ? '' : (u.active
          ? `<button type="button" class="ua-btn ua-warn" data-uact="disable" data-u="${escapeHtml(u.username)}">${ICONS.power}<span>Disable</span></button>`
          : `<button type="button" class="ua-btn ua-success" data-uact="enable" data-u="${escapeHtml(u.username)}">${ICONS.power}<span>Enable</span></button>`)}
        ${isMe ? '' : `<button type="button" class="ua-btn ua-danger" data-uact="remove" data-u="${escapeHtml(u.username)}">${ICONS.trash}<span>Remove</span></button>`}
      </div>
    </article>`;
  }).join('');
}

function bindUsersList() {
  document.querySelectorAll('#users-list [data-uact]').forEach(b => {
    b.onclick = () => {
      const u = b.dataset.u;
      const act = b.dataset.uact;
      if(act === 'orders') { S.historyUser = u; S.historySearch = ''; setScreen('history'); }
      else if(act === 'password') adminSetPassword(u);
      else if(act === 'rename') adminRenameUser(u);
      else if(act === 'disable') adminSetActive(u, false);
      else if(act === 'enable') adminSetActive(u, true);
      else if(act === 'remove') adminRemoveUser(u);
    };
  });
}

// Live patch: only the users list — never the "Add user" form being typed in
function refreshUsersCardUI() {
  refreshAdminMetrics();
  const el = document.getElementById('users-list');
  if(!el) return;
  el.innerHTML = usersListHTML();
  bindUsersList();
  const badge = document.getElementById('users-count-badge');
  if(badge) badge.textContent = `${(S.users||[]).length}`;
}

// Bottom-sheet with one text field (same look as the Rename Order sheet)
function showInputSheet({ icon, title, sub, value, placeholder, confirmText, onSave }) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="bottom-sheet">
      <div class="sheet-handle"></div>
      <div style="font-size:20px;font-weight:700;color:#1B1940;margin-bottom:4px;">${icon} ${escapeHtml(title)}</div>
      <div style="font-size:13px;color:#6B7090;margin-bottom:16px;">${sub}</div>
      <div style="display:flex;align-items:center;background:#F6F7FC;border:2px solid #4B3FD1;border-radius:12px;overflow:hidden;margin-bottom:8px;box-shadow:0 0 0 3px rgba(75,63,209,0.12);">
        <span style="padding:0 14px;font-size:17px;color:#9A9EB8;">${icon}</span>
        <input id="sheet-input" type="text" value="${escapeHtml(value||'')}" placeholder="${escapeHtml(placeholder||'')}" autocomplete="off" autocapitalize="none"
          style="flex:1;background:none;border:none;outline:none;color:#1B1940;font-size:16px;padding:14px 14px 14px 0;font-family:var(--font-body);font-weight:500;"/>
      </div>
      <div id="sheet-input-err" style="color:#DC2626;font-size:13px;min-height:18px;margin-bottom:8px;font-weight:600;"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <button id="sheet-input-ok" style="background:#4B3FD1;border:none;border-radius:12px;padding:14px 0;color:white;font-size:15px;font-weight:700;cursor:pointer;">${escapeHtml(confirmText||'Save')}</button>
        <button id="sheet-input-cancel" style="background:#F0F1F8;border:1.5px solid #E4E6F0;border-radius:12px;padding:14px 0;color:#555A75;font-size:15px;font-weight:600;cursor:pointer;">Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const inp = document.getElementById('sheet-input');
  const err = document.getElementById('sheet-input-err');
  const ok = document.getElementById('sheet-input-ok');
  inp.focus(); inp.select();
  document.getElementById('sheet-input-cancel').onclick = () => overlay.remove();
  const doSave = async () => {
    if(ok.disabled) return;
    ok.disabled = true; ok.textContent = 'Saving...'; err.textContent = '';
    try {
      await onSave(inp.value.trim());
      overlay.remove();
    } catch(e) {
      err.textContent = '⚠ ' + (e.message || 'Failed — try again');
      ok.disabled = false; ok.textContent = confirmText || 'Save';
    }
  };
  ok.onclick = doSave;
  inp.onkeydown = e => { if(e.key === 'Enter') doSave(); };
}

function adminAddUser() {
  const sheet = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon">${ICONS.users}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Add user</div>
        <div class="ui-sheet-sub">They'll see only their own orders.</div>
      </div>
    </div>
    <div id="au-form">
      <label class="ui-label" for="au-name">Username</label>
      <div class="ui-field">
        <span class="ui-field-icon">${ICONS.user}</span>
        <input id="au-name" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="30" placeholder="e.g. ravi"/>
      </div>
      <div class="ui-field-meta"><span class="ui-hint" id="au-name-hint">3–30 letters or numbers. . _ - @ allowed, no spaces.</span></div>

      <label class="ui-label" for="au-pass" style="margin-top:8px;">Password</label>
      <div class="ui-field">
        <input id="au-pass" type="text" autocomplete="new-password" autocapitalize="none" spellcheck="false" placeholder="At least 4 characters"/>
        <button type="button" class="ui-icon-btn" id="au-toggle" aria-label="Hide password" title="Hide password">${ICONS.eyeOff}</button>
      </div>
      <div class="ui-field-meta">
        <button type="button" class="ui-link-btn" id="au-gen">${ICONS.shuffle}<span>Generate a password</span></button>
        <span class="ui-hint" id="au-pass-hint"></span>
      </div>

      <div class="ui-label" style="margin-top:8px;">Role</div>
      <div class="ui-seg" role="radiogroup" aria-label="Role">
        <button type="button" class="ui-seg-btn is-on" data-role="user" role="radio" aria-checked="true">${ICONS.user}<span><strong>User</strong><em>Makes orders</em></span></button>
        <button type="button" class="ui-seg-btn" data-role="admin" role="radio" aria-checked="false">${ICONS.admin}<span><strong>Admin</strong><em>Full control</em></span></button>
      </div>

      <div class="ui-err" id="au-err"></div>
      <div class="ui-actions">
        <button type="button" class="ui-btn ui-btn-primary" id="au-save" disabled>Add user</button>
        <button type="button" class="ui-btn ui-btn-ghost" id="au-cancel">Cancel</button>
      </div>
    </div>
    <div id="au-done" class="ui-done" hidden>
      <div class="ui-done-icon">${ICONS.check}</div>
      <div class="ui-sheet-title" style="text-align:center;">User added</div>
      <div class="ui-sheet-sub" style="text-align:center;margin-top:4px;">Share these login details:</div>
      <div class="ui-secret ui-secret-2">
        <div><span class="ui-secret-l">Username</span><code id="au-final-u"></code></div>
        <div><span class="ui-secret-l">Password</span><code id="au-final-p"></code></div>
        <button type="button" class="ui-btn ui-btn-soft" id="au-copy">${ICONS.copy}<span>Copy</span></button>
      </div>
      <div class="ui-actions" style="grid-template-columns:1fr;">
        <button type="button" class="ui-btn ui-btn-primary" id="au-done-btn">Done</button>
      </div>
    </div>`);

  const name = document.getElementById('au-name');
  const pass = document.getElementById('au-pass');
  const nameHint = document.getElementById('au-name-hint');
  const passHint = document.getElementById('au-pass-hint');
  const err = document.getElementById('au-err');
  const save = document.getElementById('au-save');
  const toggle = document.getElementById('au-toggle');
  let role = 'user';

  const nameOk = () => {
    const v = name.value.trim();
    if(!v) { nameHint.textContent = '3–30 letters or numbers. . _ - @ allowed, no spaces.'; nameHint.className = 'ui-hint'; return false; }
    if(/\s/.test(v)) { nameHint.textContent = 'No spaces allowed.'; nameHint.className = 'ui-hint is-bad'; return false; }
    if(!/^[A-Za-z0-9._@-]{3,30}$/.test(v)) { nameHint.textContent = v.length < 3 ? 'At least 3 characters.' : 'Only letters, numbers and . _ - @'; nameHint.className = 'ui-hint is-bad'; return false; }
    if((S.users||[]).some(u => u.username.toLowerCase() === v.toLowerCase())) { nameHint.textContent = `"${v}" is already taken.`; nameHint.className = 'ui-hint is-bad'; return false; }
    nameHint.textContent = 'Available'; nameHint.className = 'ui-hint is-good'; return true;
  };
  const passOk = () => {
    const v = pass.value;
    if(!v) { passHint.textContent = ''; passHint.className = 'ui-hint'; return false; }
    if(v.length < 4) { passHint.textContent = `${4 - v.length} more character${4 - v.length === 1 ? '' : 's'}`; passHint.className = 'ui-hint is-bad'; return false; }
    const strong = v.length >= 8 && /[A-Za-z]/.test(v) && /\d/.test(v);
    passHint.textContent = strong ? 'Strong' : 'OK'; passHint.className = 'ui-hint ' + (strong ? 'is-good' : 'is-ok'); return true;
  };
  const update = () => { err.textContent = ''; const a = nameOk(), b = passOk(); save.disabled = !(a && b); };
  name.oninput = update; pass.oninput = update;
  toggle.onclick = () => {
    const show = pass.type === 'password';
    pass.type = show ? 'text' : 'password';
    toggle.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
    toggle.title = toggle.ariaLabel = show ? 'Hide password' : 'Show password';
  };
  document.getElementById('au-gen').onclick = () => { pass.value = generatePassword(); pass.type = 'text'; toggle.innerHTML = ICONS.eyeOff; update(); };
  sheet.overlay.querySelectorAll('.ui-seg-btn').forEach(b => {
    b.onclick = () => {
      role = b.dataset.role;
      sheet.overlay.querySelectorAll('.ui-seg-btn').forEach(x => { const on = x === b; x.classList.toggle('is-on', on); x.setAttribute('aria-checked', on ? 'true' : 'false'); });
    };
  });
  document.getElementById('au-cancel').onclick = () => sheet.close();

  const doSave = async () => {
    if(sheet.busy || save.disabled) return;
    const u = name.value.trim(), p = pass.value;
    sheet.busy = true;
    setBtnLoading(save, true, 'Adding…');
    try {
      const {error} = await sb.rpc('app_create_user', { p_token: S.token, p_username: u, p_password: p, p_role: role });
      if(error) throw error;
      logActivity('user', 'user_created', null, u, `Added ${role === 'admin' ? 'admin' : 'user'} "${u}"`, null, null); // password never logged
      await loadUsers();
      refreshUsersCardUI();
      document.getElementById('au-form').hidden = true;
      document.getElementById('au-final-u').textContent = u;
      document.getElementById('au-final-p').textContent = p;
      document.getElementById('au-done').hidden = false;
      const copyBtn = document.getElementById('au-copy');
      copyBtn.onclick = async () => {
        const ok = await copyText(`Siddheshwar Automobile — Parts Order\nUsername: ${u}\nPassword: ${p}`);
        copyBtn.innerHTML = ok ? `${ICONS.check}<span>Copied</span>` : `<span>Select & copy</span>`;
        setTimeout(() => { copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`; }, 1800);
      };
      document.getElementById('au-done-btn').onclick = () => sheet.close();
    } catch(e) {
      err.textContent = e.message || 'Could not add user — check your connection and try again.';
      setBtnLoading(save, false);
    } finally {
      sheet.busy = false;
    }
  };
  save.onclick = doSave;
  pass.onkeydown = (e) => { if(e.key === 'Enter') doSave(); };
  setTimeout(() => name.focus(), 50);
}

// Generic modern dialog: bottom sheet on phones, centred card on desktop.
// Closes on Cancel, backdrop tap or Esc (unless a save is in progress).
function openSheet(innerHTML) {
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `<div class="bottom-sheet ui-sheet" role="dialog" aria-modal="true"><div class="sheet-handle"></div>${innerHTML}</div>`;
  document.body.appendChild(overlay);
  // a toast already showing moves up so it never covers the dialog's buttons
  document.querySelectorAll('.toast').forEach(t => t.classList.add('toast-top'));
  const api = { overlay, busy: false };
  api.close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if(e.key === 'Escape' && !api.busy) api.close(); };
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('click', (e) => { if(e.target === overlay && !api.busy) api.close(); });
  return api;
}

function setBtnLoading(btn, loading, label) {
  if(!btn) return;
  if(loading) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('is-loading');
    btn.innerHTML = `<span class="ui-spin"></span><span>${label || 'Saving…'}</span>`;
  } else {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    if(btn.dataset.label) btn.innerHTML = btn.dataset.label;
  }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch(e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch(_) { return false; }
  }
}

// 8 characters: letters + at least 2 digits, no look-alikes (0/O, 1/l/I)
function generatePassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ';
  const digits = '23456789';
  const r = new Uint32Array(10);
  (window.crypto || window.msCrypto).getRandomValues(r);
  const chars = [];
  for(let i = 0; i < 6; i++) chars.push(letters[r[i] % letters.length]);
  for(let i = 6; i < 8; i++) chars.push(digits[r[i] % digits.length]);
  // shuffle so digits aren't always at the end
  for(let i = chars.length - 1; i > 0; i--) { const j = r[8 + (i % 2)] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

function adminSetPassword(username) {
  const isMe = username === S.user;
  const sheet = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon">${ICONS.key}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Password</div>
        <div class="ui-sheet-sub">For <strong>${escapeHtml(username)}</strong> — edit it and save to change</div>
      </div>
    </div>

    <div id="pw-form">
      <label class="ui-label" for="pw-input">Current password</label>
      <div class="ui-field is-loading" id="pw-field">
        <input id="pw-input" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Loading current password…" disabled/>
        <button type="button" class="ui-icon-btn" id="pw-copy-cur" aria-label="Copy password" title="Copy password" hidden>${ICONS.copy}</button>
        <button type="button" class="ui-icon-btn" id="pw-toggle" aria-label="Hide password" title="Hide password">${ICONS.eyeOff}</button>
      </div>
      <div class="ui-field-meta">
        <button type="button" class="ui-link-btn" id="pw-gen">${ICONS.shuffle}<span>Generate a password</span></button>
        <span class="ui-hint" id="pw-hint"></span>
      </div>
      <div class="ui-note">
        ${isMe
          ? 'You stay signed in on this device. Your other devices will need to log in again.'
          : `If you change it, <strong>${escapeHtml(username)}</strong> is signed out on all devices and must log in with the new password.`}
        <span id="pw-current-note"></span>
      </div>
      <div class="ui-err" id="pw-err"></div>
      <div class="ui-actions">
        <button type="button" class="ui-btn ui-btn-primary" id="pw-save" disabled>Save password</button>
        <button type="button" class="ui-btn ui-btn-ghost" id="pw-cancel">Cancel</button>
      </div>
    </div>

    <div id="pw-done" class="ui-done" hidden>
      <div class="ui-done-icon">${ICONS.check}</div>
      <div class="ui-sheet-title" style="text-align:center;">Password updated</div>
      <div class="ui-sheet-sub" style="text-align:center;margin-top:4px;">New password for <strong>${escapeHtml(username)}</strong> — share it with them:</div>
      <div class="ui-secret">
        <code id="pw-final"></code>
        <button type="button" class="ui-btn ui-btn-soft" id="pw-copy">${ICONS.copy}<span>Copy</span></button>
      </div>
      <div class="ui-actions" style="grid-template-columns:1fr;">
        <button type="button" class="ui-btn ui-btn-primary" id="pw-done-btn">Done</button>
      </div>
    </div>`);

  const inp = document.getElementById('pw-input');
  const toggle = document.getElementById('pw-toggle');
  const hint = document.getElementById('pw-hint');
  const err = document.getElementById('pw-err');
  const save = document.getElementById('pw-save');
  const setVisible = (v) => {
    inp.type = v ? 'text' : 'password';
    toggle.innerHTML = v ? ICONS.eyeOff : ICONS.eye;
    toggle.setAttribute('aria-label', v ? 'Hide password' : 'Show password');
    toggle.title = v ? 'Hide password' : 'Show password';
  };
  const updateHint = () => {
    const v = inp.value;
    if(!v) { hint.textContent = ''; hint.className = 'ui-hint'; return; }
    if(v.length < 4) { hint.textContent = `${4 - v.length} more character${4 - v.length === 1 ? '' : 's'}`; hint.className = 'ui-hint is-bad'; return; }
    const strong = v.length >= 8 && /[A-Za-z]/.test(v) && /\d/.test(v);
    hint.textContent = strong ? 'Strong' : 'OK';
    hint.className = 'ui-hint ' + (strong ? 'is-good' : 'is-ok');
  };
  let original = null; // the password as currently saved (null = not available)
  const refreshSave = () => {
    const v = inp.value;
    save.disabled = inp.disabled || v.length < 4 || (original !== null && v === original);
    save.textContent = (original !== null && v === original) ? 'No changes' : 'Save password';
  };
  toggle.onclick = () => { setVisible(inp.type === 'password'); inp.focus(); };
  document.getElementById('pw-gen').onclick = () => { if(inp.disabled) return; inp.value = generatePassword(); setVisible(true); updateHint(); refreshSave(); err.textContent = ''; inp.focus(); };
  document.getElementById('pw-cancel').onclick = () => sheet.close();
  inp.oninput = () => { updateHint(); refreshSave(); err.textContent = ''; };
  const copyCur = document.getElementById('pw-copy-cur');
  copyCur.onclick = async () => {
    const ok = await copyText(inp.value);
    copyCur.innerHTML = ok ? ICONS.check : ICONS.copy;
    setTimeout(() => { copyCur.innerHTML = ICONS.copy; }, 1500);
  };

  // Load the user's current password (admin only — checked by the database)
  (async () => {
    const field = document.getElementById('pw-field');
    const note = document.getElementById('pw-current-note');
    try {
      const {data, error} = await sb.rpc('app_get_password', { p_token: S.token, p_username: username });
      if(error) throw error;
      if(typeof data === 'string' && data.length) {
        original = data;
        inp.value = data;
        copyCur.hidden = false;
        note.textContent = '';
      } else {
        original = null;
        inp.placeholder = 'Type a new password';
        note.innerHTML = `<br/><strong>Current password not available yet</strong> — it appears after ${escapeHtml(username)}'s next login. You can set a new one now.`;
        document.querySelector('label[for="pw-input"]').textContent = 'New password';
      }
    } catch(e) {
      original = null;
      inp.placeholder = 'Type a new password';
      note.innerHTML = `<br/><strong>Couldn't load the current password</strong> (${escapeHtml(e.message || 'network error')}). You can still set a new one.`;
      document.querySelector('label[for="pw-input"]').textContent = 'New password';
    } finally {
      field.classList.remove('is-loading');
      inp.disabled = false;
      updateHint(); refreshSave();
      setTimeout(() => { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }, 30);
    }
  })();

  const doSave = async () => {
    if(sheet.busy) return;
    const pw = inp.value;
    if(pw.length < 4) { err.textContent = 'Password must be at least 4 characters.'; inp.focus(); return; }
    if(original !== null && pw === original) { sheet.close(); return; } // nothing changed
    sheet.busy = true; err.textContent = '';
    setBtnLoading(save, true, 'Saving…');
    try {
      const {error} = await sb.rpc('app_set_password', { p_token: S.token, p_username: username, p_password: pw });
      if(error) throw error;
      logActivity('user', 'user_updated', null, username, `Password changed for "${username}"`, null, null); // never log the password
      document.getElementById('pw-form').hidden = true;
      document.getElementById('pw-final').textContent = pw;
      document.getElementById('pw-done').hidden = false;
      const copyBtn = document.getElementById('pw-copy');
      copyBtn.onclick = async () => {
        const ok = await copyText(pw);
        copyBtn.innerHTML = ok ? `${ICONS.check}<span>Copied</span>` : `<span>Select & copy</span>`;
        setTimeout(() => { copyBtn.innerHTML = `${ICONS.copy}<span>Copy</span>`; }, 1800);
      };
      document.getElementById('pw-done-btn').onclick = () => sheet.close();
      setTimeout(() => document.getElementById('pw-done-btn')?.focus(), 50);
    } catch(e) {
      err.textContent = (e.message || 'Could not save — check your connection and try again.');
      setBtnLoading(save, false);
    } finally {
      sheet.busy = false;
    }
  };
  save.onclick = doSave;
  inp.onkeydown = (e) => { if(e.key === 'Enter' && !save.disabled) doSave(); };
}

function adminRenameUser(username) {
  const isMe = username === S.user;
  const sheet = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon">${ICONS.pencil}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Rename user</div>
        <div class="ui-sheet-sub">Current username: <strong>${escapeHtml(username)}</strong></div>
      </div>
    </div>
    <label class="ui-label" for="rn-input">New username</label>
    <div class="ui-field">
      <span class="ui-field-icon">${ICONS.user}</span>
      <input id="rn-input" type="text" value="${escapeHtml(username)}" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="30"/>
    </div>
    <div class="ui-field-meta"><span class="ui-hint" id="rn-hint">3–30 letters or numbers. . _ - @ allowed, no spaces.</span></div>
    <div class="ui-note">All of ${isMe ? 'your' : 'their'} orders stay with ${isMe ? 'you' : 'them'}. ${isMe ? 'You stay signed in.' : `${escapeHtml(username)} logs in with the new username from now on (same password).`}</div>
    <div class="ui-err" id="rn-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-primary" id="rn-save" disabled>Save username</button>
      <button type="button" class="ui-btn ui-btn-ghost" id="rn-cancel">Cancel</button>
    </div>`);

  const inp = document.getElementById('rn-input');
  const hint = document.getElementById('rn-hint');
  const err = document.getElementById('rn-err');
  const save = document.getElementById('rn-save');
  const valid = (v) => /^[A-Za-z0-9._@-]{3,30}$/.test(v);
  const takenBy = (v) => (S.users || []).some(u => u.username.toLowerCase() === v.toLowerCase() && u.username !== username);
  const check = () => {
    const v = inp.value.trim();
    err.textContent = '';
    if(v === username) { hint.textContent = 'Type a new username.'; hint.className = 'ui-hint'; save.disabled = true; return; }
    if(!valid(v)) { hint.textContent = /\s/.test(v) ? 'No spaces allowed.' : '3–30 letters or numbers. . _ - @ allowed.'; hint.className = 'ui-hint is-bad'; save.disabled = true; return; }
    if(takenBy(v)) { hint.textContent = `"${v}" is already taken.`; hint.className = 'ui-hint is-bad'; save.disabled = true; return; }
    hint.textContent = 'Available'; hint.className = 'ui-hint is-good'; save.disabled = false;
  };
  inp.oninput = check;
  document.getElementById('rn-cancel').onclick = () => sheet.close();

  const doSave = async () => {
    if(sheet.busy || save.disabled) return;
    const nn = inp.value.trim();
    sheet.busy = true;
    setBtnLoading(save, true, 'Saving…');
    try {
      const {error} = await sb.rpc('app_rename_user', { p_token: S.token, p_old: username, p_new: nn });
      if(error) throw error;
      if(S.historyUser === username) S.historyUser = nn;
      if(S.analyticsUser === username) S.analyticsUser = nn;
      if(isMe) applyIdentityChange(nn, S.role);
      logActivity('user', 'user_updated', null, nn, `Renamed user "${username}" → "${nn}"`, null, null);
      await Promise.all([loadUsers(), loadOrders()]);
      refreshUsersCardUI();
      sheet.busy = false;
      sheet.close();
      showToast(`✓ Renamed "${username}" to "${nn}"`);
    } catch(e) {
      sheet.busy = false;
      err.textContent = e.message || 'Could not save — check your connection and try again.';
      setBtnLoading(save, false);
    }
  };
  save.onclick = doSave;
  inp.onkeydown = (e) => { if(e.key === 'Enter') doSave(); };
  setTimeout(() => { inp.focus(); inp.select(); }, 50);
}

function adminRemoveUser(username) {
  const orderCount = S.orders.filter(o => o.created_by === username).length;
  const sheet = openSheet(`
    <div class="ui-sheet-head">
      <div class="ui-sheet-icon ui-sheet-icon-danger">${ICONS.trash}</div>
      <div style="min-width:0;">
        <div class="ui-sheet-title">Remove ${escapeHtml(username)}?</div>
        <div class="ui-sheet-sub">This can't be undone.</div>
      </div>
    </div>
    <ul class="ui-list">
      <li>${ICONS.lock}<span>Their login is deleted — they can't sign in again.</span></li>
      <li>${ICONS.device}<span>They're signed out on every device right away.</span></li>
      <li>${ICONS.orders}<span>Their <strong>${orderCount} ${orderCount === 1 ? 'order stays' : 'orders stay'}</strong> in History and Analytics as “${escapeHtml(username)} (removed)”.</span></li>
    </ul>
    <label class="ui-label" for="rm-input">Type <strong>${escapeHtml(username)}</strong> to confirm</label>
    <div class="ui-field ui-field-danger">
      <input id="rm-input" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="${escapeHtml(username)}"/>
    </div>
    <div class="ui-err" id="rm-err"></div>
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn-danger" id="rm-save" disabled>${ICONS.trash}<span>Remove user</span></button>
      <button type="button" class="ui-btn ui-btn-ghost" id="rm-cancel">Cancel</button>
    </div>`);
  const inp = document.getElementById('rm-input');
  const save = document.getElementById('rm-save');
  const err = document.getElementById('rm-err');
  inp.oninput = () => { err.textContent = ''; save.disabled = inp.value.trim() !== username; };
  document.getElementById('rm-cancel').onclick = () => sheet.close();
  const doRemove = async () => {
    if(sheet.busy || save.disabled) return;
    sheet.busy = true;
    setBtnLoading(save, true, 'Removing…');
    try {
      const {error} = await sb.rpc('app_delete_user', { p_token: S.token, p_username: username });
      if(error) throw error;
      logActivity('user', 'user_removed', null, username,
        `Removed user "${username}" — ${orderCount} ${orderCount === 1 ? 'order' : 'orders'} kept as "${username} (removed)"`, null, null);
      if(S.historyUser === username) S.historyUser = '';
      if(S.analyticsUser === username) S.analyticsUser = '';
      await Promise.all([loadUsers(), loadOrders(), loadDeviceSessions()]);
      refreshUsersCardUI();
      sheet.busy = false;
      sheet.close();
      showToast(`✓ "${username}" removed`);
    } catch(e) {
      sheet.busy = false;
      err.textContent = e.message || 'Could not remove — check your connection and try again.';
      setBtnLoading(save, false);
    }
  };
  save.onclick = doRemove;
  inp.onkeydown = (e) => { if(e.key === 'Enter') doRemove(); };
  setTimeout(() => inp.focus(), 50);
}

async function adminSetActive(username, active) {
  if(!active && !confirm(`Disable "${username}"?\n\nThey will be signed out on all devices and can't log in until enabled again. Their orders are kept.`)) return;
  const btn = document.querySelector(`#users-list [data-uact="${active ? 'enable' : 'disable'}"][data-u="${CSS.escape(username)}"]`);
  setBtnLoading(btn, true, active ? 'Enabling…' : 'Disabling…');
  try {
    const {error} = await sb.rpc('app_set_active', { p_token: S.token, p_username: username, p_active: active });
    if(error) throw error;
    logActivity('user', 'user_updated', null, username, `${active ? 'Enabled' : 'Disabled'} user "${username}"`, null, null);
    showToast(`✓ "${username}" ${active ? 'enabled' : 'disabled'}`);
    await loadUsers();
    refreshUsersCardUI();
  } catch(e) {
    setBtnLoading(btn, false);
    showToast('Failed: ' + (e.message || 'try again'), 'error');
  }
}

function adminStats() {
  const now = new Date();
  const month = S.orders.filter(o => { const d = new Date(o.created_at); return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); });
  const devices = (S.deviceSessions || []).filter(d => !d.revoked);
  const online = devices.filter(d => (Date.now() - new Date(d.last_seen_at).getTime()) < 90000).length;
  const usedPct = _storageStats ? (_storageStats.totalBytes / (SUPABASE_FREE_CAP_MB * 1024 * 1024)) * 100 : null;
  return {
    users: (S.users || []).length,
    activeUsers: (S.users || []).filter(u => u.active).length,
    monthCount: month.length,
    monthValue: month.reduce((s,o) => s + (parseFloat(o.total) || 0), 0),
    online, devices: devices.length, usedPct,
  };
}

function adminMetricsHTML() {
  const st = adminStats();
  const tile = (tab, icon, value, label, sub) => `
    <button type="button" class="ad-metric" data-goto="${tab}">
      <span class="ad-metric-icon">${icon}</span>
      <span class="ad-metric-value">${value}</span>
      <span class="ad-metric-label">${label}</span>
      <span class="ad-metric-sub">${sub}</span>
    </button>`;
  return [
    tile('users', ICONS.users, st.activeUsers, 'Active users', `${st.users} total`),
    tile('orders', ICONS.orders, st.monthCount, 'Orders this month', `₹${fmt(st.monthValue)}`),
    tile('devices', ICONS.device, st.online, 'Online now', `${st.devices} signed in`),
    tile('storage', ICONS.database, st.usedPct == null ? '—' : (st.usedPct < 1 ? '<1%' : Math.round(st.usedPct) + '%'), 'Storage used', `of ${SUPABASE_FREE_CAP_MB} MB`),
  ].join('');
}

function bindAdminMetrics() {
  document.querySelectorAll('#ad-metrics .ad-metric').forEach(b => {
    b.onclick = () => {
      if(b.dataset.goto === 'orders') { S.historyUser = ''; S.historySearch = ''; setScreen('history'); return; }
      setAdminTab(b.dataset.goto);
      document.getElementById('ad-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  });
}

function refreshAdminMetrics() {
  const el = document.getElementById('ad-metrics');
  if(!el) return;
  el.innerHTML = adminMetricsHTML();
  bindAdminMetrics();
  const badge = document.getElementById('users-count-badge');
  if(badge) badge.textContent = `${(S.users||[]).length}`;
}

const ADMIN_TABS = [
  ['users', 'Users', 'users'], ['activity', 'Activity', 'history'], ['devices', 'Devices', 'device'], ['storage', 'Storage', 'database'],
];

function adminPanelHTML() {
  const tab = S.adminTab || 'users';
  if(tab === 'users') return `
    <div class="ad-toolbar">
      <div class="ad-search">
        ${ICONS.search}
        <input id="ad-user-search" type="search" placeholder="Search users" value="${escapeHtml(S.userSearch || '')}" autocomplete="off" autocapitalize="none"/>
      </div>
      <button type="button" class="ui-btn ui-btn-primary ad-add-btn" id="ad-add-user-2">${ICONS.plus}<span>Add user</span></button>
    </div>
    <div class="uc-grid" id="users-list">${usersListHTML()}</div>`;
  if(tab === 'activity') return `
    <div class="ad-toolbar ad-toolbar-wrap">
      <div class="ad-chips" role="tablist" aria-label="Filter activity">
        ${LOG_FILTERS.map(([k,l]) => `<button type="button" class="ad-filter ${ (S.logFilter||'all') === k ? 'is-on' : ''}" data-filter="${k}">${l}</button>`).join('')}
      </div>
      <button type="button" class="ui-btn ui-btn-ghost ad-export-btn" onclick="exportActivityLogExcel()">${ICONS.download}<span>Export 30 days</span></button>
    </div>
    <div class="ad-panel-note">Latest changes first · kept for 30 days · tap Restore to undo a change.</div>
    <div class="ad-log flex-col gap-10" id="activity-log-list">${activityLogListHTML()}</div>`;
  if(tab === 'devices') return `
    <div class="ad-panel-note">Every phone and computer signed in to the app. Signing a device out logs it out within seconds.</div>
    <div class="flex-col gap-10" id="device-list">${deviceListHTML()}</div>`;
  return `
    <div class="ad-card">
      <div class="ad-card-head">
        <div><div class="ad-card-title">Database storage</div><div class="ad-card-sub">Supabase Free plan · ${SUPABASE_FREE_CAP_MB} MB limit</div></div>
        <span class="ad-chip ad-chip-green"><span class="status-dot dot-green" style="width:7px;height:7px;border-width:0;"></span>Live</span>
      </div>
      <div id="storage-card-body">${storageCardBodyHTML()}</div>
    </div>`;
}

function bindAdminPanel() {
  const tab = S.adminTab || 'users';
  if(tab === 'users') {
    bindUsersList();
    const s = document.getElementById('ad-user-search');
    if(s) s.oninput = () => {
      S.userSearch = s.value;
      const el = document.getElementById('users-list');
      if(el) { el.innerHTML = usersListHTML(); bindUsersList(); }
    };
    const add = document.getElementById('ad-add-user-2');
    if(add) add.onclick = adminAddUser;
  } else if(tab === 'activity') {
    bindActivityLogButtons();
    document.querySelectorAll('.ad-filter').forEach(b => {
      b.onclick = () => {
        S.logFilter = b.dataset.filter;
        document.querySelectorAll('.ad-filter').forEach(x => x.classList.toggle('is-on', x === b));
        refreshActivityLogUI();
      };
    });
  } else if(tab === 'devices') {
    bindDeviceListButtons();
  }
}

function setAdminTab(tab) {
  S.adminTab = tab;
  document.querySelectorAll('.ad-tab').forEach(t => {
    const on = t.dataset.tab === tab;
    t.classList.toggle('is-on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const panel = document.getElementById('ad-panel');
  if(!panel) return;
  panel.innerHTML = adminPanelHTML();
  panel.classList.remove('ad-panel-in'); void panel.offsetWidth; panel.classList.add('ad-panel-in');
  bindAdminPanel();
}

function renderAdmin() {
  if(!isAdmin()) { setScreen('home'); return; }
  const today = new Date().toLocaleDateString('en-IN', { weekday:'long', day:'numeric', month:'long' });
  app.innerHTML = `
  <div class="screen">
    ${renderTopNav('Admin', 'Users & management')}
    <div class="ad-wrap">

      <section class="ad-hero">
        <div class="ad-hero-top">
          <div class="ad-hero-text">
            <div class="ad-hero-date">${today}</div>
            <h1 class="ad-hero-title">Shop overview</h1>
          </div>
          <div class="ad-hero-actions">
            <button type="button" class="ad-hero-btn ad-hero-btn-ghost" onclick="setScreen('analytics')">${ICONS.chart}<span>Reports</span></button>
            <button type="button" class="ad-hero-btn" id="ad-add-user">${ICONS.plus}<span>Add user</span></button>
          </div>
        </div>
        <div class="ad-metrics" id="ad-metrics">${adminMetricsHTML()}</div>
      </section>

      <div id="ad-lock-slot">${adminLockCardHTML()}</div>

      <nav class="ad-tabs" id="ad-tabs" role="tablist" aria-label="Admin sections">
        ${ADMIN_TABS.map(([k,l,ic]) => `
          <button type="button" class="ad-tab ${S.adminTab === k ? 'is-on' : ''}" data-tab="${k}" role="tab" aria-selected="${S.adminTab === k}">
            ${ICONS[ic]}<span>${l}</span>${k === 'users' ? `<em class="ad-tab-count" id="users-count-badge">${(S.users||[]).length}</em>` : ''}
          </button>`).join('')}
      </nav>

      <div class="ad-panel ad-panel-in" id="ad-panel">${adminPanelHTML()}</div>
    </div>
    ${renderTabBar()}
  </div>`;

  document.getElementById('ad-add-user').onclick = adminAddUser;
  document.querySelectorAll('.ad-tab').forEach(t => { t.onclick = () => setAdminTab(t.dataset.tab); });
  bindAdminMetrics();
  bindAdminPanel();
  bindTabs();
}

/* ── ANALYTICS ──────────────────────────────────────────────── */
// Local YYYY-MM-DD. toISOString() converts to UTC first, which in India
// (UTC+5:30) shifted every date back a day — "This Month" started on the
// last day of the previous month and "Last Month" missed its last day.
function localDateStr(d) {
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

function renderAnalytics() {
  // Init filter state
  if(!S.analytics) {
    const now = new Date();
    const firstOfYear = new Date(now.getFullYear(), 0, 1);
    S.analytics = {
      from: localDateStr(firstOfYear),
      to: localDateStr(now),
    };
  }

  // Filter orders by date range (and user, if one is picked)
  const userOpts = historyUserOptions();
  if(S.analyticsUser && !userOpts.includes(S.analyticsUser)) S.analyticsUser = '';
  const filtered = getAnalyticsFiltered();

  // Calculate stats
  const totalOrders = filtered.length;
  const totalRevenue = filtered.reduce((s,o)=>s+(parseFloat(o.total)||0), 0);
  const totalParts = filtered.reduce((s,o)=>s+((o.parts?.length)||0), 0);
  const avgOrder = totalOrders ? totalRevenue/totalOrders : 0;

  // Group by month
  const byMonth = {};
  filtered.forEach(o => {
    const d = new Date(o.created_at);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
    const label = d.toLocaleDateString('en-IN', {month:'short', year:'numeric'});
    if(!byMonth[key]) byMonth[key] = { label, count:0, revenue:0, orders:[] };
    byMonth[key].count++;
    byMonth[key].revenue += parseFloat(o.total)||0;
    byMonth[key].orders.push(o);
  });
  const monthsList = Object.keys(byMonth).sort().reverse(); // newest first
  const maxRevenue = Math.max(1, ...Object.values(byMonth).map(m=>m.revenue));

  app.innerHTML = `
  <div class="screen">
    <div class="top-nav">
      <button class="sb-toggle" id="sb-toggle-btn">☰</button>
      <button class="nav-back" onclick="setScreen('admin')">‹</button>
      <div style="flex:1;">
        <div class="nav-title">📊 Order Analytics</div>
        <div class="nav-subtitle">${totalOrders} orders · ₹${fmt(totalRevenue)}</div>
      </div>
      ${statusDotsHTML()}
      <button onclick="exportAnalyticsPDF()" style="background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);color:#fff;padding:8px 14px;border-radius:10px;cursor:pointer;font-size:13px;font-weight:600;font-family:var(--font-body);">📄 PDF</button>
    </div>

    <div style="padding:18px 16px 100px;max-width:720px;margin:0 auto;">

      <!-- Date Range Filter -->
      <div style="background:#fff;border:1.5px solid #E4E6F0;border-radius:16px;padding:18px;margin-bottom:14px;">
        <div style="font-size:13px;font-weight:700;color:#4B3FD1;letter-spacing:0.8px;margin-bottom:12px;">📅 DATE RANGE</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px;">
          <div>
            <label style="font-size:11px;font-weight:600;color:#555A75;display:block;margin-bottom:5px;">FROM</label>
            <input type="date" id="ana-from" value="${S.analytics.from}" max="${S.analytics.to}"
              style="width:100%;border:1.5px solid #E4E6F0;border-radius:10px;padding:10px 12px;font-size:14px;color:#1B1940;background:#F6F7FC;outline:none;font-family:var(--font-body);"/>
          </div>
          <div>
            <label style="font-size:11px;font-weight:600;color:#555A75;display:block;margin-bottom:5px;">TO</label>
            <input type="date" id="ana-to" value="${S.analytics.to}" min="${S.analytics.from}"
              style="width:100%;border:1.5px solid #E4E6F0;border-radius:10px;padding:10px 12px;font-size:14px;color:#1B1940;background:#F6F7FC;outline:none;font-family:var(--font-body);"/>
          </div>
        </div>
        <div style="margin-bottom:12px;">
          <label style="font-size:11px;font-weight:600;color:#555A75;display:block;margin-bottom:5px;">USER</label>
          <select id="ana-user" style="width:100%;border:1.5px solid #E4E6F0;border-radius:10px;padding:10px 12px;font-size:14px;font-weight:600;color:#1B1940;background:#F6F7FC;outline:none;font-family:var(--font-body);">
            <option value="">All users</option>
            ${userOpts.map(u => `<option value="${escapeHtml(u)}" ${u===S.analyticsUser?'selected':''}>${escapeHtml(u)}</option>`).join('')}
          </select>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;">
          <button class="ana-preset" data-range="thismonth" style="background:#F0F1F8;border:1px solid #E4E6F0;border-radius:8px;padding:8px 0;font-size:12px;font-weight:600;color:#2A2850;cursor:pointer;">This Month</button>
          <button class="ana-preset" data-range="lastmonth" style="background:#F0F1F8;border:1px solid #E4E6F0;border-radius:8px;padding:8px 0;font-size:12px;font-weight:600;color:#2A2850;cursor:pointer;">Last Month</button>
          <button class="ana-preset" data-range="thisyear" style="background:#F0F1F8;border:1px solid #E4E6F0;border-radius:8px;padding:8px 0;font-size:12px;font-weight:600;color:#2A2850;cursor:pointer;">This Year</button>
          <button class="ana-preset" data-range="all" style="background:#F0F1F8;border:1px solid #E4E6F0;border-radius:8px;padding:8px 0;font-size:12px;font-weight:600;color:#2A2850;cursor:pointer;">All Time</button>
        </div>
      </div>

      <!-- Summary Stats -->
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px;">
        <div style="background:linear-gradient(135deg,#4B3FD1,#7468F0);border-radius:16px;padding:18px;color:#fff;">
          <div style="font-size:11px;font-weight:600;letter-spacing:1px;opacity:0.85;">TOTAL ORDERS</div>
          <div style="font-family:var(--font-mono);font-size:30px;font-weight:800;margin-top:4px;">${totalOrders}</div>
        </div>
        <div style="background:linear-gradient(135deg,#0D8A7C,#14B8A6);border-radius:16px;padding:18px;color:#fff;">
          <div style="font-size:11px;font-weight:600;letter-spacing:1px;opacity:0.85;">TOTAL REVENUE</div>
          <div style="font-family:var(--font-mono);font-size:24px;font-weight:800;margin-top:4px;">₹${fmt(totalRevenue)}</div>
        </div>
        <div style="background:#fff;border:1.5px solid #E4E6F0;border-radius:16px;padding:18px;">
          <div style="font-size:11px;font-weight:600;letter-spacing:1px;color:#6B7090;">PARTS ORDERED</div>
          <div style="font-family:var(--font-mono);font-size:26px;font-weight:800;color:#1B1940;margin-top:4px;">${totalParts.toLocaleString('en-IN')}</div>
        </div>
        <div style="background:#fff;border:1.5px solid #E4E6F0;border-radius:16px;padding:18px;">
          <div style="font-size:11px;font-weight:600;letter-spacing:1px;color:#6B7090;">AVG ORDER VALUE</div>
          <div style="font-family:var(--font-mono);font-size:22px;font-weight:800;color:#D97706;margin-top:4px;">₹${fmt(avgOrder)}</div>
        </div>
      </div>

      <!-- Monthly Breakdown -->
      ${monthsList.length === 0 ? `
        <div style="background:#fff;border:1.5px solid #E4E6F0;border-radius:16px;padding:48px 20px;text-align:center;">
          <div style="font-size:48px;margin-bottom:12px;">📭</div>
          <div style="font-size:17px;font-weight:700;color:#1B1940;margin-bottom:4px;">No orders in this range</div>
          <div style="font-size:13px;color:#6B7090;">Try a wider date range or check All Time</div>
        </div>
      ` : `
        <div style="background:#fff;border:1.5px solid #E4E6F0;border-radius:16px;padding:18px;margin-bottom:14px;">
          <div style="font-size:13px;font-weight:700;color:#4B3FD1;letter-spacing:0.8px;margin-bottom:14px;">📈 MONTHLY BREAKDOWN</div>
          ${monthsList.map((mk,idx) => {
            const m = byMonth[mk];
            const pct = (m.revenue / maxRevenue) * 100;
            return `
            <div style="margin-bottom:14px;cursor:pointer;" onclick="toggleMonth('${mk}')">
              <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-bottom:6px;">
                <div>
                  <span style="font-size:14px;font-weight:700;color:#1B1940;">${m.label}</span>
                  <span style="font-size:12px;color:#6B7090;margin-left:8px;">${m.count} ${m.count===1?'order':'orders'}</span>
                </div>
                <div style="font-family:var(--font-mono);font-size:15px;font-weight:700;color:#0D8A7C;">₹${fmt(m.revenue)}</div>
              </div>
              <div style="height:10px;background:#F0F1F8;border-radius:6px;overflow:hidden;">
                <div style="height:100%;width:${pct}%;background:linear-gradient(90deg,#4B3FD1,#7468F0);border-radius:6px;transition:width .6s ease;"></div>
              </div>
              <div id="month-${mk}" style="display:${S.expandedMonth===mk?'block':'none'};margin-top:10px;padding:10px 12px;background:#F6F7FC;border-radius:10px;">
                ${m.orders.map(o=>`
                  <div style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;border-bottom:1px solid #E4E6F0;font-size:13px;">
                    <div style="flex:1;min-width:0;">
                      <div style="font-weight:600;color:#1B1940;">${escapeHtml(o.name)}</div>
                      <div style="font-size:11px;color:#6B7090;margin-top:2px;">${o.created_by ? `👤 ${escapeHtml(o.created_by)} · ` : ''}${fmtDate(o.created_at)} · ${o.parts?.length||0} parts</div>
                    </div>
                    <div style="font-family:var(--font-mono);font-weight:700;color:#0D8A7C;flex-shrink:0;margin-left:10px;">₹${fmt(o.total)}</div>
                  </div>`).join('')}
              </div>
              <div style="text-align:center;font-size:11px;color:#9A9EB8;margin-top:4px;">${S.expandedMonth===mk?'▲ Hide details':'▼ Tap to view orders'}</div>
            </div>`;
          }).join('')}
        </div>
      `}
    </div>
    ${renderTabBar()}
  </div>`;

  // Filter handlers
  document.getElementById('ana-user').onchange = e => {
    S.analyticsUser = e.target.value;
    S.expandedMonth = null;
    renderAnalytics();
  };
  document.getElementById('ana-from').onchange = e => {
    S.analytics.from = e.target.value;
    S.expandedMonth = null;
    renderAnalytics();
  };
  document.getElementById('ana-to').onchange = e => {
    S.analytics.to = e.target.value;
    S.expandedMonth = null;
    renderAnalytics();
  };

  document.querySelectorAll('.ana-preset').forEach(b => {
    b.onclick = () => {
      const range = b.dataset.range;
      const now = new Date();
      let from, to;
      if(range === 'thismonth') {
        from = new Date(now.getFullYear(), now.getMonth(), 1);
        to = now;
      } else if(range === 'lastmonth') {
        from = new Date(now.getFullYear(), now.getMonth()-1, 1);
        to = new Date(now.getFullYear(), now.getMonth(), 0);
      } else if(range === 'thisyear') {
        from = new Date(now.getFullYear(), 0, 1);
        to = now;
      } else { // all
        from = new Date(2020, 0, 1);
        to = now;
      }
      S.analytics.from = localDateStr(from);
      S.analytics.to   = localDateStr(to);
      S.expandedMonth = null;
      renderAnalytics();
    };
  });

  bindTabs();
}

function toggleMonth(monthKey) {
  S.expandedMonth = S.expandedMonth === monthKey ? null : monthKey;
  renderAnalytics();
}

function getAnalyticsFiltered() {
  const fromTs = new Date(S.analytics.from + 'T00:00:00').getTime();
  const toTs   = new Date(S.analytics.to   + 'T23:59:59').getTime();
  return (S.orders||[]).filter(o => {
    const t = new Date(o.created_at).getTime();
    if(t < fromTs || t > toTs) return false;
    if(S.analyticsUser && (o.created_by||'') !== S.analyticsUser) return false;
    return true;
  });
}

function exportAnalyticsPDF() {
  // Recompute the same data set used in render
  const filtered = getAnalyticsFiltered();
  const totalRevenue = filtered.reduce((s,o)=>s+(parseFloat(o.total)||0), 0);

  const byMonth = {};
  filtered.forEach(o => {
    const d = new Date(o.created_at);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
    const label = d.toLocaleDateString('en-IN', {month:'long', year:'numeric'});
    if(!byMonth[key]) byMonth[key] = { label, count:0, revenue:0, parts:0, orders:[] };
    byMonth[key].count++;
    byMonth[key].revenue += parseFloat(o.total)||0;
    byMonth[key].parts += (o.parts?.length)||0;
    byMonth[key].orders.push(o);
  });
  const monthsList = Object.keys(byMonth).sort().reverse();

  const fromLabel = new Date(S.analytics.from).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'});
  const toLabel   = new Date(S.analytics.to).toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'});

  const monthSections = monthsList.length === 0
    ? '<p style="text-align:center;padding:40px;color:#aaa;">No orders in this date range.</p>'
    : monthsList.map(mk => {
        const m = byMonth[mk];
        const rows = m.orders.map((o,i) => `
          <tr>
            <td>${i+1}</td>
            <td><strong>${escapeHtml(o.name)}</strong></td>
            <td>${escapeHtml(o.created_by||'-')}</td>
            <td>${fmtDate(o.created_at)}</td>
            <td style="text-align:center;">${o.parts?.length||0}</td>
            <td style="text-align:right;font-weight:700;">₹${fmt(o.total)}</td>
          </tr>`).join('');
        return `
        <div class="month-block">
          <div class="month-hdr">
            <div class="month-name">${m.label}</div>
            <div class="month-meta">${m.count} ${m.count===1?'order':'orders'} · ${m.parts} parts</div>
            <div class="month-total">₹${fmt(m.revenue)}</div>
          </div>
          <table>
            <thead><tr>
              <th style="width:32px;">#</th>
              <th>Order Name</th>
              <th>User</th>
              <th>Date</th>
              <th style="text-align:center;">Parts</th>
              <th style="text-align:right;">Total</th>
            </tr></thead>
            <tbody>
              ${rows}
              <tr class="month-subtotal">
                <td colspan="5" style="text-align:right;">MONTH TOTAL</td>
                <td style="text-align:right;">₹${fmt(m.revenue)}</td>
              </tr>
            </tbody>
          </table>
        </div>`;
      }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8">
  <title>Order Report</title>
  <style>
    body{font-family:'Segoe UI',sans-serif;margin:0;padding:40px;color:#1a1a1a;background:#fff;}
    .header{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:32px;padding-bottom:20px;border-bottom:3px solid #4B3FD1;}
    .brand{font-size:28px;font-weight:800;color:#4B3FD1;letter-spacing:-0.5px;}
    .brand-sub{font-size:12px;color:#888;margin-top:2px;letter-spacing:2px;}
    .meta{text-align:right;font-size:13px;color:#555;}
    .meta strong{color:#1a1a1a;}
    .order-title{font-size:22px;font-weight:700;color:#1a1a1a;margin-bottom:4px;}
    .month-block{margin-top:28px;page-break-inside:avoid;}
    .month-hdr{display:flex;justify-content:space-between;align-items:baseline;padding:10px 12px;background:#F3F2FE;border-left:4px solid #4B3FD1;margin-bottom:0;}
    .month-name{font-size:16px;font-weight:700;color:#1a1a1a;flex:0 0 auto;}
    .month-meta{font-size:12px;color:#666;flex:1;text-align:left;margin-left:14px;}
    .month-total{font-size:15px;font-weight:800;color:#4B3FD1;}
    table{width:100%;border-collapse:collapse;font-size:13px;}
    th{background:#1B1940;color:#fff;padding:11px 10px;text-align:left;font-size:11px;letter-spacing:0.5px;}
    td{padding:10px;border-bottom:1px solid #f0f0f0;vertical-align:top;}
    tr:nth-child(even) td{background:#fafafa;}
    .month-subtotal td{font-weight:700;border-top:2px solid #4B3FD1;font-size:13px;background:#F3F2FE;}
    .grand-total{margin-top:30px;padding:14px 18px;background:#1B1940;color:#fff;display:flex;justify-content:space-between;align-items:center;border-radius:6px;}
    .grand-total .label{font-size:13px;letter-spacing:1px;}
    .grand-total .amount{font-size:22px;font-weight:800;color:#fff;}
    .footer{margin-top:36px;font-size:11px;color:#aaa;text-align:center;border-top:1px solid #eee;padding-top:16px;}
    @media print{body{padding:20px;}}
  </style></head><body>
  <div class="header">
    <div>
      <div class="brand">⚙ Siddheshwar Automobile</div>
      <div class="brand-sub">PARTS ORDER MANAGEMENT</div>
      <div style="margin-top:16px;">
        <div class="order-title">Order Report</div>
      </div>
    </div>
    <div class="meta">
      <div>Period: <strong>${fromLabel} → ${toLabel}</strong></div>
      <div style="margin-top:4px;">User: <strong>${escapeHtml(S.analyticsUser || 'All users')}</strong></div>
      <div style="margin-top:4px;">Orders: <strong>${filtered.length}</strong></div>
      <div style="margin-top:12px;font-size:18px;font-weight:800;color:#4B3FD1;">₹${fmt(totalRevenue)}</div>
    </div>
  </div>

  ${monthSections}

  ${monthsList.length > 0 ? `
  <div class="grand-total">
    <span class="label">GRAND TOTAL (${filtered.length} orders)</span>
    <span class="amount">₹${fmt(totalRevenue)}</span>
  </div>` : ''}

  <div class="footer">Generated by Siddheshwar Automobile · ${fmtDate(new Date())}</div>
  </body></html>`;

  const w = window.open('','_blank');
  if(!w) { showToast('Allow popups to download PDF','error'); return; }
  w.document.write(html);
  w.document.close();
  w.focus();
  setTimeout(()=>{ w.print(); }, 600);
  showToast('PDF ready to print/save!');
}








/* ── BOOT ───────────────────────────────────────────────────── */
async function boot() {
  refineDeviceNameAsync(); // fire-and-forget upgrade (Android model, if available)

  // The previous version kept the shared password in plain text on each
  // device — remove it now that logins are checked by the database.
  try { localStorage.removeItem('po_user'); localStorage.removeItem('po_pass'); } catch(e) {}

  // Stay logged in (session persistence — 30 days)
  const savedUser = localStorage.getItem('po_session_user');
  const savedTime = localStorage.getItem('po_session_time');
  const savedToken = localStorage.getItem('po_session_token');
  if(savedUser && savedTime && savedToken) {
    const daysSince = (Date.now() - parseInt(savedTime)) / (1000 * 60 * 60 * 24);
    if(daysSince < 30) {
      if(await isThisDeviceRevoked()) {
        handleDeviceRevoked();
        return;
      }
      S.user = savedUser;
      S.role = localStorage.getItem('po_session_role') || 'user';
      S.token = savedToken;
      // Confirm the login is still valid (password not changed, not disabled).
      // A network problem never locks anyone out — only a definite "invalid" does.
      const status = await checkSession();
      if(status === 'invalid') {
        handleSessionInvalid();
        return;
      }
      registerDeviceSession();
      await loadAppLock();
      await loadSheets();
      await loadOrders();
      await restoreCartSession();
      setScreen('home');
      return;
    }
  }
  // Expired session, or a session from the previous single-login version
  // (it has no token) — sign in again. A saved cart is kept for after login.
  if(savedUser || savedToken) clearSession();
  await initDB();
  setTimeout(() => {
    render();
  }, 350); // just enough for the splash to fade in smoothly
}

boot();

// Auto-save cart when tab hidden (call, switch app). Save to the database
// right away — a phone may freeze the page before a 1.5s timer would fire.
// When the app comes back, catch up on anything other devices changed.
document.addEventListener('visibilitychange', () => {
  if(document.hidden) {
    if(S.cart && S.cart.length > 0) saveCartSession();
    flushPendingCartSave();
  } else {
    checkDbStatus();
    resyncAll();
    if(S.user) checkSession().then(st => { if(st === 'invalid' && S.user) handleSessionInvalid(); });
  }
});
window.addEventListener('beforeunload', () => {
  if(S.cart && S.cart.length > 0) saveCartSession();
});
