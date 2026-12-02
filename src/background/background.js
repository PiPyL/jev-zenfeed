/**
 * Jev AI Filter - Background Service Worker (Manifest V3)
 * Handles Jev batch requests, decision caching (IndexedDB LRU),
 * request de-duplication, statistics, the toolbar badge and centralized
 * activity logging.
 */

import {
  compileFilterCriteria,
  evaluateBatchWithMetrics,
  evaluateWithJudge,
  scoreModelAgainstJudge,
  shouldHidePost,
  testApiKey
} from './jev-client.js';
import * as decisionCache from './decision-cache.js';
import { addLog, getLogs, clearLogs } from '../utils/logger.js';
import '../utils/fast-hash.js'; // F12: side-effect import registers self.__jevFastHash
import '../utils/settings-defaults.js'; // F14: side-effect import registers self.__jevDefaults
import '../utils/providers.js'; // side-effect import registers self.__jevProviders
import '../utils/i18n.js'; // F18: side-effect import registers self.__jevI18n

const simpleHash = self.__jevFastHash;
const { DEFAULT_SETTINGS, filterTopics, criteriaFingerprint, resolvePlatformSettings } = self.__jevDefaults;
const {
  legacyEndpointMigration,
  decisionCacheSuffix,
  keySlot,
  normalizeKeyMap,
  resolveProcessingMode,
  resolveJudgeModel,
  effectiveApiUrl,
  formatCostUsd
} = self.__jevProviders;
const { t: i18nT } = self.__jevI18n;

// Which policy a content-script message obeys. Both platforms share this
// worker; the sender's tab URL picks the scope ("Chung · Facebook · Threads").
// Same content + same criteria still share one cache entry — the suffix only
// diverges because the criteria themselves do.
const THREADS_URL_RE = /^https?:\/\/([^/]+\.)?threads\.(com|net)\//i;
function platformOfSender(sender) {
  const url = sender && sender.tab && sender.tab.url ? String(sender.tab.url) : '';
  return THREADS_URL_RE.test(url) ? 'threads' : 'facebook';
}

// One-time cleanup: the cache and logs used to live in storage.local, where
// every write was broadcast to all Facebook tabs.
chrome.storage.local.remove(['cachedDecisions', 'jevLogs']).catch(() => {});

// ==================== SETTINGS (in-memory mirror) ====================
// Read once, then kept fresh via storage.onChanged — no storage I/O per batch.

let settings = { ...DEFAULT_SETTINGS };
const settingsReady = chrome.storage.local.get(['apiKey', 'apiUrl']).then(async (raw) => {
  const migrateTo = legacyEndpointMigration(raw);
  if (migrateTo) await chrome.storage.local.set({ apiUrl: migrateTo });
  settings = await chrome.storage.local.get(DEFAULT_SETTINGS);
  updateHealth();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let changed = false;
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (key in changes) {
      settings[key] = changes[key].newValue ?? DEFAULT_SETTINGS[key];
      changed = true;
    }
  }
  if (!changed) return;
  if ('apiKey' in changes || 'apiUrl' in changes || 'apiKeysByProvider' in changes || 'processingMode' in changes) {
    apiFailing = false; // new endpoint or model: give it a chance
    apiCooldownUntil = 0;
  }
  updateHealth();
});

/**
 * The key for the ACTIVE endpoint (respecting LLM routing via OpenRouter when
 * an LLM mode is selected on a TypeSafe base URL). The top-level `apiKey` can
 * be stale after an endpoint switch, so it is only a legacy fallback
 * (normalizeKeyMap); a slot that was saved empty stays empty and a key is never
 * sent to another provider's host.
 */
const activeTargetUrl = (config = settings) => effectiveApiUrl(config.apiUrl, config.processingMode);
const activeApiKey = (config = settings) => {
  const targetUrl = activeTargetUrl(config);
  return normalizeKeyMap(config.apiKeysByProvider, config.apiKey, config.apiUrl)[keySlot(targetUrl)];
};
const hasKey = (config = settings) => !!activeApiKey(config);
const hasCriteria = (config = settings) => filterTopics(config.filterCriteria).length > 0;

// ==================== TOOLBAR BADGE ====================
// Per tab: number of posts hidden. Globally: OFF / "!" when the filter cannot
// work (no key or criteria, API failing) so the user notices without opening
// the popup.

/** @type {'ok'|'off'|'setup'|'error'} */
let health = 'ok';
let apiFailing = false;
const tabHidden = new Map(); // tabId -> hidden post count

const BADGE_KEYS = {
  off: { color: '#8a8d91', titleKey: 'badgeOffTitle' },
  setup: { color: '#e41e3f', titleKey: 'badgeSetupTitle' },
  error: { color: '#f59e0b', titleKey: 'badgeErrorTitle' }
};

function badgeFor(tabId) {
  const lang = settings.language || 'en';
  const known = BADGE_KEYS[health];
  if (known) return { text: health === 'off' ? 'OFF' : '!', color: known.color, title: i18nT(lang, known.titleKey) };
  const n = tabId == null ? 0 : (tabHidden.get(tabId) || 0);
  return {
    text: n > 0 ? (n > 999 ? '999+' : String(n)) : '',
    color: '#1877f2',
    title: n > 0 ? i18nT(lang, 'badgeHiddenTitle', { n }) : i18nT(lang, 'badgeFilteringTitle')
  };
}

function renderBadge(tabId) {
  const action = chrome.action;
  if (!action) return;
  const b = badgeFor(tabId);
  const target = tabId == null ? {} : { tabId };
  const ignore = () => {}; // tab may have closed meanwhile
  action.setBadgeText({ ...target, text: b.text }).catch(ignore);
  action.setBadgeBackgroundColor({ ...target, color: b.color }).catch(ignore);
  action.setTitle({ ...target, title: b.title }).catch(ignore);
}

function updateHealth() {
  const next = !settings.extensionEnabled ? 'off'
    : (!hasKey() || !hasCriteria()) ? 'setup'
    : apiFailing ? 'error' : 'ok';
  if (next === health) return;
  health = next;
  renderBadge();
  tabHidden.forEach((_, tabId) => renderBadge(tabId));
}

renderBadge();
chrome.tabs?.onRemoved?.addListener((tabId) => tabHidden.delete(tabId));

// ==================== STATISTICS ====================
// Cumulative lifetime counters, written to BOTH storage areas:
//  - storage.session every second: session writes are NOT broadcast to
//    content scripts (unlike storage.local — see decision-cache.js's note),
//    so the popup gets live numbers without waking every Facebook tab;
//  - a snapshot folded into storage.local every 30s so the totals survive
//    browser restarts. After a snapshot the session counters reset, and the
//    popup displays local + session (past runs + current run).
// All writes go through ONE serialized chain, so a session flush and the
// local snapshot never interleave and lose deltas. MV3 may kill the worker
// before the 30s timer fires (e.g. browser closed): the counters accumulated
// in the last <=30s then live on only in storage.session until the next run.

const EMPTY_STATS = { scanned: 0, hidden: 0, cacheHits: 0, deferred: 0 };
const statsDelta = { ...EMPTY_STATS };
let sessionStatsTimer = null;
let localStatsTimer = null;
let statsChain = Promise.resolve();

function enqueueStats(fn) {
  statsChain = statsChain.then(fn).catch(console.error);
  return statsChain;
}

function recordStats(scanned, hidden, cacheHits, deferred = 0) {
  statsDelta.scanned += scanned;
  statsDelta.hidden += hidden;
  statsDelta.cacheHits += cacheHits;
  statsDelta.deferred += deferred;
  if (!sessionStatsTimer) sessionStatsTimer = setTimeout(flushSessionStats, 1000);
  if (!localStatsTimer) localStatsTimer = setTimeout(flushLocalStats, 30000);
}

/** Fold the pending delta into a stats object (mutates it). */
function takeDelta(stats) {
  stats.scanned += statsDelta.scanned;
  // A "not spam" click can reverse a hide whose +1 already went out with an
  // earlier flush — never persist a negative counter.
  stats.hidden = Math.max(0, stats.hidden + statsDelta.hidden);
  stats.cacheHits += statsDelta.cacheHits;
  stats.deferred = (stats.deferred || 0) + statsDelta.deferred;
  statsDelta.scanned = statsDelta.hidden = statsDelta.cacheHits = statsDelta.deferred = 0;
}

function writeSessionStats() {
  return enqueueStats(async () => {
    const data = await chrome.storage.session.get('stats');
    const stats = { ...EMPTY_STATS, ...(data.stats || {}) };
    takeDelta(stats);
    await chrome.storage.session.set({ stats });
  });
}

function snapshotLocalStats() {
  return enqueueStats(async () => {
    const [sess, loc] = await Promise.all([
      chrome.storage.session.get('stats'),
      chrome.storage.local.get('stats')
    ]);
    if (!sess.stats) return;
    const stats = { ...EMPTY_STATS, ...(loc.stats || {}) };
    stats.scanned += sess.stats.scanned || 0;
    stats.hidden += sess.stats.hidden || 0;
    stats.cacheHits += sess.stats.cacheHits || 0;
    stats.deferred = (stats.deferred || 0) + (sess.stats.deferred || 0);
    await chrome.storage.local.set({ stats });
    // Session restarts from zero: the popup sums local + session.
    await chrome.storage.session.set({ stats: { ...EMPTY_STATS } });
  });
}

function flushSessionStats() {
  sessionStatsTimer = null;
  writeSessionStats();
}

function flushLocalStats() {
  localStatsTimer = null;
  snapshotLocalStats();
}

/** Test hook: force the persistent snapshot through the same chain. */
export function __flushStatsForTest() {
  return snapshotLocalStats();
}

/**
 * UX_METRIC: how many times the content script delayed collapsing a
 * violating post while it was in the user's reading zone (see content.js
 * `applyHideDecision`). This is not a frame-rate or jank measurement. Folded
 * into the same debounced `stats` write as everything else, never written
 * directly from the content script (see decision-cache.js's own note on why
 * storage.local writes from a tab broadcast to every other Facebook tab).
 */
function recordDeferred(n) {
  if (Number.isInteger(n) && n > 0) recordStats(0, 0, 0, n);
}

// ==================== WORKSHOP BENCHMARK STATS ====================
// Per-model speed & cost metrics stored in chrome.storage.session so they
// survive worker sleep and popup close/reopen during a live workshop demo
// without waking Facebook/Threads content scripts.

const BENCHMARK_STORAGE_KEY = 'benchmarkStats';
const BENCHMARK_META_KEY = 'benchmarkMeta';
const MAX_BENCHMARK_SAMPLES = 100;
const BENCHMARK_TARGET_POSTS = 30;
const BENCHMARK_BATCH_SIZE = 6;
const JUDGE_BATCH_SIZE = 10;
let benchmarkChain = Promise.resolve();
let benchmarkRunning = false;
let benchmarkCancelled = false;
let benchmarkTabId = null;
const benchmarkArea = () => chrome.storage.session || chrome.storage.local;

function computeMedian(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return 0;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function appendBounded(list, value) {
  const arr = Array.isArray(list) ? list.slice() : [];
  arr.push(value);
  if (arr.length > MAX_BENCHMARK_SAMPLES) arr.splice(0, arr.length - MAX_BENCHMARK_SAMPLES);
  return arr;
}

function activeCompiledPolicy(config = settings) {
  const map = config && config.compiledPolicies;
  if (!map || typeof map !== 'object') return null;
  const fp = criteriaFingerprint(config.filterCriteria, config.whitelistCriteria);
  const entry = map[fp];
  if (!entry || typeof entry !== 'object' || entry.disabled) return null;
  return Array.isArray(entry.hideTopics) && entry.hideTopics.length > 0 ? entry : null;
}

function policyCacheTag(compiled) {
  if (!compiled) return '';
  return simpleHash(JSON.stringify({
    h: compiled.hideTopics,
    k: compiled.keepExceptions || [],
    t: compiled.rubricTrue || '',
    f: compiled.rubricFalse || ''
  }));
}

const MAX_COMPILED_POLICIES = 12;

async function handleCompileCriteria(rawCriteria, rawWhitelist = '') {
  await settingsReady;
  const fp = criteriaFingerprint(rawCriteria, rawWhitelist);
  if (!fp) return { success: false, policy: null, fingerprint: '' };
  const compilerKey = activeApiKey({ ...settings, processingMode: 'gpt-6-luna' });
  const targetUrl = compilerKey ? effectiveApiUrl(settings.apiUrl, 'gpt-6-luna') : settings.apiUrl;
  const res = await compileFilterCriteria(compilerKey, targetUrl, rawCriteria, rawWhitelist);
  if (res.policy && res.policy.hideTopics && res.policy.hideTopics.length > 0) {
    const prevMap = (settings.compiledPolicies && typeof settings.compiledPolicies === 'object')
      ? { ...settings.compiledPolicies }
      : {};
    prevMap[fp] = { ...res.policy, disabled: false, updatedAt: Date.now() };
    const keys = Object.keys(prevMap);
    if (keys.length > MAX_COMPILED_POLICIES) {
      keys
        .sort((a, b) => (prevMap[a]?.updatedAt || 0) - (prevMap[b]?.updatedAt || 0))
        .slice(0, keys.length - MAX_COMPILED_POLICIES)
        .forEach((k) => { delete prevMap[k]; });
    }
    settings.compiledPolicies = prevMap;
    await chrome.storage.local.set({ compiledPolicies: prevMap });
    if (res.policy.source === 'ai') {
      const costText = `${res.policy.costEstimated ? '~' : ''}${formatCostUsd(res.policy.costUsd || 0)}`;
      addLog({
        level: 'ai',
        tag: 'COMPILE',
        key: 'logCriteriaCompiled',
        params: {
          hide: res.policy.hideTopics.length,
          keep: (res.policy.keepExceptions || []).length,
          ms: res.policy.ms || 0,
          cost: costText
        }
      });
    }
  }
  return { ...res, fingerprint: fp };
}

function benchmarkContextKey(config = settings) {
  let host = 'custom';
  try { host = new URL(String(config.apiUrl || DEFAULT_SETTINGS.apiUrl)).hostname; } catch (_) {}
  return `${host}|${criteriaKeyHash(config)}|${policyCacheTag(activeCompiledPolicy(config))}`;
}

async function readBenchmarkMap() {
  const data = await benchmarkArea().get(BENCHMARK_STORAGE_KEY);
  const raw = data?.[BENCHMARK_STORAGE_KEY];
  return raw && typeof raw === 'object' ? raw : {};
}

async function readBenchmarkMeta() {
  const data = await benchmarkArea().get(BENCHMARK_META_KEY);
  const raw = data?.[BENCHMARK_META_KEY];
  return raw && typeof raw === 'object' ? raw : null;
}

function recordBenchmarkMetrics(metrics, okCount, hiddenCount, contextKey = null, modeOverride = null) {
  if (!metrics) return;
  const hasRealSpend = !metrics.failed && (okCount > 0 || metrics.costUsd > 0 || metrics.promptTokens > 0);
  // In live browsing skip failed HTTP/network calls so transient drops don't clutter
  // the table; in Head-to-Head always record failed calls so errors stay visible.
  if (!hasRealSpend && !modeOverride) return;
  benchmarkChain = benchmarkChain.then(async () => {
    const metaPrev = await readBenchmarkMeta();
    // Preserve a completed Head-to-Head table cleanly so background live-feed
    // scrolling right after the benchmark cannot silently mix into the 30-post rows.
    if (!modeOverride && metaPrev?.kind === 'head-to-head') return;
    const all = { ...(await readBenchmarkMap()) };
    const prev = all[metrics.modeId] || {
      modeId: metrics.modeId,
      label: metrics.label,
      shortLabel: metrics.shortLabel,
      kind: metrics.kind,
      model: metrics.model,
      calls: 0,
      failedCalls: 0,
      posts: 0,
      sentPosts: 0,
      hidden: 0,
      totalMs: 0,
      lastMs: 0,
      minMs: null,
      maxMs: 0,
      callSamplesMs: [],
      postSamplesMs: [],
      p50Ms: 0,
      p50PerPostMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalCostUsd: 0,
      exactCostCalls: 0,
      estimatedCostCalls: 0,
      costEstimated: false,
      lastErrorReason: ''
    };
    const ms = Math.max(0, Math.round(metrics.ms || 0));
    const sentPosts = Math.max(okCount, metrics.batchSize || 0);
    const isOkCall = okCount > 0;
    const perPostMs = isOkCall ? Math.round(ms / okCount) : null;
    const callSamplesMs = isOkCall ? appendBounded(prev.callSamplesMs, ms) : (prev.callSamplesMs || []);
    const postSamplesMs = isOkCall ? appendBounded(prev.postSamplesMs, perPostMs) : (prev.postSamplesMs || []);
    const exactCostCalls = (prev.exactCostCalls || 0) + (hasRealSpend && !metrics.costEstimated ? 1 : 0);
    const estimatedCostCalls = (prev.estimatedCostCalls || 0) + (hasRealSpend && metrics.costEstimated ? 1 : 0);

    all[metrics.modeId] = {
      ...prev,
      model: metrics.model || prev.model,
      calls: prev.calls + (isOkCall ? 1 : 0),
      failedCalls: (prev.failedCalls || 0) + (isOkCall ? 0 : 1),
      posts: prev.posts + okCount,
      sentPosts: (prev.sentPosts || 0) + sentPosts,
      hidden: prev.hidden + hiddenCount,
      totalMs: prev.totalMs + (isOkCall ? ms : 0),
      lastMs: isOkCall ? ms : prev.lastMs,
      minMs: isOkCall ? (prev.minMs === null ? ms : Math.min(prev.minMs, ms)) : prev.minMs,
      maxMs: isOkCall ? Math.max(prev.maxMs || 0, ms) : prev.maxMs,
      callSamplesMs,
      postSamplesMs,
      p50Ms: computeMedian(callSamplesMs),
      p50PerPostMs: computeMedian(postSamplesMs),
      promptTokens: prev.promptTokens + (hasRealSpend ? (metrics.promptTokens || 0) : 0),
      completionTokens: prev.completionTokens + (hasRealSpend ? (metrics.completionTokens || 0) : 0),
      reasoningTokens: prev.reasoningTokens + (hasRealSpend ? (metrics.reasoningTokens || 0) : 0),
      totalCostUsd: prev.totalCostUsd + (hasRealSpend ? (metrics.costUsd || 0) : 0),
      exactCostCalls,
      estimatedCostCalls,
      costEstimated: estimatedCostCalls > 0,
      lastErrorReason: !isOkCall && metrics.errorReason ? String(metrics.errorReason) : (prev.lastErrorReason || '')
    };

    const nextMeta = modeOverride
      ? { ...modeOverride, updatedAt: Date.now() }
      : {
          kind: metaPrev?.kind === 'head-to-head' ? 'mixed' : 'live',
          contextKey: contextKey || metaPrev?.contextKey || '',
          contextChanged: Boolean(metaPrev?.contextKey && contextKey && metaPrev.contextKey !== contextKey),
          updatedAt: Date.now()
        };
    await benchmarkArea().set({ [BENCHMARK_STORAGE_KEY]: all, [BENCHMARK_META_KEY]: nextMeta });
  }).catch(console.error);
}

async function getBenchmarkStats() {
  await benchmarkChain;
  return readBenchmarkMap();
}

async function getBenchmarkMeta() {
  await benchmarkChain;
  return readBenchmarkMeta();
}

function resetBenchmarkStats() {
  benchmarkChain = benchmarkChain.then(async () => {
    await benchmarkArea().set({ [BENCHMARK_STORAGE_KEY]: {}, [BENCHMARK_META_KEY]: null });
  }).catch(console.error);
  return benchmarkChain;
}

async function writeBenchmarkMeta(meta) {
  await benchmarkChain;
  await benchmarkArea().set({ [BENCHMARK_META_KEY]: { ...meta, updatedAt: Date.now() } });
}

function chunkItems(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function findFacebookTab() {
  if (!chrome.tabs || !chrome.tabs.query) return null;
  const queries = [
    { active: true, currentWindow: true, url: '*://*.facebook.com/*' },
    { currentWindow: true, url: '*://*.facebook.com/*' },
    { url: '*://*.facebook.com/*' }
  ];
  for (const q of queries) {
    try {
      const tabs = await chrome.tabs.query(q);
      if (Array.isArray(tabs) && tabs.length > 0 && tabs[0].id != null) return tabs[0];
    } catch (_) {}
  }
  return null;
}

async function ensureFacebookContentScript(tabId) {
  if (!chrome.scripting || !chrome.scripting.executeScript || !chrome.runtime.getManifest) return false;
  const fbEntry = (chrome.runtime.getManifest().content_scripts || [])
    .find((cs) => (cs.matches || []).some((m) => m.includes('facebook.com')));
  if (!fbEntry || !fbEntry.js?.length) return false;
  try {
    if (fbEntry.css?.length && chrome.scripting.insertCSS) {
      await chrome.scripting.insertCSS({ target: { tabId }, files: fbEntry.css }).catch(() => {});
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: fbEntry.js });
    return true;
  } catch (_) {
    return false;
  }
}

async function collectFacebookPostsForBenchmark(targetCount = BENCHMARK_TARGET_POSTS) {
  const fbTab = await findFacebookTab();
  if (!fbTab) return { errorCode: 'no_facebook_tab', items: [] };
  benchmarkTabId = fbTab.id;

  const askTab = () => chrome.tabs.sendMessage(fbTab.id, { action: 'COLLECT_BENCHMARK_POSTS', targetCount });
  let res = null;
  try {
    res = await askTab();
  } catch (_) {
    const injected = await ensureFacebookContentScript(fbTab.id);
    if (injected) {
      try { res = await askTab(); } catch (_) { res = null; }
    }
  }
  if (!res || !Array.isArray(res.items) || res.items.length === 0) {
    return {
      errorCode: res && res.stoppedReason === 'cancelled' ? 'cancelled' : 'no_posts_collected',
      items: [],
      tabId: fbTab.id
    };
  }
  return { items: res.items, tabId: fbTab.id, stoppedReason: res.stoppedReason };
}

async function cancelHeadToHeadBenchmark() {
  benchmarkCancelled = true;
  if (benchmarkTabId != null && chrome.tabs && chrome.tabs.sendMessage) {
    chrome.tabs.sendMessage(benchmarkTabId, { action: 'STOP_BENCHMARK_COLLECT' }).catch(() => {});
  }
  const meta = await readBenchmarkMeta();
  if (meta && meta.running) {
    await writeBenchmarkMeta({ ...meta, running: false, phase: 'cancelled' });
  }
  return { success: true };
}

/**
 * Auto-scroll facebook.com to collect up to 30 real posts (WITHOUT hiding any
 * post on the page), then evaluate the exact same 30 posts in batches of 6
 * sequentially across all 4 models (Jev Decision, Gemini 3.5 Flash Lite,
 * Claude Haiku 5.5, GPT-6 Luna) for an apples-to-apples speed & cost comparison.
 */
async function runHeadToHeadBenchmark(options = {}) {
  if (benchmarkRunning) {
    return { success: false, errorCode: 'already_running' };
  }
  await settingsReady;
  const config = { ...settings };
  const criteria = hasCriteria(config) ? config.filterCriteria : DEFAULT_SETTINGS.filterCriteria;
  const whitelist = config.whitelistCriteria || '';
  const threshold = config.confidenceThreshold;
  const targetCount = Math.min(50, Math.max(5, Number(options.targetCount) || BENCHMARK_TARGET_POSTS));
  const critFp = criteriaFingerprint(criteria, whitelist);
  let compiledPolicy = activeCompiledPolicy({ ...config, filterCriteria: criteria, whitelistCriteria: whitelist });
  const explicitlyRaw = Boolean(config.compiledPolicies?.[critFp]?.disabled);
  if (!compiledPolicy && !explicitlyRaw) {
    const compiledRes = await handleCompileCriteria(criteria, whitelist);
    if (compiledRes && compiledRes.policy && compiledRes.policy.hideTopics?.length > 0) {
      compiledPolicy = compiledRes.policy;
    }
  }

  // Verify at least one API key exists before scrolling the user's feed
  const modes = self.__jevProviders.PROCESSING_MODES;
  const runnableModes = modes.filter((m) => !!activeApiKey({ ...config, processingMode: m.id }));
  if (runnableModes.length === 0) {
    return { success: false, errorCode: 'missing_key' };
  }

  benchmarkRunning = true;
  benchmarkCancelled = false;
  benchmarkTabId = null;
  let activeTabId = null;

  try {
    await resetBenchmarkStats();
    const ctxKey = benchmarkContextKey(config);
    await writeBenchmarkMeta({
      kind: 'head-to-head',
      source: 'facebook-scroll',
      running: true,
      phase: 'collecting',
      collected: 0,
      target: targetCount,
      postCount: 0,
      contextKey: ctxKey,
      contextChanged: false
    });

    const collected = await collectFacebookPostsForBenchmark(targetCount);
    activeTabId = collected.tabId ?? null;
    if (collected.errorCode || collected.items.length === 0) {
      await writeBenchmarkMeta({
        kind: 'head-to-head',
        source: 'facebook-scroll',
        running: false,
        phase: collected.errorCode === 'cancelled' ? 'cancelled' : 'error',
        errorCode: collected.errorCode || 'no_posts_collected',
        collected: 0,
        target: targetCount,
        postCount: 0,
        contextKey: ctxKey,
        contextChanged: false
      });
      return { success: false, errorCode: collected.errorCode || 'no_posts_collected' };
    }

    const items = collected.items;
    const batches = chunkItems(items, BENCHMARK_BATCH_SIZE);
    const judgeModel = resolveJudgeModel(options.judgeModel || config.benchmarkJudgeModel);
    const judgeKey = judgeModel.id !== 'none' ? activeApiKey({ ...config, processingMode: 'gemini-3.5-flash-lite' }) : '';
    const judgeBatches = judgeModel.id !== 'none' && judgeKey ? chunkItems(items, JUDGE_BATCH_SIZE) : [];
    const totalBatches = runnableModes.length * batches.length + judgeBatches.length;
    let completedBatches = 0;
    const verdictsByMode = {};

    addLog({
      level: 'info',
      tag: 'BENCH',
      key: 'logBenchCollected',
      params: { n: items.length, batches: batches.length, models: runnableModes.length }
    });

    const outcomes = [];
    for (let mIdx = 0; mIdx < modes.length; mIdx++) {
      const mode = modes[mIdx];
      if (benchmarkCancelled) break;
      const key = activeApiKey({ ...config, processingMode: mode.id });
      if (!key) {
        outcomes.push({ modeId: mode.id, skipped: true, reason: 'missing_key' });
        continue;
      }

      const modeVerdicts = new Map();
      verdictsByMode[mode.id] = modeVerdicts;
      let modelOk = 0;
      let modelHidden = 0;
      let modelMs = 0;
      let modelCost = 0;

      for (let bIdx = 0; bIdx < batches.length; bIdx++) {
        if (benchmarkCancelled) break;
        const batch = batches[bIdx];
        const evalMeta = {
          kind: 'head-to-head',
          source: 'facebook-scroll',
          running: true,
          phase: 'evaluating',
          collected: items.length,
          target: targetCount,
          postCount: items.length,
          batchSize: BENCHMARK_BATCH_SIZE,
          batchesPerModel: batches.length,
          currentModel: mode.shortLabel,
          modelIndex: mIdx + 1,
          totalModels: modes.length,
          batchIndex: bIdx + 1,
          completedBatches,
          totalBatches,
          contextKey: ctxKey,
          contextChanged: false
        };
        await writeBenchmarkMeta(evalMeta);
        if (activeTabId != null && chrome.tabs && chrome.tabs.sendMessage) {
          chrome.tabs.sendMessage(activeTabId, {
            action: 'SET_BENCHMARK_MODE',
            active: true,
            hudText: `⚡ ZenFeed Benchmark (${items.length} bài · không ẩn): ${mode.shortLabel} batch ${bIdx + 1}/${batches.length}...`
          }).catch(() => {});
        }

        const runCall = async (subBatch, isRetry = false) => {
          const { results, metrics } = await evaluateBatchWithMetrics(
            key,
            config.apiUrl,
            subBatch,
            criteria,
            threshold,
            whitelist,
            mode.id,
            compiledPolicy
          );

          const ok = results.filter((r) => !r.error);
          const hidden = ok.filter((r) => shouldHidePost(r.violation === true, r.confidence, threshold, r.whitelistConfidence));
          ok.forEach((r) => {
            modeVerdicts.set(r.id, {
              shouldHide: shouldHidePost(r.violation === true, r.confidence, threshold, r.whitelistConfidence),
              confidence: r.confidence
            });
          });
          modelOk += ok.length;
          modelHidden += hidden.length;
          modelMs += metrics.ms || 0;
          modelCost += metrics.costUsd || 0;

          recordBenchmarkMetrics(metrics, ok.length, hidden.length, ctxKey, {
            ...evalMeta,
            completedBatches
          });
          await benchmarkChain;

          if (ok.length > 0) {
            const msPerPost = Math.round(metrics.ms / ok.length);
            const costText = `${metrics.costEstimated ? '~' : ''}${formatCostUsd(metrics.costUsd)}`;
            addLog({
              level: 'ai',
              tag: metrics.tag || 'JEV-AI',
              key: 'logBatchMetrics',
              params: {
                model: metrics.shortLabel,
                n: ok.length,
                ms: metrics.ms,
                msPerPost,
                cost: costText,
                inTok: metrics.promptTokens,
                outTok: metrics.completionTokens,
                hidden: hidden.length,
                safe: ok.length - hidden.length
              },
              meta: {
                modeId: metrics.modeId,
                kind: metrics.kind,
                model: metrics.model,
                ms: metrics.ms,
                msPerPost,
                costUsd: metrics.costUsd,
                costEstimated: metrics.costEstimated === true,
                promptTokens: metrics.promptTokens,
                completionTokens: metrics.completionTokens,
                reasoningTokens: metrics.reasoningTokens || 0,
                posts: ok.length,
                hidden: hidden.length,
                safe: ok.length - hidden.length,
                headToHead: true,
                retry: isRetry
              }
            });
          } else {
            addLog({
              level: 'error',
              tag: metrics.tag || 'ERROR',
              key: 'logEvalError',
              params: { n: subBatch.length },
              details: metrics.errorReason ? `${mode.shortLabel}: ${metrics.errorReason}` : undefined
            });
          }

          const okIds = new Set(ok.map((r) => r.id));
          return {
            okCount: ok.length,
            missing: subBatch.filter((it) => !okIds.has(it.id)),
            metrics
          };
        };

        const firstPass = await runCall(batch, false);
        const isAuthError = firstPass.metrics && [401, 402, 403].includes(firstPass.metrics.httpStatus);
        if (firstPass.missing.length > 0 && !isAuthError && !benchmarkCancelled) {
          // Retry missing items once so transient parse/truncation/network hiccups
          // don't leave a model with fewer posts than its peers.
          const retryPass = await runCall(firstPass.missing, true);
          // If an HTTP 200 retry still returns 0 ok on a multi-post batch (e.g. one
          // post triggers upstream content_filter/refusal), bisect so the other posts
          // in the batch are not lost.
          if (retryPass.okCount === 0 && !retryPass.metrics.failed && retryPass.missing.length > 1 && !benchmarkCancelled) {
            const mid = Math.ceil(retryPass.missing.length / 2);
            const halves = [retryPass.missing.slice(0, mid), retryPass.missing.slice(mid)];
            for (const half of halves) {
              if (benchmarkCancelled || half.length === 0) break;
              const halfPass = await runCall(half, true);
              if (halfPass.okCount === 0 && !halfPass.metrics.failed && half.length > 1 && !benchmarkCancelled) {
                for (const single of half) {
                  if (benchmarkCancelled) break;
                  await runCall([single], true);
                }
              }
            }
          }
        }
        completedBatches++;
        await writeBenchmarkMeta({ ...evalMeta, completedBatches });
      }

      outcomes.push({
        modeId: mode.id,
        ok: modelOk,
        hidden: modelHidden,
        ms: modelMs,
        costUsd: modelCost,
        failed: modelOk === 0
      });
    }

    // Phase 3: Blind Flagship LLM-as-a-Judge scores all 4 models on the exact same 30 posts
    let judgeSummary = null;
    if (!benchmarkCancelled && judgeBatches.length > 0 && outcomes.some((o) => !o.skipped && !o.failed)) {
      const judgeVerdicts = new Map();
      let judgeMs = 0;
      let judgeCostUsd = 0;
      let judgeInTok = 0;
      let judgeOutTok = 0;
      let judgeEstimated = false;

      for (let jb = 0; jb < judgeBatches.length; jb++) {
        if (benchmarkCancelled) break;
        const jBatch = judgeBatches[jb];
        await writeBenchmarkMeta({
          kind: 'head-to-head',
          source: 'facebook-scroll',
          running: true,
          phase: 'judging',
          collected: items.length,
          target: targetCount,
          postCount: items.length,
          batchSize: BENCHMARK_BATCH_SIZE,
          batchesPerModel: batches.length,
          currentModel: judgeModel.shortLabel,
          batchIndex: jb + 1,
          judgeBatches: judgeBatches.length,
          completedBatches,
          totalBatches,
          contextKey: ctxKey,
          contextChanged: false
        });
        if (activeTabId != null && chrome.tabs && chrome.tabs.sendMessage) {
          chrome.tabs.sendMessage(activeTabId, {
            action: 'SET_BENCHMARK_MODE',
            active: true,
            hudText: `⚖️ Trọng tài ${judgeModel.shortLabel} đang chấm đáp án chuẩn (${jb + 1}/${judgeBatches.length})...`
          }).catch(() => {});
        }

        const { results: jRes, metrics: jMet } = await evaluateWithJudge(
          judgeKey,
          config.apiUrl,
          jBatch,
          criteria,
          whitelist,
          judgeModel.id,
          compiledPolicy,
          threshold
        );
        completedBatches++;
        judgeMs += jMet.ms || 0;
        judgeCostUsd += jMet.costUsd || 0;
        judgeInTok += jMet.promptTokens || 0;
        judgeOutTok += jMet.completionTokens || 0;
        if (jMet.costEstimated) judgeEstimated = true;
        jRes.forEach((r) => {
          if (!r.error) judgeVerdicts.set(r.id, { shouldHide: r.shouldHide === true, confidence: r.confidence, reason: r.reason || '' });
        });
      }

      if (judgeVerdicts.size > 0 && !benchmarkCancelled) {
        let judgeHidden = 0;
        judgeVerdicts.forEach((v) => { if (v.shouldHide) judgeHidden++; });
        const statsNow = { ...(await getBenchmarkStats()) };
        const scoreParts = [];
        for (const mode of modes) {
          if (!statsNow[mode.id] || !verdictsByMode[mode.id]) continue;
          const score = scoreModelAgainstJudge(judgeVerdicts, verdictsByMode[mode.id]);
          statsNow[mode.id] = { ...statsNow[mode.id], judgeScore: score };
          scoreParts.push(`${mode.shortLabel} ${score.accuracy}%`);
        }
        await benchmarkArea().set({ [BENCHMARK_STORAGE_KEY]: statsNow });

        judgeSummary = {
          modelId: judgeModel.id,
          label: judgeModel.shortLabel,
          judgedPosts: judgeVerdicts.size,
          judgeHidden,
          ms: judgeMs,
          costUsd: judgeCostUsd,
          costEstimated: judgeEstimated,
          promptTokens: judgeInTok,
          completionTokens: judgeOutTok
        };
        const jCostText = `${judgeEstimated ? '~' : ''}${formatCostUsd(judgeCostUsd)}`;
        addLog({
          level: 'success',
          tag: 'JUDGE',
          key: 'logJudgeSummary',
          params: {
            judge: judgeModel.shortLabel,
            n: judgeVerdicts.size,
            hidden: judgeHidden,
            ms: judgeMs,
            cost: jCostText,
            scores: scoreParts.join(' · ')
          },
          meta: {
            kind: 'judge',
            model: judgeModel.id,
            ms: judgeMs,
            costUsd: judgeCostUsd,
            costEstimated: judgeEstimated,
            promptTokens: judgeInTok,
            completionTokens: judgeOutTok,
            posts: judgeVerdicts.size,
            hidden: judgeHidden
          }
        });
      }
    }

    const incompleteModels = outcomes
      .filter((o) => !o.skipped && o.ok < items.length)
      .map((o) => o.modeId);

    const finalMeta = {
      kind: 'head-to-head',
      source: 'facebook-scroll',
      running: false,
      phase: benchmarkCancelled ? 'cancelled' : 'done',
      collected: items.length,
      target: targetCount,
      postCount: items.length,
      batchSize: BENCHMARK_BATCH_SIZE,
      batchesPerModel: batches.length,
      completedBatches,
      totalBatches,
      incompleteModels,
      judge: judgeSummary,
      contextKey: ctxKey,
      contextChanged: false
    };
    await writeBenchmarkMeta(finalMeta);

    return {
      success: outcomes.some((o) => !o.skipped && !o.failed),
      cancelled: benchmarkCancelled,
      source: 'facebook-scroll',
      postCount: items.length,
      batchesPerModel: batches.length,
      judge: judgeSummary,
      outcomes,
      stats: await getBenchmarkStats(),
      meta: await getBenchmarkMeta()
    };
  } finally {
    benchmarkRunning = false;
    benchmarkTabId = null;
    if (activeTabId != null && chrome.tabs && chrome.tabs.sendMessage) {
      chrome.tabs.sendMessage(activeTabId, { action: 'SET_BENCHMARK_MODE', active: false }).catch(() => {});
    }
  }
}

// ==================== THROTTLED WARNINGS ====================

const lastWarnAt = new Map();
function warnThrottled(key, entry, intervalMs = 60000) {
  const now = Date.now();
  if (now - (lastWarnAt.get(key) || 0) < intervalMs) return;
  lastWarnAt.set(key, now);
  addLog(entry);
}

// ==================== INJECT INTO OPEN TABS ====================
// Chrome only runs manifest content scripts on page loads that happen AFTER the
// extension is installed/reloaded. Inject into tabs already open (Facebook,
// Threads, ...) so filtering starts without the user having to refresh.

/** Every supported URL pattern across all content_scripts entries. */
function allContentScriptMatches() {
  return [...new Set((chrome.runtime.getManifest().content_scripts || [])
    .flatMap(cs => cs.matches || []))];
}

chrome.runtime.onInstalled.addListener(async () => {
  // Query per entry and let Chrome apply its own match patterns — the
  // per-platform match sets are disjoint, so each tab gets exactly its
  // platform's selector/extractor pair injected.
  const entries = chrome.runtime.getManifest().content_scripts || [];
  for (const cs of entries) {
    if (!cs.matches?.length) continue;
    const tabs = await chrome.tabs.query({ url: cs.matches });
    for (const tab of tabs) {
      const target = { tabId: tab.id };
      try {
        if (cs.css?.length) await chrome.scripting.insertCSS({ target, files: cs.css });
        await chrome.scripting.executeScript({ target, files: cs.js });
      } catch (err) {
        console.warn('[Jev] Could not inject into tab', tab.id, err && err.message);
      }
    }
  }
});

// ==================== MESSAGE DISPATCHER ====================

// Actions only the extension's own pages (popup) may trigger — never content scripts.
const EXTENSION_PAGE_ONLY = new Set([
  'TEST_API_KEY', 'CLEAR_CACHE', 'GET_LOGS', 'CLEAR_LOGS',
  'GET_BENCHMARK_STATS', 'RESET_BENCHMARK_STATS',
  'RUN_HEAD_TO_HEAD_BENCHMARK', 'CANCEL_HEAD_TO_HEAD_BENCHMARK',
  'COMPILE_CRITERIA'
]);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || sender.id !== chrome.runtime.id) return;
  if (EXTENSION_PAGE_ONLY.has(message.action) && sender.tab) return;

  switch (message.action) {
    case 'TEST_API_KEY': {
      const requestedMode = message.processingMode || settings.processingMode;
      testApiKey(message.apiKey, message.apiUrl, message.lang || settings.language, requestedMode).then((res) => {
        const mode = resolveProcessingMode(requestedMode);
        addLog(res.success
          ? {
              level: 'success',
              tag: 'KEY',
              key: 'logKeyOk',
              params: { endpoint: `${mode.shortLabel} @ ${String(message.apiUrl || 'TypeSafe AI')}${Number.isFinite(res.ms) ? ` (${res.ms}ms)` : ''}` }
            }
          : { level: 'error', tag: 'KEY', key: 'logKeyFail', params: { error: String(res.error || 'Invalid') } });
        if (res.success) {
          apiCooldownUntil = 0; // connectivity confirmed — allow immediate retries
          apiFailing = false;
          updateHealth();
        }
        sendResponse(res);
      });
      return true;
    }

    case 'EVALUATE_BATCH':
      handleBatchEvaluation(message.items, makePartialSender(sender), platformOfSender(sender), message.urgent === true).then(sendResponse, (err) => {
        console.error('[Jev] handleBatchEvaluation failed:', err);
        sendResponse((message.items || []).map(it => ({ id: it.id, shouldHide: false, confidence: 0, error: true })));
      });
      return true;

    case 'MARK_SAFE':
      markSafe(message, sender).then(sendResponse, () => sendResponse({ success: false }));
      return true;

    case 'UX_METRIC':
      recordDeferred(message.deferred);
      return false;

    case 'TAB_STATUS':
      if (sender.tab && Number.isInteger(message.hidden) && message.hidden >= 0) {
        tabHidden.set(sender.tab.id, message.hidden);
        renderBadge(sender.tab.id);
      }
      return false;

    case 'CLEAR_CACHE':
      // Existing callers may finish, but new calls must not join them and
      // their results must not repopulate the cache after this clear.
      inflight.clear();
      decisionCache.clear().then(() => {
        // Tabs keep a local copy of hot decisions — drop those too
        chrome.tabs.query({ url: allContentScriptMatches() }).then((tabs) => {
          tabs.forEach(tab => chrome.tabs.sendMessage(tab.id, { action: 'CACHE_CLEARED' }).catch(() => {}));
        }).catch(() => {});
        addLog({ level: 'info', tag: 'CACHE', key: 'logCacheCleared' });
        sendResponse({ success: true });
      }, () => sendResponse({ success: false }));
      return true;

    case 'GET_LOGS':
      getLogs().then(sendResponse);
      return true;

    case 'CLEAR_LOGS':
      clearLogs().then(sendResponse);
      return true;

    case 'GET_BENCHMARK_STATS':
      Promise.all([getBenchmarkStats(), getBenchmarkMeta()])
        .then(([stats, meta]) => sendResponse({ ...stats, __meta: meta }))
        .catch(() => sendResponse({}));
      return true;

    case 'RESET_BENCHMARK_STATS':
      resetBenchmarkStats().then(() => {
        addLog({ level: 'info', tag: 'BENCH', key: 'logBenchmarkReset' });
        sendResponse({ success: true });
      }, () => sendResponse({ success: false }));
      return true;

    case 'RUN_HEAD_TO_HEAD_BENCHMARK':
      runHeadToHeadBenchmark({ targetCount: message.targetCount, judgeModel: message.judgeModel }).then(sendResponse, (err) => {
        console.error('[Jev] Head-to-head benchmark failed:', err);
        sendResponse({ success: false, error: err && err.message ? err.message : 'Benchmark failed' });
      });
      return true;

    case 'CANCEL_HEAD_TO_HEAD_BENCHMARK':
      cancelHeadToHeadBenchmark().then(sendResponse, () => sendResponse({ success: false }));
      return true;

    case 'COMPILE_CRITERIA':
      handleCompileCriteria(message.filterCriteria, message.whitelistCriteria)
        .then(sendResponse, () => sendResponse({ success: false, policy: null }));
      return true;

    case 'BENCHMARK_COLLECT_PROGRESS':
      if (benchmarkRunning) {
        readBenchmarkMeta().then((meta) => {
          if (!benchmarkRunning || !meta || meta.phase !== 'collecting') return;
          return writeBenchmarkMeta({
            ...meta,
            collected: Math.max(0, Number(message.collected) || 0),
            target: Math.max(1, Number(message.target) || BENCHMARK_TARGET_POSTS)
          });
        }).catch(() => {});
      }
      return false;

    case 'GET_HOT_DECISIONS':
      settingsReady.then(async () => {
        const config = resolvePlatformSettings(settings, platformOfSender(sender));
        const criteriaHash = criteriaKeyHash(config);
        const entries = await decisionCache.recent(decisionSuffix(config), 500);
        sendResponse({ criteriaHash, entries });
      }).catch(() => sendResponse({ criteriaHash: '', entries: [] }));
      return true;

    case 'LOCAL_STATS':
      // Decisions the content script resolved from its own local cache
      if (Number.isInteger(message.scanned) && message.scanned > 0) {
        recordStats(message.scanned, Math.max(0, message.hidden | 0), message.scanned);
      }
      return false;

    case 'LOG_EVENT':
      { // fire-and-forget; only i18n keys + params are accepted from content scripts
        const log = message.log || {};
        addLog({ level: log.level, tag: log.tag, key: log.key, params: log.params, details: log.details });
      }
      return false;
  }
});

// ==================== USER FEEDBACK ====================

const criteriaKeyHash = (config = settings) => simpleHash(criteriaFingerprint(config.filterCriteria, config.whitelistCriteria));
const decisionSuffix = (config = settings) =>
  decisionCacheSuffix(criteriaKeyHash(config), config.apiUrl, config.processingMode, policyCacheTag(activeCompiledPolicy(config)));

/**
 * "Ẩn nhầm": the user says this content must not be hidden under the current
 * criteria. Stored as a user override in the decision cache — never re-sent
 * to the API, applies to every copy of the same content in every tab.
 */
async function markSafe(message, sender) {
  const hash = typeof message.hash === 'string' ? message.hash : '';
  if (!/^[0-9a-f]{1,16}$/.test(hash)) return { success: false };
  await settingsReady;
  // The override lands under the SENDING platform's criteria hash, so a
  // "not spam" click on a customized Threads never spares the post on Facebook.
  const config = resolvePlatformSettings(settings, platformOfSender(sender));
  decisionCache.set(`${hash}${decisionSuffix(config)}`, { violation: false, confidence: 0, user: true });
  const author = typeof message.author === 'string' ? message.author.slice(0, 80) : 'Unknown';
  addLog({ level: 'info', tag: 'FEEDBACK', key: 'logFeedback', params: { author } });
  if (sender.tab) recordStats(0, -1, 0);
  return { success: true };
}

// ==================== BATCH EVALUATION ====================

/**
 * Push cache-hit decisions to the requesting tab as soon as they are known,
 * so they never wait for the API call made for the other posts of the batch.
 * The final response still carries every item; the content script ignores
 * ids it already applied.
 */
function makePartialSender(sender) {
  if (!sender.tab || !chrome.tabs || !chrome.tabs.sendMessage) return null;
  const opts = Number.isInteger(sender.frameId) ? { frameId: sender.frameId } : undefined;
  return (decisions) => {
    if (decisions.length === 0) return;
    try {
      const p = chrome.tabs.sendMessage(sender.tab.id, { action: 'PARTIAL_DECISIONS', decisions }, opts);
      if (p && p.catch) p.catch(() => {});
    } catch (_) {}
  };
}

// Requests currently on the wire, keyed by cache key. A post that appears in
// several batches/tabs at once (same ad twice, two tabs) is only paid for once.
const inflight = new Map();
const MAX_CONCURRENT_API_REQUESTS = 2;
let activeApiRequests = 0;
const apiRequestQueue = [];
const MAX_QUEUE_WAIT_MS = 9000; // content script times out at 12s for Jev
const LLM_MAX_QUEUE_WAIT_MS = 25000; // content script times out at 30s for LLMs

function drainApiRequestQueue() {
  while (activeApiRequests < MAX_CONCURRENT_API_REQUESTS && apiRequestQueue.length > 0) {
    const job = apiRequestQueue.shift();
    // The content script gave up on this request long ago — don't spend an
    // API call (and a slot) on results nobody is waiting for.
    if (Date.now() - job.queuedAt > job.maxWaitMs) { job.resolve(job.expire()); continue; }
    activeApiRequests++;
    Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
      activeApiRequests--;
      drainApiRequestQueue();
    });
  }
}

function queueApiRequest(run, expire, urgent = false, maxWaitMs = MAX_QUEUE_WAIT_MS) {
  return new Promise((resolve, reject) => {
    const job = { run, expire, resolve, reject, queuedAt: Date.now(), maxWaitMs };
    // Posts the user is looking at go before look-ahead prefetch (FIFO among
    // themselves), so a burst of prefetch batches cannot delay what is on screen.
    if (urgent) {
      let at = 0;
      while (at < apiRequestQueue.length && apiRequestQueue[at].urgent) at++;
      job.urgent = true;
      apiRequestQueue.splice(at, 0, job);
    } else {
      apiRequestQueue.push(job);
    }
    drainApiRequestQueue();
  });
}

// After an API failure, fail fast for a short window instead of hammering a
// down/blocked endpoint on every scroll (posts are retried after it expires).
const API_COOLDOWN_MS = 10000;
let apiCooldownUntil = 0;

const author = (item) => item.author || 'Unknown';

/**
 * Process a batch of post candidates from Content Script.
 * Item ids are unique per DOM element; `hash` identifies the content, so
 * duplicate content is evaluated once and fanned out to every element.
 *
 * Result flags: `error` = transient failure (retry later, never cached);
 * `skipped` = filter not configured/disabled (re-check once configured).
 * @param {Array<{id: string, hash: string, text: string, author?: string}>} items
 * @param {((decisions: object[]) => void)|null} onPartial
 * @param {string} [platform='facebook'] sender's platform — picks Chung or its own profile
 * @param {boolean} [urgent=false] batch holds a post inside the reader's view: queue ahead of prefetch
 */
async function handleBatchEvaluation(items, onPartial = null, platform = 'facebook', urgent = false) {
  if (!Array.isArray(items) || items.length === 0) return [];
  await settingsReady;
  const config = { ...resolvePlatformSettings(settings, platform) };

  const skippedAll = () => items.map(it => ({ id: it.id, shouldHide: false, confidence: 0, skipped: true }));

  if (!config.extensionEnabled) return skippedAll();

  if (!hasKey(config)) {
    warnThrottled('no-key', {
      level: 'warn',
      tag: 'WARN',
      key: 'logNoKey'
    });
    return skippedAll();
  }

  if (!hasCriteria(config)) {
    warnThrottled('no-criteria', {
      level: 'warn',
      tag: 'WARN',
      key: 'logNoCriteria'
    });
    return skippedAll();
  }

  const threshold = config.confidenceThreshold;
  // Fence the whole operation from the start. If the cache is cleared while
  // getMany is waiting on IndexedDB, this batch must not repopulate it.
  const generationAtStart = decisionCache.getGeneration();
  const suffix = decisionSuffix(config);
  const keyOf = (item) => `${item.hash}${suffix}`;

  /** @type {Map<string, Promise<object>>} cacheKey -> promise of RAW decision */
  const pendingByKey = new Map();
  /** @type {Map<string, object>} cacheKey -> representative item */
  const reps = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!reps.has(key)) reps.set(key, item); // duplicate content in this batch
  }

  // One cache transaction for the whole batch
  const cached = await decisionCache.getMany([...reps.keys()].filter(k => !inflight.has(k)));
  let cacheHits = 0;
  /** @type {Map<string, object>} cacheKey -> item to send */
  const toFetch = new Map();

  for (const [key, item] of reps) {
    const hit = cached.get(key);
    if (hit) {
      cacheHits++;
      pendingByKey.set(key, Promise.resolve({ ...hit, fromCache: true }));
    } else if (inflight.has(key)) {
      pendingByKey.set(key, inflight.get(key));
    } else {
      toFetch.set(key, item);
    }
  }

  if (onPartial && cacheHits > 0) {
    const early = [];
    for (const item of items) {
      const hit = cached.get(keyOf(item));
      if (hit) early.push(buildResult(item.id, { ...hit, fromCache: true }, threshold));
    }
    onPartial(early);
  }

  if (toFetch.size > 0) {
    const sending = [...toFetch.values()];
    const activeMode = resolveProcessingMode(config.processingMode);
    const maxWaitMs = activeMode.kind === 'llm' ? LLM_MAX_QUEUE_WAIT_MS : MAX_QUEUE_WAIT_MS;
    const apiPromise = queueApiRequest(() => {
      if (generationAtStart !== decisionCache.getGeneration()) {
        return sending.map(it => ({ id: it.id, error: true }));
      }
      if (Date.now() < apiCooldownUntil) {
        return sending.map(it => ({ id: it.id, error: true }));
      }
      return evaluateBatchWithMetrics(
        activeApiKey(config),
        config.apiUrl,
        sending,
        config.filterCriteria,
        threshold,
        config.whitelistCriteria,
        config.processingMode,
        activeCompiledPolicy(config)
      ).then(({ results, metrics }) => {
        logApiBatch(results, sending, threshold, metrics, benchmarkContextKey(config));
        // Cooldown only for a whole-call failure (network/HTTP). A single
        // unparsable answer must not stall filtering of every other post.
        if (results.length > 0 && results.every(r => r.error) && Date.now() >= apiCooldownUntil) {
          apiCooldownUntil = Date.now() + API_COOLDOWN_MS;
          if (!apiFailing) { apiFailing = true; updateHealth(); }
        }
        return results;
      });
    }, () => sending.map(it => ({ id: it.id, error: true })), urgent, maxWaitMs);

    const byId = apiPromise.then((results) => new Map(results.map(r => [r.id, r])));

    for (const [key, rep] of toFetch) {
      const p = byId.then((map) => {
        const res = map.get(rep.id) || { error: true };
        if (res.error) return { error: true };
        // F1: only real decisions are cached; F3: cache RAW values
        const raw = { violation: res.violation === true, confidence: res.confidence };
        if (Number.isFinite(res.whitelistConfidence)) raw.whitelistConfidence = res.whitelistConfidence;
        if (res.reason) raw.reason = res.reason;
        decisionCache.set(key, raw, generationAtStart);
        return raw;
      });
      inflight.set(key, p);
      const clearInflight = () => { if (inflight.get(key) === p) inflight.delete(key); };
      p.then(clearInflight, clearInflight);
      pendingByKey.set(key, p);
    }
  }

  // Resolve every item (duplicates share their representative's decision)
  const results = await Promise.all(items.map(async (item) => {
    return buildResult(item.id, await pendingByKey.get(keyOf(item)), threshold);
  }));

  if (generationAtStart !== decisionCache.getGeneration()) {
    return items.map(item => ({ id: item.id, shouldHide: false, confidence: 0, error: true }));
  }

  // Logging never blocks the response
  const errorCount = results.filter(r => r.error).length;
  if (errorCount > 0) {
    warnThrottled('eval-error', {
      level: 'error',
      tag: 'ERROR',
      key: 'logEvalError',
      params: { n: errorCount }
    }, API_COOLDOWN_MS);
  }

  const decided = results.filter(r => !r.error);
  const cacheHidden = decided.filter(r => r.shouldHide && r.fromCache).length;
  if (cacheHidden > 0) {
    addLog({ level: 'success', tag: 'CACHE', key: 'logCacheHidden', params: { n: cacheHidden } });
  }
  recordStats(decided.length, decided.filter(r => r.shouldHide).length, cacheHits);

  return results;
}

function buildResult(id, raw, threshold) {
  if (raw.error) return { id, shouldHide: false, confidence: 0, error: true };
  const result = {
    id,
    shouldHide: shouldHidePost(raw.violation === true, raw.confidence, threshold, raw.whitelistConfidence),
    confidence: raw.confidence,
    // raw verdict: lets the content script re-gate it locally (threshold/whitelist)
    violation: raw.violation === true,
    fromCache: raw.fromCache === true
  };
  if (Number.isFinite(raw.whitelistConfidence)) result.whitelistConfidence = raw.whitelistConfidence;
  if (raw.reason) result.reason = raw.reason;
  if (raw.user) result.user = true;
  return result;
}

/**
 * One log line per API call (instead of one per post): the popup log stays
 * readable and surfaces speed (ms, ms/post) + cost ($, tokens) clearly for
 * live workshop comparisons between Jev Decision and no-thinking LLMs.
 */
function logApiBatch(results, sent, threshold, metrics, contextKey = null) {
  const byId = new Map(sent.map(it => [it.id, it]));
  const ok = results.filter(r => !r.error);
  if (ok.length > 0 && apiFailing) { apiFailing = false; updateHealth(); }

  const hidden = ok.filter(r => shouldHidePost(r.violation === true, r.confidence, threshold, r.whitelistConfidence));
  hidden.forEach((r) => {
    addLog({
      level: 'success',
      tag: 'HIDDEN',
      key: r.reason ? 'logHiddenReason' : 'logHidden',
      params: { author: author(byId.get(r.id) || {}), reason: r.reason || '', pct: r.confidence }
    });
  });
  // Record even parse-failed HTTP 200 calls so billed tokens/cost are never dropped.
  recordBenchmarkMetrics(metrics, ok.length, hidden.length, contextKey);
  if (ok.length === 0) return;
  // Use ok.length as denominator so log ms/post matches benchmarkStats ms/post exactly.
  const msPerPost = Math.round(metrics.ms / ok.length);
  const costText = `${metrics.costEstimated ? '~' : ''}${formatCostUsd(metrics.costUsd)}`;
  addLog({
    level: 'ai',
    tag: metrics.tag || 'JEV-AI',
    key: 'logBatchMetrics',
    params: {
      model: metrics.shortLabel || 'Jev',
      n: ok.length,
      ms: metrics.ms,
      msPerPost,
      cost: costText,
      inTok: metrics.promptTokens,
      outTok: metrics.completionTokens,
      hidden: hidden.length,
      safe: ok.length - hidden.length
    },
    meta: {
      modeId: metrics.modeId,
      kind: metrics.kind,
      model: metrics.model,
      ms: metrics.ms,
      msPerPost,
      costUsd: metrics.costUsd,
      costEstimated: metrics.costEstimated === true,
      promptTokens: metrics.promptTokens,
      completionTokens: metrics.completionTokens,
      reasoningTokens: metrics.reasoningTokens || 0,
      posts: ok.length,
      hidden: hidden.length,
      safe: ok.length - hidden.length
    }
  });
}
