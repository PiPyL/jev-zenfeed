/**
 * Decision providers — single source for URL, model, probe, and key link.
 *
 * To add a provider:
 * 1. Append one record to PROVIDERS.
 * 2. Add labelKey, hintKey, and placeholderKey in every language in i18n.js.
 * 3. permission 'required' must also be listed in manifest host_permissions.
 *    permission 'optional' is requested on the click that selects or tests it
 *    (optional_host_permissions already allows that prompt).
 * Do not add a second HTTP client. Tests lock steps 2 and 3.
 *
 * Dual-mode: classic popup script and the service-worker module.
 */
(function registerProviders(root) {
  const PROVIDERS = Object.freeze([
    // Array order = chip order in the popup. Nothing keys off the index:
    // lookups go by id/host, requiredHosts() filters by permission.
    Object.freeze({
      id: 'typesafe',
      apiUrl: 'https://api.typesafe.ai/v1',
      hosts: Object.freeze(['api.typesafe.ai']),
      model: 'jev-1.14.0',
      probe: 'models',
      keyUrl: 'https://console.typesafe.ai/',
      permission: 'required',
      labelKey: 'providerTypeSafe',
      hintKey: 'providerTypeSafeHint',
      placeholderKey: 'apiKeyPlaceholderTypeSafe'
    }),
    Object.freeze({
      id: 'openrouter',
      apiUrl: 'https://openrouter.ai/api/v1',
      hosts: Object.freeze(['openrouter.ai']),
      model: 'typesafe/jev-1.14',
      // OpenRouter serves Jev decisions under /api/alpha/decisions; it has no
      // /v1/systemone route. Empty for providers that append /systemone.
      decisionsUrl: 'https://openrouter.ai/api/alpha/decisions',
      probe: 'systemone',
      keyUrl: 'https://openrouter.ai/settings/keys',
      // Optional so an update does not disable the extension for current users.
      permission: 'optional',
      labelKey: 'providerOpenRouter',
      hintKey: 'providerOpenRouterHint',
      placeholderKey: 'apiKeyPlaceholderOpenRouter',
      keyShapePrefix: 'sk-or-',
      keyShapeHintKey: 'keyShapeOpenRouter'
    })
  ]);

  const CUSTOM_MODEL = 'jev-latest';

  /**
   * Processing modes for the workshop benchmark:
   * - `jev`: System One decision model (active provider's Jev model)
   * - 3 OpenRouter LLMs configured with thinking disabled / minimal:
   *   - `google/gemini-3.5-flash-lite` (mandatory reasoning -> lowest effort 'minimal', exclude reasoning)
   *   - `anthropic/claude-haiku-5.5` (reasoning.effort = 'none' -> thinking disabled)
   *   - `openai/gpt-6-luna` (reasoning.effort = 'none' -> thinking disabled)
   * Pricing matches OpenRouter's live catalog ($/1M tokens) as fallback when
   * an endpoint omits `usage.cost`.
   */
  const PROCESSING_MODES = Object.freeze([
    Object.freeze({
      id: 'jev',
      kind: 'decision',
      model: null,
      label: 'Jev Decision',
      shortLabel: 'Jev',
      tag: 'JEV-AI',
      badgeKey: 'modeBadgeDecision',
      promptPerM: 0.042,
      completionPerM: 0,
      reasoning: null
    }),
    Object.freeze({
      id: 'gemini-3.5-flash-lite',
      kind: 'llm',
      model: 'google/gemini-3.5-flash-lite',
      label: 'Gemini 3.5 Flash Lite',
      shortLabel: 'Gemini 3.5 Lite',
      tag: 'GEMINI-3.5',
      badgeKey: 'modeBadgeNoThinking',
      promptPerM: 0.3,
      completionPerM: 2.5,
      reasoning: Object.freeze({ effort: 'minimal', exclude: true })
    }),
    Object.freeze({
      id: 'claude-haiku-5.5',
      kind: 'llm',
      model: 'anthropic/claude-haiku-5.5',
      label: 'Claude Haiku 5.5',
      shortLabel: 'Haiku 5.5',
      tag: 'HAIKU-5.5',
      badgeKey: 'modeBadgeNoThinking',
      promptPerM: 0.1,
      completionPerM: 0.5,
      reasoning: Object.freeze({ effort: 'none' })
    }),
    Object.freeze({
      id: 'gpt-6-luna',
      kind: 'llm',
      model: 'openai/gpt-6-luna',
      label: 'GPT-6 Luna',
      shortLabel: 'GPT-6 Luna',
      tag: 'GPT-6-LUNA',
      badgeKey: 'modeBadgeNoThinking',
      promptPerM: 0.1,
      completionPerM: 0.5,
      reasoning: Object.freeze({ effort: 'none' })
    })
  ]);

  const JUDGE_MODELS = Object.freeze([
    Object.freeze({
      id: 'google/gemini-4-neon',
      label: 'Gemini 4 Neon (Intel 62 · $3/$15)',
      shortLabel: 'Gemini 4 Neon',
      intel: 62,
      promptPerM: 3,
      completionPerM: 15,
      reasoning: Object.freeze({ effort: 'medium', exclude: true })
    }),
    Object.freeze({
      id: 'anthropic/claude-fable-5.2',
      label: 'Claude Fable 5.2 (Intel 65 · $8/$40)',
      shortLabel: 'Claude Fable 5.2',
      intel: 65,
      promptPerM: 8,
      completionPerM: 40,
      reasoning: Object.freeze({ effort: 'medium', exclude: true })
    }),
    Object.freeze({
      id: 'openai/gpt-6.2-astra',
      label: 'GPT-6.2 Astra (Intel 62 · $8/$40)',
      shortLabel: 'GPT-6.2 Astra',
      intel: 62,
      promptPerM: 8,
      completionPerM: 40,
      reasoning: Object.freeze({ effort: 'medium', exclude: true })
    }),
    Object.freeze({
      id: 'anthropic/claude-opus-5.5',
      label: 'Claude Opus 5.5 (Intel 59 · $4/$20)',
      shortLabel: 'Claude Opus 5.5',
      intel: 59,
      promptPerM: 4,
      completionPerM: 20,
      reasoning: Object.freeze({ effort: 'medium', exclude: true })
    }),
    Object.freeze({
      id: 'none',
      label: 'Off',
      shortLabel: 'Off',
      intel: 0,
      promptPerM: 0,
      completionPerM: 0,
      reasoning: null
    })
  ]);

  function resolveJudgeModel(judgeId) {
    const id = typeof judgeId === 'string' ? judgeId.trim() : '';
    return JUDGE_MODELS.find((m) => m.id === id) || JUDGE_MODELS[0];
  }

  function resolveProcessingMode(modeId) {
    const id = typeof modeId === 'string' ? modeId.trim() : '';
    return PROCESSING_MODES.find((m) => m.id === id) || PROCESSING_MODES[0];
  }

  function effectiveApiUrl(apiUrl, modeId = 'jev') {
    const mode = resolveProcessingMode(modeId);
    if (mode.kind === 'llm' && resolveProvider(apiUrl).id === 'typesafe') {
      return PROVIDERS.find((p) => p.id === 'openrouter').apiUrl;
    }
    return apiUrl;
  }

  function activeModelId(apiUrl, modeId = 'jev') {
    const mode = resolveProcessingMode(modeId);
    if (mode.kind === 'llm' && mode.model) return mode.model;
    return resolveProvider(apiUrl).model;
  }

  function estimateCostUsd(modeId, promptTokens = 0, completionTokens = 0) {
    const mode = PROCESSING_MODES.find((m) => m.id === modeId)
      || JUDGE_MODELS.find((m) => m.id === modeId)
      || PROCESSING_MODES[0];
    const p = Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : 0;
    const c = Number.isFinite(completionTokens) && completionTokens > 0 ? completionTokens : 0;
    return (p * mode.promptPerM + c * mode.completionPerM) / 1_000_000;
  }

  function formatCostUsd(usd) {
    const v = Number(usd);
    if (!Number.isFinite(v) || v <= 0) return '$0.000000';
    if (v < 0.0001) return `$${v.toFixed(6)}`;
    if (v < 0.01) return `$${v.toFixed(5)}`;
    if (v < 1) return `$${v.toFixed(4)}`;
    return `$${v.toFixed(2)}`;
  }

  function hostnameOf(apiUrl) {
    try {
      return new URL(String(apiUrl || '').trim()).hostname;
    } catch (_) {
      return '';
    }
  }

  function resolveProvider(apiUrl) {
    const host = hostnameOf(apiUrl);
    const match = PROVIDERS.find((provider) => provider.hosts.includes(host));
    if (match) return match;
    return {
      id: 'custom',
      apiUrl: String(apiUrl || '').trim(),
      hosts: [],
      model: CUSTOM_MODEL,
      probe: 'models',
      keyUrl: '',
      permission: 'optional',
      labelKey: '',
      hintKey: 'providerCustomHint',
      placeholderKey: 'apiKeyPlaceholderCustom'
    };
  }

  /** Hosts already granted at install. Optional providers are not included. */
  function requiredHosts() {
    const hosts = [];
    PROVIDERS.forEach((provider) => {
      if (provider.permission === 'required') hosts.push(...provider.hosts);
    });
    return hosts;
  }

  /**
   * A saved key with no saved URL belongs to the old TypeSafe-only default.
   * A fresh install has neither, and should pick up the OpenRouter default.
   * @param {{apiKey?: unknown, apiUrl?: unknown}} raw
   * @returns {string|null}
   */
  function legacyEndpointMigration(raw) {
    const key = raw && typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
    const url = raw && typeof raw.apiUrl === 'string' ? raw.apiUrl.trim() : '';
    if (key && !url) return PROVIDERS.find((provider) => provider.id === 'typesafe').apiUrl;
    return null;
  }

  /** IndexedDB / hot-cache suffix. Same criteria under two models or compiled vs raw policy must not collide. */
  function decisionCacheSuffix(criteriaHash, apiUrl, modeId = 'jev', policyTag = '') {
    const tag = policyTag ? `_p${policyTag}` : '';
    return `_${criteriaHash}${tag}_${activeModelId(apiUrl, modeId)}`;
  }

  /** OpenRouter and TypeSafe keep separate keys. Every other host shares `custom`. */
  function keySlot(apiUrl) {
    const id = resolveProvider(apiUrl).id;
    return id === 'openrouter' || id === 'typesafe' ? id : 'custom';
  }

  /**
   * A single legacy `apiKey` belongs to the endpoint it was saved with.
   * An explicit empty slot stays empty, so an OpenRouter key is not copied
   * into TypeSafe.
   * @param {unknown} storedMap
   * @param {unknown} apiKey
   * @param {unknown} apiUrl
   * @returns {{openrouter: string, typesafe: string, custom: string}}
   */
  function normalizeKeyMap(storedMap, apiKey, apiUrl) {
    const map = { openrouter: '', typesafe: '', custom: '' };
    if (storedMap && typeof storedMap === 'object') {
      Object.keys(map).forEach((slot) => {
        if (typeof storedMap[slot] === 'string') map[slot] = storedMap[slot].trim();
      });
    }
    const legacy = typeof apiKey === 'string' ? apiKey.trim() : '';
    const slot = keySlot(apiUrl);
    const mapWasStored = !!(storedMap && typeof storedMap === 'object' && typeof storedMap[slot] === 'string');
    if (legacy && !mapWasStored && !map[slot]) map[slot] = legacy;
    return map;
  }

  if (root) {
    root.JevFB = root.JevFB || {};
    root.JevFB.resolveProvider = resolveProvider;
    root.JevFB.legacyEndpointMigration = legacyEndpointMigration;
    root.JevFB.PROCESSING_MODES = PROCESSING_MODES;
    root.JevFB.JUDGE_MODELS = JUDGE_MODELS;
    root.JevFB.resolveProcessingMode = resolveProcessingMode;
    root.JevFB.resolveJudgeModel = resolveJudgeModel;
    root.JevFB.effectiveApiUrl = effectiveApiUrl;
    root.JevFB.activeModelId = activeModelId;
    root.JevFB.estimateCostUsd = estimateCostUsd;
    root.JevFB.formatCostUsd = formatCostUsd;
    root.__jevProviders = {
      PROVIDERS,
      PROCESSING_MODES,
      JUDGE_MODELS,
      resolveProvider,
      resolveProcessingMode,
      resolveJudgeModel,
      effectiveApiUrl,
      activeModelId,
      estimateCostUsd,
      formatCostUsd,
      requiredHosts,
      legacyEndpointMigration,
      decisionCacheSuffix,
      keySlot,
      normalizeKeyMap,
      CUSTOM_MODEL
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
