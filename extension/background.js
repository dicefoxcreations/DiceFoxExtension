/* Service worker: owns the crawl.

   Everything that used to live in the runner tab runs here, so closing the tab
   no longer throws a sync away. Closing Chrome stops work; restarting it only
   restores the checkpoint until the user presses Continue. Three pieces make
   that work:

   - a dedicated, normally minimised crawl window holds a small pool of reused
     tabs, so pages are never opened in the window the user is browsing in;
   - an offscreen document parses captured catalog HTML and holds the capture
     connection open; content is sent only to AnotherWorldbuilder;
   - run state is persisted after every source, so an interrupted run resumes.

   Resume granularity is one source: discovery for the interrupted source runs
   again, but every page and detail record already in storage is skipped, so
   the repeated work is list pages, not article pages. */
"use strict";

importScripts("reader/presentation.js", "url_utils.js", "providers/registry.js", "providers/dndbeyond.js", "profile_manager.js", "sync/targets.js", "core/selection_catalog.js", "core/live_export.js", "site_action.js");

const ui = (en, _de) => en;
const sleep = ms => new Promise(r => setTimeout(r, ms));
/* A reader's pace: one page at a time, never quicker than PACE_MIN_MS, each
   pause a little different. The library is read the way a person would read
   it, not hammered. */
const PACE_MIN_MS = 1500, PACE_DEFAULT_MS = 2000;
const pace = () => { const base = Math.max(PACE_MIN_MS, Number(config?.delayMs) || PACE_DEFAULT_MS); return Math.round(base * (0.75 + Math.random() * 0.6)); };

const RUN_STATE_KEY = "lwl_run_state";
const CRAWL_WINDOW_KEY = "lwl_crawl_window";
const IDLE_URL = chrome.runtime.getURL("crawl_idle.html");
const MAX_LOG_LINES = 400;

let profile = null, sources = [], config = {};
let running = false, paused = false, stopRequested = false, resuming = false;
let browserStopRequested = false;
const state = {
  running: false, paused: false, status: "idle",
  profileName: "–", source: "–", page: "–",
  count: 0, progress: 0, progressMax: 1,
  logLines: [], startedAt: null, finishedAt: null,
  completedSourceIds: [], processedSourceIds: [], currentSourceId: null,
  force: false, lastError: null, windowMode: "minimized",
  captured: 0, diskCount: 0, diskPath: null, lastWriteAt: null,
  sourceTotal: 0, activityAt: null, activeTasks: [], backupEnabled: false, runKey: null, exportId:null, profileId:null, sourceIds:[]
};

/* ---------- state broadcast ---------- */

let broadcastTimer = null, persistTimer = null;

function broadcast() {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    chrome.runtime.sendMessage({ target: "runner", type: "STATE", state }).catch(() => {});
  }, 400);
}

function persist(immediate = false) {
  const write = () => {
    persistTimer = null;
    return chrome.storage.local.set({
      [RUN_STATE_KEY]: {
        running: state.running && !stopRequested, status: state.status, force: state.force,
        completedSourceIds: state.completedSourceIds, currentSourceId: state.currentSourceId,
        processedSourceIds: state.processedSourceIds,
        source:state.source,page:state.page,progress:state.progress,progressMax:state.progressMax,
        startedAt: state.startedAt, updatedAt: Date.now(), windowMode: state.windowMode,
        /* A failure that is only in the worker's memory is lost the moment the
           worker is torn down, which is exactly when it is needed. */
        lastError: state.lastError, logTail: state.logLines.slice(-60),
        profileName:state.profileName,sourceTotal:state.sourceTotal,captured:state.captured,
        diskCount:state.diskCount,diskPath:state.diskPath,lastWriteAt:state.lastWriteAt,
        backupEnabled:state.backupEnabled,finishedAt:state.finishedAt,runKey:state.runKey,exportId:state.exportId,profileId:state.profileId,sourceIds:state.sourceIds
      }
    }).catch(() => {});
  };
  if (immediate) { clearTimeout(persistTimer); return write(); }
  if (!persistTimer) persistTimer = setTimeout(write, 2000);
}

function log(s) {
  const line = `[${new Date().toLocaleTimeString()}] ${s}`;
  state.logLines.push(line);
  if (state.logLines.length > MAX_LOG_LINES) state.logLines.splice(0, state.logLines.length - MAX_LOG_LINES);
  broadcast();
}
function status(s) { state.status = s; broadcast(); persist(); }
function setField(key, value) { state[key] = String(value ?? "–"); broadcast(); }
function setProgress(value, max) {
  if (Number.isFinite(max)) state.progressMax = Math.max(1, max);
  if (Number.isFinite(value)) state.progress = value;
  broadcast();
}

/* Bound browser calls that can leave a renderer or snapshot queue waiting
   forever. Deadlines only wrap individual calls, never a callback that may
   still persist content after a retry has started. */
function deadline(work, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: timeout (${Math.round(ms/1000)}s)`)), ms);
    Promise.resolve().then(work).then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
const activeSteps = new Map();
function taskActivity(tabId, stage, url) {
  if (stage) activeSteps.set(tabId, {stage, url, startedAt:Date.now()});
  else activeSteps.delete(tabId);
  state.activeTasks = [...activeSteps.values()];
  state.activityAt = Date.now();
  broadcast();
}

/* ---------- offscreen writer ---------- */

let offscreenCreating = null;

async function ensureOffscreen({allowStopped=false}={}) {
  if (!allowStopped && stopRequested && (running || busy || pageTasksActive)) throw new Error("Stopped");
  if (running || busy) await chrome.alarms.create("lwl-heartbeat", { periodInMinutes: 0.5 });
  if (await chrome.offscreen.hasDocument()) return;
  if (!offscreenCreating) {
    offscreenCreating = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS", "DOM_PARSER"],
      justification: "Parses captured catalog HTML and keeps the capture session alive for transfer to AnotherWorldbuilder."
    }).finally(() => { offscreenCreating = null; });
  }
  try {
    await offscreenCreating;
    if (!allowStopped && stopRequested && (running || busy || pageTasksActive)) {
      await chrome.alarms.clear("lwl-heartbeat");
      await chrome.offscreen.closeDocument().catch(() => {});
      throw new Error("Stopped");
    }
  } catch (e) {
    /* A parallel createDocument won the race; that is fine. */
    if (!/single offscreen/i.test(String(e.message || e))) throw e;
  }
}

/* Requests travel down a port the offscreen document opens, not through
   runtime.sendMessage. createDocument() resolves once the document exists, but
   its script may not have installed a message listener yet - a message sent in
   that gap is answered by nobody and fails with "Receiving end does not exist".
   A port cannot exist before the script runs, so waiting for it removes the
   race instead of papering over it with a delay. */
let offscreenPort = null;
const offscreenPortWaiters = [];
const offscreenRequests = new Map();
let offscreenRequestSeq = 0;

function settleOffscreenPort(port) {
  offscreenPort = port;
  const waiters = offscreenPortWaiters.splice(0);
  for (const w of waiters) w();
}

function failAllOffscreenRequests(reason) {
  for (const [id, req] of [...offscreenRequests]) {
    offscreenRequests.delete(id);
    req.reject(new Error(reason));
  }
}

async function waitForOffscreenPort(timeoutMs = 8000) {
  if (offscreenPort) return offscreenPort;
  return await new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); resolve(offscreenPort); };
    const timer = setTimeout(() => {
      const i = offscreenPortWaiters.indexOf(done);
      if (i >= 0) offscreenPortWaiters.splice(i, 1);
      reject(new Error("The background writer did not report ready"));
    }, timeoutMs);
    offscreenPortWaiters.push(done);
  });
}

async function askOffscreen(message, { retry = true } = {}) {
  await ensureOffscreen({allowStopped:/^AW_LIVE_(CANCEL|DROP)$/.test(message.type)});
  if (!/^AW_LIVE_(CANCEL|DROP)$/.test(message.type) && stopRequested && (running || busy || pageTasksActive)) throw new Error("Stopped");
  let port;
  try {
    port = await waitForOffscreenPort();
  } catch (e) {
    if (!/^AW_LIVE_(CANCEL|DROP)$/.test(message.type) && stopRequested && (running || busy || pageTasksActive)) throw new Error("Stopped");
    if (!retry) throw e;
    /* A document that exists but never connected is unusable; replace it. */
    await chrome.offscreen.closeDocument().catch(() => {});
    offscreenPort = null;
    return await askOffscreen(message, { retry: false });
  }
  if (!/^AW_LIVE_(CANCEL|DROP)$/.test(message.type) && stopRequested && (running || busy || pageTasksActive)) throw new Error("Stopped");
  const reqId = ++offscreenRequestSeq;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      offscreenRequests.delete(reqId);
      reject(new Error(`The background writer did not answer (${message.type})`));
    }, message.type.startsWith("AW_LIVE_") ? 12*60*1000 : 180000);
    offscreenRequests.set(reqId, {
      resolve: v => { clearTimeout(timer); resolve(v); },
      reject: e => { clearTimeout(timer); reject(e); }
    });
    try {
      port.postMessage({ reqId, ...message });
    } catch (e) {
      offscreenRequests.delete(reqId);
      clearTimeout(timer);
      reject(new Error(`Could not reach the background writer: ${e.message || e}`));
    }
  });
}

/* ---------- crawl window and tab pool ---------- */

/* Recycle long-lived site renderers regularly. A failed tab is always closed,
   including on the last retry; it must never re-enter the idle pool. */
const TAB_MAX_NAVIGATIONS = 5;
const TASK_ATTEMPTS = 3;

/* keeperTabId is the window's own tab. It is never handed out and never
   recycled, because a window whose last tab is closed is closed by Chrome -
   which is exactly what happened at page 43: recycling took the last tab, the
   window died, and every later tab landed in the user's window instead. */
const crawl = { windowId: null, keeperTabId: null, tabs: new Set(), idle: [], waiters: [], navCount: new Map() };

function windowMode() { return config.windowMode === "visible" ? "visible" : "minimized"; }
function tabLimit() { return 1; }

function resetCrawlWindow() {
  crawl.windowId = null;
  crawl.keeperTabId = null;
  crawl.tabs.clear();
  crawl.navCount.clear();
  crawl.idle.length = 0;
  const waiters = crawl.waiters.splice(0);
  for (const w of waiters) w();
}

async function ensureCrawlWindow() {
  await requireBrowserWindow();
  if (crawl.windowId != null) {
    const win = await chrome.windows.get(crawl.windowId).catch(() => null);
    if (stopRequested) throw new Error("Stopped");
    if (win) return crawl.windowId;
    await stopForBrowserClose("Crawl window was closed. Press Continue to resume.");
    throw new Error("Stopped");
  }
  /* type "normal", not "popup": a popup window holds exactly one tab, so every
     further tab of the pool would silently be placed in the user's own window.
     Desktop-sized on purpose - the extraction selectors were written against a
     desktop layout, and a narrow window would yield mobile markup. */
  let win;
  try {
    win = await chrome.windows.create({ type: "normal", url: IDLE_URL, focused: false, width: 1280, height: 1024 });
  } catch (error) {
    if (!/bounds|visible screen/i.test(String(error.message || error))) throw error;
    // A disconnected display can leave Chrome's remembered placement outside
    // the desktop. Let Chrome choose valid bounds instead of failing every item.
    await requireBrowserWindow();
    win = await chrome.windows.create({ type: "normal", url: IDLE_URL, focused: false });
  }
  if (typeof win?.id !== "number") throw new Error("Chrome did not return a crawl window");
  crawl.windowId = win.id;
  crawl.keeperTabId = (win.tabs || [])[0]?.id ?? null;   /* holds the window open; not part of the pool */
  // The last user window may have closed while create() was pending.
  if (stopRequested) { await closeCrawlWindow(); throw new Error("Stopped"); }
  await requireBrowserWindow();
  state.windowMode = windowMode();
  if (windowMode() === "minimized") await chrome.windows.update(win.id, { state: "minimized" }).catch(() => {});
  await chrome.storage.local.set({ [CRAWL_WINDOW_KEY]: win.id });
  log(`Crawl window ${win.id} opened (${windowMode()}), pool limit ${tabLimit()} tab(s).`);
  return crawl.windowId;
}

/* Adding a tab can restore a minimised window; put it back. */
async function reassertWindowMode() {
  if (crawl.windowId == null || windowMode() !== "minimized") return;
  const win = await chrome.windows.get(crawl.windowId).catch(() => null);
  if (win && win.state !== "minimized") await chrome.windows.update(crawl.windowId, { state: "minimized" }).catch(() => {});
}

async function closeCrawlWindow() {
  const id = crawl.windowId;
  resetCrawlWindow();
  await chrome.storage.local.remove(CRAWL_WINDOW_KEY).catch(() => {});
  if (id != null) await chrome.windows.remove(id).catch(() => {});
}

async function closeOrphanCrawlWindow() {
  // Window IDs are session-local and may be reused after a browser restart.
  // Identify restored crawler windows by their dedicated keeper page instead.
  const windows = await chrome.windows.getAll({populate:true,windowTypes:["normal"]});
  for (const win of windows) {
    if (win.tabs?.some(tab => tab.url === IDLE_URL || tab.pendingUrl === IDLE_URL)) {
      await chrome.windows.remove(win.id).catch(() => {});
    }
  }
  await chrome.storage.local.remove(CRAWL_WINDOW_KEY).catch(() => {});
}

async function hasBrowserWindow() {
  const windows = await chrome.windows.getAll({windowTypes:["normal"]});
  return windows.some(win => win.id !== crawl.windowId);
}

async function stopForBrowserClose(message) {
  browserStopRequested = true;
  if (!stopRequested) {
    stopRequested = true;
    paused = false; state.paused = false;
    status("stopped");
    log(message);
  }
  // Persist before closing our last window, which may let Chrome exit.
  await persist(true);
  await chrome.alarms.clear("lwl-heartbeat");
  // Cancel background HTML requests and leave unfinished disk writes queued.
  // They are only flushed by the next explicit run.
  failAllOffscreenRequests("Stopped");
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument().catch(() => {});
  await closeCrawlWindow();
}

async function requireBrowserWindow() {
  if (stopRequested) throw new Error("Stopped");
  if (!await hasBrowserWindow()) {
    await stopForBrowserClose("Browser closed. Progress saved; press Continue to resume.");
  }
  if (stopRequested) throw new Error("Stopped");
}

async function tabAlive(id) { return Boolean(await chrome.tabs.get(id).catch(() => null)); }

async function editBrowserTabs(work){
  for(let attempt=0;;attempt++){
    if(stopRequested)throw Error("Stopped");
    try{return await work();}
    catch(error){
      if(attempt>=4||!/Tabs cannot be edited right now/i.test(String(error.message||error)))throw error;
      if(!attempt)log("Chrome is temporarily busy moving tabs; retrying the current page.");
      await sleep(500*(attempt+1));
    }
  }
}

let acquiringTab = Promise.resolve();
function acquireTab() {
 const next=acquiringTab.then(acquireTabSlot);acquiringTab=next.catch(()=>{});return next;
}
async function acquireTabSlot() {
  while (true) {
    if (stopRequested) throw new Error("Stopped");
    while (crawl.idle.length) {
      const id = crawl.idle.pop();
      if (await tabAlive(id)) return id;
      crawl.tabs.delete(id);
    }
    if (crawl.tabs.size < tabLimit()) {
      const windowId = await ensureCrawlWindow();
      let tab = await editBrowserTabs(()=>chrome.tabs.create({ windowId, url: IDLE_URL, active: false }));
      /* Chrome can place a new tab somewhere else than asked. Never leave one
         behind in the window the user is browsing in. */
      if (tab.windowId !== windowId) {
        log(`Chrome placed a crawl tab in window ${tab.windowId} instead of ${windowId}; moving it.`);
        const moved = await editBrowserTabs(()=>chrome.tabs.move(tab.id, { windowId, index: -1 })).catch(() => null);
        if (moved) tab = Array.isArray(moved) ? moved[0] : moved;
        else { await chrome.tabs.remove(tab.id).catch(() => {}); throw new Error("Chrome refused to open the page in the crawl window"); }
      }
      crawl.tabs.add(tab.id);
      await reassertWindowMode();
      return tab.id;
    }
    await new Promise(resolve => crawl.waiters.push(resolve));
  }
}

function wakeOneWaiter() {
  const waiter = crawl.waiters.shift();
  if (waiter) waiter();
}

/* Drops a tab from the pool and closes it; the freed slot lets a waiter create
   a fresh one. Used for worn-out tabs and for tabs that failed to navigate. */
async function retireTab(id) {
  if (id === crawl.keeperTabId) return;    /* closing it would close the window */
  crawl.tabs.delete(id);
  crawl.navCount.delete(id);
  const i = crawl.idle.indexOf(id);
  if (i >= 0) crawl.idle.splice(i, 1);
  await chrome.tabs.remove(id).catch(() => {});
  wakeOneWaiter();
}

function releaseTab(id) {
  if (!crawl.tabs.has(id)) return;
  if ((crawl.navCount.get(id) || 0) >= TAB_MAX_NAVIGATIONS) {
    log(`Recycling a crawl tab after ${TAB_MAX_NAVIGATIONS} page loads.`);
    retireTab(id);
    return;
  }
  crawl.idle.push(id);
  wakeOneWaiter();
}

chrome.tabs.onRemoved.addListener(tabId => {
  crawl.navCount.delete(tabId);
  if (tabId === crawl.keeperTabId) crawl.keeperTabId = null;
  if (!crawl.tabs.delete(tabId)) return;
  const i = crawl.idle.indexOf(tabId);
  if (i >= 0) crawl.idle.splice(i, 1);
  wakeOneWaiter();
});

chrome.windows.onRemoved.addListener(async windowId => {
  try {
    if (windowId === crawl.windowId) {
      resetCrawlWindow();
      await stopForBrowserClose("Crawl window was closed. Press Continue to resume.");
    } else if ((running || busy || pageTasksActive || pageCommandsActive) && !await hasBrowserWindow()) {
      await stopForBrowserClose("Browser closed. Progress saved; press Continue to resume.");
    }
  } catch (error) { log(`Could not finish stopping the crawler: ${error.message || error}`); }
});

/* Only resolves on a load that finished after this listener was attached, so a
   tab still showing the previous page is never mistaken for a finished load. */
async function navigateTab(tabId, url, timeout = 45000) {
  const current = await deadline(()=>chrome.tabs.get(tabId),10000,"Inspect page").catch(() => null);
  if (current?.url === url) await deadline(()=>editBrowserTabs(()=>chrome.tabs.update(tabId, { url: IDLE_URL })),10000,"Reset page");
  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error(`Page load timeout: ${url}`)), timeout);
    /* A freshly created pool tab is still loading the idle page. Its "complete"
       arrives after this listener is attached and would otherwise be taken for
       the navigation we just asked for - which is how a stylesheet capture ended
       up reading crawl_idle.html. The idle page is therefore never a valid
       completion here. */
    const onUpdated = (id, info, tab) => {
      if (id !== tabId || info.status !== "complete") return;
      if (tab?.url === IDLE_URL) return;
      crawl.navCount.set(tabId, (crawl.navCount.get(tabId) || 0) + 1);
      finish(resolve, tab);
    };
    const onRemoved = id => { if (id === tabId) finish(reject, new Error("Crawl tab was closed")); };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    editBrowserTabs(()=>chrome.tabs.update(tabId, { url }))
      .then(async () => {
        /* Covers the other end of the race: a page that finished loading
           between attaching the listener and this point. */
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab?.status === "complete" && tab.url && tab.url !== IDLE_URL) finish(resolve, tab);
      })
      .catch(e => finish(reject, e));
  });
}

async function ensureInjected(tabId) {
  await deadline(()=>chrome.scripting.executeScript({ target: { tabId }, files: ["reader/presentation.js", "content.js"] }),15000,"Prepare page extraction");
}

/* One page, opened in the crawl window and handed back.

   The profile editor's pagination scan used to create and rotate its own tabs
   in the user's window. It now borrows this instead, so detection and sync open
   pages in exactly one place. It deliberately does not require a saved run
   profile: during detection there may not be one yet, so the origin to enforce
   is passed in. */
let pageTasksActive = 0;

/* Where a page ended up that is not to be read: the answer for it, or null. */
function pageRefusal(finalUrl, message) {
  if (!LWLUrl.sameOrigin(finalUrl, profile)) return { ok: false, unavailable: true, error: `Redirect outside profile origin: ${finalUrl}`, finalUrl };
  if (shouldSkipUrl(finalUrl)) return { ok: false, unavailable: true, error: `Skipped by profile rule: ${finalUrl}`, finalUrl };
  if (message?.source && !LWLProviders.allows(profile, message.source, finalUrl)) return { ok: false, unavailable: true, error: 'Redirect outside supported export scope: ' + finalUrl, finalUrl };
  return null;
}
async function openTask(url, message, callback = null, attempt = 1) {
  while(paused&&!stopRequested)await sleep(250);
  if(stopRequested)throw new Error("Stopped");
  if(message?.source&&!LWLProviders.allows(profile,message.source,url))throw Error('Page outside supported export scope: '+url);
  const tabId = await acquireTab();
  let retired = false;
  try {
    taskActivity(tabId,"loading",url);
    await navigateTab(tabId, url);
    await sleep(pace());
    const final = await deadline(()=>chrome.tabs.get(tabId),10000,"Inspect loaded page");
    const finalUrl = final.url || url;
    const refused = pageRefusal(finalUrl, message);
    if (refused) return refused;
    await ensureInjected(tabId);
    taskActivity(tabId,"extracting",url);
    let result = await deadline(()=>chrome.tabs.sendMessage(tabId, message),60000,"Read page content");
    taskActivity(tabId,"saving",url);
    if (callback) result = await callback({ id: tabId }, result, finalUrl);
    return result;
  } catch (e) {
    /* A tab that failed here is suspect - a stalled renderer stops firing load
       events for every later page too. Replace it rather than reuse it. */
    retired = true;
    await retireTab(tabId);
    if (attempt < TASK_ATTEMPTS && !stopRequested) {
      log(`${e.message || e} - retrying in a fresh tab (attempt ${attempt + 1}/${TASK_ATTEMPTS}).`);
      await sleep(2000 * attempt);
      return await openTask(url, message, callback, attempt + 1);
    }
    throw e;
  } finally {
    taskActivity(tabId,null);
    if (!retired) releaseTab(tabId);
  }
}

/* ---------- library paths ----------
   The chosen folder is the root; nothing is prefixed with a fixed directory
   name any more, because the user already decided where this lives. */

/* ---------- crawl engine (moved out of the runner tab unchanged) ---------- */

function safeId(text){let h=0x811c9dc5;for(const ch of String(text||"")){h^=ch.charCodeAt(0);h=Math.imul(h,0x01000193);}return(h>>>0).toString(16).padStart(8,"0");}
function prefix(){return `lwl:${profile.id}:`;}
function canonical(url){return LWLUrl.canonicalUrl(url,profile)||url;}
function captureRules(source){return JSON.stringify([source.detailSelector||null,source.detailTitleSelector||null,source.excludeSelectors||[],source.detailExcludeSelectors||[],source.keepPattern||null,source.providerId||null,source.previewSelector||null,source.glossary||null]);}
function capturedSource(source) { return {...source, pageSelector:source.detailPageSelector||source.pageSelector, captureVersion:5,captureRules:captureRules(source)}; }
function shouldSkipUrl(url){return LWLUrl.matchesAny(url,profile.skipUrlPatterns)||LWLUrl.matchesAny(url,profile.unavailableUrlPatterns)||(profile.provider&&!LWLProviders.sourceFor(profile,url));}
// Enumerating keys and sizes must never deserialize the entire captured library.
async function localKeys() { return chrome.storage.local.getKeys(); }
async function pool(items,limit,worker){let i=0;const out=[];async function one(){while(true){if(stopRequested)return;const idx=i++;if(idx>=items.length)return;try{out[idx]=await worker(items[idx],idx);}catch(e){out[idx]=null;if(!stopRequested)log(`ERROR: ${e.message||e}`);}}}await Promise.all(Array.from({length:Math.min(limit,items.length||1)},one));return out;}
/* Catalog content mode: walk the list pages for item URLs, then read every
   item's own page and keep its sanitized article for local reader navigation. */
/* ---------- reader v4 output ---------- */

/* ---------- run control ---------- */
let busy = false;

async function closeOffscreenIfIdle() {
  if (running || busy || pageTasksActive > 0) return;
  await chrome.alarms.clear("lwl-heartbeat");
  if (offscreenRequests.size) return;
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument().catch(() => {});
}

/* ---------- commands from the runner tab ---------- */

let storageSnapshot = null, storageSnapshotAt = 0, storageInspecting = null, pageCommandsActive = 0;
async function setupProvider(id,profileId=null){
 if(running||busy||pageTasksActive||pageCommandsActive)throw Error(ui('Finish the current task first.','Beende zuerst den laufenden Vorgang.'));
 busy=true;
 try{
  const adapter=LWLProviders.get(id);if(!adapter)throw Error('Unknown export provider: '+id);
  const profiles=await LWLProfiles.list();
  const previous=profileId?profiles.find(p=>p.id===profileId):profiles.find(p=>p.provider?.id===id)||profiles.find(p=>p.origin===adapter.origin);
  const next=LWLProfiles.normalizeProfile(await LWLProviders.createProfile(id,previous||null));
  const backups=(await chrome.storage.local.get('lwl_provider_migrations_v1')).lwl_provider_migrations_v1||[];
  await chrome.storage.local.set({lwl_provider_migrations_v1:[...backups.slice(-4),{at:new Date().toISOString(),provider:id,profile:previous||null}]});
  const updates={};
  for(const source of next.sources){
   const key=`lwl:${next.id}:source:${source.id}`,meta=(await chrome.storage.local.get(key))[key];
   if(meta?.catalog&&source.catalogView)updates[key]={...meta,catalog:{...meta.catalog,config:{...meta.catalog.config,...source.catalogView}}};
  }
  const oldIndex=profiles.findIndex(p=>p.id===next.id);if(oldIndex<0)profiles.push(next);else profiles[oldIndex]=next;
  // One storage transaction publishes profile and matching catalog rules.
  await chrome.storage.local.set({...updates,[LWLProfiles.PROFILE_LIST_KEY]:profiles,[LWLProfiles.ACTIVE_KEY]:next.id});
  return {ok:true,profile:next,migrated:Boolean(previous),sources:next.sources.length};
 }finally{busy=false;}
}

async function handleCommand(msg) {
  switch (msg.type) {
    case "AW_STREAM_GET":return liveSnapshot();
    case "AW_STREAM_START":return liveStart(msg);
    case "AW_STREAM_STOP":return liveStop(msg.exportId);
    case "AW_PAGES":return livePages(msg.forget===true);
    case "AW_SELECTION_PROFILE":return selectionProfile();
    case "AW_CATALOG_GET":return selectionCatalogGet(msg.profileId,msg.sourceId);
    case "AW_CATALOG_START":return selectionCatalogStart(msg.profileId,msg.sourceId,msg.refresh===true);
    case "AW_CATALOG_STOP":return selectionCatalogStop(msg.jobId);
    case "AW_EXPORT_DRAFT":return selectionExportDraft(msg);
    case "AW_EXPORT_CANCEL":
      if(msg.exportId&&(liveStartingId===msg.exportId||liveActive&&liveJob?.id===msg.exportId))return liveStop(msg.exportId);
      return {ok:true,stopped:false};
    case "AW_EXPORT_PLAN": {
      const selected = (await LWLProfiles.list()).find(p => p.id === msg.profileId);
      if (!selected) throw new Error(ui("Choose a profile first.","Wähle zuerst ein Profil."));
      const ids = msg.sourceIds || selected.sources.map(s => s.id);
      if (!ids.length || ids.some(id => !selected.sources.some(s => s.id === id))) throw new Error(ui("Select valid sources first.","Wähle zuerst gültige Quellen."));
      const chosen = LWLProfiles.exportSources(selected,ids);
      const targets=validateExportTargets(selected,msg.targets || [],chosen.map(s=>s.id));
      const wholeSourceIds=validateWholeSources(selected,msg.wholeSourceIds || [],chosen.map(s=>s.id));
      return {ok:true,profile:{id:selected.id,name:selected.name},sources:chosen.map(s => ({id:s.id,name:s.name,kind:s.providerSource || s.id,type:s.type})),sourceIds:chosen.map(s => s.id),targets,wholeSourceIds};
    }
    default:
      return { ok: false, error: `Unknown command: ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "background") return false;
  (async () => {
    try { await bootstrap("command"); sendResponse(await handleCommand(msg)); }
    catch (e) { sendResponse({ ok: false, error: String(e.message || e) }); }
  })();
  return true;
});

/* ---------- worker lifetime ---------- */

/* A service worker is torn down after ~30 s without events. The offscreen
   document holds this port open and pings it, which keeps the worker alive
   through slow page loads; the alarm is the second net if the port is lost. */
chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "lwl-offscreen") return;
  settleOffscreenPort(port);
  port.onMessage.addListener(msg => {
    if (typeof msg?.reqId !== "number") return;   /* keepalive traffic */
    const req = offscreenRequests.get(msg.reqId);
    if (!req) return;
    offscreenRequests.delete(msg.reqId);
    req.resolve(msg.result);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    if (offscreenPort === port) offscreenPort = null;
    failAllOffscreenRequests("The background writer disconnected");
  });
});

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== "lwl-heartbeat") return;
  if ((running || busy) && !stopRequested) {
    try { await requireBrowserWindow(); await ensureOffscreen(); } catch (_) {}
  } else await chrome.alarms.clear("lwl-heartbeat");
});

let bootstrapTask = null;
function bootstrap(reason) {
  if(!bootstrapTask)bootstrapTask=restoreWorker(reason);
  return bootstrapTask;
}

async function restoreWorker(reason) {
  try {
    const st = await chrome.storage.local.get([RUN_STATE_KEY, "lwl_run_config"]);
    await chrome.alarms.clear("lwl-heartbeat");
    const saved = st[RUN_STATE_KEY];
    const savedConfig = st.lwl_run_config || {};
    if (st.lwl_run_config && savedConfig.autoResume !== false) {
      await chrome.storage.local.set({lwl_run_config:{...savedConfig,autoResume:false}});
    }
    state.windowMode = savedConfig.windowMode === "visible" ? "visible" : "minimized";
    if (saved) {
      if (saved.lastError) state.lastError = saved.lastError;
      if (saved.logTail?.length && !state.logLines.length) state.logLines = saved.logTail.slice();
      if (saved.status) state.status = saved.status;
      state.completedSourceIds = saved.completedSourceIds || [];
      state.processedSourceIds = saved.processedSourceIds || [];
      state.currentSourceId = saved.currentSourceId || null;
      state.force = Boolean(saved.force);
      state.startedAt = saved.startedAt || null;
      for(const key of ["profileName","sourceTotal","source","page","progress","progressMax","captured","diskCount","diskPath","lastWriteAt","backupEnabled","finishedAt","runKey","exportId","profileId","sourceIds"]){
        if(saved[key]!==undefined)state[key]=saved[key];
      }
    }
    await closeOrphanCrawlWindow();
    // Merely opening storage management must not start writing its queue.
    // A resumed run takes the worker lock and flushes it in run().
    if (!saved?.running) return;
    // A terminal status can have been saved just before the worker exited its
    // finally block. Preserve it even if the old running flag is still true.
    if (!["complete","partial","stopped","error"].includes(state.status)) state.status = "interrupted";
    state.running = false; state.paused = false;
    log(`Restored saved progress (${reason}). Waiting for an explicit Start or Continue.`);
    await persist(true);
  } catch (error) {
    state.status = "error";
    state.lastError = String(error.message || error);
    log(`Startup could not restore saved progress: ${state.lastError}`);
  } finally {
    await closeOffscreenIfIdle().catch(() => {});
  }
}

chrome.runtime.onStartup.addListener(() => bootstrap("browser start"));
chrome.runtime.onInstalled.addListener(() => bootstrap("install"));
bootstrap("worker start");
