/**
 * OSA Chat Widget
 * A floating chat assistant for Open Science tools (HED, BIDS, etc.)
 * Connects to OSA Cloudflare Worker for secure access.
 * Version: 2026-01-26-v2
 */

(function() {
  'use strict';

  // Auto-detect environment based on hostname
  // Production: demo.osc.earth routes to production API
  // Development: develop-demo.osc.earth and other *-demo.osc.earth subdomains
  //              route to dev API for testing without affecting production data
  // Single-level subdomains (develop-demo vs develop.demo) avoid SSL cert issues
  //
  // This is the ONE place hostname -> environment -> API endpoint is resolved.
  // frontend/index.html reuses it via OSAChatWidget.getConfig().apiEndpoint
  // instead of re-deriving it; do not duplicate this logic elsewhere (#437).
  const hostname = window.location.hostname;
  // The Pages project's own *.pages.dev name is account-scoped: in another
  // Cloudflare account it becomes osa-demo-<suffix>.pages.dev, so match both.
  // Group 1 is the branch of a preview deploy (<branch>.osa-demo.pages.dev).
  const pagesDev = /^(?:([a-z0-9-]+)\.)?osa-demo(?:-[a-z0-9]+)?\.pages\.dev$/.exec(hostname);
  const isProduction = hostname === 'demo.osc.earth' || (pagesDev !== null && !pagesDev[1]);
  const isDev = !isProduction && (
                hostname.endsWith('-demo.osc.earth') ||
                pagesDev !== null ||
                hostname.includes('localhost') ||
                hostname.includes('127.0.0.1'));

  // Configuration (can be customized via OSAChatWidget.setConfig)
  const CONFIG = {
    // Community identifier - determines which assistant to use
    // Endpoints will be: /${communityId}/ask, /${communityId}/chat
    communityId: 'hed',
    // Route to dev worker for all non-production deployments (preview branches, localhost)
    // or production worker for demo.osc.earth (production only).
    // The worker sits in front of the FastAPI backend (api.osc.earth) as the
    // security proxy (Turnstile, rate limiting, CORS, backend API key), so
    // this always points at the worker's own product-owned host, never directly
    // at the backend. widget.osc.earth/osa (prod) and
    // develop-widget.osc.earth/osa (dev) are a stable, product-owned host
    // for widgets in general (see #437); "widget" is a generic host shared
    // by future widgets, each under its own path, so this one lives at
    // "/osa" rather than consuming a subdomain of its own. The previous
    // account-scoped Cloudflare subdomain is retired.
    apiEndpoint: isDev
      ? 'https://develop-widget.osc.earth/osa'
      : 'https://widget.osc.earth/osa',
    storageKey: 'osa-chat-history-hed',
    // Turnstile: disabled for now (not set up yet)
    turnstileSiteKey: null,
    // Customizable branding (generic defaults; community-specific values loaded from API)
    title: 'Open Science Assistant',
    initialMessage: 'Hi! I\'m the Open Science Assistant. How can I help you today?',
    placeholder: 'Ask a question...',
    suggestedQuestions: [],
    // Suggestions for a page that names a dataset with setDataset (#477): templates
    // {text, needs_zarr} with {dataset_id}, {subject} and {task} blanks, filled from
    // what the page passed (see datasetQuestions). Empty keeps suggestedQuestions on
    // every page.
    datasetSuggestedQuestions: [],
    // The launcher's shape (#436): 'bubble' is today's single chat button; 'capsule'
    // adds a notebook and an HPC placeholder icon that expand above it. Loaded from
    // the community config the same way theme_color is, unless the embedder sets it.
    launcher: 'bubble',
    // Tooltip text beside the collapsed launcher. null keeps the hardcoded
    // "Ask me about <title>" every community has always had.
    launcherLabel: null,
    // Where the launcher sits and how big it is (#553). 'bottom-right' is where it has
    // always been; 'bottom-left' moves it, its tooltips and the panel to the other side.
    // Sizes are pixel diameters, closed and open: the launcher shrinks to the open size
    // while the panel is open, with the capsule's animation. Null keeps today's: 56 for a
    // bubble that does not shrink, 58 for a capsule that shrinks to 46. Setting only the
    // closed size opens at 80% of it, rounded and no lower than the 44px floor. Offsets
    // are pixel distances from the side and bottom edges (null keeps 20); at 600px wide
    // and narrower each mobile offset replaces its own desktop offset, and null leaves the
    // desktop one in place. See LAUNCHER_LIMITS for the ranges. A value outside one is
    // ignored with a warning, and an open size above the closed size is lowered to it.
    launcherPosition: 'bottom-right',
    launcherSize: null,
    launcherOpenSize: null,
    launcherOffsetX: null,
    launcherOffsetY: null,
    launcherMobileOffsetX: null,
    launcherMobileOffsetY: null,
    // The widget's appearance (#469): 'light' (every community's default), 'auto'
    // (follow the reader's device), or 'dark'. The community config offers 'light'
    // or 'auto'; a host page with its own theme switch passes the reader's choice
    // with OSAChatWidget.setColorScheme, which outranks the community's value.
    colorScheme: 'light',
    // What the corner window's expand button does (#756): 'popout' (the default) opens
    // the conversation in a separate window, 'center' opens the center-stage dialog
    // (as setMode('center') does), 'none' leaves the button out. From the community
    // config (widget.expand), or the host page's setConfig, which outranks it.
    expand: 'popout',
    // The notebook site's base URL (a sibling PR builds it); setDataset's active
    // notebook button opens `${notebookUrl}open.html?community=...&dataset=...`.
    // /osa/ names this widget's project on the shared notebook.osc.earth plane,
    // per OSC's subdomain-per-plane, path-per-project naming rule.
    notebookUrl: 'https://notebook.osc.earth/osa/',
    // Per-page instructions for the assistant (set by widget embedder)
    // These are sent to the backend as part of page_context
    widgetInstructions: null,
    // Page paths where the reader is searching, not viewing a dataset (E1.3): a page
    // under one gives the conversation the search context. From the community config.
    searchPaths: [],
    // The center-stage dialog's start screen copy {capabilities: [{title, text}], note}
    // and the docs page it and Settings link {title, url} (E6.1). From the community
    // config; validated again where they are drawn (validCenterStart, validAnalysisDocs).
    centerStart: null,
    analysisDocs: null,
    showExperimentalBadge: true,
    repoUrl: 'https://osc.earth/osa/',
    repoName: 'Open Science Assistant',
    // Page context awareness - sends current page URL/title to help the assistant
    // provide more contextually relevant answers. The reader's choice is "Use this page
    // for answers" in the Privacy choices dialog (#706).
    allowPageContext: true,  // Show the choice in Privacy choices
    pageContextDefaultEnabled: true,  // Default state of the choice
    pageContextStorageKey: 'osa-page-context-enabled',
    // The reader's other privacy choice: "Share usage data" (#706). Off, a request says
    // `share_usage: false` and the server keeps its usage row without the conversation
    // and the tools it ran.
    shareUsageDefaultEnabled: true,
    shareUsageStorageKey: 'osa-share-usage-enabled',
    // The privacy page the dialog links to. From the community config; validated again
    // where it is drawn (validPrivacyUrl), with DEFAULT_PRIVACY_URL as the fallback.
    privacyUrl: null,
    // AI disclaimer shown above the footer
    disclaimerEnabled: true,
    disclaimerText: 'This is an AI assistant and may make mistakes.',
    disclaimerColor: '#9a3412',
    disclaimerBackground: '#fff7ed',
    // Fullscreen mode (for pop-out windows)
    fullscreen: false,
    // Streaming responses - enable progressive text display for better UX
    streamingEnabled: true,
    // Where this script was loaded from, for a copy that cannot tell (one run
    // without a script URL of its own). The browser runtime is found next to it.
    // The pop-out loads the script by its address (#470), so it can tell, and is
    // handed this as well.
    widgetScriptUrl: null
  };

  // The launcher's limits and defaults, in pixels (#553): the same numbers as
  // LAUNCHER_SIZE_MIN, LAUNCHER_SIZE_MAX, LAUNCHER_OFFSET_MAX and DEFAULT_LAUNCHER_SIZE in
  // src/core/config/community.py, which the server checks a community's values against;
  // tests/test_frontend/test_widget_drift.py keeps the two from drifting. The floor is
  // WCAG 2.2's enhanced target size (2.5.5). openRatio is the open size as a fraction of
  // the closed one when only the closed size is set; only the widget uses it, and the
  // drift test pins it to LAUNCHER_OPEN_RATIO there. The stylesheet's fallbacks (56px,
  // 58px, 46px, 20px and 58 / 46) are these same numbers, pinned by the drift test too.
  const LAUNCHER_LIMITS = {
    sizeMin: 44, sizeMax: 96, offsetMax: 200, bubbleSize: 56, capsuleSize: 58, openRatio: 0.8
  };
  const LAUNCHER_POSITIONS = ['bottom-right', 'bottom-left'];
  // The community config's field for each CONFIG key (the keys a page sets with
  // setConfig, in camelCase).
  const LAUNCHER_GEOMETRY_KEYS = [
    ['launcher_position', 'launcherPosition'],
    ['launcher_size', 'launcherSize'],
    ['launcher_open_size', 'launcherOpenSize'],
    ['launcher_offset_x', 'launcherOffsetX'],
    ['launcher_offset_y', 'launcherOffsetY'],
    ['launcher_mobile_offset_x', 'launcherMobileOffsetX'],
    ['launcher_mobile_offset_y', 'launcherMobileOffsetY']
  ];
  // What each launcher setting accepts, and how a warning says it: one table, so a page's
  // setConfig and the values applied to the widget are checked by the same rules.
  const wholeBetween = (min, max) => ({
    ok: (value) => Number.isInteger(value) && value >= min && value <= max,
    expected: `a whole number from ${min} to ${max}`
  });
  const LAUNCHER_SETTING_RULES = {
    launcherPosition: { ok: (value) => LAUNCHER_POSITIONS.includes(value), expected: LAUNCHER_POSITIONS.join(' or ') },
    launcherSize: wholeBetween(LAUNCHER_LIMITS.sizeMin, LAUNCHER_LIMITS.sizeMax),
    launcherOpenSize: wholeBetween(LAUNCHER_LIMITS.sizeMin, LAUNCHER_LIMITS.sizeMax),
    launcherOffsetX: wholeBetween(0, LAUNCHER_LIMITS.offsetMax),
    launcherOffsetY: wholeBetween(0, LAUNCHER_LIMITS.offsetMax),
    launcherMobileOffsetX: wholeBetween(0, LAUNCHER_LIMITS.offsetMax),
    launcherMobileOffsetY: wholeBetween(0, LAUNCHER_LIMITS.offsetMax)
  };

  // Log environment for debugging
  if (isDev) {
    console.log('[OSA] Using DEV backend:', CONFIG.apiEndpoint);
  }

  // Fallback model options for the settings dropdown, used only until
  // fetchCommunityConfig's offered_models response arrives (or if a
  // community config ever omits that field). The live list is the source
  // of truth; see offeredModels below.
  const DEFAULT_MODELS = [
    { value: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
    { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
    { value: 'openai.gpt-6-luna', label: 'OpenAI GPT-6 Luna' },
    { value: 'qwen.qwen3-next-80b-a3b', label: 'Qwen3 Next 80B A3B' },
    { value: 'openai.gpt-oss-120b', label: 'OpenAI gpt-oss-120b' }
  ];

  // The offered models only the service's own key can run: a request carrying the
  // reader's own Anthropic key is refused for them (an OpenRouter key runs the same
  // model). Used until the live list arrives, whose entries say so themselves.
  // tests/test_frontend/test_widget_drift.py keeps this in step with BEDROCK_MODELS.
  const PLATFORM_ONLY_MODELS = [
    'openai.gpt-6-luna',
    'qwen.qwen3-next-80b-a3b',
    'openai.gpt-oss-120b'
  ];

  // Every id the backend accepts for an offered model without offering it itself:
  // MODEL_ALIASES in src/core/services/anthropic_models.py, which normalize_model
  // applies to whatever a request names. A saved or typed setting naming one is moved
  // to the offered model it stands for, so the settings dropdown shows a real choice
  // instead of "Custom", and the rules for a key and a model (modelKeyProblem) are
  // applied to the model the server will run. tests/test_frontend/test_widget_drift.py
  // keeps this equal to the backend's table.
  //
  // The backend's MODEL_CLASSES is where a model generation is chosen
  // (docs/adr/0016-model-classes.md). This table, DEFAULT_MODELS and SUGGESTED_MODELS
  // are copies of what it gives, so moving a class to a new generation changes them
  // together with it.
  const RETIRED_MODEL_IDS = {
    // The model classes OSA offers (MODEL_CLASSES): a class means the model it is today.
    'haiku': 'claude-haiku-5-5',
    'sonnet': 'claude-sonnet-5-5',
    'luna': 'openai.gpt-6-luna',
    // The ids a class used to be (PREVIOUS_GENERATIONS).
    'claude-haiku-4-5': 'claude-haiku-5-5',
    'claude-haiku-4.5': 'claude-haiku-5-5',
    'anthropic/claude-haiku-4-5': 'claude-haiku-5-5',
    'anthropic/claude-haiku-4.5': 'claude-haiku-5-5',
    'claude-sonnet-5': 'claude-sonnet-5-5',
    'claude-sonnet-4.5': 'claude-sonnet-5-5',
    'anthropic/claude-sonnet-5': 'claude-sonnet-5-5',
    'anthropic/claude-sonnet-4.6': 'claude-sonnet-5-5',
    'anthropic/claude-sonnet-4.5': 'claude-sonnet-5-5',
    // Other spellings of the current Claude ids.
    'claude-haiku-5.5': 'claude-haiku-5-5',
    'anthropic/claude-haiku-5-5': 'claude-haiku-5-5',
    'anthropic/claude-haiku-5.5': 'claude-haiku-5-5',
    'claude-sonnet-5.5': 'claude-sonnet-5-5',
    'anthropic/claude-sonnet-5-5': 'claude-sonnet-5-5',
    'anthropic/claude-sonnet-5.5': 'claude-sonnet-5-5',
    // The ids Bedrock itself uses.
    'us.openai.gpt-6-luna': 'openai.gpt-6-luna',
    'openai.gpt-oss-120b-1:0': 'openai.gpt-oss-120b'
  };

  // The offered model an id stands for, or the id itself when it is no alias.
  function canonicalModelId(model) {
    return Object.prototype.hasOwnProperty.call(RETIRED_MODEL_IDS, model) ? RETIRED_MODEL_IDS[model] : model;
  }

  // Models to show in the settings dropdown: the live offered_models list
  // from the community config endpoint, falling back to DEFAULT_MODELS
  // until that response arrives.
  function getModelMenuOptions() {
    return (offeredModels && offeredModels.length) ? offeredModels : DEFAULT_MODELS;
  }

  // The offered models as the Settings menu's options. The community's own default is
  // the menu's Default entry, so it is left out here.
  function modelOptionsHtml() {
    return getModelMenuOptions()
      .filter(m => !isCommunityDefaultModel(m.value))
      .map(m => `<option value="${escapeHtml(m.value)}">${escapeHtml(m.label)}</option>`)
      .join('');
  }

  function isPlatformOnly(modelId) {
    if (offeredModels && offeredModels.length) {
      const live = offeredModels.find(m => m.value === modelId);
      return !!(live && live.platformOnly);
    }
    return PLATFORM_ONLY_MODELS.includes(modelId);
  }

  // Helper to get human-readable label for a model
  function getModelLabel(modelId) {
    const model = getModelMenuOptions().find(m => m.value === modelId);
    return model ? model.label : modelId;
  }

  // A valid model id is a bare first-party id ("claude-haiku-5-5") or an OpenRouter-style
  // "provider/model" id ("openai/gpt-5"), either with ":variant" suffixes
  // ("openai/gpt-oss-120b:nitro:exacto"). Mirrors _MODEL_ID_PATTERN in
  // src/core/config/community.py; tests/fixtures/model_ids.json keeps the two in step.
  const MODEL_ID_PATTERN = /^[a-zA-Z0-9_.-]+(\/[a-zA-Z0-9._-]+)?(:[a-zA-Z0-9._-]+)*$/;
  const MODEL_ID_MAX_LENGTH = 100;
  function isValidModelId(model) {
    if (typeof model !== 'string' || !model || model.length > MODEL_ID_MAX_LENGTH) return false;
    return MODEL_ID_PATTERN.test(model);
  }

  // BYOK key formats, matching the server-side redaction patterns in
  // src/core/logging.py so widget-side validation stays in sync with what
  // the backend actually accepts.
  const ANTHROPIC_KEY_PATTERN = /^sk-ant-[a-zA-Z0-9_-]{80,}$/i;
  const OPENROUTER_KEY_PATTERN = /^sk-or-v1-[0-9a-f]{64}$/i;

  // Infer which provider a BYOK key belongs to from its prefix, so
  // keyProvider never has to be stored as a separate user choice.
  function inferKeyProvider(apiKey) {
    if (ANTHROPIC_KEY_PATTERN.test(apiKey)) return 'anthropic';
    if (OPENROUTER_KEY_PATTERN.test(apiKey)) return 'openrouter';
    return null;
  }

  function isValidApiKey(apiKey) {
    return ANTHROPIC_KEY_PATTERN.test(apiKey) || OPENROUTER_KEY_PATTERN.test(apiKey);
  }

  // Whether a model is the community's own default, aliases resolved: a request naming it
  // is the same request as one naming nothing.
  function isCommunityDefaultModel(model) {
    return !!model && !!communityDefaultModel && canonicalModelId(model) === canonicalModelId(communityDefaultModel);
  }

  // Why the server would refuse a model sent with a key, in words for the reader, or null
  // when it accepts the pair. One rule for what Settings saves and what it loads back, the
  // server's (_select_model, _bedrock_choice and _route_request in
  // src/api/routers/community.py), for a model the request NAMES:
  //   - an OpenRouter key runs any valid model id;
  //   - an Anthropic key runs the offered Claude models, and is refused for the ones only
  //     the service's own key can run (403) and for any id that is not offered (400);
  //   - with no key, only an offered model runs, or the community's own default.
  // A request that names no model is never asked about its default: one the caller's key
  // cannot run (Luna, on an Anthropic key) is swapped by the server for a Claude model.
  // The "not offered" verdicts need the community's own offered list: until it has arrived
  // the menu is only the widget's fallback, and a backend newer than the widget (a pinned
  // embed) may offer more than that lists, so a model missing from it proves nothing yet.
  function modelKeyProblem(model, apiKey) {
    if (!model) return null;
    const canonical = canonicalModelId(model);
    const provider = inferKeyProvider(apiKey || '');
    if (provider === 'openrouter') return null;
    if (provider === 'anthropic' && (isPlatformOnly(canonical) || PLATFORM_ONLY_MODELS.includes(canonical))) {
      return `${getModelLabel(canonical)} is provided by this service and cannot be used with your own Anthropic API key. Remove the key, or choose another model.`;
    }
    if (!(offeredModels && offeredModels.length)) return null;
    if (getModelMenuOptions().some(m => m.value === canonical)) return null;
    if (provider === 'anthropic') {
      return `${model} is not one of the Claude models this service offers, which is all an Anthropic key can run. Choose an offered model, or use your own OpenRouter key (sk-or-v1-...) for other models.`;
    }
    return isCommunityDefaultModel(canonical) ? null : 'A custom model needs your own API key';
  }

  // Track which CONFIG keys were explicitly set by the embedder via setConfig,
  // so fetchCommunityConfig does not overwrite them with API defaults.
  const _userSetKeys = new Set();

  // State
  let isOpen = false;
  let isLoading = false;
  let isThinking = false; // True once a 'thinking' SSE event arrives before any content chunk; swaps the loading label to "Thinking..."
  let messages = [];
  let turnstileToken = null;
  let turnstileWidgetId = null;
  let backendOnline = null; // null = checking, true = online, false = offline
  let backendVersion = null; // Backend version from health check
  let backendCommitSha = null; // Backend git commit SHA from health check
  let pageContextEnabled = true; // Runtime state for page context toggle
  let chatPopup = null; // Reference to pop-out window (prevents duplicates)
  // The browser memory budgets Settings offers per step, in MB, and the one a reader who
  // never chose gets. The server accepts exactly these (PageContext.memory_budget_mb), and
  // frontend/osa-memory.js holds the same list for the runtime bundle; this copy is here
  // because a saved setting is read before that bundle has loaded. test-widget-memory-budget.js
  // holds the copies to each other.
  const MEMORY_BUDGETS_MB = Object.freeze([256, 512, 1024, 2048]);
  const DEFAULT_MEMORY_BUDGET_MB = 512;
  // A budget as a Settings choice reads it: 256 MB, 1 GB (osa-memory.js sizeLabel).
  function memorySizeLabel(mb) {
    return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
  }
  // A stored budget: an offered size, else the default.
  function normalizeMemoryBudget(value) {
    return Number.isInteger(value) && MEMORY_BUDGETS_MB.includes(value) ? value : DEFAULT_MEMORY_BUDGET_MB;
  }
  // A reader with nothing saved: no key, the community's model, the default memory budget.
  function defaultUserSettings() {
    return { apiKey: null, model: null, keyProvider: null, memoryBudgetMb: DEFAULT_MEMORY_BUDGET_MB };
  }
  let userSettings = defaultUserSettings(); // User settings (BYOK, model selection, memory budget)
  let communityDefaultModel = null; // Community's default model from API
  let offeredModels = null; // Live offered_models list from the community config API; null until loaded
  let sessionId = null; // Server-side session ID for multi-turn conversations
  // When the server last confirmed it holds `sessionId` (a `session` or `done` event, in
  // this page load), or null when it has not: then the next request carries the
  // conversation so far, so a server that forgot the session can start it again (E1.6).
  // Never stored: a reload cannot know whether the server still has the session.
  let serverConfirmedAt = null;
  // The active conversation's identity, {id, context, createdAt}, never its
  // content: `messages` and `sessionId` above are its working copy (see the
  // conversation store).
  let activeConversation = null;
  // Conversations to take out of storage with the next save (a discarded chat, a
  // deleted one); kept until a save succeeds.
  const droppedConversationIds = new Set();
  let communityConfigReady = null; // Promise for the community config fetch, once started
  // A first visit, with no remembered look: the launcher waits, hidden, for the
  // community config (#475). See revealLauncher.
  let launcherWaiting = false;
  // How long the launcher waits for the config before showing the defaults anyway.
  // A variable, not a constant, only so the test hooks can shorten it. A soft
  // bound in a background tab, whose timers the browser slows; the config's own
  // arrival, which ends the wait too, is not a timer.
  let LAUNCHER_WAIT_MS = 1500;
  // What revealLauncher runs once the launcher is on screen (the tooltip's timer).
  const launcherShownCallbacks = [];
  // The display fields' values before a remembered look was applied (#475), so the
  // fresh config can start from them: the server leaves a default out (a bubble
  // launcher, the light scheme, an unset color), and a field it leaves out must
  // end at its default, not at what the last load remembered. Null once used, or
  // when nothing was remembered.
  let displayDefaults = null;
  const DISPLAY_KEYS = ['title', 'initialMessage', 'placeholder', 'suggestedQuestions',
    'datasetSuggestedQuestions', 'searchPaths', 'centerStart', 'analysisDocs', 'privacyUrl', 'themeColor',
    'userBubbleColor', 'themeTextColor', 'accentColor', 'userBubbleTextColor', 'logo', 'launcher',
    'launcherLabel', 'colorScheme', 'expand', ...LAUNCHER_GEOMETRY_KEYS.map(([, key]) => key)];
  // The header avatar as createWidget draws it, for a config that drops its logo.
  let defaultAvatarHtml = null;
  // Browser code execution (#431). browserToolsReady is assigned, to a pending
  // promise, as soon as the config says the community runs code; it resolves to
  // the controller once the runtime bundle has loaded and passed its integrity
  // check, or to null if either fails. The rest are set when it resolves.
  let browserToolsReady = null; // Promise resolving to the controller, or null
  let browserTools = null; // OSARuntime.ClientToolController
  let browserRuntime = null; // The OSARuntime.PyodideRuntime it drives
  // The heap the runtime last reported, in MB. Kept here, not read back from the chat on
  // screen: the runtime is shared by every chat on the page, so a new chat or a History
  // conversation starts on the heap an earlier one left.
  let lastReportedHeapMb = null;
  let runtimeApi = null; // The OSARuntime global itself, captured when it loaded
  let browserToolsSetup = null; // {tools, python} from the config, kept for a retry
  let browserToolsUnavailable = null; // {reason, detail} while code execution is off
  let browserToolsRetried = false;
  // The persistent workspace (#433): one OSARuntime.WorkspaceStore per
  // community, created lazily once the runtime bundle is loaded (it needs
  // runtimeApi.WorkspaceStore) and reused for the life of the page.
  let workspaceStore = null;
  // Whether the workspace's Delete button is one click from deleting: reset
  // whenever Settings opens or closes, so a stray click days later cannot
  // land on a confirmation nobody meant to leave armed.
  let workspaceDeleteConfirming = false;
  // What the tool panel shows while a tool_request is answered:
  // {phase: 'asking', prompt, decide} while the person is asked,
  // {phase: 'running', prompt, progress} while code runs, else null.
  let toolActivity = null;
  // The runtime's own last boot-progress display, kept independent of toolActivity:
  // a preload_on: first_message boot can advance through several steps before the
  // reader ever sees a Run gate, and toolActivity does not exist yet to receive them
  // (onRuntimeProgress only writes into a 'running' toolActivity). Seeded onto a
  // freshly-created running activity so the panel shows the real current step
  // instead of a blank bar; cleared whenever the runtime leaves `booting`, so a
  // later run never inherits a stale step from an earlier boot.
  let lastBootProgress = null;
  // True once this session's reader has sent a message, so a runtime bundle or
  // config that finishes loading afterward still knows to boot immediately under
  // preload_on: first_message rather than waiting for a run.
  let firstMessageSent = false;
  // The dataset on screen (#436), set by the embedder's page script via setDataset:
  // null when there is none (never set, or explicitly cleared), or {id, zarr, subject,
  // task} where zarr is true, false, or undefined (not known yet), and subject and
  // task are BIDS labels or undefined (#477). Read by the capsule's notebook icon and
  // the dataset-page suggestions (datasetQuestions); may be set before init() runs,
  // since the DOM does not exist to render into yet -- the value just sits here until
  // renderLauncherIcons and renderSuggestions read it.
  let currentDataset = null;
  // The capsule's open tab (#470): 'chat' or 'notebook'. Only a capsule widget
  // ever has a notebook tab; a bubble widget is always on chat.
  let activeTab = 'chat';
  // The notebook shown in the notebook tab (#470): its frame is created the first
  // time the tab opens and kept, hidden, while chat is open, so the reader's Python
  // session and edits survive switching back and forth. See ensureNotebookFrame.
  //   state: 'idle' (no frame), 'loading' (frame loading, no word from the
  //          notebook yet), 'ready' (the notebook reported ready), 'failed'
  //   setup: the notebook's last setup status: null (none yet), 'running',
  //          'done', 'error' or 'none' (a starter with no setup cell)
  //   failure: why it failed, for the fallback's text: 'startup' or 'timeout'
  // The notebook tabs and the import (#673, #676), all of it reset with the frame:
  //   outbox:   messages waiting for the notebook to report ready
  //   requests: requestId -> {type, resolve, timer} for a message awaiting its result
  //   tabs:     the notebooks the notebook page last listed, {items, active}
  //   import:   the banner's import, or null (see importNotebookToTab)
  //   renaming: the path being renamed in the strip, or null; renameDraft its text
  //   menuOpen: whether the strip's "+" menu is open
  const notebookEmbed = {
    frame: null, datasetId: null, state: 'idle', setup: null, failure: null,
    loadTimer: null, readyTimer: null, sentScheme: null,
    outbox: [], requests: new Map(), tabs: { items: [], active: null },
    import: null, renaming: null, renameDraft: '', menuOpen: false
  };
  // --- Conversation store ---
  // The saved chats (#654): one record per community and origin, under
  // CONFIG.storageKey, {version: 3, activeId, conversations: [{id, context, title,
  // sessionId, createdAt, updatedAt, messages}]}, the last MAX_CONVERSATIONS by
  // updatedAt. `context` is null, {type: 'dataset', id} or {type: 'search'}: an
  // object, because a bare string could not tell a dataset whose id is "search"
  // from the search context.
  //
  // The format logic in this block is pure: parsed storage in, envelope out, with
  // no DOM and no widget state. loadHistory and saveHistory further down do the
  // IO (reading and writing storage, the quota retry, the copy of an unreadable
  // record, the notices) and call into it. The widget is one classic script pinned
  // by SRI, so the store cannot be a module of its own.

  /** @typedef {{type: 'dataset', id: string} | {type: 'search'} | null} ConversationContext */
  /**
   * @typedef {object} Conversation
   * @property {string} id
   * @property {ConversationContext} context
   * @property {string} title
   * @property {string | null} sessionId
   * @property {number} createdAt
   * @property {number} updatedAt
   * @property {object[]} messages
   */
  /**
   * @typedef {object} Envelope
   * @property {3} version
   * @property {string | null} activeId
   * @property {Conversation[]} conversations
   */
  /**
   * What readConversationStore returns. `envelope` is null only when kind is
   * 'unreadable'.
   * @typedef {object} ReadResult
   * @property {'v3' | 'legacy' | 'empty' | 'unreadable'} kind
   * @property {'newer' | 'damaged'} [reason]
   * @property {Envelope | null} envelope
   * @property {boolean} needsSave
   * @property {number} dropped
   */
  const CHAT_HISTORY_VERSION = 3;
  const MAX_CONVERSATIONS = 30;
  const CONVERSATION_TITLE_LIMIT = 60;
  // Records below this version stored citation markers at the stream delta
  // boundary; they get the one-time repair (migrateLegacyCitationMarkers).
  const CITATION_REPAIR_BEFORE_VERSION = 2;

  function newConversationId(cryptoSource = typeof crypto !== 'undefined' ? crypto : null) {
    try {
      if (cryptoSource && typeof cryptoSource.randomUUID === 'function') return cryptoSource.randomUUID();
    } catch {
      // Fall through: randomUUID needs a secure context in some browsers.
    }
    return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function isValidConversationId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id);
  }

  // The first user message, whitespace collapsed, cut to CONVERSATION_TITLE_LIMIT
  // characters; with none, the page's seeded opening reply (seed(), #730) stands in for
  // it; '' for a conversation with neither.
  function conversationTitle(list) {
    const first = list.find((m) => m && m.role === 'user' && typeof m.content === 'string')
      || list.find((m) => isSeededMessage(m) && typeof m.content === 'string');
    if (!first) return '';
    return Array.from(first.content.replace(/\s+/g, ' ').trim()).slice(0, CONVERSATION_TITLE_LIMIT).join('');
  }

  // A context as stored: null, {type: 'search'} or {type: 'dataset', id}; anything
  // else is null.
  function normalizeConversationContext(context) {
    if (!context || typeof context !== 'object' || Array.isArray(context)) return null;
    if (context.type === 'search') return { type: 'search' };
    if (context.type === 'dataset' && isValidDatasetId(context.id)) return { type: 'dataset', id: context.id };
    return null;
  }

  // The dataset the latest user message that names one was sent from, as a context.
  function contextFromMessages(list) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index];
      if (message && message.role === 'user' && isValidDatasetId(message.dataset)) {
        return { type: 'dataset', id: message.dataset };
      }
    }
    return null;
  }

  function validTimestamp(value, fallback) {
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  }

  function validSessionId(value) {
    return typeof value === 'string' && value && value.length <= 200 ? value : null;
  }

  // One stored conversation, or null when it is unusable. `repaired` says
  // whether messages were dropped, so the caller can write the clean copy back.
  function normalizeStoredConversation(raw, now) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!isValidConversationId(raw.id) || !Array.isArray(raw.messages)) return null;
    const list = raw.messages.map(normalizePersistedMessage).filter(Boolean);
    const title = typeof raw.title === 'string'
      ? Array.from(raw.title).slice(0, CONVERSATION_TITLE_LIMIT).join('')
      : conversationTitle(list);
    return {
      repaired: list.length !== raw.messages.length,
      conversation: {
        id: raw.id,
        context: normalizeConversationContext(raw.context),
        title,
        sessionId: validSessionId(raw.sessionId),
        createdAt: validTimestamp(raw.createdAt, now),
        updatedAt: validTimestamp(raw.updatedAt, now),
        messages: list,
      },
    };
  }

  // An assistant message the host page put at the head of the chat with seed() (#730):
  // content the reader did not write but that is worth keeping, unlike the greeting.
  function isSeededMessage(message) {
    return !!message && message.role === 'assistant' && message.seeded === true;
  }

  // Whether a conversation holds anything worth a slot: a message the reader wrote, or
  // a reply the page seeded. One that is only the greeting holds nothing.
  function hasContent(conversation) {
    return conversation.messages.some((m) => m && (m.role === 'user' || isSeededMessage(m)));
  }

  // The newest MAX_CONVERSATIONS by updatedAt, newest first, and never the
  // active one: it stays even when it is older than all the others. Only
  // conversations with a user message count toward the limit. The active one is
  // kept either way; an empty one that is not active is dropped (its tab writes
  // it again when the reader says something). So starting a chat never costs the
  // oldest saved one its place.
  function trimConversations(conversations, activeId, max = MAX_CONVERSATIONS) {
    const byNewest = (a, b) => b.updatedAt - a.updatedAt;
    const active = conversations.find((conversation) => conversation.id === activeId);
    const others = conversations
      .filter((conversation) => conversation !== active && hasContent(conversation))
      .sort(byNewest);
    const slots = active && hasContent(active) ? max - 1 : max;
    const kept = others.slice(0, slots);
    // The active one first, so that on a tie of timestamps it is the newest.
    return (active ? [active, ...kept] : kept).sort(byNewest);
  }

  // The envelope without its oldest conversation other than the active one, or
  // null when there is none to give up (the retry after a full storage).
  function evictOldestInactive(envelope) {
    let oldest = null;
    for (const conversation of envelope.conversations) {
      if (conversation.id === envelope.activeId) continue;
      if (!oldest || conversation.updatedAt <= oldest.updatedAt) oldest = conversation;
    }
    if (!oldest) return null;
    return { ...envelope, conversations: envelope.conversations.filter((conversation) => conversation !== oldest) };
  }

  // Parsed storage, as any widget version wrote it, to a v3 envelope.
  //   kind 'v3'          the current format
  //   kind 'legacy'      a v2 or v1 record ({version, messages, sessionId}) or the
  //                      bare messages array, each now one conversation
  //   kind 'empty'       nothing the widget recognizes
  //   kind 'unreadable'  a record the widget cannot read; envelope is null.
  //                      reason 'newer': written by a newer widget (version above
  //                      3), never read as current and never overwritten.
  //                      reason 'damaged': version 3 without a conversations list
  // `needsSave` says the stored record is not yet what the widget would write.
  // `dropped` counts messages and conversations that were invalid and left out.
  function readConversationStore(parsed, now) {
    const empty = { version: CHAT_HISTORY_VERSION, activeId: null, conversations: [] };
    const isObject = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
    if (isObject && Number.isInteger(parsed.version) && parsed.version > CHAT_HISTORY_VERSION) {
      return { kind: 'unreadable', reason: 'newer', envelope: null, needsSave: false, dropped: 0 };
    }
    if (isObject && parsed.version === CHAT_HISTORY_VERSION && !Array.isArray(parsed.conversations)) {
      return { kind: 'unreadable', reason: 'damaged', envelope: null, needsSave: false, dropped: 0 };
    }

    if (isObject && parsed.version === CHAT_HISTORY_VERSION) {
      let dropped = 0;
      const seen = new Set();
      const conversations = [];
      for (const raw of parsed.conversations) {
        const result = normalizeStoredConversation(raw, now);
        if (!result || seen.has(result.conversation.id)) {
          dropped += 1;
          continue;
        }
        if (result.repaired) dropped += 1;
        seen.add(result.conversation.id);
        conversations.push(result.conversation);
      }
      const kept = trimConversations(conversations, parsed.activeId);
      const active = kept.find((conversation) => conversation.id === parsed.activeId) || kept[0] || null;
      return {
        kind: 'v3',
        envelope: { version: CHAT_HISTORY_VERSION, activeId: active ? active.id : null, conversations: kept },
        needsSave: dropped > 0 || kept.length !== conversations.length || (active ? active.id : null) !== parsed.activeId,
        dropped,
      };
    }

    let rawMessages = null;
    let sessionId = null;
    let version = 0;
    if (isObject && Array.isArray(parsed.messages)) {
      rawMessages = parsed.messages;
      sessionId = validSessionId(parsed.sessionId);
      version = Number.isInteger(parsed.version) ? parsed.version : 0;
    } else if (Array.isArray(parsed)) {
      rawMessages = parsed;
    }
    if (!rawMessages) return { kind: 'empty', envelope: empty, needsSave: false, dropped: 0 };

    let list = rawMessages.map(normalizePersistedMessage).filter(Boolean);
    if (version < CITATION_REPAIR_BEFORE_VERSION) {
      list = list.map((message) => {
        if (message.role !== 'assistant' || !message.citations.length) return message;
        const content = migrateLegacyCitationMarkers(message.content, message.citations);
        return content === message.content ? message : { ...message, content };
      });
    }
    const dropped = rawMessages.length - list.length;
    if (!list.length) return { kind: 'legacy', envelope: empty, needsSave: true, dropped };
    const id = newConversationId();
    return {
      kind: 'legacy',
      envelope: {
        version: CHAT_HISTORY_VERSION,
        activeId: id,
        conversations: [{
          id,
          context: contextFromMessages(list),
          title: conversationTitle(list),
          sessionId,
          createdAt: now,
          updatedAt: now,
          messages: list,
        }],
      },
      needsSave: true,
      dropped,
    };
  }

  // A message list as compared to find out whether a save changed anything:
  // without the votes, which are not a change to the conversation.
  function withoutVotes(list) {
    return list.map((message) => {
      if (!message || (message.feedback === undefined && message.feedbackCommitted === undefined)) return message;
      const { feedback, feedbackCommitted, ...rest } = message;
      return rest;
    });
  }

  // The envelope to write: what is stored now, with only the working copy's
  // conversation replaced, so a second tab or the pop-out, which share this
  // storage, never loses the others. `working` is {id, context, createdAt,
  // sessionId, messages}; `dropIds` are conversations to remove (a discarded or
  // deleted one). A stored record in a legacy shape is already what the working
  // copy was read from, so it is not merged; a damaged one has nothing to merge
  // (saveHistory keeps a copy of it first). Returns null when the stored record
  // is from a newer widget and must not be overwritten.
  function mergeActiveConversation(stored, working, now, dropIds = []) {
    const existing = readConversationStore(stored, now);
    if (existing.kind === 'unreadable' && existing.reason === 'newer') return null;
    const previous = existing.kind === 'v3' ? existing.envelope.conversations : [];
    const prior = previous.find((conversation) => conversation.id === working.id);
    // A save that changes no message or session (a vote, a repair) must not make
    // the conversation look newer than its last message. So updatedAt is the last
    // time the messages or the session changed: a run edited in place counts, a
    // thumbs-up or thumbs-down does not.
    const unchanged = prior
      && prior.sessionId === working.sessionId
      && JSON.stringify(withoutVotes(prior.messages))
        === JSON.stringify(withoutVotes(working.messages.map(normalizePersistedMessage).filter(Boolean)));
    const dropped = new Set(dropIds);
    const conversation = {
      id: working.id,
      context: working.context,
      title: conversationTitle(working.messages),
      sessionId: working.sessionId,
      createdAt: working.createdAt,
      updatedAt: unchanged ? prior.updatedAt : now,
      messages: working.messages,
    };
    const others = previous.filter((entry) => entry.id !== working.id && !dropped.has(entry.id));
    return {
      version: CHAT_HISTORY_VERSION,
      activeId: working.id,
      conversations: trimConversations([conversation, ...others], working.id),
    };
  }

  let responseSequence = 0;

  function createResponseId() {
    responseSequence += 1;
    return `response-${Date.now()}-${responseSequence}`;
  }

  // Notice queued by an init-time failure (corrupted/inaccessible settings,
  // an invalid saved key or model, or corrupted history) that happened
  // before the widget's DOM existed or before the user had opened it, so
  // there was nowhere to show it yet. Flushed via showError the first time
  // the widget is actually opened (see flushPendingNotice).
  let pendingNotice = null;

  // Queue a notice for display the next time the widget opens, instead of
  // trying (and failing) to show it immediately at load time.
  function queuePendingNotice(message) {
    pendingNotice = pendingNotice ? `${pendingNotice} ${message}` : message;
  }

  // Show any notice queued by an init-time failure. Called once, the first
  // time the widget is opened, so a user whose saved settings or history
  // failed to load is not left silently switched to defaults.
  function flushPendingNotice(container) {
    if (pendingNotice) {
      showError(container, pendingNotice);
      pendingNotice = null;
    }
  }

  // This script's own element and address, kept at load time (document.currentScript
  // is null once the script has run). The pop-out loads the same address with the
  // element's integrity and crossorigin (#470), read when it opens.
  const WIDGET_SCRIPT = document.currentScript || null;
  const WIDGET_SCRIPT_URL = WIDGET_SCRIPT?.src || null;

  // The browser Python runtime ships as a separate file, loaded only for a
  // community that configures client tools, and verified against this hash.
  // The versioned embed pins THIS file by SRI, so the hash here extends that
  // pin to the runtime: a runtime that does not match is refused by the
  // browser before any of it runs. Written by scripts/build-runtime-bundle.js;
  // CI rebuilds and fails if the committed bundle or this line is stale.
  // BEGIN GENERATED: runtime bundle integrity
  const RUNTIME_BUNDLE_INTEGRITY = 'sha384-DPWudLIV/KQb04Ao0aPcMlgSwVyROQswEmlaOo3LLL5YSW44XfY0UYx1kafbrEEJ';
  // END GENERATED: runtime bundle integrity

  // Icons (SVG)
  const ICONS = {
    chat: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>',
    close: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>',
    send: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>',
    reset: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>',
    history: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    search: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/></svg>',
    more: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="19" r="1.8"/></svg>',
    historyClock: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
    swap: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h11l-3-3M20 17H9l3 3"/></svg>',
    brain: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/><path d="M15 13a4.5 4.5 0 0 1-3-4 4.5 4.5 0 0 1-3 4"/></svg>',
    copy: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    check: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>',
    // A run's code and figures as a file (#491): an arrow into a tray.
    download: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>',
    popout: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    settings: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"></circle><circle cx="12" cy="12" r="2"></circle><circle cx="12" cy="19" r="2"></circle></svg>',
    thumbUp: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
    thumbDown: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/></svg>',
    // The capsule launcher's other two positions (#436): a page with lines for the
    // notebook, three stacked racks for HPC.
    notebook: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/></svg>',
    hpc: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="4" rx="1"/><rect x="3" y="10" width="18" height="4" rx="1"/><rect x="3" y="17" width="18" height="4" rx="1"/><line x1="7" y1="5" x2="7.01" y2="5"/><line x1="7" y1="12" x2="7.01" y2="12"/><line x1="7" y1="19" x2="7.01" y2="19"/></svg>'
  };

  // The AI Mode pill's two sparkles and the "Move to corner" arrow, which points to the
  // bottom right, where the window goes (boards C2, C3; #730).
  ICONS.sparkle = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 3l1.8 5.2L18 10l-5.2 1.8L11 17l-1.8-5.2L4 10l5.2-1.8z"/><path d="M18.5 14.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></svg>';
  ICONS.dock = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 7l10 10"/><path d="M17 7v10H7"/></svg>';
  // New chat in the dialog's header (#759): the chat bubble with a plus.
  ICONS.newChat = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><line x1="12" y1="7" x2="12" y2="13"/><line x1="9" y1="10" x2="15" y2="10"/></svg>';
  // Expand to the center-stage dialog (#756): arrows out to two corners, the opposite of
  // the dock's single arrow into one.
  ICONS.expand = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

  // CSS Styles
  const STYLES = `
    .osa-chat-widget {
      --osa-primary: #2563eb;
      --osa-primary-dark: #1d4ed8;
      /* Text/icons drawn ON a --osa-primary surface (header, launcher, Run, Send, Save). */
      --osa-on-primary: #ffffff;
      /* --osa-primary used as a FOREGROUND on the white panel (links, borders, focus
         rings, accent-color). Tracks --osa-primary by default, so an unset accent_color
         changes nothing: this is exactly today's behavior. accent_color arrives as the
         inline --osa-accent-on-light, not as --osa-accent itself: an inline value would
         outrank the dark rule below, which has to replace it (a color chosen to read
         on white is often too dark to read on the dark panel). */
      --osa-accent: var(--osa-accent-on-light, var(--osa-primary));
      /* The caution color (a run over its memory budget, a plan expected to): 4.9:1 on the
         light panel, and lightened below for the dark one. The run card and the plan card
         read it through their own tokens. */
      --osa-warn: #b45309;
      --osa-bg: #ffffff;
      --osa-text: #1f2937;
      --osa-text-light: #6b7280;
      --osa-border: #e5e7eb;
      --osa-user-bg: #2563eb;
      --osa-user-text: #ffffff;
      --osa-assistant-bg: #f3f4f6;
      /* The quiet teal tint of a notice the reader may act on (the context-switch
         notice, the resume card): the boards' #f5fbfd, #b9e0eb and #0f3d4c. */
      --osa-notice-bg: #f5fbfd;
      --osa-notice-border: #b9e0eb;
      --osa-notice-text: #0f3d4c;
      /* An error line on the panel or on a notice (the notebook card, E4.3). */
      --osa-danger-text: #b91c1c;
      --osa-shadow: 0 10px 25px rgba(0, 0, 0, 0.15);
      /* The launcher's geometry (#553). applyLauncherGeometry sets --osa-size-closed,
         --osa-size-open, --osa-closed-scale, --osa-edge-x and --osa-edge-y (and the
         -narrow twins of the last two) inline, and only for what a community or a
         page's setConfig configures, so each falls back here to what the launcher has
         always been: an unconfigured widget is drawn exactly as it was before these
         existed.
           --osa-closed / --osa-open  the drawn size with the panel closed / open. The
                                      launcher's box is always the open size; closed, it
                                      is drawn larger with scale and translate, so
                                      nothing reflows while it grows and shrinks.
           --osa-scale                closed / open, as a plain number.
           --osa-x / --osa-y          the distance from the side and bottom edges.
           --osa-side                 -1 anchored right, 1 anchored left (osa-pos-left).
           --osa-grow                 how far the drawn circle reaches past its box on
                                      each side, which the translate takes back so the
                                      corner at the anchor holds still.
           --osa-grow-hover           the same, hovered, when it is drawn 5% larger.
           --osa-panel-gap            the room from the open launcher up to the panel
                                      above it. The capsule's panel sits beside it past
                                      600px, and does not use this. */
      --osa-closed: var(--osa-size-closed, 56px);
      --osa-open: var(--osa-size-open, 56px);
      --osa-scale: var(--osa-closed-scale, 1);
      --osa-x: var(--osa-edge-x, 20px);
      --osa-y: var(--osa-edge-y, 20px);
      --osa-side: -1;
      --osa-grow: calc(var(--osa-open) * (var(--osa-scale) - 1) / 2);
      --osa-grow-hover: calc(var(--osa-open) * (var(--osa-scale) * 1.05 - 1) / 2);
      --osa-panel-gap: 14px;
      /* The widget draws its own light (or, with .osa-dark, dark) surfaces, so the
         browser's own parts (scrollbars, native inputs, checkboxes) have to match
         them rather than a dark host page's color-scheme (#469). */
      color-scheme: light;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }

    /* The capsule's chat circle is 58px closed and 46px open; at 600px and narrower the
       panel sits 24px above its box. The bubble's is 56px throughout, with the panel 14px
       above it. 58 / 46 is a plain number, so it reaches scale with no division of
       lengths. */
    .osa-chat-widget.osa-capsule {
      --osa-closed: var(--osa-size-closed, 58px);
      --osa-open: var(--osa-size-open, 46px);
      --osa-scale: var(--osa-closed-scale, calc(58 / 46));
      --osa-panel-gap: 24px;
    }

    /* Anchored on the left, the launcher grows toward the right, so the translate that
       holds its corner still points the other way. */
    .osa-chat-widget.osa-pos-left {
      --osa-side: 1;
    }

    /* A phone's own controls often sit at the bottom of the screen: the mobile offsets
       (launcher_mobile_offset_x/y) apply at this width and narrower, each falling back
       to the desktop one. The capsule's layout turns to a row at the same width. */
    @media (max-width: 600px) {
      .osa-chat-widget {
        --osa-x: var(--osa-edge-x-narrow, var(--osa-edge-x, 20px));
        --osa-y: var(--osa-edge-y-narrow, var(--osa-edge-y, 20px));
      }
    }

    .osa-chat-button {
      position: fixed;
      bottom: var(--osa-y);
      right: var(--osa-x);
      width: var(--osa-open);
      height: var(--osa-open);
      border-radius: 50%;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      border: none;
      cursor: pointer;
      box-shadow: var(--osa-shadow);
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.2s, background 0.2s;
      z-index: 10000;
    }

    .osa-chat-button:hover {
      background: var(--osa-primary-dark);
      transform: scale(1.05);
    }

    .osa-chat-button svg {
      width: calc(var(--osa-open) * 24 / 56);
      height: calc(var(--osa-open) * 24 / 56);
    }

    /* A bubble whose community sets a closed size larger than its open one
       (applyLauncherGeometry adds osa-launcher-resizes) does what the capsule's chat
       circle does (#490): closed, it is drawn larger than its box, with the corner at
       the anchor held still; open, it settles to the box. Hovered, it grows 5% more
       through the same scale and translate rather than the shared transform, which
       would grow it around its center and push the corner out. */
    .osa-chat-widget.osa-launcher-resizes > .osa-chat-button {
      transition: transform 0.2s, background 0.2s, scale 280ms cubic-bezier(0.22, 1, 0.36, 1),
        translate 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .osa-chat-widget.osa-launcher-resizes:not(.chat-open) > .osa-chat-button {
      scale: var(--osa-scale);
      translate: calc(var(--osa-side) * var(--osa-grow)) calc(-1 * var(--osa-grow));
    }

    .osa-chat-widget.osa-launcher-resizes:not(.chat-open) > .osa-chat-button:hover {
      transform: none;
      scale: calc(var(--osa-scale) * 1.05);
      translate: calc(var(--osa-side) * var(--osa-grow-hover)) calc(-1 * var(--osa-grow-hover));
    }

    /* Tooltip that appears next to chat button on initial page load
       Auto-hides after 8 seconds or when chat is opened. It sits 10px beyond the
       launcher as drawn closed, centered on it (the tooltip is about 40px tall). */
    .osa-chat-tooltip {
      position: fixed;
      bottom: calc(var(--osa-y) + (var(--osa-closed) - 40px) / 2);
      right: calc(var(--osa-x) + var(--osa-closed) + 10px);
      background: var(--osa-bg);
      color: var(--osa-text);
      padding: 10px 14px;
      border-radius: 8px;
      box-shadow: var(--osa-shadow);
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      z-index: 9999;
      opacity: 0;
      transform: translateX(10px);
      transition: opacity 0.3s ease, transform 0.3s ease;
      pointer-events: none;
    }

    .osa-chat-tooltip.visible {
      opacity: 1;
      transform: translateX(0);
    }

    .osa-chat-tooltip::after {
      content: '';
      position: absolute;
      right: -6px;
      top: 50%;
      transform: translateY(-50%);
      border: 6px solid transparent;
      border-left-color: var(--osa-bg);
      border-right: none;
    }

    /* Hide tooltip when chat is open */
    .osa-chat-widget.chat-open .osa-chat-tooltip {
      display: none;
    }

    /* The launcher in the bottom-left corner (launcher_position, #553): the button and
       its tooltip mirror to the left side, the tooltip's arrow and slide-in included.
       Every rule is scoped under osa-pos-left, a class the widget adds only for
       bottom-left, so a bottom-right widget never matches one. */
    .osa-chat-widget.osa-pos-left > .osa-chat-button {
      right: auto;
      left: var(--osa-x);
    }

    .osa-chat-widget.osa-pos-left .osa-chat-tooltip {
      right: auto;
      left: calc(var(--osa-x) + var(--osa-closed) + 10px);
      transform: translateX(-10px);
    }

    .osa-chat-widget.osa-pos-left .osa-chat-tooltip.visible {
      transform: translateX(0);
    }

    .osa-chat-widget.osa-pos-left .osa-chat-tooltip::after {
      right: auto;
      left: -6px;
      border-left: none;
      border-right: 6px solid var(--osa-bg);
    }

    /* The three-icon capsule launcher (#436). Every selector here is scoped under
       .osa-launcher-capsule, an element that exists ONLY when launcher: capsule
       converts the DOM (see applyLauncherMode): a bubble-mode widget never has one,
       so none of these rules ever match it and its markup and computed styles stay
       exactly as they were before this feature existed.
       Base (below 601px): the icons lay out in a ROW to the left of the chat button,
       and .osa-chat-window keeps its unmodified rule above (opens above, as today).
       The @media override past 601px switches to the vertical stack, opening the
       chat window to the LEFT instead. Both directions rely on the same trick: the
       fixed container sets only the bottom and one side (never the top), so as hidden
       icons reveal and the container grows, it grows away from the anchored corner
       and the chat button, nearest it, never moves. Under .osa-pos-left (#553) all of
       this is mirrored: the row and the window go to the right, and the sections
       below say how. */
    .osa-launcher-capsule {
      position: fixed;
      bottom: var(--osa-y);
      right: var(--osa-x);
      /* Higher than .osa-chat-window's 10000: two fixed elements with EQUAL
         z-index stack by DOM order, and .osa-chat-window follows the capsule in
         the markup, so a tie would paint the window over the icon tooltips
         (measured: an icon-tooltip's own 10001 is scoped to this stacking
         context and never compared against the window's). This element's own
         z-index is what has to beat the window's, not its descendants'. */
      z-index: 10002;
      display: flex;
      flex-direction: row;
      align-items: center;
      gap: 10px;
      /* The hidden icons keep their place while the panel is closed (so the
         chat button never moves, and the indicator's positions hold), which
         leaves this box covering the page above the chat button; clicks there
         go to the page. The buttons themselves take clicks back, below. */
      pointer-events: none;
    }

    /* The pill: 7px beyond the icons on every side, drawn behind them, without
       padding on .osa-launcher-capsule itself (padding would shift the fixed
       bottom/right anchor and move the chat button). It grows out of the chat
       button when the panel opens (#470): toward the left in the row layout (the
       right, anchored on the left), upward in the column layout past 601px. */
    .osa-launcher-capsule::before {
      content: '';
      position: absolute;
      inset: -7px;
      background: var(--osa-bg);
      border-radius: 30px;
      box-shadow: var(--osa-shadow);
      z-index: -1;
      opacity: 0;
      transform: scaleX(0.35);
      transform-origin: 100% 50%;
      transition: opacity 200ms ease, transform 280ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .osa-chat-widget.chat-open .osa-launcher-capsule::before {
      opacity: 1;
      transform: none;
    }

    /* Anchored on the left (#553) the capsule grows toward the right: in the row
       layout the chat button comes first, on the anchor (arrangeCapsule puts it first
       in the DOM as well, so Tab follows what is seen), and the pill grows out of it
       to the right. The column layout past 601px grows upward whichever side it is on,
       so it needs nothing here. */
    .osa-chat-widget.osa-pos-left .osa-launcher-capsule {
      right: auto;
      left: var(--osa-x);
    }

    @media (max-width: 600px) {
      .osa-chat-widget.osa-pos-left .osa-launcher-capsule::before {
        transform-origin: 0% 50%;
      }
    }

    /* A first visit, waiting for the community config (#475): the launcher stays out
       of sight and nothing animates, so it appears already in the community's look.
       revealLauncher removes this once the config arrives, or after LAUNCHER_WAIT_MS. */
    .osa-chat-widget.osa-launcher-waiting .osa-chat-button,
    .osa-chat-widget.osa-launcher-waiting .osa-chat-tooltip,
    .osa-chat-widget.osa-launcher-waiting .osa-launcher-capsule {
      visibility: hidden;
    }

    .osa-chat-widget.osa-launcher-waiting,
    .osa-chat-widget.osa-launcher-waiting *,
    .osa-chat-widget.osa-launcher-waiting *::before,
    .osa-chat-widget.osa-launcher-waiting *::after {
      transition: none !important;
    }

    /* A pop-out opening on the notebook tab (#470) is drawn on it at once, rather
       than fading through from chat; see showTabAtOnce. */
    .osa-chat-widget.osa-tab-at-once *,
    .osa-chat-widget.osa-tab-at-once *::before,
    .osa-chat-widget.osa-tab-at-once *::after {
      transition: none !important;
    }

    /* The filled circle behind the open tab (#470): slides between the chat and
       notebook circles; positionIndicator moves it to its button's offset. */
    .osa-capsule-indicator {
      position: absolute;
      left: 0;
      top: 0;
      width: var(--osa-open);
      height: var(--osa-open);
      border-radius: 50%;
      background: var(--osa-primary);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
      z-index: 0;
      opacity: 0;
      pointer-events: none;
      transition: transform 380ms cubic-bezier(0.34, 1.25, 0.64, 1), opacity 160ms ease;
    }

    .osa-chat-widget.chat-open .osa-capsule-indicator {
      opacity: 1;
    }

    /* Inside the capsule, the flex parent positions the chat button; its own
       fixed/bottom/right (still true for a bubble-mode widget) would fight that.
       46px by default, as are the other circles: about 15% larger than the Send
       button. At rest it is drawn larger; see the rule after the next. */
    .osa-launcher-capsule .osa-chat-button {
      position: relative;
      bottom: auto;
      right: auto;
      flex-shrink: 0;
      width: var(--osa-open);
      height: var(--osa-open);
      z-index: 1;
      pointer-events: auto;
      box-sizing: border-box;
      border: 1.5px solid transparent;
      transition: transform 0.2s, scale 280ms cubic-bezier(0.22, 1, 0.36, 1), translate 280ms cubic-bezier(0.22, 1, 0.36, 1),
        background-color 200ms ease, color 200ms ease, border-color 200ms ease, box-shadow 200ms ease;
    }

    .osa-launcher-capsule .osa-chat-button svg {
      width: calc(var(--osa-open) * 21 / 46);
      height: calc(var(--osa-open) * 21 / 46);
    }

    /* By default, at rest, with the panel closed, the chat circle is drawn about a
       quarter larger (58px, its icon about 26px), so the launcher is easy to see; it
       settles to 46px as the panel opens (#490). Drawn larger rather than laid out
       larger: its box stays 46px, so the indicator, the pill, the other circles and
       the panel's offset are the same open or closed, and nothing reflows while it
       shrinks. The translate puts its corner at the anchor where the 46px box's is,
       20px from the window's edges, as the bubble's; since the translate is the
       growth past the box on each side, 23px x (58/46 - 1) = 6px, that corner holds
       still through the whole transition, because scale and translate share one
       duration and curve. A browser without the scale and translate properties
       draws the open size. The sizes, the offsets and the side are configurable
       (#553): --osa-scale and --osa-grow follow them, and --osa-side flips the
       translate for a launcher anchored on the left. */
    .osa-chat-widget:not(.chat-open) .osa-launcher-capsule .osa-chat-button {
      scale: var(--osa-scale);
      translate: calc(var(--osa-side) * var(--osa-grow)) calc(-1 * var(--osa-grow));
    }

    /* Hovered at rest, it grows 5% more, as every launcher does, with its corner
       held in the same place: the scale and translate take the hover in place of
       the shared transform: scale(1.05), which would grow it around its center
       and push the corner out, on a curve of its own. At the default sizes,
       1.2609 x 1.05 is 1.3239, and 23px x 0.3239 is 7.45px. */
    .osa-chat-widget:not(.chat-open) .osa-launcher-capsule .osa-chat-button:hover {
      transform: none;
      scale: calc(var(--osa-scale) * 1.05);
      translate: calc(var(--osa-side) * var(--osa-grow-hover)) calc(-1 * var(--osa-grow-hover));
    }

    /* Open: the indicator is the chat circle's fill, so the button itself is clear. */
    .osa-chat-widget.chat-open .osa-launcher-capsule .osa-chat-button,
    .osa-chat-widget.chat-open .osa-launcher-capsule .osa-chat-button:hover {
      background: transparent;
      box-shadow: none;
    }

    /* The notebook is the open tab: chat becomes an outlined circle. The ring is
       the accent mixed into the panel, with the plain border for a browser
       without color-mix. */
    .osa-chat-widget.chat-open.osa-tab-notebook .osa-launcher-capsule .osa-chat-button {
      color: var(--osa-accent);
      border-color: var(--osa-border);
      border-color: color-mix(in srgb, var(--osa-accent) 45%, var(--osa-bg));
    }

    .osa-launcher-icon {
      position: relative;
      z-index: 1;
      width: var(--osa-open);
      height: var(--osa-open);
      flex-shrink: 0;
      box-sizing: border-box;
      padding: 0;
      border-radius: 50%;
      border: 1.5px solid var(--osa-border);
      background: var(--osa-assistant-bg);
      color: var(--osa-text-light);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: default;
      /* Hidden until the panel opens, but in place: see .osa-launcher-capsule. */
      opacity: 0;
      transform: scale(0.55);
      visibility: hidden;
      pointer-events: none;
      transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease,
        opacity 220ms ease, transform 280ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 280ms;
    }

    /* Opening: the notebook circle arrives 30ms after the pill starts, HPC 70ms. */
    .osa-chat-widget.chat-open .osa-launcher-icon {
      opacity: 1;
      transform: none;
      visibility: visible;
      pointer-events: auto;
      transition: background-color 200ms ease, color 200ms ease, border-color 200ms ease,
        opacity 220ms ease 30ms, transform 280ms cubic-bezier(0.22, 1, 0.36, 1) 30ms, visibility 0s;
    }

    .osa-chat-widget.chat-open .osa-hpc-btn {
      transition-delay: 0ms, 0ms, 0ms, 70ms, 70ms, 0s;
    }

    .osa-launcher-icon svg {
      width: calc(var(--osa-open) * 21 / 46);
      height: calc(var(--osa-open) * 21 / 46);
    }

    /* Available (the notebook, once a Zarr copy exists): an outlined circle in the
       accent, which becomes the open tab when clicked. Unavailable and coming-soon
       (the default above) share the muted look; only the badge tells them apart,
       per #436. */
    .osa-launcher-icon.osa-icon-available {
      background: transparent;
      color: var(--osa-accent);
      border-color: var(--osa-border);
      border-color: color-mix(in srgb, var(--osa-accent) 45%, var(--osa-bg));
      cursor: pointer;
    }

    .osa-chat-widget.chat-open .osa-launcher-icon.osa-icon-available:hover {
      transform: scale(1.05);
    }

    /* The open tab: the indicator behind it is its fill. */
    .osa-launcher-icon.osa-icon-available.osa-tab-current {
      border-color: transparent;
      color: var(--osa-on-primary);
    }

    /* The notebook is starting while another tab is open: a ring turns on its circle. */
    .osa-notebook-ring {
      position: absolute;
      top: -1.5px;
      left: -1.5px;
      width: var(--osa-open);
      height: var(--osa-open);
      opacity: 0;
      pointer-events: none;
      transition: opacity 200ms ease;
      animation: osa-spin 1s linear infinite;
    }

    .osa-notebook-ring circle {
      fill: none;
      stroke: var(--osa-primary);
      stroke-width: 2.5;
      stroke-linecap: round;
      stroke-dasharray: 34 101;
    }

    /* The notebook failed, or its setup did, while another tab is open: a dot on
       its circle, beside the tooltip and label that say which. */
    .osa-launcher-icon.osa-notebook-attention::after {
      content: '';
      position: absolute;
      top: 0;
      right: 0;
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: #dc2626;
      box-shadow: 0 0 0 2px var(--osa-bg);
    }

    .osa-chat-widget.osa-dark .osa-launcher-icon.osa-notebook-attention::after {
      background: #f87171;
    }

    .osa-launcher-icon.osa-notebook-busy .osa-notebook-ring {
      opacity: 1;
    }

    @keyframes osa-spin {
      to { transform: rotate(360deg); }
    }

    .osa-icon-badge {
      position: absolute;
      top: -5px;
      right: -9px;
      background: var(--osa-text-light);
      color: #ffffff;
      font-size: 8.5px;
      font-weight: 700;
      line-height: 1;
      padding: 3px 5px;
      border-radius: 7px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }

    /* Same look as .osa-chat-tooltip, positioned relative to its own icon (which sits
       in a row or a column depending on viewport) rather than at a fixed offset. */
    .osa-icon-tooltip {
      position: absolute;
      right: calc(100% + 12px);
      top: 50%;
      transform: translate(6px, -50%);
      background: var(--osa-bg);
      color: var(--osa-text);
      padding: 8px 12px;
      border-radius: 8px;
      box-shadow: var(--osa-shadow);
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      z-index: 10001;
      opacity: 0;
      pointer-events: none;
      transition: opacity 140ms ease, transform 140ms ease;
    }

    .osa-launcher-capsule .osa-chat-button:hover .osa-icon-tooltip,
    .osa-launcher-capsule .osa-chat-button:focus-visible .osa-icon-tooltip,
    .osa-launcher-icon:hover .osa-icon-tooltip,
    .osa-launcher-icon:focus-visible .osa-icon-tooltip {
      opacity: 1;
      transform: translate(0, -50%);
    }

    /* The chat button's own tooltip exists only while the panel is open (it says
       what a click does then); closed, the collapsed launcher's label is shown. */
    .osa-chat-widget:not(.chat-open) .osa-launcher-capsule .osa-chat-button .osa-icon-tooltip {
      display: none;
    }

    /* Anchored on the left (#553), each icon's tooltip opens to its right instead. Its
       selector has lower specificity than the hover rules above, so their transform
       still wins when one is shown. */
    .osa-pos-left .osa-icon-tooltip {
      right: auto;
      left: calc(100% + 12px);
      transform: translate(-6px, -50%);
    }

    @media (min-width: 601px) {
      .osa-launcher-capsule {
        flex-direction: column;
      }

      .osa-launcher-capsule::before {
        transform: scaleY(0.35);
        transform-origin: 50% 100%;
      }

      /* Opens beside the capsule (to its LEFT, or its RIGHT anchored on the left)
         instead of above it; the plain .osa-chat-window rule below (above the
         launcher: at the default offset and sizes 90px up, 20px in, and
         100vh - 120px tall) is what a narrow viewport keeps. x + open + 7 + 12 are
         the capsule's own offset, diameter, the pill's reach beyond it, and a gap,
         so the window sits beside the pill with no overlap (20 + 46 + 7 + 12 = 85px
         by default; the offset and the diameter are the configured ones, #553; 7 + 12
         is 19). The minimums give way to the room left, as the plain rule's do. The
         transition is scoped to capsule mode alone (this selector never matches a
         bubble-mode widget, which must render exactly as it always has): the
         community config can still be resolving when the reader opens the chat, and
         launcher: capsule arriving a moment later would otherwise snap an
         already-open panel to its new position instead of easing into it. Anchored on
         the left, the panel is placed by the rule after this one, which has an extra
         class so it wins whatever its place in the sheet. */
      .osa-chat-widget.osa-capsule .osa-chat-window {
        right: calc(var(--osa-x) + var(--osa-open) + 19px);
        bottom: var(--osa-y);
        max-width: calc(100vw - var(--osa-x) - var(--osa-open) - 19px - 20px);
        max-height: calc(100vh - var(--osa-y) - 30px);
        min-width: min(300px, calc(100vw - var(--osa-x) - var(--osa-open) - 19px));
        min-height: min(350px, calc(100vh - var(--osa-y)));
        transition: right 0.2s ease, left 0.2s ease, bottom 0.2s ease, max-height 0.2s ease;
      }

      .osa-chat-widget.osa-pos-left.osa-capsule .osa-chat-window {
        right: auto;
        left: calc(var(--osa-x) + var(--osa-open) + 19px);
      }
    }

    /* The chat and notebook views (#470), capsule mode only: applyLauncherMode
       moves the chat's own elements into the first and adds the second, so a
       bubble-mode widget's markup is untouched. Switching is a fade-through: the
       old view fades out in 110ms, then the new one fades in (210ms, after 90ms)
       from 98.5% scale. A view that is off is also inert and, once faded,
       hidden, so it is neither focusable nor read; the notebook's frame is only
       ever hidden, never removed or display:none, so its Python keeps running. */
    .osa-capsule .osa-views {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
    }

    .osa-capsule .osa-view {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      min-height: 0;
      transition: opacity 110ms ease-in, transform 110ms ease-in, visibility 0s linear 110ms;
    }

    .osa-capsule .osa-view.osa-view-on {
      transition: opacity 210ms ease-out 90ms, transform 280ms cubic-bezier(0.22, 1, 0.36, 1) 90ms, visibility 0s;
    }

    .osa-capsule .osa-view.osa-view-off {
      opacity: 0;
      transform: scale(0.985);
      visibility: hidden;
      pointer-events: none;
    }

    .osa-notebook-frame {
      flex: 1 1 auto;
      width: 100%;
      min-height: 0;
      border: 0;
      display: block;
      background: var(--osa-bg);
    }

    /* Chrome keeps a resize drag with the page even over the frame (the Chrome
       check drags across it with and without this rule); this is for a browser
       that hands the pointer to whatever frame is under it. */
    .osa-chat-window.osa-resizing .osa-notebook-frame {
      pointer-events: none;
    }

    .osa-notebook-overlay {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 14px;
      padding: 24px;
      box-sizing: border-box;
      text-align: center;
      background: var(--osa-bg);
      color: var(--osa-text);
      transition: opacity 280ms ease, visibility 0s;
    }

    .osa-notebook-overlay.osa-overlay-hidden {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 280ms ease, visibility 0s linear 280ms;
    }

    .osa-notebook-overlay-title {
      font-size: 15px;
      font-weight: 600;
    }

    .osa-notebook-overlay-text {
      font-size: 13px;
      color: var(--osa-text-light);
      max-width: 300px;
    }

    .osa-notebook-bar-track {
      width: 60%;
      max-width: 220px;
      height: 4px;
      border-radius: 999px;
      background: var(--osa-border);
      overflow: hidden;
    }

    .osa-notebook-bar {
      width: 40%;
      height: 100%;
      border-radius: 999px;
      background: var(--osa-primary);
      animation: osa-bar 1.4s cubic-bezier(0.4, 0, 0.2, 1) infinite;
    }

    @keyframes osa-bar {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(260%); }
    }

    .osa-notebook-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      justify-content: center;
    }

    .osa-notebook-actions a,
    .osa-notebook-actions button {
      font: inherit;
      font-size: 13px;
      padding: 6px 12px;
      border-radius: 6px;
      border: 1px solid var(--osa-border);
      background: var(--osa-bg);
      color: var(--osa-text);
      cursor: pointer;
      text-decoration: none;
    }

    .osa-notebook-actions .osa-notebook-retry {
      background: var(--osa-primary);
      border-color: var(--osa-primary);
      color: var(--osa-on-primary);
    }

    /* The header's two titles, one per tab, in the same place. */
    .osa-capsule .osa-chat-title-area {
      display: grid;
    }

    .osa-capsule .osa-ttl {
      grid-area: 1 / 1;
      min-width: 0;
      transition: opacity 180ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s;
    }

    .osa-capsule .osa-ttl.osa-ttl-off {
      opacity: 0;
      transform: translateY(6px);
      visibility: hidden;
      pointer-events: none;
      transition: opacity 180ms ease, transform 240ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 240ms;
    }

    .osa-notebook-status-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* The notebooks strip and the import banner (#673, #676), above the notebook's
       frame. Every color is a token, so the dark appearance needs no rules of its
       own: the strip sits on the assistant's surface, the open tab on the panel's,
       and the banner on the notice's. */
    .osa-nb-bar {
      position: relative;
      display: flex;
      align-items: flex-end;
      gap: 4px;
      flex: 0 0 auto;
      padding: 6px 10px 0;
      background: var(--osa-assistant-bg);
      border-bottom: 1px solid var(--osa-border);
    }

    .osa-nb-bar[hidden],
    .osa-nb-menu[hidden],
    .osa-notebook-banner[hidden] {
      display: none;
    }

    .osa-nb-strip {
      display: flex;
      align-items: flex-end;
      gap: 4px;
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: thin;
    }

    .osa-nb-tab {
      display: flex;
      align-items: center;
      flex: 0 0 auto;
      border: 1px solid transparent;
      border-bottom: 0;
      border-radius: 6px 6px 0 0;
    }

    .osa-nb-tab-on {
      background: var(--osa-bg);
      border-color: var(--osa-border);
    }

    .osa-nb-tab-label {
      font: inherit;
      font-size: 12.5px;
      max-width: 180px;
      padding: 7px 10px;
      border: 0;
      border-radius: 6px 6px 0 0;
      background: transparent;
      color: var(--osa-text);
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .osa-nb-tab-label:hover {
      color: var(--osa-text);
    }

    .osa-nb-tab-on .osa-nb-tab-label {
      padding-right: 4px;
      font-weight: 500;
      color: var(--osa-text);
    }

    .osa-nb-action,
    .osa-nb-add {
      display: flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--osa-text-light);
      cursor: pointer;
    }

    .osa-nb-action {
      width: 26px;
      height: 26px;
      border-radius: 6px;
    }

    .osa-nb-action:hover {
      background: var(--osa-assistant-bg);
      color: var(--osa-text);
    }

    .osa-nb-add {
      width: 30px;
      height: 30px;
      margin-bottom: 2px;
      border: 1px dashed var(--osa-text-light);
      border-radius: 6px;
      background: var(--osa-bg);
      color: var(--osa-text);
    }

    .osa-nb-rename {
      width: 160px;
      margin: 3px 4px;
      padding: 3px 8px;
      font: inherit;
      font-size: 12.5px;
      border: 1px solid var(--osa-accent);
      border-radius: 6px;
      background: var(--osa-bg);
      color: var(--osa-text);
    }

    .osa-nb-menu {
      position: absolute;
      top: calc(100% + 4px);
      right: 10px;
      z-index: 5;
      min-width: 200px;
      max-width: calc(100% - 20px);
      max-height: 240px;
      overflow-y: auto;
      padding: 6px;
      border: 1px solid var(--osa-border);
      border-radius: 10px;
      background: var(--osa-bg);
      box-shadow: var(--osa-shadow);
    }

    .osa-nb-menu-item {
      display: block;
      width: 100%;
      padding: 8px 10px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--osa-text);
      font: inherit;
      font-size: 13px;
      text-align: left;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .osa-nb-menu-item:hover,
    .osa-nb-menu-item:focus-visible {
      background: var(--osa-assistant-bg);
    }

    .osa-nb-menu-heading {
      padding: 8px 10px 2px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--osa-text-light);
    }

    .osa-nb-bar button:focus-visible,
    .osa-nb-rename:focus-visible,
    .osa-notebook-banner button:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    .osa-notebook-banner {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 0 0 auto;
      padding: 10px 14px;
      font-size: 13px;
      color: var(--osa-notice-text);
      background: var(--osa-notice-bg);
      border-bottom: 1px solid var(--osa-notice-border);
    }

    .osa-notebook-banner-text {
      flex: 1 1 auto;
      min-width: 0;
    }

    .osa-notebook-banner button {
      flex: 0 0 auto;
      min-height: 30px;
      padding: 4px 12px;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--osa-notice-text);
      text-decoration: underline;
      cursor: pointer;
    }

    .osa-notebook-banner .osa-notebook-run-all {
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      text-decoration: none;
    }

    .osa-notebook-banner button:disabled {
      opacity: 0.55;
      cursor: default;
    }

    /* The notebook card under the chat's last reply (E4.3): a bordered note in the
       notice colors, with secondary-style buttons and no accent fill, so it asks
       for nothing. Every control is 44 px tall. */
    .osa-nb-entry {
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px;
      color: var(--osa-notice-text);
      background: var(--osa-notice-bg);
      border: 1px solid var(--osa-notice-border);
      border-radius: 12px;
    }

    .osa-nb-entry p {
      margin: 0;
      font-size: 12.5px;
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .osa-nb-entry-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .osa-nb-entry button {
      box-sizing: border-box;
      min-width: 0;
      min-height: 44px;
      padding: 0 14px;
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      color: var(--osa-text);
      background: var(--osa-bg);
      border: 1px solid var(--osa-notice-border);
      border-radius: 8px;
      cursor: pointer;
    }

    .osa-nb-entry button:hover:not(:disabled) {
      border-color: var(--osa-accent);
    }

    .osa-nb-entry button:disabled {
      opacity: 0.55;
      cursor: default;
    }

    .osa-nb-entry button:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    .osa-nb-entry-menu {
      display: flex;
      flex-direction: column;
      padding: 4px;
      color: var(--osa-text);
      background: var(--osa-bg);
      border: 1px solid var(--osa-border);
      border-radius: 10px;
    }

    .osa-nb-entry-menu[hidden] {
      display: none;
    }

    .osa-nb-entry-list {
      display: flex;
      flex-direction: column;
    }

    .osa-nb-entry-menu button {
      text-align: left;
      border-color: transparent;
    }

    .osa-nb-entry-menu button:hover:not(:disabled),
    .osa-nb-entry-menu button:focus-visible {
      background: var(--osa-assistant-bg);
    }

    .osa-nb-entry .osa-nb-entry-note {
      padding: 2px 10px 6px;
      font-size: 11.5px;
      color: var(--osa-text-light);
    }

    .osa-nb-entry .osa-nb-entry-error {
      font-weight: 600;
      color: var(--osa-danger-text);
    }

    /* The History row menu's notebook items (E4.3): the reason a disabled Continue
       cannot be used is text under it, and the menu is as wide as that needs. */
    .osa-history-menu {
      max-width: min(260px, calc(100% - 16px));
      overflow-y: auto;
    }

    .osa-history-menu .osa-history-menu-reason {
      display: block;
      padding: 0 12px 6px;
      font-size: 11.5px;
      line-height: 1.4;
      color: var(--osa-text-light);
    }

    .osa-history-menu .osa-history-save-choices {
      display: flex;
      flex-direction: column;
      padding-left: 12px;
    }

    .osa-history-menu .osa-history-save-choices[hidden] {
      display: none;
    }

    .osa-history-menu button:disabled {
      opacity: 0.55;
      cursor: default;
    }

    /* The chat's own header buttons have nothing to do on the notebook tab.
       Hidden, not removed, so the header does not reflow as the tabs switch. The
       pop-out button stays: the pop-out opens on the notebook tab too (#470). */
    .osa-capsule .osa-history-btn,
    .osa-capsule .osa-settings-btn-open,
    .osa-capsule .osa-reset-btn {
      transition: opacity 160ms ease, background 0.2s, visibility 0s;
    }

    .osa-capsule.osa-tab-notebook .osa-history-btn,
    .osa-capsule.osa-tab-notebook .osa-settings-btn-open,
    .osa-capsule.osa-tab-notebook .osa-reset-btn {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 160ms ease, background 0.2s, visibility 0s linear 160ms;
    }

    /* The pop-out's tabs (#470): the pop-out has no launcher, so the panel's Chat
       and Notebook tabs are a strip under its header. The open tab is underlined
       in theme_color; one that cannot open now is muted, its reason in its
       tooltip; the notebook's tab carries the circle's cues as a small mark. */
    .osa-tab-strip {
      display: flex;
      gap: 4px;
      flex: 0 0 auto;
      padding: 0 12px;
      background: var(--osa-bg);
      border-bottom: 1px solid var(--osa-border);
    }

    .osa-strip-tab {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin: 0 0 -1px;
      padding: 10px 12px 8px;
      border: 0;
      border-bottom: 2px solid transparent;
      background: transparent;
      color: var(--osa-text);
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: color 160ms ease, border-color 200ms ease;
    }

    .osa-strip-tab svg {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
    }

    .osa-strip-tab[aria-pressed="true"] {
      color: var(--osa-accent);
      border-bottom-color: var(--osa-primary);
    }

    .osa-strip-tab[aria-disabled="true"] {
      color: var(--osa-text-light);
      cursor: default;
    }

    .osa-strip-tab:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: -2px;
      border-radius: 6px 6px 0 0;
    }

    .osa-strip-cue {
      display: none;
      width: 8px;
      height: 8px;
      box-sizing: border-box;
      border-radius: 50%;
    }

    .osa-strip-tab.osa-notebook-attention .osa-strip-cue {
      display: block;
      background: #dc2626;
    }

    .osa-chat-widget.osa-dark .osa-strip-tab.osa-notebook-attention .osa-strip-cue {
      background: #f87171;
    }

    .osa-strip-tab.osa-notebook-busy .osa-strip-cue {
      display: block;
      border: 2px solid var(--osa-primary);
      border-right-color: transparent;
      animation: osa-spin 1s linear infinite;
    }

    /* The launcher behind the center-stage dialog (#743). engageCenter makes it inert, so
       it is also taken out of sight: a capsule or bubble drawn at the corner would look
       pressable and do nothing. A short fade out, then visibility: hidden, which also
       keeps it out of the accessibility tree. The capsule's circles set visibility
       themselves while the panel is open, so they take their parent's here, and stay
       still while it fades. releaseCenter takes the class off and the launcher is back at
       once, as it was. One class more than the launcher's own rules, so it wins. */
    .osa-chat-widget.osa-center-engaged > .osa-launcher-capsule,
    .osa-chat-widget.osa-center-engaged > .osa-chat-button,
    .osa-chat-widget.osa-center-engaged > .osa-chat-tooltip {
      opacity: 0;
      visibility: hidden;
      transition: opacity 120ms ease, visibility 0s linear 120ms;
    }

    .osa-chat-widget.osa-center-engaged > .osa-launcher-capsule .osa-launcher-icon,
    .osa-chat-widget.osa-center-engaged > .osa-launcher-capsule .osa-chat-button {
      visibility: inherit;
      transition: none;
    }

    /* Reduced motion: every change is immediate except a short plain fade
       between the views, and nothing turns or slides. The launcher's closed and
       open sizes (#490, #553) are among them: it is one or the other, never between. */
    @media (prefers-reduced-motion: reduce) {
      .osa-chat-widget.osa-center-engaged > .osa-launcher-capsule,
      .osa-chat-widget.osa-center-engaged > .osa-chat-button,
      .osa-chat-widget.osa-center-engaged > .osa-chat-tooltip {
        transition: none !important;
      }

      .osa-launcher-capsule::before,
      .osa-capsule-indicator,
      .osa-launcher-icon,
      .osa-chat-widget.chat-open .osa-launcher-icon,
      .osa-launcher-capsule .osa-chat-button,
      .osa-chat-widget.osa-launcher-resizes > .osa-chat-button,
      .osa-capsule .osa-ttl,
      .osa-capsule .osa-ttl.osa-ttl-off,
      .osa-strip-tab,
      .osa-center-suggestion {
        transition-duration: 1ms !important;
        transition-delay: 0ms !important;
      }

      .osa-capsule .osa-view,
      .osa-capsule .osa-view.osa-view-off {
        transition: opacity 120ms linear, visibility 0s linear 120ms !important;
        transform: none !important;
      }

      .osa-capsule .osa-view.osa-view-on {
        transition: opacity 120ms linear, visibility 0s !important;
      }

      .osa-notebook-bar {
        animation: none;
        width: 60%;
      }

      .osa-notebook-ring,
      .osa-strip-tab.osa-notebook-busy .osa-strip-cue {
        animation: none;
      }

      /* A reply's status line (#538) holds still. Two classes, to outrank the pulse's
         own rule, which comes later in this sheet. */
      .osa-activity-status .osa-activity-pulse,
      .osa-run-card-retry .osa-activity-pulse {
        animation: none;
        opacity: 0.6;
      }

      /* The handover card's ring (E8.3) holds still, as a half ring. Three classes, to
         outrank the ring's own two-class rule, which comes later in this sheet. */
      .osa-handover .osa-handover-marker.osa-handover-live {
        animation: none;
      }

      /* The center-stage dialog opens and docks with no motion (#730), and the scrim that
         would fade out is simply gone. */
      .osa-center-scrim.open,
      .osa-center-scrim.closing,
      .osa-chat-widget .osa-chat-window.osa-center.open,
      .osa-chat-widget .osa-chat-window.open.osa-dock-in:not(.osa-center) {
        animation: none !important;
      }

      .osa-center-scrim.closing {
        display: none !important;
      }

      /* The dialog's tab switch (#738) has no motion at all, not even the capsule's plain
         120ms fade: the view and the header buttons change at once. More classes than the
         rules above, which are !important too. */
      .osa-chat-window.osa-center .osa-view,
      .osa-chat-window.osa-center .osa-view.osa-view-on,
      .osa-chat-window.osa-center .osa-view.osa-view-off,
      .osa-capsule .osa-chat-window.osa-center .osa-center-new-btn,
      .osa-capsule .osa-chat-window.osa-center .osa-history-btn,
      .osa-capsule .osa-chat-window.osa-center .osa-settings-btn-open,
      .osa-capsule .osa-chat-window.osa-center .osa-center-notebook-btn,
      .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-center-new-btn,
      .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-history-btn,
      .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-settings-btn-open,
      .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-center-notebook-btn,
      .osa-center-tab {
        transition: none !important;
      }
    }

    /* Above the launcher, --osa-panel-gap clear of it, and 30px short of the window's
       top edge: 20 + 56 + 14 = 90px up and 100vh - 120px tall by default. Anchored on
       the left (#553) it sits on the left edge instead, by the same distance. */
    .osa-chat-window {
      position: fixed;
      bottom: calc(var(--osa-y) + var(--osa-open) + var(--osa-panel-gap));
      right: var(--osa-x);
      width: 440px;
      max-width: calc(100vw - var(--osa-x) - 20px);
      height: 680px;
      max-height: calc(100vh - var(--osa-y) - var(--osa-open) - var(--osa-panel-gap) - 30px);
      /* The minimums give way to the room the offsets leave, so a launcher moved a long
         way in never pushes the panel past the far edge of the window: min-width wins
         over max-width, and would otherwise. With the default offsets there is always
         room for them, down to a 320px-wide, 440px-tall window, as before. */
      min-width: min(300px, calc(100vw - var(--osa-x)));
      min-height: min(350px, calc(100vh - var(--osa-y) - var(--osa-open) - var(--osa-panel-gap)));
      background: var(--osa-bg);
      /* Text with no color of its own would otherwise inherit the host page's,
         unreadable on this panel when the page is dark (#469). */
      color: var(--osa-text);
      border-radius: 16px;
      box-shadow: var(--osa-shadow);
      display: none;
      flex-direction: column;
      overflow: hidden;
      z-index: 10000;
    }

    .osa-chat-window.open {
      display: flex;
    }

    .osa-chat-widget.osa-pos-left .osa-chat-window {
      right: auto;
      left: var(--osa-x);
    }

    .osa-chat-header {
      padding: 12px 16px;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .osa-chat-avatar {
      width: 36px;
      height: 36px;
      background: rgba(255,255,255,0.2);
      border-radius: 50%;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .osa-chat-avatar svg {
      width: 20px;
      height: 20px;
    }

    .osa-chat-avatar img {
      width: 32px;
      height: 32px;
      object-fit: contain;
      border-radius: 50%;
    }

    .osa-chat-title-area {
      flex: 1;
      min-width: 0;
    }

    .osa-chat-title,
    .osa-notebook-heading {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 2px 8px;
      font-size: 15px;
      font-weight: 600;
      margin: 0;
    }

    .osa-experimental-badge {
      font-size: 9px;
      font-weight: 600;
      background: rgba(255,255,255,0.25);
      padding: 2px 6px;
      border-radius: 4px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
    }

    .osa-chat-status {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      opacity: 0.9;
      margin-top: 2px;
    }

    .osa-status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #22c55e;
    }

    .osa-status-dot.offline {
      background: #ef4444;
    }

    .osa-status-dot.checking {
      background: #f59e0b;
      animation: osa-pulse 1.5s infinite;
    }

    @keyframes osa-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }

    .osa-header-actions {
      display: flex;
      gap: 4px;
    }

    /* The expand buttons (#756) are shown or left out by their hidden attribute, which
       the display: flex below would otherwise override. */
    .osa-chat-header .osa-popout-btn[hidden],
    .osa-chat-header .osa-expand-btn[hidden] {
      display: none !important;
    }

    .osa-header-btn {
      background: transparent;
      border: none;
      color: var(--osa-on-primary);
      cursor: pointer;
      padding: 6px;
      border-radius: 6px;
      display: flex;
      align-items: center;
      justify-content: center;
      opacity: 0.8;
      transition: opacity 0.2s, background 0.2s;
    }

    .osa-header-btn:hover {
      opacity: 1;
      background: rgba(255,255,255,0.15);
    }

    .osa-header-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }

    .osa-header-btn svg {
      width: 18px;
      height: 18px;
    }

    .osa-chat-messages {
      flex: 1;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .osa-message {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .osa-message-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--osa-text-light);
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }

    .osa-message-content {
      padding: 10px 14px;
      border-radius: 12px;
      word-wrap: break-word;
    }

    .osa-message.user .osa-message-content {
      background: var(--osa-user-bg);
      color: var(--osa-user-text);
      align-self: flex-end;
      border-bottom-right-radius: 4px;
    }

    .osa-message.user {
      align-items: flex-end;
    }

    .osa-message.assistant .osa-message-content {
      background: var(--osa-assistant-bg);
      color: var(--osa-text);
      border-bottom-left-radius: 4px;
    }

    /* Markdown styling.
       The widget lives in the host page's document, so a host rule on a bare element
       (a docs theme's \`code\`, \`p\`, \`li\` or \`h2\`) reaches a reply wherever the rules
       below leave a property unset. The Read the Docs theme turned inline code red,
       gave it a border and put a code block on one line (white-space: nowrap); the
       PyData theme colored inline code purple. So each property such a theme sets is
       set here too. */
    .osa-message-content p {
      margin: 0 0 8px 0;
      font-size: inherit;
      line-height: inherit;
    }

    .osa-message-content p:last-child {
      margin-bottom: 0;
    }

    .osa-message-content h1, .osa-message-content h2, .osa-message-content h3,
    .osa-message-content h4, .osa-message-content h5, .osa-message-content h6 {
      margin: 16px 0 8px 0;
      font-family: inherit;
      font-weight: 600;
      line-height: 1.3;
      color: inherit;
    }

    .osa-message-content h1:first-child, .osa-message-content h2:first-child,
    .osa-message-content h3:first-child {
      margin-top: 0;
    }

    .osa-message-content h1 { font-size: 1.3em; }
    .osa-message-content h2 { font-size: 1.2em; }
    .osa-message-content h3 { font-size: 1.1em; }
    .osa-message-content h4, .osa-message-content h5, .osa-message-content h6 { font-size: 1em; }

    .osa-message-content code {
      background: rgba(0,0,0,0.08);
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 13px;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
      line-height: inherit;
      color: inherit;
      border: 0;
      max-width: none;
      overflow: visible;
      white-space: normal;
    }

    .osa-message-content pre {
      background: #1f2937;
      color: #f9fafb;
      padding: 12px;
      border: 0;
      border-radius: 8px;
      overflow-x: auto;
      margin: 8px 0;
      position: relative;
      font-family: monospace;
      font-size: inherit;
      line-height: inherit;
      clear: none;
    }

    .osa-message-content pre code {
      background: transparent;
      padding: 0;
      color: inherit;
      white-space: pre;
    }

    .osa-message-content ul, .osa-message-content ol {
      margin: 8px 0;
      padding-left: 20px;
    }

    .osa-message-content ul, .osa-message-content ol,
    .osa-message-content li {
      list-style-type: revert;
    }

    .osa-message-content li {
      margin: 4px 0;
      font-size: inherit;
      line-height: inherit;
      list-style-position: outside;
      list-style-image: none;
    }

    .osa-message-content a {
      color: var(--osa-accent);
      text-decoration: none;
      text-underline-offset: auto;
    }

    .osa-message-content a:hover {
      color: var(--osa-accent);
      text-decoration: underline;
    }

    .osa-message-content hr {
      border: none;
      border-top: 1px solid var(--osa-border);
      margin: 12px 0;
      height: auto;
      padding: 0;
      opacity: 1;
      color: revert;
    }

    .osa-message-content strong {
      font-weight: 600;
    }

    .osa-message-content strong, .osa-message-content em {
      color: inherit;
    }

    /* Table styling */
    .osa-table-wrapper {
      overflow-x: auto;
      margin: 8px 0;
    }

    .osa-table {
      border-collapse: collapse;
      width: 100%;
      font-size: 13px;
      caption-side: top;
      border-spacing: 2px;
    }

    .osa-table thead, .osa-table tbody, .osa-table tfoot, .osa-table tr {
      border: 0;
      vertical-align: revert;
    }

    .osa-table th, .osa-table td {
      border: 1px solid var(--osa-border);
      padding: 8px 10px;
      text-align: left;
      font-size: inherit;
      line-height: inherit;
      vertical-align: revert;
    }

    .osa-table th {
      background: rgba(0,0,0,0.04);
      font-weight: 600;
    }

    .osa-table tr:nth-child(even) {
      background: rgba(0,0,0,0.02);
    }

    /* Inline citation markers */
    .osa-citation {
      font-size: 0.75em;
      line-height: 0;
      margin-left: 1px;
      position: static;
      top: auto;
      bottom: auto;
      vertical-align: super;
    }

    .osa-citation a {
      color: var(--osa-accent);
      text-decoration: none;
    }

    .osa-citation a:hover {
      text-decoration: underline;
    }

    /* Compact numbered source list under a cited answer */
    .osa-message-sources {
      margin: 8px 0 0;
      padding-left: 0;
      font-size: 12px;
      color: var(--osa-text-light);
      list-style: none;
    }

    .osa-message-sources li {
      margin: 2px 0;
    }

    .osa-message-usage {
      margin: 6px 0 0;
      font-size: 11px;
      color: var(--osa-text-light);
    }

    .osa-source-marker {
      font-variant-numeric: tabular-nums;
      margin-right: 2px;
    }

    .osa-message-sources a {
      color: var(--osa-text-light);
      text-decoration: underline;
    }

    .osa-message-sources a:hover {
      color: var(--osa-accent);
    }

    /* Copy button styles */
    .osa-copy-btn {
      font: revert;
      appearance: auto;
      position: absolute;
      top: 6px;
      right: 6px;
      background: rgba(255,255,255,0.1);
      border: none;
      border-radius: 4px;
      padding: 4px 6px;
      cursor: pointer;
      color: #9ca3af;
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      transition: background 0.2s, color 0.2s;
    }

    .osa-copy-btn:hover {
      background: rgba(255,255,255,0.2);
      color: #f9fafb;
    }

    .osa-copy-btn svg {
      width: 14px;
      height: 14px;
      vertical-align: baseline;
    }

    .osa-copy-btn.copied {
      color: #22c55e;
    }

    .osa-message-copy-btn {
      background: transparent;
      border: none;
      border-radius: 4px;
      padding: 4px;
      cursor: pointer;
      color: var(--osa-text-light);
      display: flex;
      align-items: center;
      gap: 4px;
      transition: color 0.2s, background 0.2s;
      margin-left: auto;
    }

    .osa-message-copy-btn:hover {
      color: var(--osa-accent);
      background: rgba(0,0,0,0.05);
    }

    .osa-message-copy-btn svg {
      width: 14px;
      height: 14px;
    }

    .osa-message-copy-btn.copied {
      color: #22c55e;
    }

    /* "Copied" beside the check, on the copy buttons that are only an icon. */
    .osa-copy-btn .osa-copied-text,
    .osa-message-copy-btn .osa-copied-text {
      font-size: 11px;
      line-height: 1;
    }

    /* The word is body text on the bubble, so it takes the bubble's text color (the green
       #22c55e is about 2.3:1 on white); the check beside it keeps the green. */
    .osa-message-copy-btn .osa-copied-text {
      color: var(--osa-text);
    }

    /* The line that names the keys when a copy is refused (the widget's status announcer
       says it aloud; "Copied" is on the button). */
    .osa-copy-status {
      margin: 2px 0 4px;
      font-size: 12px;
      color: var(--osa-text-light);
    }

    .osa-copy-status:empty {
      display: none;
    }

    /* An image reference in a reply: the alt text, with a pointer to the run's figure. */
    .osa-image-reference {
      font-style: italic;
    }

    .osa-image-hint {
      color: var(--osa-text-light);
    }

    .osa-message-copy-fallback {
      margin: 4px 0 8px;
      max-height: 240px;
      overflow: auto;
      white-space: pre-wrap;
    }

    .osa-message-header {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .osa-message-feedback {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 6px;
    }

    .osa-feedback-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--osa-text-light);
      cursor: pointer;
      transition: background 0.15s ease, color 0.15s ease;
    }

    .osa-feedback-btn svg {
      width: 15px;
      height: 15px;
    }

    .osa-feedback-btn:hover {
      background: var(--osa-assistant-bg);
      color: var(--osa-text);
    }

    .osa-feedback-up.selected {
      color: #16a34a;
    }

    .osa-feedback-down.selected {
      color: #dc2626;
    }

    .osa-message-feedback.recorded .osa-feedback-btn {
      cursor: default;
    }

    .osa-message-feedback.recorded .osa-feedback-btn:not(.selected) {
      opacity: 0.3;
    }

    .osa-message-feedback.recorded .osa-feedback-btn:hover {
      background: transparent;
    }

    .osa-feedback-thanks {
      font-size: 12px;
      color: var(--osa-text-light);
      margin-left: 4px;
    }

    .osa-feedback-comment {
      flex-basis: 100%;
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-top: 4px;
    }

    .osa-feedback-comment-input {
      width: 100%;
      box-sizing: border-box;
      resize: vertical;
      min-height: 44px;
      padding: 6px 8px;
      font: inherit;
      font-size: 13px;
      color: var(--osa-text);
      background: var(--osa-bg);
      border: 1px solid var(--osa-border);
      border-radius: 6px;
    }

    .osa-feedback-comment-input:focus {
      outline: none;
      border-color: var(--osa-accent);
    }

    .osa-feedback-comment-actions {
      display: flex;
      gap: 8px;
      justify-content: flex-end;
    }

    .osa-feedback-comment-actions button {
      font: inherit;
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
      border: 1px solid var(--osa-border);
    }

    .osa-feedback-skip {
      background: transparent;
      color: var(--osa-text-light);
    }

    .osa-feedback-send {
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      border-color: var(--osa-primary);
    }

    .osa-feedback-send:hover {
      background: var(--osa-primary-dark);
    }

    /* The empty state of a chat started on return (E1.2): a welcome and the card
       that goes back to the chat the reader left. */
    .osa-welcome-back {
      display: flex;
      flex-direction: column;
      gap: 10px;
      margin-top: 4px;
    }

    .osa-welcome-back-text {
      padding: 10px 14px;
      border-radius: 12px;
      border-bottom-left-radius: 4px;
      background: var(--osa-assistant-bg);
      color: var(--osa-text);
    }

    /* Ids drawn as code in the welcome, the context notice and the divider: set
       outright, since a host theme's rule for a bare code element reaches them. */
    .osa-welcome-back-text code,
    .osa-context-notice code,
    .osa-context-move code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12.5px;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      white-space: normal;
    }

    .osa-resume-card {
      display: flex;
      align-items: center;
      gap: 10px;
      width: 100%;
      box-sizing: border-box;
      min-height: 44px;
      padding: 10px 12px;
      text-align: left;
      font: inherit;
      font-size: 13px;
      color: var(--osa-notice-text);
      background: var(--osa-notice-bg);
      border: 1px solid var(--osa-notice-border);
      border-radius: 10px;
      cursor: pointer;
    }

    .osa-resume-card:hover {
      border-color: var(--osa-accent);
    }

    .osa-resume-card:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-resume-card svg {
      width: 16px;
      height: 16px;
      flex: none;
      color: var(--osa-accent);
    }

    .osa-resume-card-text {
      flex: 1 1 auto;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    /* The notice above the input when the page's context differs from the chat's
       (E1.3): the next message starts a new chat, unless the reader continues. */
    .osa-context-notice {
      margin: 0 14px;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 10px 12px;
      color: var(--osa-notice-text);
      background: var(--osa-notice-bg);
      border: 1px solid var(--osa-notice-border);
      border-bottom: 0;
      border-radius: 12px 12px 0 0;
    }

    .osa-context-notice-body {
      display: flex;
      align-items: flex-start;
      gap: 8px;
    }

    .osa-context-notice-body svg {
      width: 18px;
      height: 18px;
      flex: none;
      margin-top: 1px;
      color: var(--osa-accent);
    }

    .osa-context-notice p {
      margin: 0;
      font-size: 12.5px;
      line-height: 1.5;
    }

    .osa-context-continue {
      align-self: flex-start;
      min-height: 36px;
      padding: 7px 10px;
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--osa-accent);
      background: var(--osa-bg);
      border: 1px solid var(--osa-notice-border);
      border-radius: 8px;
      cursor: pointer;
    }

    .osa-context-continue:hover {
      border-color: var(--osa-accent);
    }

    .osa-context-continue:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    /* The History sheet (E1.4, board A4): a bottom sheet over the chat, with a scrim
       over everything but the header, so the History button that opened it still
       closes it. Colors are the panel's own tokens, so the dark scheme and a
       community's theme carry over. */
    .osa-history-btn[aria-expanded="true"] {
      opacity: 1;
      background: var(--osa-bg);
      color: var(--osa-accent);
    }

    .osa-history-btn[aria-disabled="true"],
    .osa-history-btn[aria-disabled="true"]:hover {
      cursor: not-allowed;
      opacity: 0.4;
      background: transparent;
    }

    .osa-history-scrim {
      position: absolute;
      left: 0;
      right: 0;
      top: 0;
      bottom: 0;
      display: none;
      background: rgba(15, 23, 42, 0.28);
      z-index: 40;
    }

    .osa-history-scrim.open {
      display: block;
    }

    .osa-history-sheet {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      box-sizing: border-box;
      height: 74%;
      min-height: min(320px, 100%);
      display: none;
      flex-direction: column;
      background: var(--osa-bg);
      color: var(--osa-text);
      border-radius: 16px 16px 0 0;
      box-shadow: 0 -6px 24px rgba(15, 23, 42, 0.18);
      z-index: 50;
      outline: none;
    }

    .osa-history-sheet.open {
      display: flex;
    }

    .osa-history-grip {
      flex: none;
      width: 40px;
      height: 4px;
      margin: 8px auto 0;
      border-radius: 2px;
      background: var(--osa-border);
    }

    .osa-history-head {
      flex: none;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 6px 16px 6px;
    }

    .osa-history-title-text {
      flex: 1 1 auto;
      margin: 0;
      font-size: 16px;
      font-weight: 600;
      color: var(--osa-text);
    }

    .osa-history-new {
      min-height: 44px;
      padding: 0 14px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      color: var(--osa-on-primary);
      background: var(--osa-primary);
      border: 0;
      border-radius: 8px;
      cursor: pointer;
    }

    .osa-history-new:hover:not(:disabled) {
      background: var(--osa-primary-dark);
    }

    .osa-history-sheet button:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-history-sheet button:disabled {
      cursor: not-allowed;
      opacity: 0.5;
    }

    .osa-history-note {
      flex: none;
      padding: 0 16px 4px;
      font-size: 12px;
      line-height: 1.5;
      color: var(--osa-text-light);
    }

    .osa-history-note:empty {
      display: none;
    }

    .osa-history-list {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 0 10px;
    }

    .osa-history-day-label {
      margin: 0;
      padding: 10px 6px 4px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.6px;
      text-transform: uppercase;
      color: var(--osa-text-light);
    }

    .osa-history-rows {
      list-style: none;
      margin: 0;
      padding: 0;
    }

    .osa-history-row {
      position: relative;
      display: flex;
      align-items: center;
      border-radius: 10px;
    }

    .osa-history-row-active {
      background: var(--osa-notice-bg);
    }

    .osa-history-open {
      flex: 1 1 auto;
      min-width: 0;
      min-height: 56px;
      display: flex;
      align-items: center;
      gap: 10px;
      box-sizing: border-box;
      padding: 8px 6px;
      text-align: left;
      font: inherit;
      color: inherit;
      background: transparent;
      border: 0;
      border-radius: 10px;
      cursor: pointer;
    }

    .osa-history-open:hover:not(:disabled) {
      background: var(--osa-assistant-bg);
    }

    .osa-history-thumb {
      flex: none;
      width: 56px;
      height: 40px;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      color: var(--osa-text-light);
      background: var(--osa-assistant-bg);
      border: 1px solid var(--osa-border);
      border-radius: 6px;
    }

    .osa-history-thumb svg {
      width: 18px;
      height: 18px;
    }

    .osa-history-thumb img {
      width: 100%;
      height: 100%;
      object-fit: contain;
      background: #ffffff;
    }

    .osa-history-text {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .osa-history-title {
      display: block;
      overflow: hidden;
      font-size: 13px;
      font-weight: 600;
      white-space: nowrap;
      text-overflow: ellipsis;
    }

    .osa-history-meta {
      display: block;
      font-size: 11.5px;
      line-height: 1.4;
      color: var(--osa-text-light);
      overflow-wrap: anywhere;
    }

    .osa-history-meta code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      padding: 0;
      border: 0;
      background: transparent;
      color: inherit;
      white-space: normal;
    }

    .osa-history-more {
      flex: none;
      width: 44px;
      height: 44px;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--osa-text-light);
      background: transparent;
      border: 0;
      border-radius: 10px;
      cursor: pointer;
    }

    .osa-history-more:hover:not(:disabled) {
      background: var(--osa-assistant-bg);
    }

    .osa-history-more svg {
      width: 16px;
      height: 16px;
    }

    .osa-history-menu {
      position: absolute;
      right: 8px;
      top: calc(100% - 6px);
      z-index: 5;
      min-width: 160px;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      padding: 4px;
      background: var(--osa-bg);
      border: 1px solid var(--osa-border);
      border-radius: 10px;
      box-shadow: 0 6px 18px rgba(15, 23, 42, 0.12);
    }

    .osa-history-menu[hidden] {
      display: none;
    }

    .osa-history-menu button {
      min-height: 44px;
      padding: 0 12px;
      text-align: left;
      font: inherit;
      font-size: 13px;
      color: var(--osa-text);
      background: transparent;
      border: 0;
      border-radius: 6px;
      cursor: pointer;
    }

    .osa-history-menu button:hover:not(:disabled) {
      background: var(--osa-assistant-bg);
    }

    .osa-history-menu .osa-history-menu-delete {
      color: #b91c1c;
    }

    .osa-history-empty {
      margin: 0;
      padding: 28px 12px;
      font-size: 13px;
      line-height: 1.5;
      text-align: center;
      color: var(--osa-text-light);
    }

    .osa-history-clear-row {
      flex: none;
      padding: 6px 16px 0;
    }

    .osa-history-clear {
      min-height: 44px;
      padding: 0 14px;
      font: inherit;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--osa-text-light);
      background: transparent;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      cursor: pointer;
    }

    .osa-history-clear.osa-history-confirm {
      color: #b91c1c;
      border-color: #b91c1c;
      background: #fef2f2;
    }

    .osa-history-footer {
      flex: none;
      margin-top: 6px;
      padding: 10px 16px 14px;
      font-size: 11.5px;
      line-height: 1.5;
      color: var(--osa-text-light);
      border-top: 1px solid var(--osa-border);
    }

    /* The handover to the analysis model (E8.3, board A6): a card for the steps, the
       divider where the session changes, the mode label in the header, and the tag a
       quick reply carries. The card takes the notice colors, which are the board's. */
    .osa-handover-group {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .osa-handover {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px 14px;
      border: 1px solid var(--osa-notice-border);
      border-radius: 12px;
      background: var(--osa-notice-bg);
      color: var(--osa-notice-text);
    }

    .osa-handover-title {
      font-size: 13.5px;
      font-weight: 600;
    }

    .osa-handover-step {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12.5px;
      line-height: 1.4;
    }

    .osa-handover-marker {
      flex: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 14px;
      height: 14px;
      box-sizing: border-box;
    }

    .osa-handover-marker.osa-handover-done {
      color: var(--osa-run-ok);
    }

    .osa-handover-marker.osa-handover-live {
      border: 2px solid var(--osa-accent);
      border-right-color: transparent;
      border-radius: 50%;
      animation: osa-spin 1s linear infinite;
    }

    .osa-handover-marker.osa-handover-stopped {
      color: var(--osa-text-light);
      font-weight: 600;
    }

    .osa-handover-told {
      font-size: 12.5px;
    }

    .osa-handover-told summary {
      cursor: pointer;
      color: var(--osa-accent);
      font-weight: 500;
    }

    .osa-handover-told p {
      margin: 6px 0 0;
      padding: 8px;
      line-height: 1.5;
      background: var(--osa-bg);
      border: 1px solid var(--osa-notice-border);
      border-radius: 6px;
      color: var(--osa-text);
      overflow-wrap: anywhere;
      white-space: pre-wrap;
    }

    .osa-handover-divider {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      color: var(--osa-text-light);
    }

    .osa-handover-divider::before,
    .osa-handover-divider::after {
      content: '';
      flex: 1 1 auto;
      height: 1px;
      background: var(--osa-border);
    }

    .osa-mode-label {
      flex: none;
      margin-left: 4px;
      padding: 1px 8px;
      border-radius: 999px;
      background: #ffffff;
      color: #0b1a3a;
      font-size: 11px;
      font-weight: 600;
    }

    .osa-mode-label[hidden],
    .osa-mode-note[hidden] {
      display: none;
    }

    .osa-mode-note {
      padding: 8px 16px;
      border-top: 1px solid var(--osa-border);
      font-size: 11.5px;
      color: var(--osa-text-light);
    }

    .osa-quick-tag {
      padding: 1px 7px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      letter-spacing: 0;
      text-transform: none;
      color: var(--osa-text-light);
    }

    /* What continuing a chat across a context change leaves in it: a divider, and
       what the assistant is told. */
    .osa-context-move {
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin: 4px 0;
    }

    .osa-context-divider {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
      color: var(--osa-text-light);
    }

    .osa-context-divider::before,
    .osa-context-divider::after {
      content: '';
      flex: 1 1 auto;
      height: 1px;
      background: var(--osa-border);
    }

    .osa-context-told {
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.5;
      color: var(--osa-text-light);
      border: 1px dashed var(--osa-border);
      border-radius: 8px;
    }

    .osa-suggestions {
      padding: 12px 16px;
      border-top: 1px solid var(--osa-border);
    }

    .osa-suggestions-label {
      display: block;
      font-size: 11px;
      font-weight: 600;
      color: var(--osa-text-light);
      text-transform: uppercase;
      letter-spacing: 0.3px;
      margin-bottom: 8px;
    }

    .osa-suggestions-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .osa-suggestion {
      background: var(--osa-assistant-bg);
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 13px;
      cursor: pointer;
      transition: background 0.2s, border-color 0.2s;
      color: var(--osa-text);
      text-align: left;
    }

    .osa-suggestion:hover {
      background: #e5e7eb;
      border-color: #d1d5db;
    }

    /* Mid-conversation, a dataset new to the conversation (#477): a short row of
       chips above the input rather than the opening screen's full-width list. */
    .osa-suggestions-compact {
      padding: 8px 16px;
    }

    .osa-suggestions-compact .osa-suggestions-label {
      margin-bottom: 6px;
      text-transform: none;
      letter-spacing: 0;
    }

    .osa-suggestions-compact .osa-suggestions-list {
      flex-direction: row;
      flex-wrap: wrap;
    }

    .osa-suggestions-compact .osa-suggestion {
      padding: 5px 10px;
      font-size: 12px;
      border-radius: 14px;
    }

    .osa-chat-input {
      padding: 12px 16px;
      border-top: 1px solid var(--osa-border);
      display: flex;
      gap: 8px;
      align-items: center;
    }

    .osa-chat-input input {
      flex: 1;
      padding: 10px 14px;
      border: 1px solid var(--osa-border);
      border-radius: 20px;
      outline: none;
      font-size: 14px;
      /* Explicit, never the browser's: a dark host page otherwise paints this
         field dark inside the light panel (#469). */
      background: var(--osa-bg);
      color: var(--osa-text);
      transition: border-color 0.2s;
    }

    .osa-chat-input input:focus {
      border-color: var(--osa-accent);
    }

    .osa-chat-input input:disabled {
      background: #f9fafb;
    }

    .osa-send-btn {
      width: 40px;
      height: 40px;
      border-radius: 50%;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.2s;
      flex-shrink: 0;
    }

    .osa-send-btn:hover:not(:disabled) {
      background: var(--osa-primary-dark);
    }

    .osa-send-btn:disabled {
      background: #9ca3af;
      cursor: not-allowed;
    }

    .osa-send-btn svg {
      width: 18px;
      height: 18px;
    }

    .osa-loading {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .osa-loading-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--osa-text-light);
      text-transform: uppercase;
      letter-spacing: 0.3px;
    }

    .osa-loading-dots {
      display: flex;
      gap: 4px;
      padding: 10px 14px;
      background: var(--osa-assistant-bg);
      border-radius: 12px;
      border-bottom-left-radius: 4px;
      width: fit-content;
    }

    .osa-loading-dot {
      width: 8px;
      height: 8px;
      background: var(--osa-text-light);
      border-radius: 50%;
      animation: osa-bounce 1.4s infinite ease-in-out both;
    }

    .osa-loading-dot:nth-child(1) { animation-delay: -0.32s; }
    .osa-loading-dot:nth-child(2) { animation-delay: -0.16s; }

    @keyframes osa-bounce {
      0%, 80%, 100% { transform: scale(0); }
      40% { transform: scale(1); }
    }

    /* What a pending reply is doing (#538): the loading label, and after a wait long
       enough to notice, how long it has been. A screen reader hears the label from the
       status announcer below, never the time, so it is not read out every second. */
    .osa-loading-status {
      display: flex;
      align-items: baseline;
      gap: 6px;
    }

    .osa-status-elapsed {
      font-size: 11px;
      color: var(--osa-text-light);
      font-variant-numeric: tabular-nums;
    }

    .osa-status-elapsed:empty {
      display: none;
    }

    /* On no screen, for a screen reader only: the status announcer (#538). */
    .osa-sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    /* A reply that already has text says what it is doing on a line of its own under
       that text, in place of a second loading bubble (#538). */
    .osa-activity-status {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-top: 6px;
      font-size: 12.5px;
      color: var(--osa-text-light);
    }

    /* Held still under prefers-reduced-motion, in the widget's one reduced-motion block. */
    .osa-activity-pulse {
      flex: none;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--osa-text-light);
      animation: osa-activity-pulse 1.4s infinite ease-in-out;
    }

    /* Board A3's status line: the accent-colored dot, as the run card's retry line has it. */
    .osa-activity-status .osa-activity-pulse {
      background: var(--osa-accent);
    }

    /* Not osa-pulse: keyframes of one name replace each other, and that one is the header
       status dot's. */
    @keyframes osa-activity-pulse {
      0%, 100% { opacity: 0.25; }
      50% { opacity: 1; }
    }


    .osa-turnstile-container {
      padding: 12px 16px;
      border-top: 1px solid var(--osa-border);
      display: flex;
      justify-content: center;
    }

    .osa-error {
      color: #dc2626;
      font-size: 12px;
      padding: 8px 16px;
      background: #fef2f2;
      border-top: 1px solid #fecaca;
      user-select: text;
    }

    /* A failed request's banner: stays until dismissed, so it carries a dismiss button,
       and, when the server gave one, the error's reference with a button to copy it. */
    .osa-error.osa-error-persistent {
      position: relative;
      padding-right: 36px;
    }

    .osa-error-reference {
      display: block;
      margin-top: 4px;
    }

    .osa-error-id {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      user-select: all;
    }

    .osa-error-copy,
    .osa-error-dismiss {
      border: none;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 2px;
      line-height: 0;
      border-radius: 4px;
    }

    .osa-error-copy {
      margin-left: 4px;
      vertical-align: middle;
    }

    .osa-error-copy.copied {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      line-height: 1;
    }

    .osa-error-copy .osa-copied-text {
      font-size: 12px;
    }

    /* Success, not the banner's failure red: a dark green on the light banner (about 4.9:1
       on #fef2f2), a light green on the dark one. */
    .osa-error-copy.copied {
      color: #15803d;
    }

    .osa-chat-widget.osa-dark .osa-error-copy.copied {
      color: #86efac;
    }

    .osa-error-reference .osa-copy-status {
      display: inline;
      margin: 0 0 0 4px;
      font-size: inherit;
      color: inherit;
    }

    .osa-error-reference .osa-copy-status:empty {
      display: none;
    }

    .osa-error-dismiss {
      position: absolute;
      top: 6px;
      right: 10px;
    }

    .osa-error-copy svg,
    .osa-error-dismiss svg {
      width: 14px;
      height: 14px;
    }

    .osa-error-copy:hover,
    .osa-error-dismiss:hover {
      background: rgba(0, 0, 0, 0.08);
    }

    /* The button on a failed request that sends the question again on another model. */
    .osa-error-suggest {
      display: block;
      margin-top: 6px;
      padding: 4px 10px;
      border: 1px solid currentColor;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }

    .osa-error-suggest:hover {
      background: rgba(0, 0, 0, 0.08);
    }

    .osa-error-suggest:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 1px;
    }

    .osa-error-copy:focus-visible,
    .osa-error-dismiss:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 1px;
    }

    .osa-warning {
      color: #92400e;
      font-size: 12px;
      padding: 8px 16px;
      background: #fffbeb;
      border-top: 1px solid #fde68a;
      user-select: text;
    }

    .osa-warning-line + .osa-warning-line {
      margin-top: 4px;
    }

    .osa-resize-handle {
      position: absolute;
      top: 0;
      left: 0;
      width: 20px;
      height: 20px;
      cursor: nwse-resize;
      z-index: 10;
    }

    .osa-resize-handle::before {
      content: '';
      position: absolute;
      top: 6px;
      left: 6px;
      width: 8px;
      height: 8px;
      border-left: 2px solid rgba(0,0,0,0.2);
      border-top: 2px solid rgba(0,0,0,0.2);
    }

    /* The panel is anchored on the left (#553): it grows toward the right, so its
       handle is the top-right corner, and setupResize reads the drag the other way. */
    .osa-chat-widget.osa-pos-left .osa-resize-handle {
      left: auto;
      right: 0;
      cursor: nesw-resize;
    }

    .osa-chat-widget.osa-pos-left .osa-resize-handle::before {
      left: auto;
      right: 6px;
      border-left: none;
      border-right: 2px solid rgba(0,0,0,0.2);
    }

    .osa-ai-disclaimer {
      padding: 5px 16px;
      font-size: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      border-top: 1px solid var(--osa-border);
      color: var(--osa-disclaimer-color, #9a3412);
      background: var(--osa-disclaimer-bg, #fff7ed);
    }

    .osa-ai-disclaimer .osa-disclaimer-text {
      text-align: left;
    }

    .osa-ai-disclaimer .osa-feedback-link {
      background: none;
      border: none;
      padding: 0;
      font: inherit;
      color: inherit;
      cursor: pointer;
      text-decoration: underline;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .osa-ai-disclaimer .osa-feedback-link:hover {
      opacity: 0.75;
    }

    .osa-combined-footer {
      padding: 6px 16px;
      font-size: 11px;
      color: var(--osa-text-light);
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-top: 1px solid var(--osa-border);
      gap: 8px;
    }

    /* Privacy choices (#706): the footer's button and the dialog it opens. The button is
       text in the footer's own color beside nemar.org's opt-out symbol, which keeps its
       own fixed colors (it is only recognized if it never changes), and it is at least
       24px tall to hit. */
    .osa-combined-footer .osa-privacy-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-height: 24px;
      margin: 0 0 0 -4px;
      padding: 0 4px;
      background: none;
      border: 0;
      border-radius: 4px;
      font: inherit;
      color: inherit;
      cursor: pointer;
      flex-shrink: 0;
    }

    .osa-combined-footer .osa-privacy-btn:hover {
      color: var(--osa-text);
      text-decoration: underline;
    }

    .osa-combined-footer .osa-privacy-btn:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    .osa-privacy-icon {
      display: block;
      flex-shrink: 0;
    }

    .osa-privacy-body {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .osa-privacy-field {
      margin: 0;
    }

    .osa-privacy-row {
      display: flex;
      align-items: center;
      gap: 12px;
      min-height: 44px;
    }

    .osa-privacy-row input[type="checkbox"] {
      flex-shrink: 0;
      width: 24px;
      height: 24px;
      margin: 0;
      cursor: pointer;
      accent-color: var(--osa-accent);
    }

    .osa-privacy-row input[type="checkbox"]:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-privacy-row label {
      display: flex;
      align-items: center;
      flex: 1;
      min-height: 44px;
      font-size: 14px;
      font-weight: 600;
      color: var(--osa-text);
      cursor: pointer;
      user-select: none;
    }

    .osa-privacy-field .osa-settings-hint {
      margin: 0 0 0 36px;
      font-size: 12px;
      line-height: 1.4;
    }

    .osa-privacy-save-note:empty {
      display: none;
    }
    .osa-privacy-links {
      display: flex;
    }

    .osa-privacy-link {
      display: inline-flex;
      align-items: center;
      min-height: 44px;
      font-size: 13px;
      font-weight: 600;
      color: var(--osa-accent);
      text-decoration: underline;
    }

    .osa-privacy-link:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
      border-radius: 2px;
    }
    .osa-combined-footer .osa-footer-powered {
      text-align: right;
      white-space: nowrap;
    }

    .osa-combined-footer .osa-footer-powered a {
      color: var(--osa-text-light);
      text-decoration: none;
      font-weight: 600;
    }

    .osa-combined-footer .osa-footer-powered a:hover {
      color: var(--osa-accent);
      text-decoration: underline;
    }

    .osa-feedback-textarea {
      resize: vertical;
      min-height: 80px;
      font-family: inherit;
    }

    .osa-feedback-modal-thanks {
      padding: 16px 20px;
      color: #16a34a;
      font-weight: 600;
    }

    /* Settings modal - contained within chat window to avoid z-index conflicts
       and ensure modal is properly scoped to the widget's stacking context */
    .osa-settings-overlay {
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      background: rgba(0, 0, 0, 0.4);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 100;
      border-radius: 16px;
    }

    .osa-settings-overlay.open {
      display: flex;
    }

    .osa-settings-modal {
      background: var(--osa-bg);
      border-radius: 12px;
      width: 90%;
      max-width: 340px;
      max-height: 85%;
      overflow-y: auto;
      box-shadow: 0 4px 20px rgba(0, 0, 0, 0.15);
      margin: 10px;
    }

    .osa-settings-header {
      padding: 16px 20px;
      border-bottom: 1px solid var(--osa-border);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .osa-settings-title {
      font-size: 16px;
      font-weight: 600;
      color: var(--osa-text);
      margin: 0;
    }

    .osa-settings-close-btn {
      background: transparent;
      border: none;
      color: var(--osa-text-light);
      cursor: pointer;
      padding: 4px;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: background 0.2s, color 0.2s;
    }

    .osa-settings-close-btn:hover {
      background: var(--osa-border);
      color: var(--osa-text);
    }

    .osa-settings-close-btn svg {
      width: 20px;
      height: 20px;
    }

    .osa-settings-body {
      padding: 20px;
    }

    .osa-settings-field {
      margin-bottom: 20px;
    }

    .osa-settings-field:last-child {
      margin-bottom: 0;
    }

    .osa-settings-label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      color: var(--osa-text);
      margin-bottom: 6px;
    }

    .osa-settings-hint {
      display: block;
      font-size: 11px;
      color: var(--osa-text-light);
      margin-top: 4px;
    }

    .osa-settings-input {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      font-size: 13px;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
      outline: none;
      background: var(--osa-bg);
      color: var(--osa-text);
      transition: border-color 0.2s;
      box-sizing: border-box;
    }

    .osa-settings-input:focus {
      border-color: var(--osa-accent);
    }

    .osa-settings-select {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      font-size: 13px;
      outline: none;
      cursor: pointer;
      box-sizing: border-box;
      transition: border-color 0.2s;
      background: var(--osa-bg);
      color: var(--osa-text);
    }

    .osa-settings-select:focus {
      border-color: var(--osa-accent);
    }

    .osa-settings-footer {
      padding: 16px 20px;
      border-top: 1px solid var(--osa-border);
      display: flex;
      gap: 10px;
      justify-content: flex-end;
    }

    .osa-settings-btn {
      padding: 10px 20px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.2s, color 0.2s;
      border: none;
    }

    .osa-settings-btn-cancel {
      background: transparent;
      color: var(--osa-text);
      border: 1px solid var(--osa-border);
    }

    .osa-settings-btn-cancel:hover {
      background: var(--osa-border);
    }

    .osa-settings-btn-save {
      background: var(--osa-primary);
      color: var(--osa-on-primary);
    }

    .osa-settings-btn-save:hover {
      background: var(--osa-primary-dark);
    }

    /* Browser memory (E5.1): four choices in a row, each a 44 px target. The radio itself is
       kept for the keyboard and screen readers and drawn as the choice's own border. */
    .osa-memory-fieldset {
      border: 0;
      margin: 0;
      padding: 0;
      min-width: 0;
    }

    .osa-memory-fieldset legend.osa-settings-label {
      padding: 0;
    }

    .osa-memory-choices {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 6px;
    }

    .osa-memory-choice {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      box-sizing: border-box;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      font-size: 13px;
      color: var(--osa-text);
      cursor: pointer;
      text-align: center;
    }

    .osa-memory-choice-on {
      border: 1.5px solid var(--osa-accent);
      background: var(--osa-notice-bg);
      font-weight: 600;
    }

    .osa-memory-choice:focus-within {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-memory-radio {
      position: absolute;
      opacity: 0;
      inset: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      cursor: pointer;
    }

    .osa-memory-last {
      margin-top: 10px;
      font-size: 12px;
      color: var(--osa-text-light);
    }

    .osa-memory-last[hidden] {
      display: none;
    }

    .osa-memory-last-row {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }

    .osa-memory-bar {
      height: 6px;
      border-radius: 3px;
      background: var(--osa-border);
      overflow: hidden;
    }

    .osa-memory-bar-fill {
      height: 6px;
      background: var(--osa-accent);
    }

    .osa-memory-bar-over .osa-memory-bar-fill {
      background: var(--osa-warn);
    }

    .osa-workspace-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }

    .osa-workspace-actions .osa-settings-btn {
      padding: 8px 14px;
      background: transparent;
      color: var(--osa-text);
      border: 1px solid var(--osa-border);
    }

    .osa-workspace-actions .osa-settings-btn:hover {
      background: var(--osa-border);
    }

    .osa-workspace-delete-btn.osa-workspace-confirm {
      background: #e53e3e;
      color: white;
      border-color: #e53e3e;
    }

    /* Fullscreen mode (for pop-out windows) */
    .osa-chat-widget.fullscreen .osa-chat-button {
      display: none !important;
    }

    .osa-chat-widget.fullscreen .osa-chat-window {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      bottom: 0 !important;
      width: 100% !important;
      height: 100% !important;
      max-width: none !important;
      max-height: none !important;
      border-radius: 0 !important;
      display: flex !important;
    }

    .osa-chat-widget.fullscreen .osa-resize-handle {
      display: none !important;
    }

    .osa-chat-widget.fullscreen .osa-chat-header {
      border-radius: 0;
    }

    /* Browser code execution: one card for the question whether to run, the run, and
       what came of it (the Run card block in the script). Failure colors are tokens of
       the card, redefined once for the dark panel below. */
    .osa-run-card {
      --osa-run-ok: #15803d;
      --osa-run-danger: #b91c1c;
      --osa-run-danger-bg: #fef2f2;
      --osa-run-warn: var(--osa-warn);
      --osa-run-warn-bg: #fffbeb;
      position: relative;
      border: 1px solid var(--osa-border);
      border-radius: 12px;
      padding: 10px 12px;
      margin: 0 0 8px 0;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 13px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
    }

    .osa-run-card [hidden] {
      display: none !important;
    }

    .osa-run-card-failed {
      border: 1.5px solid var(--osa-run-danger);
    }

    .osa-run-card-head {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .osa-run-card-icon {
      display: inline-flex;
      flex: none;
      color: var(--osa-text-light);
    }

    .osa-run-card-icon svg {
      width: 16px;
      height: 16px;
    }

    .osa-run-card-ok .osa-run-card-icon {
      color: var(--osa-run-ok);
    }

    .osa-run-card-failed .osa-run-card-icon,
    .osa-run-card-failed .osa-run-card-title {
      color: var(--osa-run-danger);
    }

    .osa-run-card-title,
    .osa-tool-panel-title {
      font-weight: 600;
    }

    .osa-run-card-description,
    .osa-tool-panel-description {
      color: var(--osa-text-light);
    }

    /* What went wrong, in words, with the failing line marked in the code around it. */
    .osa-run-card-error {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }

    .osa-run-card-error-text {
      background: var(--osa-run-danger-bg);
      color: var(--osa-run-danger);
      border-radius: 8px;
      padding: 6px 8px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      max-height: 160px;
      overflow: auto;
    }

    .osa-run-card-error-type {
      font-weight: 700;
    }

    .osa-run-card-excerpt {
      background: #1f2937;
      color: #f9fafb;
      border-radius: 8px;
      padding: 6px 0;
      font-size: 12px;
      line-height: 1.6;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
      overflow: auto;
    }

    .osa-run-card-line {
      display: flex;
      gap: 8px;
      padding: 0 10px;
      white-space: pre;
    }

    .osa-run-card-line-marked {
      background: #7f1d1d;
    }

    .osa-run-card-lineno {
      flex: none;
      min-width: 2ch;
      text-align: right;
      color: #9ca3af;
    }

    .osa-run-card-line-marked .osa-run-card-lineno {
      color: #fecaca;
    }

    .osa-run-card-marker {
      flex: none;
      width: 1ch;
      color: #fecaca;
      font-weight: 700;
    }

    .osa-run-card-note {
      color: var(--osa-text-light);
      font-size: 12px;
    }

    .osa-run-card-retry {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--osa-text-light);
      font-size: 12.5px;
    }

    .osa-run-card-retry .osa-activity-pulse {
      background: var(--osa-accent);
    }

    /* The WebAssembly heap after the run, against the reader's memory budget (E5.1), and
       the caution under it when the run passed the budget. A caution, not a failure: the
       run finished. */
    .osa-run-card-heap {
      color: var(--osa-text-light);
      font-size: 12px;
    }

    .osa-run-card-heap-over {
      color: var(--osa-run-warn);
      font-weight: 600;
    }

    .osa-run-card-memory-warning {
      background: var(--osa-run-warn-bg);
      color: var(--osa-run-warn);
      border-radius: 8px;
      padding: 6px 8px;
      font-size: 12.5px;
      overflow-wrap: anywhere;
    }

    .osa-run-card-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }

    /* A run's buttons: 36px tall, and named in words. Declared against a host page's
       own button styles the way the gate's are (font: revert). Show code is the one
       that is prominent: accent-colored, bold, with a border of its own. */
    .osa-run-card button.osa-run-card-button {
      font: revert;
      appearance: auto;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-height: 36px;
      padding: 0 10px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
    }

    .osa-run-card button.osa-run-card-button:hover {
      background: rgba(0,0,0,0.04);
    }

    .osa-run-card .osa-run-card-error-text:focus-visible,
    .osa-run-card .osa-run-card-excerpt:focus-visible,
    .osa-run-card .osa-run-card-error-fallback:focus-visible,
    .osa-run-card button.osa-run-card-button:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-run-card button.osa-run-card-button.osa-run-card-code-toggle {
      border: 1.5px solid var(--osa-accent);
      color: var(--osa-accent);
      font-weight: 600;
      padding: 0 12px;
    }

    .osa-run-card button.osa-run-card-button svg {
      width: 14px;
      height: 14px;
      flex: none;
    }

    .osa-run-card-toggle[aria-expanded="true"] .osa-run-card-chevron {
      transform: rotate(180deg);
    }

    .osa-run-card button.osa-run-card-button.osa-run-card-copied {
      color: var(--osa-run-ok);
    }

    .osa-run-card-panel {
      min-width: 0;
    }

    .osa-run-card-panel .osa-execution-output {
      margin: 0;
    }

    /* The fallback line when the page cannot copy ("press Ctrl+C") is plain text under
       the buttons; "Copied" itself is said by the button, and only announced here. */
    .osa-run-card .osa-code-status {
      flex: 1 1 100%;
      margin: 0;
      text-align: left;
    }

    .osa-run-card .osa-code-status:empty {
      display: none;
    }

    .osa-run-card .osa-code-status-quiet {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: -1px;
      padding: 0;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    }

    .osa-tool-code {
      background: #1f2937;
      color: #f9fafb;
      padding: 10px;
      border-radius: 8px;
      overflow: auto;
      max-height: 240px;
      margin: 0;
      font-size: 12px;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
      white-space: pre;
      border: 0;
      line-height: inherit;
      clear: none;
    }

    /* The code element inside a card gets no host \`code\` rule (color, border, padding,
       font, wrapping): back to what a page with no host styles gives it. */
    .osa-tool-code code {
      all: revert;
    }

    .osa-py-kw { color: #c4b5fd; }
    .osa-py-bi { color: #93c5fd; }
    .osa-py-str { color: #86efac; }
    .osa-py-com { color: #9ca3af; font-style: italic; }
    .osa-py-num { color: #fcd34d; }
    .osa-py-dec { color: #f9a8d4; }

    .osa-tool-actions {
      display: flex;
      gap: 8px;
      align-items: center;
      flex-wrap: wrap;
    }

    .osa-tool-actions button {
      font: revert;
      appearance: auto;
      border: 1px solid var(--osa-border);
      background: var(--osa-bg);
      color: var(--osa-text);
      border-radius: 6px;
      padding: 5px 12px;
      font-size: 13px;
      cursor: pointer;
    }

    .osa-tool-actions button.osa-tool-run {
      background: var(--osa-primary);
      border-color: var(--osa-primary);
      color: var(--osa-on-primary);
    }

    .osa-tool-autorun {
      display: flex;
      gap: 6px;
      align-items: center;
      color: var(--osa-text-light);
      font-size: 12px;
    }

    .osa-tool-status {
      color: var(--osa-text-light);
    }

    .osa-tool-progress-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1 1 auto;
      min-width: 0;
    }

    .osa-tool-progress {
      flex: 1 1 90px;
      min-width: 60px;
      height: 6px;
      border-radius: 999px;
      background: var(--osa-border);
      overflow: hidden;
    }

    .osa-tool-progress-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--osa-primary);
      transition: width 0.2s ease;
    }

    /* The bar over a code block: a status line, then Copy and, for a run,
       Download. On the run's code and on the permission gate's. */
    .osa-code-toolbar {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 2px;
      margin: 4px 0;
    }

    /* The gate spaces its own rows. */
    .osa-tool-panel .osa-code-toolbar {
      margin: -4px 0 2px;
    }

    .osa-code-status {
      flex: 1 1 auto;
      min-width: 0;
      margin-right: 4px;
      text-align: right;
      font-size: 12px;
      color: var(--osa-text-light);
    }

    .osa-code-action {
      font: revert;
      appearance: auto;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 28px;
      height: 28px;
      padding: 0;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--osa-text-light);
      cursor: pointer;
      transition: color 0.2s, background 0.2s;
    }

    .osa-code-action:hover {
      color: var(--osa-accent);
      background: rgba(0,0,0,0.05);
    }

    .osa-code-action:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    .osa-code-action svg {
      width: 15px;
      height: 15px;
      vertical-align: baseline;
    }

    .osa-code-action.copied {
      color: #15803d;
    }

    .osa-execution-output {
      background: rgba(0,0,0,0.05);
      border-radius: 6px;
      padding: 8px;
      margin: 6px 0 0 0;
      max-height: 200px;
      overflow: auto;
      white-space: pre-wrap;
      font-size: 12px;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
    }

    .osa-run-card img {
      display: block;
      max-width: 100%;
      margin-top: 6px;
      border-radius: 6px;
      /* Stays white on the dark panel too: a figure drawn with a transparent
         background keeps its dark axes and labels readable. */
      background: #ffffff;
    }

    /* A figure and its Download (#492), in a row under the figure, right-aligned,
       as the code block's bar sits over the code: never over the figure, where
       matplotlib often puts a legend. The box is the figure's own width, so the
       row ends where the figure does, however narrow it is. The button is drawn
       on the panel, so it takes the panel's colors, dark ones included. */
    .osa-execution-figure {
      width: fit-content;
      max-width: 100%;
      margin-top: 6px;
    }

    .osa-run-card .osa-execution-figure img {
      margin-top: 0;
    }

    /* The plan card, the step progress strip and the plan bar (the Plan card block in
       the script). Colors come from the panel's own tokens, so the dark panel needs only
       the few redefined below. */
    .osa-plan-card,
    .osa-plan-strip,
    .osa-plan-bar {
      --osa-plan-danger: #b91c1c;
      --osa-plan-warn: var(--osa-warn);
      --osa-plan-editing-bg: #fffbeb;
    }

    .osa-plan-card [hidden] {
      display: none !important;
    }

    .osa-plan-card {
      border: 1px solid var(--osa-notice-border);
      border-radius: 12px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 13px;
      margin: 0 0 8px 0;
      overflow: hidden;
      min-width: 0;
    }

    .osa-plan-findings {
      padding: 10px 14px;
      background: var(--osa-assistant-bg);
      line-height: 1.5;
      white-space: pre-line;
      overflow-wrap: anywhere;
    }

    .osa-plan-top {
      padding: 10px 14px;
      background: var(--osa-notice-bg);
      border-bottom: 1px solid var(--osa-notice-border);
    }

    .osa-plan-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .osa-plan-card h4.osa-plan-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: var(--osa-text);
    }

    .osa-plan-badge {
      flex: none;
      font-size: 11px;
      color: var(--osa-notice-text);
      border: 1px solid var(--osa-notice-border);
      border-radius: 999px;
      padding: 2px 8px;
      background: var(--osa-bg);
    }

    .osa-plan-meta {
      margin-top: 4px;
      font-size: 12px;
      color: var(--osa-text-light);
      overflow-wrap: anywhere;
    }

    /* The largest step is expected to pass the reader's memory budget (E5.1). */
    .osa-plan-card .osa-plan-meta-warn {
      color: var(--osa-plan-warn);
      font-weight: 600;
    }

    .osa-plan-card .osa-plan-mode-line {
      padding: 0 14px 10px;
    }

    .osa-plan-card ol.osa-plan-steps {
      list-style: none;
      margin: 0;
      padding: 6px 0;
    }

    .osa-plan-step {
      display: flex;
      gap: 10px;
      align-items: flex-start;
      padding: 8px 14px;
      margin: 0;
    }

    .osa-plan-step-editing {
      background: var(--osa-plan-editing-bg);
    }

    .osa-plan-num {
      flex: none;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      font-size: 12px;
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .osa-plan-step-text {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
      line-height: 1.45;
      overflow-wrap: anywhere;
    }

    .osa-plan-step-title {
      font-weight: 500;
    }

    .osa-plan-step-detail {
      color: var(--osa-text-light);
      font-size: 12.5px;
    }

    .osa-plan-step-actions {
      flex: none;
      display: flex;
      gap: 2px;
    }

    .osa-plan-card button {
      font: revert;
      appearance: auto;
      box-sizing: border-box;
      cursor: pointer;
    }

    .osa-plan-card button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .osa-plan-card button:focus-visible,
    .osa-plan-card input:focus-visible,
    .osa-plan-card textarea:focus-visible,
    .osa-plan-bar button:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-plan-card button.osa-plan-icon-btn {
      width: 44px;
      height: 44px;
      padding: 0;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--osa-text-light);
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .osa-plan-card button.osa-plan-icon-btn svg {
      width: 14px;
      height: 14px;
    }

    .osa-plan-card button.osa-plan-icon-btn:hover:not(:disabled) {
      color: var(--osa-accent);
      background: rgba(0, 0, 0, 0.05);
    }

    .osa-plan-edit {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .osa-plan-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--osa-text-light);
    }

    .osa-plan-card input.osa-plan-input,
    .osa-plan-card textarea.osa-plan-textarea {
      font: inherit;
      font-size: 14px;
      line-height: 1.45;
      width: 100%;
      box-sizing: border-box;
      border: 1px solid var(--osa-border);
      border-radius: 6px;
      padding: 6px 8px;
      background: var(--osa-bg);
      color: var(--osa-text);
      resize: vertical;
    }

    .osa-plan-error {
      color: var(--osa-plan-danger);
      font-size: 12.5px;
      padding: 0 14px;
    }

    .osa-plan-edit .osa-plan-error {
      padding: 0;
    }

    .osa-plan-edit-actions {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .osa-plan-card button.osa-plan-btn {
      min-height: 36px;
      padding: 0 12px;
      border-radius: 6px;
      border: 1px solid var(--osa-border);
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 12.5px;
      font-weight: 500;
    }

    .osa-plan-card button.osa-plan-save,
    .osa-plan-card button.osa-plan-send-feedback {
      background: var(--osa-primary);
      border-color: var(--osa-primary);
      color: var(--osa-on-primary);
    }

    .osa-plan-card button.osa-plan-add {
      display: block;
      width: calc(100% - 28px);
      margin: 0 14px 10px;
      min-height: 36px;
      background: transparent;
      border: 1px dashed var(--osa-notice-border);
      border-radius: 8px;
      color: var(--osa-accent);
      font-size: 12.5px;
      font-weight: 500;
    }

    .osa-plan-card fieldset.osa-plan-modes {
      margin: 0;
      padding: 10px 14px;
      min-width: 0;
      border: 0;
      border-top: 1px solid var(--osa-border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .osa-plan-modes-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--osa-text-light);
    }

    .osa-plan-modes-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .osa-plan-mode {
      flex: 1 1 140px;
      display: flex;
      align-items: center;
      gap: 6px;
      min-height: 40px;
      box-sizing: border-box;
      padding: 6px 10px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      font-size: 12.5px;
      cursor: pointer;
    }

    .osa-plan-mode-on {
      border: 1.5px solid var(--osa-accent);
      background: var(--osa-notice-bg);
      padding: 5.5px 9.5px;
    }

    .osa-plan-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      padding: 10px 14px 4px;
    }

    .osa-plan-card button.osa-plan-approve {
      flex: 1 1 auto;
      min-height: 44px;
      padding: 0 14px;
      border: 0;
      border-radius: 8px;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      font-size: 14px;
      font-weight: 600;
    }

    .osa-plan-card button.osa-plan-ask {
      flex: 1 1 auto;
      min-height: 44px;
      padding: 0 12px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 13px;
      font-weight: 500;
    }

    .osa-plan-feedback {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 14px 4px;
    }

    .osa-plan-note {
      padding: 4px 14px 12px;
      font-size: 11.5px;
      color: var(--osa-text-light);
    }

    .osa-plan-waiting {
      font-size: 12.5px;
      color: var(--osa-text-light);
    }

    /* A reply that is only a plan or a run has no text: no empty bubble under it. */
    .osa-message-content:empty {
      display: none;
    }

    .osa-plan-card.osa-plan-changes_requested,
    .osa-plan-card.osa-plan-stopped,
    .osa-plan-card.osa-plan-unanswered {
      border-color: var(--osa-border);
    }

    /* The strip over the conversation: where the plan is, one segment a step. */
    .osa-plan-strip {
      position: sticky;
      top: 0;
      z-index: 2;
      flex: none;
      margin: -16px -16px 0;
      padding: 10px 14px;
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px 10px;
      background: var(--osa-assistant-bg);
      border-bottom: 1px solid var(--osa-border);
      font-size: 12px;
      color: var(--osa-text);
    }

    .osa-plan-strip-label {
      font-weight: 600;
    }

    .osa-plan-strip-mode {
      font-size: 11px;
      color: var(--osa-text-light);
    }

    .osa-plan-segments {
      flex: 1 1 60px;
      min-width: 60px;
      display: grid;
      gap: 4px;
    }

    .osa-plan-seg {
      height: 6px;
      border-radius: 3px;
      background: var(--osa-border);
    }

    .osa-plan-seg-done {
      background: var(--osa-accent);
    }

    .osa-plan-seg-current {
      background: var(--osa-accent);
      opacity: 0.45;
    }

    .osa-plan-seg-failed {
      background: var(--osa-plan-danger);
    }

    .osa-plan-seg-stopped {
      background: var(--osa-text-light);
    }

    /* The bar under it: what the plan is waiting for, and what the reader can do. */
    .osa-plan-bar {
      position: sticky;
      bottom: 0;
      z-index: 2;
      flex: none;
      margin: auto -16px -16px;
      padding: 10px 14px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      background: var(--osa-assistant-bg);
      border-top: 1px solid var(--osa-border);
      font-size: 12px;
    }

    .osa-plan-bar-text {
      flex: 1 1 140px;
      color: var(--osa-text);
    }

    .osa-plan-bar-buttons {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .osa-plan-bar button.osa-plan-bar-btn {
      font: revert;
      appearance: auto;
      box-sizing: border-box;
      min-height: 44px;
      padding: 0 12px;
      border: 1px solid var(--osa-border);
      border-radius: 8px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
    }

    .osa-plan-bar button.osa-plan-bar-run {
      background: var(--osa-primary);
      border-color: var(--osa-primary);
      color: var(--osa-on-primary);
      font-weight: 600;
    }

    .osa-plan-bar button[aria-disabled="true"] {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .osa-plan-bar button.osa-plan-bar-pause {
      border-color: var(--osa-primary);
    }

    .osa-plan-bar button.osa-plan-bar-stop {
      color: var(--osa-plan-danger);
      border-color: var(--osa-plan-danger);
    }

    /* A step's head on its run card: the step, then how long it took. */
    .osa-run-card-head .osa-run-card-title {
      flex: 1 1 auto;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .osa-run-card-step-text {
      font-weight: 400;
    }

    .osa-run-card-step-text strong {
      font-weight: 600;
    }

    .osa-run-card-elapsed {
      flex: none;
      margin-left: auto;
      font-size: 11px;
      color: var(--osa-text-light);
    }

    .osa-chat-widget.osa-dark .osa-plan-card,
    .osa-chat-widget.osa-dark .osa-plan-strip,
    .osa-chat-widget.osa-dark .osa-plan-bar {
      --osa-plan-danger: #fca5a5;
      --osa-plan-editing-bg: rgba(245, 158, 11, 0.12);
    }

    .osa-chat-widget.osa-dark .osa-plan-card button.osa-plan-icon-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.08);
    }

    .osa-figure-actions {
      display: flex;
      justify-content: flex-end;
      margin-top: 2px;
    }

    .osa-figure-download {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 6px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--osa-text-light);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      transition: color 0.2s, background 0.2s;
    }

    .osa-figure-download:hover {
      color: var(--osa-accent);
      background: rgba(0,0,0,0.05);
    }

    .osa-figure-download:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    .osa-figure-download svg {
      width: 14px;
      height: 14px;
    }

    .osa-execution-local-note {
      color: var(--osa-accent);
      font-weight: 600;
      margin: 6px 0;
    }

    .osa-execution-workspace-note {
      color: #dc2626;
      background: #fef2f2;
      border-radius: 6px;
      padding: 6px 8px;
      margin: 6px 0 0 0;
      font-size: 12px;
    }

    /* The one line a run shows where the workspace no longer has its figures. */
    .osa-figure-note {
      color: var(--osa-text-light);
      font-size: 12px;
      margin: 6px 0 0 0;
    }

    .osa-rerun-buttons button {
      border: 1px solid var(--osa-border);
      background: var(--osa-bg);
      color: var(--osa-text);
      border-radius: 6px;
      padding: 5px 12px;
      font-size: 13px;
      cursor: pointer;
    }

    .osa-rerun-buttons button.osa-rerun-run {
      background: var(--osa-primary);
      border-color: var(--osa-primary);
      color: var(--osa-on-primary);
    }

    .osa-rerun-buttons button:disabled {
      opacity: 0.6;
      cursor: not-allowed;
    }

    .osa-rerun {
      margin-top: 8px;
      padding-top: 8px;
      border-top: 1px dashed var(--osa-border);
    }

    .osa-rerun-label {
      display: block;
      font-size: 12px;
      color: var(--osa-text-light);
      margin-bottom: 4px;
    }

    .osa-rerun-textarea {
      display: block;
      width: 100%;
      box-sizing: border-box;
      min-height: 80px;
      margin-top: 4px;
      padding: 8px;
      border-radius: 8px;
      border: 1px solid var(--osa-border);
      background: #1f2937;
      color: #f9fafb;
      font-size: 12px;
      font-family: 'SF Mono', Monaco, 'Courier New', monospace;
      resize: vertical;
    }

    .osa-rerun-note {
      color: var(--osa-text-light);
      font-size: 12px;
      margin: 4px 0;
    }

    .osa-rerun-buttons {
      display: flex;
      gap: 8px;
      align-items: center;
      margin-top: 6px;
      flex-wrap: wrap;
    }

    .osa-rerun-result-status {
      font-weight: 600;
      margin-top: 8px;
    }

    /* Dark appearance (#469). Only a widget whose color_scheme is "auto" (on a dark
       device), or whose host page chose 'dark' (setColorScheme or setConfig), ever has
       .osa-dark, so none of these rules reach any other widget; every rule above is
       unchanged.
       The tokens carry most of it; the rules after them replace the colors the
       stylesheet above writes out literally. */
    .osa-chat-widget.osa-dark {
      color-scheme: dark;
      --osa-bg: #111827;
      --osa-text: #e5e7eb;
      --osa-text-light: #9ca3af;
      --osa-border: #374151;
      --osa-assistant-bg: #1f2937;
      --osa-notice-bg: #12303a;
      --osa-notice-border: #2c5a69;
      --osa-notice-text: #d3eef6;
      --osa-danger-text: #fca5a5;
      --osa-warn: #fbbf24;
      /* A shadow alone vanishes against a dark host page, so every raised surface
         (the panel, the launcher, the tooltips) also gets a hairline edge. */
      --osa-shadow: 0 0 0 1px #374151, 0 10px 25px rgba(0, 0, 0, 0.5);
      /* The community's accent_color was chosen to read on white. The dark panel
         uses the theme color itself (NEMAR's teal: 8.0:1 here, 6.6:1 on the
         assistant's bubble), or, when that is too dark to read on either, the
         lighter --osa-accent-on-dark that applyColorScheme derives from it (see
         darkAccentFor). */
      --osa-accent: var(--osa-accent-on-dark, var(--osa-primary));
    }

    .osa-chat-widget.osa-dark .osa-icon-badge {
      color: #111827;
    }

    .osa-chat-widget.osa-dark .osa-message-content code {
      background: rgba(255, 255, 255, 0.1);
    }

    /* Code stays a dark block, one step darker than the panel, with an edge so it
       does not merge into the assistant's bubble. */
    .osa-chat-widget.osa-dark .osa-message-content pre,
    .osa-chat-widget.osa-dark .osa-tool-code,
    .osa-chat-widget.osa-dark .osa-rerun-textarea {
      background: #030712;
      box-shadow: inset 0 0 0 1px var(--osa-border);
    }

    .osa-chat-widget.osa-dark .osa-message-content pre code {
      background: transparent;
    }

    .osa-chat-widget.osa-dark .osa-table th {
      background: rgba(255, 255, 255, 0.06);
    }

    .osa-chat-widget.osa-dark .osa-table tr:nth-child(even) {
      background: rgba(255, 255, 255, 0.03);
    }

    .osa-chat-widget.osa-dark .osa-message-copy-btn:hover {
      background: rgba(255, 255, 255, 0.08);
    }

    .osa-chat-widget.osa-dark .osa-code-action:hover {
      background: rgba(255, 255, 255, 0.08);
    }

    .osa-chat-widget.osa-dark .osa-figure-download:hover {
      background: rgba(255, 255, 255, 0.08);
    }

    .osa-chat-widget.osa-dark .osa-code-action.copied {
      color: #4ade80;
    }

    .osa-chat-widget.osa-dark .osa-feedback-up.selected,
    .osa-chat-widget.osa-dark .osa-feedback-modal-thanks {
      color: #4ade80;
    }

    .osa-chat-widget.osa-dark .osa-feedback-down.selected {
      color: #f87171;
    }

    .osa-chat-widget.osa-dark .osa-suggestion:hover {
      background: #374151;
      border-color: #4b5563;
    }

    .osa-chat-widget.osa-dark .osa-chat-input input:disabled {
      background: #1f2937;
    }

    .osa-chat-widget.osa-dark .osa-send-btn:disabled {
      background: #4b5563;
    }

    .osa-chat-widget.osa-dark .osa-error,
    .osa-chat-widget.osa-dark .osa-execution-workspace-note {
      color: #fca5a5;
      background: rgba(220, 38, 38, 0.15);
    }

    .osa-chat-widget.osa-dark .osa-error {
      border-top-color: rgba(248, 113, 113, 0.35);
    }

    .osa-chat-widget.osa-dark .osa-error-copy:hover,
    .osa-chat-widget.osa-dark .osa-error-suggest:hover,
    .osa-chat-widget.osa-dark .osa-error-dismiss:hover {
      background: rgba(255, 255, 255, 0.12);
    }

    .osa-chat-widget.osa-dark .osa-warning {
      color: #fcd34d;
      background: rgba(245, 158, 11, 0.12);
      border-top-color: rgba(252, 211, 77, 0.3);
    }

    .osa-chat-widget.osa-dark .osa-resize-handle::before {
      border-left-color: rgba(255, 255, 255, 0.3);
      border-top-color: rgba(255, 255, 255, 0.3);
    }

    .osa-chat-widget.osa-dark.osa-pos-left .osa-resize-handle::before {
      border-right-color: rgba(255, 255, 255, 0.3);
    }

    /* The configured disclaimer colors, like accent_color, were chosen for the
       light panel; the dark panel uses the same amber family. */
    .osa-chat-widget.osa-dark .osa-ai-disclaimer {
      color: #fdba74;
      background: rgba(251, 146, 60, 0.12);
    }

    .osa-chat-widget.osa-dark .osa-settings-overlay {
      background: rgba(0, 0, 0, 0.6);
    }

    .osa-chat-widget.osa-dark .osa-settings-modal {
      box-shadow: var(--osa-shadow);
    }

    .osa-chat-widget.osa-dark .osa-execution-output {
      background: rgba(255, 255, 255, 0.06);
    }

    /* A run card on the dark panel: its failure colors lighten to read on it, the
       failing-line excerpt is the darker code surface, and the hover is a light wash. */
    .osa-chat-widget.osa-dark .osa-run-card {
      --osa-run-ok: #4ade80;
      --osa-run-danger: #fca5a5;
      --osa-run-danger-bg: rgba(220, 38, 38, 0.15);
      --osa-run-warn-bg: rgba(245, 158, 11, 0.15);
    }

    .osa-chat-widget.osa-dark .osa-run-card-excerpt {
      background: #030712;
      box-shadow: inset 0 0 0 1px var(--osa-border);
    }

    .osa-chat-widget.osa-dark .osa-run-card button.osa-run-card-button:hover {
      background: rgba(255, 255, 255, 0.08);
    }

    /* The History sheet on the dark panel: a heavier scrim, and the delete reds
       lightened to read on it. */
    .osa-chat-widget.osa-dark .osa-history-btn[aria-expanded="true"] {
      color: var(--osa-on-primary);
      background: rgba(255, 255, 255, 0.28);
    }

    .osa-chat-widget.osa-dark .osa-history-scrim {
      background: rgba(0, 0, 0, 0.55);
    }

    .osa-chat-widget.osa-dark .osa-history-sheet {
      box-shadow: 0 -6px 24px rgba(0, 0, 0, 0.5), 0 0 0 1px var(--osa-border);
    }

    .osa-chat-widget.osa-dark .osa-history-menu .osa-history-menu-delete {
      color: #fca5a5;
    }

    .osa-chat-widget.osa-dark .osa-history-clear.osa-history-confirm {
      color: #fca5a5;
      border-color: #fca5a5;
      background: rgba(220, 38, 38, 0.15);
    }

    /* The center-stage dialog (E6.1, boards C2 and C3): the same window, docked to the
       middle of the page under a scrim. Colors are the panel's own tokens, so the dark
       scheme and a community's theme carry over; the two rgba values are the History
       scrim's, light and dark. The window's size and place are !important because
       three other rules own them (the corner's offsets, the capsule's, and the inline
       size a drag of the resize grip leaves). */
    .osa-center-scrim {
      display: none;
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      left: 0;
      z-index: 10003;
      background: rgba(15, 23, 42, 0.55);
    }

    .osa-center-scrim.open {
      display: block;
    }

    /* The dialog's motion (#730): keyframes on the opened state, 120 ms, because the
       window's rules below force transition: none and the scrim goes from display: none to
       block, which no transition crosses. The state changes at once (inert, focus, scroll
       lock, events); only these effects follow, and nothing waits for one to end. The
       reduced-motion block turns every one of them off. */
    .osa-center-scrim.open {
      animation: osa-center-scrim-in 120ms ease-out;
    }

    .osa-chat-widget .osa-chat-window.osa-center.open {
      animation: osa-center-in 120ms ease-out;
    }

    /* Docked: the corner window fades in, and the scrim, which is already gone as far as
       the page is concerned, fades out under a class a timer removes (CENTER_FADE_CLEANUP_MS). */
    .osa-chat-widget .osa-chat-window.open.osa-dock-in:not(.osa-center) {
      animation: osa-dock-in 120ms ease-out;
    }

    .osa-center-scrim.closing {
      display: block;
      pointer-events: none;
      animation: osa-center-scrim-out 120ms ease-in forwards;
    }

    @keyframes osa-center-in {
      from { opacity: 0; transform: scale(0.98); }
      to { opacity: 1; transform: none; }
    }

    /* The same frames as osa-center-in under its own name: a dock swaps the center-open
       rule for this one in a single style recalc, and a browser keeps the finished
       animation when the name is unchanged instead of starting a new one. */
    @keyframes osa-dock-in {
      from { opacity: 0; transform: scale(0.98); }
      to { opacity: 1; transform: none; }
    }

    @keyframes osa-center-scrim-in {
      from { opacity: 0; }
      to { opacity: 1; }
    }

    @keyframes osa-center-scrim-out {
      from { opacity: 1; }
      to { opacity: 0; }
    }

    .osa-chat-widget.osa-dark .osa-center-scrim {
      background: rgba(0, 0, 0, 0.55);
    }

    .osa-chat-window:focus {
      outline: none;
    }

    /* What only the dialog shows. */
    .osa-center-pill,
    .osa-center-context,
    .osa-center-new-btn,
    .osa-center-dock-btn,
    .osa-center-label,
    .osa-center-start {
      display: none;
    }

    .osa-chat-widget .osa-chat-window.osa-center {
      position: fixed !important;
      top: 36px !important;
      right: 80px !important;
      bottom: 36px !important;
      left: 80px !important;
      width: auto !important;
      height: auto !important;
      min-width: 0 !important;
      min-height: 0 !important;
      max-width: none !important;
      max-height: none !important;
      z-index: 10004 !important;
      transition: none !important;
    }

    .osa-chat-window.osa-center .osa-resize-handle,
    .osa-chat-window.osa-center .osa-popout-btn,
    .osa-chat-window.osa-center .osa-expand-btn,
    .osa-chat-window.osa-center .osa-reset-btn,
    .osa-chat-window.osa-center .osa-chat-avatar,
    .osa-chat-window.osa-center .osa-chat-title-area {
      display: none !important;
    }

    .osa-chat-window.osa-center .osa-chat-header {
      background: var(--osa-bg);
      color: var(--osa-text);
      border-bottom: 1px solid var(--osa-border);
      padding: 14px 20px;
    }

    .osa-chat-window.osa-center .osa-center-pill {
      display: inline-flex;
      flex: none;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 12px;
      border-radius: 999px;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      font-size: 13px;
      font-weight: 600;
      line-height: 1;
    }

    .osa-center-pill svg {
      width: 14px;
      height: 14px;
    }

    .osa-chat-window.osa-center .osa-center-context {
      display: block;
      flex: 1 1 0;
      min-width: 0;
      font-size: 13px;
      color: var(--osa-text-light);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .osa-center-context code {
      font-family: ui-monospace, "JetBrains Mono", SFMono-Regular, Menlo, monospace;
      color: var(--osa-text);
    }

    .osa-chat-window.osa-center .osa-header-actions {
      align-items: center;
      gap: 8px;
    }

    .osa-chat-window.osa-center .osa-header-btn {
      flex: none;
      min-width: 36px;
      min-height: 36px;
      color: var(--osa-text);
      opacity: 1;
      white-space: nowrap;
    }

    .osa-chat-window.osa-center .osa-header-btn:hover {
      background: var(--osa-assistant-bg);
    }

    .osa-chat-window.osa-center .osa-center-new-btn,
    .osa-chat-window.osa-center .osa-center-dock-btn {
      display: flex;
    }

    .osa-chat-window.osa-center .osa-center-new-btn,
    .osa-chat-window.osa-center .osa-history-btn,
    .osa-chat-window.osa-center .osa-center-dock-btn {
      gap: 6px;
      padding: 0 14px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      background: var(--osa-bg);
      font-size: 13px;
      font-weight: 500;
    }

    .osa-chat-window.osa-center .osa-center-label {
      display: inline;
    }

    /* New chat while it has nothing to do (#759): dimmed as a disabled header button is,
       over the dialog's own opacity: 1 and hover wash. */
    .osa-chat-window.osa-center .osa-center-new-btn:disabled,
    .osa-chat-window.osa-center .osa-center-new-btn:disabled:hover {
      opacity: 0.4;
      cursor: not-allowed;
      background: var(--osa-bg);
    }

    .osa-chat-widget.osa-dark .osa-chat-window.osa-center .osa-history-btn[aria-expanded="true"] {
      color: var(--osa-accent);
      background: var(--osa-assistant-bg);
    }

    /* The thread is one centered column (760px); a narrower window gives it the
       panel's own 16px edges. */
    .osa-chat-window.osa-center .osa-chat-messages,
    .osa-chat-window.osa-center .osa-suggestions,
    .osa-chat-window.osa-center .osa-chat-input,
    .osa-chat-window.osa-center .osa-ai-disclaimer,
    .osa-chat-window.osa-center .osa-combined-footer {
      padding-left: max(16px, calc((100% - 760px) / 2));
      padding-right: max(16px, calc((100% - 760px) / 2));
    }

    .osa-chat-window.osa-center .osa-chat-input input {
      min-height: 44px;
      padding: 0 16px;
      font-size: 15px;
    }

    .osa-chat-window.osa-center .osa-send-btn {
      width: 44px;
      height: 44px;
    }

    .osa-chat-window.osa-center .osa-suggestion {
      min-height: 44px;
    }

    .osa-chat-window.osa-center .osa-history-sheet {
      max-width: 760px;
      margin: 0 auto;
    }

    /* The start screen (board C2) stands in for the thread, the suggestions and the
       input while the conversation is empty; the input it holds writes through to the
       chat's own, so docking keeps what was typed. */
    .osa-chat-window.osa-center .osa-center-start:not([hidden]) {
      display: flex;
      flex: 1 1 auto;
      flex-direction: column;
      min-height: 0;
      background: var(--osa-bg);
      color: var(--osa-text);
    }

    .osa-chat-window.osa-center-empty .osa-combined-footer {
      padding-left: 20px;
      padding-right: 20px;
    }

    .osa-chat-window.osa-center-empty .osa-chat-messages,
    .osa-chat-window.osa-center-empty .osa-suggestions,
    .osa-chat-window.osa-center-empty .osa-chat-input {
      display: none !important;
    }

    /* The community's disclaimer and its Send feedback link stay under the start screen.
       A note of its own (center_start.note) takes the disclaimer's place there, so the
       link stays and the two are not said twice. */
    .osa-chat-window.osa-center-empty.osa-center-has-note .osa-ai-disclaimer .osa-disclaimer-text {
      display: none;
    }

    .osa-chat-window.osa-center-empty.osa-center-has-note .osa-ai-disclaimer {
      justify-content: flex-end;
    }

    .osa-center-start-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      box-sizing: border-box;
      padding: 24px 40px;
      display: flex;
      flex-direction: column;
      gap: 22px;
    }

    /* Spacers, not margins, so a tall screen centers and a short one scrolls from the top. */
    .osa-center-start-body::before,
    .osa-center-start-body::after {
      content: "";
      flex: 1 1 0;
      min-height: 0;
    }

    .osa-center-start .osa-center-start-body > * {
      flex: none;
      box-sizing: border-box;
      width: 100%;
      max-width: 760px;
      margin-left: auto;
      margin-right: auto;
    }

    .osa-center-heading {
      margin: 0;
      font-size: 28px;
      font-weight: 600;
      line-height: 1.25;
      letter-spacing: -0.4px;
      text-align: center;
      color: var(--osa-text);
    }

    .osa-center-form {
      position: relative;
      margin: 0;
    }

    .osa-center-input {
      width: 100%;
      box-sizing: border-box;
      min-height: 60px;
      padding: 0 70px 0 24px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 17px;
      box-shadow: 0 8px 24px rgba(15, 23, 42, 0.1);
    }

    .osa-center-input:focus,
    .osa-center-input:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-center-send {
      position: absolute;
      top: 8px;
      right: 8px;
      width: 44px;
      height: 44px;
      border: 0;
      border-radius: 999px;
      background: var(--osa-primary);
      color: var(--osa-on-primary);
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }

    .osa-center-send svg {
      width: 18px;
      height: 18px;
    }

    .osa-center-pills {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 8px;
    }

    .osa-center-pills:empty {
      display: none;
    }

    .osa-center-suggestion {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      min-height: 44px;
      padding: 0 16px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      background: var(--osa-bg);
      color: var(--osa-text);
      font-size: 14px;
      font-weight: 500;
      line-height: 1.3;
      text-align: left;
      cursor: pointer;
      transition: background 0.15s;
    }

    .osa-center-suggestion:hover {
      background: var(--osa-assistant-bg);
    }

    .osa-center-send:focus-visible,
    .osa-center-suggestion:focus-visible,
    .osa-center-docs-link:focus-visible,
    .osa-chat-window.osa-center .osa-header-btn:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-center-cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-top: 8px;
    }

    .osa-center-cards:empty {
      display: none;
    }

    .osa-center-card {
      border: 1px solid var(--osa-border);
      border-radius: 12px;
      padding: 14px 16px;
      background: var(--osa-assistant-bg);
      color: var(--osa-text);
    }

    .osa-center-card-title {
      font-size: 14px;
      font-weight: 600;
    }

    .osa-center-card-text {
      margin-top: 4px;
      font-size: 13px;
      line-height: 1.5;
    }

    .osa-center-footer {
      flex: none;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      padding: 12px 20px;
      border-top: 1px solid var(--osa-border);
      font-size: 12px;
      color: var(--osa-text-light);
    }

    .osa-center-footer[hidden] {
      display: none;
    }

    .osa-center-note {
      flex: 1 1 auto;
    }

    .osa-center-docs-link,
    .osa-docs-link {
      color: var(--osa-accent);
      text-decoration: underline;
    }

    /* A phone (600px and under): the dialog is the whole screen, and the header's
       buttons keep their icons only. */
    @media (max-width: 600px) {
      .osa-chat-widget .osa-chat-window.osa-center {
        top: 0 !important;
        right: 0 !important;
        bottom: 0 !important;
        left: 0 !important;
        border-radius: 0;
      }

      .osa-chat-window.osa-center .osa-chat-header {
        padding: 10px 12px;
        gap: 8px;
      }

      .osa-chat-window.osa-center .osa-header-actions {
        gap: 4px;
      }

      .osa-chat-window.osa-center .osa-center-label {
        display: none;
      }

      .osa-chat-window.osa-center .osa-center-new-btn,
      .osa-chat-window.osa-center .osa-history-btn,
      .osa-chat-window.osa-center .osa-center-dock-btn {
        padding: 0;
      }

      .osa-center-start-body {
        padding: 16px;
      }

      .osa-center-heading {
        font-size: 22px;
      }

      .osa-center-footer {
        padding: 10px 16px;
      }
    }

    /* Continue in notebook, in the dialog's header (E6.1): the History and Move to corner
       buttons' look, with the label dropped at 600px and under like theirs. Shown by
       syncCenterNotebook, never outside the dialog. */
    .osa-chat-window .osa-center-notebook-btn {
      display: none;
    }

    .osa-chat-window.osa-center .osa-center-notebook-btn:not([hidden]) {
      display: flex;
      gap: 6px;
      padding: 0 14px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      background: var(--osa-bg);
      font-size: 13px;
      font-weight: 500;
    }

    .osa-chat-window.osa-center .osa-center-notebook-btn:disabled {
      opacity: 0.6;
      cursor: progress;
    }

    @media (max-width: 600px) {
      .osa-chat-window.osa-center .osa-center-notebook-btn:not([hidden]) {
        padding: 0;
      }
    }

    /* The dialog's Chat and Notebook tabs (#738, #743): in the header from the start while
       the page's dataset has a notebook (syncCenterTabs), a pair of pills in the History
       and Move to corner buttons' look, 36px tall like them: one border round both, the
       open tab filled with the assistant surface and bold. No second filled pill, so the
       AI Mode pill stays the one strong mark in the header. Every color is a token. */
    .osa-chat-window .osa-center-tabs {
      display: none;
    }

    .osa-chat-window.osa-center .osa-center-tabs:not([hidden]) {
      display: inline-flex;
      flex: none;
      align-items: center;
      gap: 2px;
      box-sizing: border-box;
      height: 36px;
      padding: 1px;
      border: 1px solid var(--osa-border);
      border-radius: 999px;
      background: var(--osa-bg);
    }

    .osa-center-tab {
      display: inline-flex;
      flex: 1 1 auto;
      align-items: center;
      justify-content: center;
      gap: 6px;
      box-sizing: border-box;
      height: 32px;
      margin: 0;
      padding: 0 12px;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: var(--osa-text);
      white-space: nowrap;
      font: inherit;
      font-size: 13px;
      font-weight: 500;
      line-height: 1;
      cursor: pointer;
      transition: background 60ms linear, color 60ms linear;
    }

    .osa-center-tab svg {
      width: 14px;
      height: 14px;
      flex: none;
    }

    /* A lighter fill than the open tab's, so an unselected tab under the pointer does not
       read as the selected one; the label stays in the text color on either. */
    .osa-center-tab:not([aria-selected="true"]):hover {
      background: color-mix(in srgb, var(--osa-assistant-bg) 50%, transparent);
    }

    /* The open tab: filled, bold and with its icon in the accent. The label stays in the
       text color, since the accent on the assistant surface falls just under 4.5:1. */
    .osa-center-tab[aria-selected="true"] {
      background: var(--osa-assistant-bg);
      font-weight: 600;
      cursor: default;
    }

    .osa-center-tab[aria-selected="true"] svg {
      color: var(--osa-accent);
    }

    /* A reply that came while the reader was on the Notebook tab: a small dot on the Chat
       tab, in the accent as the open tab's icon, until the chat is opened. */
    .osa-center-tab-cue {
      display: none;
      flex: none;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--osa-accent);
    }

    .osa-center-tab.osa-tab-unread .osa-center-tab-cue {
      display: block;
    }

    .osa-center-tab:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 1px;
    }

    /* The header on the notebook tab: History, Settings and Continue in notebook are the
       chat's. Hidden, not removed, as in the corner, so Move to corner and Close do not
       move as the tabs switch; hidden controls are out of the Tab order too. The fade is
       the capsule's, shortened to a few tens of milliseconds. */
    .osa-capsule .osa-chat-window.osa-center .osa-center-new-btn,
    .osa-capsule .osa-chat-window.osa-center .osa-history-btn,
    .osa-capsule .osa-chat-window.osa-center .osa-settings-btn-open,
    .osa-capsule .osa-chat-window.osa-center .osa-center-notebook-btn {
      transition: opacity 60ms linear, background 0.2s, visibility 0s;
    }

    .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-center-new-btn,
    .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-history-btn,
    .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-settings-btn-open,
    .osa-capsule.osa-tab-notebook .osa-chat-window.osa-center .osa-center-notebook-btn {
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition: opacity 60ms linear, background 0.2s, visibility 0s linear 60ms;
    }

    /* The two views in the dialog fade over each other in 60ms, with no scale: the
       capsule's fade-through (out in 110ms, in over 210ms) is longer than a dialog's
       tab switch needs. The notebook's frame is under one of them and is never moved. */
    .osa-chat-window.osa-center .osa-view,
    .osa-chat-window.osa-center .osa-view.osa-view-off {
      transform: none;
      transition: opacity 60ms linear, visibility 0s linear 60ms;
    }

    .osa-chat-window.osa-center .osa-view.osa-view-on {
      transition: opacity 60ms linear, visibility 0s;
    }

    /* After the notebook's frame, in its view: a stop that takes the focus Tab carries
       out of the frame (guardNotebookFrame). Painted nothing and clicked by nothing, but
       still focusable, so no display:none, visibility:hidden or inert of its own. */
    .osa-nb-guard {
      position: absolute;
      left: 0;
      bottom: 0;
      width: 1px;
      height: 1px;
      overflow: hidden;
      opacity: 0;
      pointer-events: none;
      outline: none;
    }

    /* The header's buttons never shrink or wrap (the dataset line is what gives way, with
       an ellipsis), so they must fit the dialog on their own. Measured in Chrome with
       Continue in notebook showing: New chat (#759), History, Continue in notebook, Move to
       corner, Settings and Close with their labels take 632px, about 780px with the pill
       and the header's padding, and the dialog is the viewport less 160px, so below
       1000px (a dialog of 840px, with room to spare) they keep their icons only, as they
       do on a phone. */
    @media (max-width: 1000px) {
      .osa-chat-window.osa-center .osa-center-label {
        display: none;
      }

      .osa-chat-window.osa-center .osa-center-new-btn,
      .osa-chat-window.osa-center .osa-history-btn,
      .osa-chat-window.osa-center .osa-center-dock-btn,
      .osa-chat-window.osa-center .osa-center-notebook-btn:not([hidden]) {
        padding: 0;
      }
    }

    /* The dialog's header with its tabs: the tabs share the pill's row while the row has
       room for them (the labelled buttons, New chat included (#759), the pill and the tab
       pair need about 1000px, a dialog of a viewport of 1160px), and take a row of their
       own, shared between them, from 1200px down. */
    @media (max-width: 1200px) {
      .osa-chat-window.osa-center.osa-center-tabbed .osa-chat-header {
        flex-wrap: wrap;
      }

      .osa-chat-window.osa-center.osa-center-tabbed .osa-center-tabs:not([hidden]) {
        order: 10;
        flex: 1 0 100%;
      }
    }

    /* The plan rail (E6.1, board C3): 280px beside the thread, in the panel's own tokens.
       Wider than 900px only: below that the strip and the bar in the thread carry the
       same state, and the rail is not drawn. The container of the thread becomes a grid
       while it has a rail (the window, or in the capsule the chat view inside it): the
       header on top, the rail in the left column down the thread's rows, the thread and
       its input in the right, the disclaimer and the footer across both. */
    .osa-plan-rail {
      display: none;
      --osa-rail-ok: #15803d;
      --osa-rail-danger: var(--osa-danger-text);
    }

    .osa-chat-widget.osa-dark .osa-plan-rail {
      --osa-rail-ok: #4ade80;
    }

    .osa-plan-rail-heading {
      margin: 0 0 6px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.6px;
      text-transform: uppercase;
      color: var(--osa-text);
    }

    .osa-plan-rail-list {
      list-style: none;
      margin: 0;
      padding: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .osa-plan-rail-row {
      margin: 0;
      padding: 0;
    }

    .osa-plan-rail-step {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      box-sizing: border-box;
      width: 100%;
      min-height: 36px;
      margin: 0;
      padding: 8px;
      border: 1px solid transparent;
      border-radius: 8px;
      background: transparent;
      color: var(--osa-text);
      font-family: inherit;
      font-size: 13px;
      font-weight: 400;
      line-height: 1.4;
      text-align: left;
    }

    button.osa-plan-rail-step {
      cursor: pointer;
    }

    button.osa-plan-rail-step:hover {
      background: var(--osa-bg);
    }

    .osa-plan-rail-current .osa-plan-rail-step {
      background: var(--osa-bg);
      border-color: var(--osa-notice-border);
      font-weight: 500;
    }

    .osa-plan-rail-icon {
      display: inline-flex;
      flex: none;
      width: 18px;
      height: 18px;
      margin-top: 1px;
    }

    .osa-plan-rail-icon svg {
      width: 18px;
      height: 18px;
    }

    .osa-plan-rail-done .osa-plan-rail-icon {
      color: var(--osa-rail-ok);
    }

    .osa-plan-rail-failed .osa-plan-rail-icon,
    .osa-plan-rail-failed .osa-plan-rail-title {
      color: var(--osa-rail-danger);
    }

    .osa-plan-rail-stopped .osa-plan-rail-icon {
      color: var(--osa-text);
    }

    .osa-plan-rail-dot {
      width: 18px;
      height: 18px;
      box-sizing: border-box;
      border-radius: 999px;
      border: 2px solid var(--osa-text-light);
    }

    .osa-plan-rail-dot-current {
      border-color: var(--osa-accent);
    }

    .osa-plan-rail-foot {
      margin-top: auto;
      padding-top: 12px;
      border-top: 1px solid var(--osa-border);
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12.5px;
      color: var(--osa-text);
    }

    .osa-plan-rail-memory {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0 4px;
    }

    .osa-plan-rail-change {
      min-height: 36px;
      margin: 0;
      padding: 0 6px;
      border: 0;
      background: transparent;
      color: var(--osa-text);
      font: inherit;
      text-decoration: underline;
      cursor: pointer;
    }

    .osa-plan-rail-step:focus-visible,
    .osa-plan-rail-change:focus-visible,
    .osa-run-card[tabindex="-1"]:focus-visible {
      outline: 2px solid var(--osa-accent);
      outline-offset: 2px;
    }

    .osa-run-card[data-plan-step] {
      scroll-margin-top: 8px;
    }

    @media (min-width: 901px) {
      .osa-chat-widget:not(.osa-capsule) .osa-chat-window.osa-center.osa-center-has-rail.open,
      .osa-chat-widget.osa-capsule .osa-chat-window.osa-center.osa-center-has-rail .osa-view-chat {
        display: grid;
        grid-template-columns: 280px minmax(0, 1fr);
        grid-template-rows: auto minmax(0, 1fr) repeat(9, auto);
      }

      .osa-center-has-rail .osa-chat-header {
        grid-column: 1 / -1;
        grid-row: 1;
      }

      .osa-center-has-rail .osa-plan-rail {
        display: flex;
        flex-direction: column;
        gap: 6px;
        grid-column: 1;
        grid-row: 2 / 10;
        box-sizing: border-box;
        min-height: 0;
        overflow-y: auto;
        padding: 18px;
        background: var(--osa-assistant-bg);
        border-right: 1px solid var(--osa-border);
        color: var(--osa-text);
      }

      .osa-center-has-rail .osa-chat-messages { grid-column: 2; grid-row: 2; }
      .osa-center-has-rail .osa-suggestions { grid-column: 2; grid-row: 3; }
      .osa-center-has-rail .osa-turnstile-container { grid-column: 2; grid-row: 4; }
      .osa-center-has-rail .osa-error { grid-column: 2; grid-row: 5; }
      .osa-center-has-rail .osa-warning { grid-column: 2; grid-row: 6; }
      .osa-center-has-rail .osa-mode-note { grid-column: 2; grid-row: 7; }
      .osa-center-has-rail .osa-context-notice-slot { grid-column: 2; grid-row: 8; }
      .osa-center-has-rail .osa-chat-input { grid-column: 2; grid-row: 9; }
      .osa-center-has-rail .osa-ai-disclaimer { grid-column: 1 / -1; grid-row: 10; }
      .osa-center-has-rail .osa-combined-footer { grid-column: 1 / -1; grid-row: 11; }

      /* The rail says where the plan is, so the strip over the thread would say it twice. */
      .osa-center-has-rail .osa-plan-strip {
        display: none;
      }
    }
  `;

  // Escape text for interpolation into HTML, including quoted attribute values.
  // Serializing a text node escapes & < > but deliberately leaves both quote
  // characters alone, so the textContent trick alone is not enough here: this
  // helper's output is interpolated into href=""/title=""/value="" attributes,
  // where an unescaped quote closes the attribute and everything after it is
  // parsed as further attributes (an event handler, for instance). Citation
  // hover text is a verbatim span of a retrieved document, so that input is not
  // ours to trust. Escaped quotes still render as quotes in text and still copy
  // as quotes from a code block, which reads textContent.
  function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  // Validate URL protocol to prevent javascript: XSS
  function isSafeUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url, window.location.origin);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }

  // ---- Capsule launcher (#436): notebook and HPC icons above the chat button ----

  // A dataset id, as the page embedding the widget names it: matches what
  // setDataset's contract promises the notebook site (the URL it builds
  // encodeURIComponent's it regardless, but the widget still refuses a
  // malformed id up front rather than silently opening a bad link).
  function isValidDatasetId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(id);
  }

  // A BIDS label, as setDataset's subject and task are (#477): alphanumeric, no
  // "sub-" or "task-" prefix.
  function isValidBidsLabel(label) {
    return typeof label === 'string' && /^[A-Za-z0-9]{1,64}$/.test(label);
  }

  // Accepts only an absolute https: URL, or http: on localhost/127.0.0.1 for tests
  // (the notebook site itself is served over plain http in a local dev server).
  // Returns the normalized URL (always ending in '/') or null if invalid.
  function normalizeNotebookUrl(value) {
    if (typeof value !== 'string' || !value) return null;
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      return null;
    }
    const isLocalHttp = parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (parsed.protocol !== 'https:' && !isLocalHttp) return null;
    // A base URL carries no query or fragment: handleNotebookClick appends its
    // own '?community=...&dataset=...' after it, so a query here would produce
    // a URL with two '?' (and the trailing-slash fix below would land the
    // slash INSIDE that query/fragment, after its last character, not at the
    // end of the path). Reject rather than silently mangle it.
    if (parsed.search || parsed.hash) return null;
    let href = parsed.href;
    if (!href.endsWith('/')) href += '/';
    return href;
  }

  // Build one capsule icon button: the SVG, a hidden "Soon" badge (shown only for
  // HPC), and a hover/focus tooltip using the .osa-chat-tooltip look.
  function buildLauncherIcon(name, svg) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `osa-launcher-icon osa-${name}-btn`;
    button.innerHTML = svg;
    const badge = document.createElement('span');
    badge.className = 'osa-icon-badge';
    badge.textContent = 'Soon';
    badge.style.display = 'none';
    button.appendChild(badge);
    const tooltip = document.createElement('span');
    tooltip.className = 'osa-icon-tooltip';
    // The button's own aria-label already states this text; without this, a
    // screen reader would read it twice (once for the label, once for this
    // span's text content, which the label duplicates verbatim). The
    // pre-existing .osa-chat-tooltip (the collapsed launcher's own tooltip)
    // is untouched: it has no button-owning aria-label to duplicate, since
    // the chat button's aria-label is just "Open chat"/"Close chat".
    tooltip.setAttribute('aria-hidden', 'true');
    button.appendChild(tooltip);
    return button;
  }

  // What the notebook icon shows for the current dataset state (#436): four states,
  // from setDataset's value and nothing else (the community does not change this;
  // every community with launcher: capsule shows the same four states). When the
  // notebook is the open tab, clicking it closes the panel, as the chat circle
  // does when chat is (#470).
  function notebookIconState() {
    if (!currentDataset) {
      return {
        available: false,
        label: 'Notebook: open a dataset page to start a notebook',
        tooltip: 'Open a dataset page to start a notebook'
      };
    }
    if (currentDataset.zarr === true) {
      if (isOpen && activeTab === 'notebook') {
        return { available: true, label: `Close ${CONFIG.title}`, tooltip: 'Close' };
      }
      // The frame for this dataset failed, or its setup did: say so on the circle,
      // for a reader who left the tab before it finished.
      if (notebookEmbed.frame && notebookEmbed.datasetId === currentDataset.id) {
        if (notebookEmbed.state === 'failed') {
          const tip = `The ${currentDataset.id} notebook did not open here`;
          return { available: true, attention: true, label: `Notebook: ${tip}`, tooltip: tip };
        }
        if (notebookEmbed.state === 'ready' && notebookEmbed.setup === 'error') {
          const tip = `Setup did not finish in the ${currentDataset.id} notebook`;
          return { available: true, attention: true, label: `Notebook: ${tip}`, tooltip: tip };
        }
      }
      return {
        available: true,
        label: `Open ${currentDataset.id} in a Python notebook`,
        tooltip: `Open ${currentDataset.id} in a Python notebook`
      };
    }
    if (currentDataset.zarr === false) {
      return {
        available: false,
        label: 'Notebook: this dataset has no Zarr copy',
        tooltip: 'This dataset has no Zarr copy yet, so there is nothing to open in a notebook'
      };
    }
    // zarr is undefined: known dataset, not yet known whether it has a Zarr copy.
    return {
      available: false,
      label: 'Notebook: checking for a Zarr copy',
      tooltip: 'Checking whether this dataset has a Zarr copy'
    };
  }

  function isNotebookAvailable() {
    return !!currentDataset && currentDataset.zarr === true;
  }

  // The notebook site's address for the dataset on screen: the notebook site's
  // contract (open.html validates both parameters, writes a starter notebook into
  // JupyterLite's own storage, and redirects into it).
  // CONFIG.notebookUrl always holds a normalized URL: its default is one, and both
  // of its writers (setConfig, and the pre-set config init() reads) normalize what
  // they are given or drop it with a warning.
  function notebookUrlFor(datasetId) {
    return `${CONFIG.notebookUrl}open.html?community=${encodeURIComponent(CONFIG.communityId)}` +
      `&dataset=${encodeURIComponent(datasetId)}`;
  }

  // The origin the notebook's messages must come from, and the only one the
  // widget's own messages are addressed to.
  function notebookOrigin() {
    return new URL(CONFIG.notebookUrl).origin;
  }

  // Apply the capsule's current state to the DOM: each button's availability,
  // label and tooltip, which tab is open, and the notebook's busy ring. Safe to
  // call any time (setDataset, a config load, a tab switch, capsule creation): a
  // no-op wherever a button does not exist yet (bubble mode, or before
  // applyLauncherMode has run).
  function renderLauncherIcons(container) {
    const hpcButton = container.querySelector('.osa-hpc-btn');
    if (hpcButton) {
      hpcButton.setAttribute('aria-disabled', 'true');
      hpcButton.setAttribute('aria-label', 'HPC submission, coming soon');
      hpcButton.classList.remove('osa-icon-available');
      const tooltip = hpcButton.querySelector('.osa-icon-tooltip');
      if (tooltip) tooltip.textContent = 'HPC submission is coming soon';
      const badge = hpcButton.querySelector('.osa-icon-badge');
      if (badge) badge.style.display = '';
    }

    const notebookButton = container.querySelector('.osa-notebook-btn');
    if (notebookButton) {
      const state = notebookIconState();
      const current = isOpen && activeTab === 'notebook';
      notebookButton.setAttribute('aria-disabled', state.available ? 'false' : 'true');
      notebookButton.setAttribute('aria-label', state.label);
      notebookButton.setAttribute('aria-pressed', current ? 'true' : 'false');
      notebookButton.classList.toggle('osa-icon-available', state.available);
      notebookButton.classList.toggle('osa-tab-current', current);
      // Python is starting, or the notebook still loading, while the reader is
      // elsewhere: the ring says so on the circle they would click.
      const busy = !current && state.available && notebookStarting();
      notebookButton.classList.toggle('osa-notebook-busy', busy);
      notebookButton.classList.toggle('osa-notebook-attention', !!state.attention);
      const tooltip = notebookButton.querySelector('.osa-icon-tooltip');
      if (tooltip) tooltip.textContent = state.tooltip;
      const badge = notebookButton.querySelector('.osa-icon-badge');
      if (badge) badge.style.display = 'none';
    }

    const chatButton = container.querySelector('.osa-launcher-capsule .osa-chat-button');
    if (chatButton) {
      const current = isOpen && activeTab === 'chat';
      let label = 'Open chat';
      let tooltip = '';
      if (current) {
        label = `Close ${CONFIG.title}`;
        tooltip = 'Close';
      } else if (isOpen) {
        label = `Chat with ${CONFIG.title}`;
        tooltip = 'Chat';
      }
      chatButton.setAttribute('aria-label', label);
      chatButton.setAttribute('aria-pressed', current ? 'true' : 'false');
      const tip = chatButton.querySelector('.osa-icon-tooltip');
      if (tip) tip.textContent = tooltip;
    }

    renderTabStrip(container);
    syncCenterTabs(container);
    // The notebook card under the chat's last reply says what the notebook can do now (E4.3).
    refreshNotebookEntry(container);
  }

  // Python is starting, or the notebook still loading: the cue a notebook circle or
  // tab shows while the reader is on another tab.
  function notebookStarting() {
    return notebookEmbed.state === 'loading' ||
      (notebookEmbed.state === 'ready' && notebookEmbed.setup === 'running');
  }

  // The pop-out's tab strip (#470), from the same state as the capsule's circles:
  // which tab is open, whether the notebook can open, and its busy and attention
  // cues. The visible "Notebook" stays its name; the reason it cannot open, or what
  // happened to it, is its tooltip. Only a pop-out has a strip; elsewhere a no-op.
  function renderTabStrip(container) {
    const strip = container.querySelector('.osa-tab-strip');
    if (!strip) return;
    const chatTab = strip.querySelector('.osa-strip-chat');
    const notebookTab = strip.querySelector('.osa-strip-notebook');
    chatTab.setAttribute('aria-pressed', activeTab === 'chat' ? 'true' : 'false');
    const current = activeTab === 'notebook';
    const state = notebookIconState();
    notebookTab.setAttribute('aria-pressed', current ? 'true' : 'false');
    notebookTab.setAttribute('aria-disabled', state.available ? 'false' : 'true');
    if (current) {
      notebookTab.removeAttribute('title');
    } else {
      notebookTab.title = state.tooltip;
    }
    notebookTab.classList.toggle('osa-notebook-busy', !current && state.available && notebookStarting());
    notebookTab.classList.toggle('osa-notebook-attention', !current && !!state.attention);
  }

  // The pop-out's tabs (#470): a pop-out has no launcher to hold the capsule's
  // circles, so its panel's Chat and Notebook tabs are a strip under the header.
  // Each is a button, pressed while its tab is open, as the circles are. Both call
  // setTab, as the circles do; the open tab's own button does nothing, since the
  // pop-out's panel has no closed state.
  function buildTabStrip(container) {
    const strip = document.createElement('div');
    strip.className = 'osa-tab-strip';
    strip.setAttribute('role', 'group');
    strip.setAttribute('aria-label', 'Tabs');
    strip.innerHTML = `
      <button type="button" class="osa-strip-tab osa-strip-chat" aria-pressed="true">${ICONS.chat}<span>Chat</span></button>
      <button type="button" class="osa-strip-tab osa-strip-notebook" aria-pressed="false">${ICONS.notebook}<span>Notebook</span><span class="osa-strip-cue" aria-hidden="true"></span></button>`;
    strip.querySelector('.osa-strip-chat').addEventListener('click', () => {
      if (activeTab === 'chat') return;
      setTab(container, 'chat');
      container.querySelector('.osa-chat-input input')?.focus();
    });
    const notebookTab = strip.querySelector('.osa-strip-notebook');
    notebookTab.addEventListener('click', () => {
      // aria-disabled is the guard, as on the notebook circle, re-checked against
      // the dataset itself so the two cannot drift apart.
      if (notebookTab.getAttribute('aria-disabled') === 'true' || !isNotebookAvailable()) return;
      if (activeTab !== 'notebook') setTab(container, 'notebook');
    });
    return strip;
  }

  // Move the filled indicator behind the open tab's circle. Positions come from
  // the layout itself (each button's offset in the capsule), so the row and column
  // layouts need nothing of their own.
  function positionIndicator(container) {
    const indicator = container.querySelector('.osa-capsule-indicator');
    if (!indicator) return;
    const target = activeTab === 'notebook'
      ? container.querySelector('.osa-notebook-btn')
      : container.querySelector('.osa-launcher-capsule .osa-chat-button');
    if (!target) return;
    indicator.style.transform = `translate(${target.offsetLeft}px, ${target.offsetTop}px)`;
  }

  // Open a tab (#470): the views fade through, the header's title and buttons
  // follow, and the indicator slides (or, in a pop-out, the tab strip follows).
  // Opening the notebook tab creates its frame the first time. A bubble widget has
  // no tabs, so this is a no-op there.
  //
  // The center-stage dialog (E6.1) is the same window, so it has the same two views
  // and the notebook's frame stays where it is: switching tabs, and docking, never
  // move or reload it (#738). The dialog's header has its Chat and Notebook tabs from the
  // start while a notebook is available (syncCenterTabs, #743); with none it is chat only.
  function setTab(container, tab) {
    if (!container.classList.contains('osa-capsule')) return;
    if (tab === 'notebook' && !isNotebookAvailable()) tab = 'chat';
    activeTab = tab;
    if (tab === 'notebook') {
      closeHistory(container, { restoreFocus: false });
      // In the dialog nothing laid over the chat stays over the notebook: the Tab trap is
      // scoped to the topmost overlay, which would keep the reader out of the notebook.
      // In the corner and the pop-out a panel is the reader's (an API key being typed, a
      // comment being written), and a host import or a notebook button does not take it.
      if (hostMode === 'center') {
        closeSettings(container);
        closeFeedback(container);
        closePrivacy(container, { restoreFocus: false });
      }
    }
    if (tab === 'chat') clearUnreadReply(container);
    container.classList.toggle('osa-tab-notebook', tab === 'notebook');
    container.classList.toggle('osa-tab-chat', tab === 'chat');
    for (const [name, on] of [['chat', tab === 'chat'], ['notebook', tab === 'notebook']]) {
      const view = container.querySelector(`.osa-view-${name}`);
      if (view) {
        view.classList.toggle('osa-view-on', on);
        view.classList.toggle('osa-view-off', !on);
        view.toggleAttribute('inert', !on);
      }
      const title = container.querySelector(`.osa-ttl-${name}`);
      if (title) {
        title.classList.toggle('osa-ttl-off', !on);
        title.setAttribute('aria-hidden', on ? 'false' : 'true');
      }
    }
    if (tab === 'notebook') ensureNotebookFrame(container);
    renderNotebookStatus(container);
    renderLauncherIcons(container);
    positionIndicator(container);
    // The dialog's start screen belongs to the chat's view.
    syncCenterStart(container);
    rescueCenterFocus(container);
  }

  // setTab without its motion: the views, titles and header buttons take their
  // places at once. A pop-out opening on the notebook tab (#470) is drawn there
  // from its first frame; with the fade, the window would open on the chat and
  // fade to the notebook as it starts drawing (measured in Chrome). Layout is
  // forced once with transitions off, so the new state is where the next switch
  // starts from.
  function showTabAtOnce(container, tab) {
    container.classList.add('osa-tab-at-once');
    setTab(container, tab);
    void container.offsetWidth;
    container.classList.remove('osa-tab-at-once');
  }

  // The chat circle (#470): closed, it opens the panel on chat; open on chat, it
  // closes it; open on another tab, it goes back to chat. A bubble widget's
  // button only ever toggles, exactly as before.
  function handleChatButtonClick(container) {
    if (container.classList.contains('osa-capsule') && isOpen && activeTab !== 'chat') {
      setTab(container, 'chat');
      container.querySelector('.osa-chat-input input')?.focus();
      return;
    }
    if (!isOpen) setTab(container, 'chat');
    toggleChat(container);
  }

  // The notebook circle: aria-disabled is the guard (not the disabled attribute, so
  // the button stays focusable and its reason stays reachable), re-checked against
  // currentDataset itself so the two can never drift apart. Opens the notebook as
  // the panel's tab (#470), opening the panel if it is closed; on the notebook tab
  // already, it closes the panel, as the chat circle does on chat.
  function handleNotebookClick(notebookButton) {
    if (notebookButton.getAttribute('aria-disabled') === 'true') return;
    if (!isNotebookAvailable()) return;
    const container = notebookButton.closest('.osa-chat-widget');
    if (!container) return;
    if (isOpen && activeTab === 'notebook') {
      toggleChat(container);
      return;
    }
    setTab(container, 'notebook');
    if (!isOpen) toggleChat(container);
  }

  // The notebook's frame, created on first use and whenever the dataset on screen
  // has changed since (#470). Kept, hidden, while another tab is open. A frame
  // that never hears from the notebook falls back to a link that opens it in a
  // browser tab of its own: 12 seconds after the frame loads (a page that refused
  // to be framed, or a host page whose policy refuses the frame, still loads, as
  // an error page, and never speaks), or 45 seconds after it was created at all.
  // A failed frame is kept too, so coming back to the tab shows the same fallback
  // rather than quietly starting over, and a notebook that was only slow still
  // recovers when it reports ready; Try again is what makes a fresh one.
  // Variables, not constants, only so the test hooks can shorten them.
  let NOTEBOOK_AFTER_LOAD_MS = 12000;
  let NOTEBOOK_TOTAL_MS = 45000;

  function ensureNotebookFrame(container) {
    if (!isNotebookAvailable()) return;
    const datasetId = currentDataset.id;
    if (notebookEmbed.frame && notebookEmbed.datasetId === datasetId) return;
    const view = container.querySelector('.osa-view-notebook');
    if (!view) return;
    discardNotebookFrame();
    const frame = document.createElement('iframe');
    frame.className = 'osa-notebook-frame';
    frame.title = `Python notebook for ${datasetId}`;
    frame.setAttribute('allow', 'clipboard-read; clipboard-write');
    notebookEmbed.frame = frame;
    notebookEmbed.datasetId = datasetId;
    notebookEmbed.state = 'loading';
    notebookEmbed.setup = null;
    notebookEmbed.failure = null;
    notebookEmbed.sentScheme = null;
    frame.addEventListener('load', () => {
      if (notebookEmbed.frame !== frame) return;
      // The notebook takes a theme before it is ready and applies it then.
      postNotebookTheme(true);
      if (notebookEmbed.state === 'loading') {
        clearTimeout(notebookEmbed.loadTimer);
        notebookEmbed.loadTimer = setTimeout(() => failNotebook(container, frame, 'timeout'), NOTEBOOK_AFTER_LOAD_MS);
      }
    });
    notebookEmbed.readyTimer = setTimeout(() => failNotebook(container, frame, 'timeout'), NOTEBOOK_TOTAL_MS);
    // Under the notebooks strip and the import banner, which are the view's first two children.
    const banner = view.querySelector('.osa-notebook-banner');
    if (banner) banner.after(frame);
    else view.insertBefore(frame, view.firstChild);
    frame.src = notebookUrlFor(datasetId);
    renderNotebookStatus(container);
  }

  function discardNotebookFrame() {
    clearTimeout(notebookEmbed.loadTimer);
    clearTimeout(notebookEmbed.readyTimer);
    if (notebookEmbed.frame) notebookEmbed.frame.remove();
    notebookEmbed.frame = null;
    notebookEmbed.datasetId = null;
    notebookEmbed.state = 'idle';
    notebookEmbed.setup = null;
    notebookEmbed.failure = null;
    notebookEmbed.sentScheme = null;
    resetNotebookTabs('The notebook was replaced before it answered.');
  }

  function failNotebook(container, frame, failure) {
    if (notebookEmbed.frame !== frame || notebookEmbed.state === 'ready') return;
    clearTimeout(notebookEmbed.loadTimer);
    clearTimeout(notebookEmbed.readyTimer);
    notebookEmbed.state = 'failed';
    notebookEmbed.failure = failure;
    failNotebookRequests('The notebook did not open here.');
    console.warn(`[OSA] The notebook for ${notebookEmbed.datasetId} did not ${failure === 'startup' ? 'start' : 'load in time'}; offering it in a tab of its own.`);
    renderNotebookStatus(container);
    renderLauncherIcons(container);
  }

  // Pass the widget's effective scheme to the notebook, which follows it (#469).
  // Addressed to the notebook's own origin, so it reaches nothing else; sent only
  // when it changed, unless forced (a fresh load, or the notebook saying it is ready).
  function postNotebookTheme(force) {
    const frame = notebookEmbed.frame;
    if (!frame || !frame.contentWindow) return;
    const origin = notebookOrigin();
    const scheme = isDarkScheme() ? 'dark' : 'light';
    if (!force && scheme === notebookEmbed.sentScheme) return;
    notebookEmbed.sentScheme = scheme;
    try {
      frame.contentWindow.postMessage({ target: 'osa-notebook', type: 'theme', scheme }, origin);
    } catch (e) {
      console.warn('[OSA] Could not pass the color scheme to the notebook:', e);
    }
  }

  // The notebook's own messages (notebook/osa-bridge.js): only from the frame this
  // widget made, and only from the notebook site's origin.
  function handleNotebookMessage(event) {
    const frame = notebookEmbed.frame;
    if (!frame || event.source !== frame.contentWindow) return;
    if (event.origin !== notebookOrigin()) return;
    const data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'osa-notebook') return;
    const container = document.querySelector('.osa-chat-widget');
    if (!container) return;
    if (data.type === 'ready') {
      clearTimeout(notebookEmbed.loadTimer);
      clearTimeout(notebookEmbed.readyTimer);
      notebookEmbed.state = 'ready';
      notebookEmbed.failure = null;
      postNotebookTheme(true);
      flushNotebookOutbox();
    } else if (data.type === 'result') {
      settleNotebookRequest(data);
      return;
    } else if (data.type === 'notebooks') {
      applyNotebookList(container, data);
      return;
    } else if (data.type === 'setup' && ['running', 'done', 'error', 'none'].includes(data.status)) {
      notebookEmbed.setup = data.status;
    } else if (data.type === 'error' && data.phase === 'startup') {
      failNotebook(container, frame, 'startup');
      return;
    } else if (data.type === 'theme') {
      // The notebook's answer to a theme message: nothing to show, but a theme it
      // could not apply leaves it in the wrong scheme, which a developer should see.
      if (data.applied === false) {
        console.warn(`[OSA] The notebook could not apply the ${data.scheme} theme.`);
      }
      return;
    } else {
      console.warn('[OSA] Ignoring a message from the notebook this widget does not recognize:', data);
      return;
    }
    renderNotebookStatus(container);
    renderLauncherIcons(container);
  }

  // --- Notebook tabs ---
  // The Notebook surface's strip of named notebooks (#676) and the import of a
  // chat's notebook into one of them (#673), both over the notebook page's
  // bridge (notebook/osa-bridge.js, docs/adr/0017-notebook-import-and-tabs.md).
  // The widget cannot write the notebook's storage itself, since the frame is
  // another origin, so everything here is a request to the page and its answer:
  //   to the page:   {target: 'osa-notebook', type, requestId, ...}
  //                  import-notebook, run-all, undo-import, new-notebook,
  //                  open-notebook, rename-notebook, close-notebook
  //   from the page: {source: 'osa-notebook', type: 'result', requestId, ok, path?, error?}
  //                  {source: 'osa-notebook', type: 'notebooks', items, active}
  // The strip is drawn from the last `notebooks` message and from nothing else,
  // so it shows what the page has, including a notebook the reader opened there.
  // A request is posted once, to the notebook's own origin, and only after the
  // notebook has reported ready; until then it waits in the outbox.

  const NOTEBOOK_ICONS = {
    plus: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>',
    pencil: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"></path></svg>',
    close: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>'
  };
  const NOTEBOOK_KINDS = ['playground', 'chat', 'blank'];
  // Longest wait for the notebook's answer to one request. An import waits for
  // the starter's setup first (the page bounds that wait at 150 s), then opens
  // the notebook (30 s), so this is longer than the two together.
  let NOTEBOOK_REQUEST_MS = 240000;
  // Run all waits for the setup too, then runs the cells one at a time, and a
  // cell can take as long as the reader's analysis does. The ordinary wait
  // would settle it as unanswered while the cells still ran, and the real
  // outcome would then be dropped. This one only catches a page that went away
  // without its frame being replaced (which settles the request on its own).
  let NOTEBOOK_RUN_ALL_MS = 1800000;
  const notebookRequestMs = (type) => (type === 'run-all' ? NOTEBOOK_RUN_ALL_MS : NOTEBOOK_REQUEST_MS);
  let notebookRequestCounter = 0;

  // The frame was replaced or failed: nothing posted to it will be answered.
  function failNotebookRequests(reason) {
    const waiting = [...notebookEmbed.requests.keys()];
    notebookEmbed.outbox = [];
    for (const requestId of waiting) finishNotebookRequest(requestId, { ok: false, error: reason });
  }

  // Settles one request: its callback first (the banner and the strip update
  // in the same turn as the message that answered it), then its promise.
  function finishNotebookRequest(requestId, result) {
    const request = notebookEmbed.requests.get(requestId);
    if (!request) return;
    notebookEmbed.requests.delete(requestId);
    clearTimeout(request.timer);
    if (request.onResult) request.onResult(result);
    request.resolve(result);
  }

  // The tabs and import go with the frame they belong to.
  function resetNotebookTabs(reason) {
    failNotebookRequests(reason);
    notebookEmbed.tabs = { items: [], active: null };
    notebookEmbed.import = null;
    notebookEmbed.renaming = null;
    notebookEmbed.renameDraft = '';
    notebookEmbed.menuOpen = false;
    const container = document.querySelector('.osa-chat-widget');
    if (container) {
      renderNotebookTabs(container);
      renderNotebookBanner(container);
    }
  }

  function postNotebookMessage(message) {
    const frame = notebookEmbed.frame;
    if (!frame || !frame.contentWindow) return false;
    try {
      frame.contentWindow.postMessage(message, notebookOrigin());
      return true;
    } catch (e) {
      console.warn('[OSA] Could not send a message to the notebook:', e);
      return false;
    }
  }

  // Posts once the notebook has reported ready, and queues until then.
  function flushNotebookOutbox() {
    const waiting = notebookEmbed.outbox;
    notebookEmbed.outbox = [];
    for (const message of waiting) {
      if (postNotebookMessage(message)) continue;
      finishNotebookRequest(message.requestId, { ok: false, error: 'The message could not be sent to the notebook.' });
    }
  }

  // Sends one request and resolves with the notebook's answer, {ok, path?, error?};
  // `onResult`, if given, runs with it first, in the turn the answer arrives.
  function sendNotebookRequest(type, fields, onResult) {
    return new Promise((resolve) => {
      notebookRequestCounter += 1;
      const requestId = `osa-${notebookRequestCounter}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        notebookEmbed.outbox = notebookEmbed.outbox.filter((message) => message.requestId !== requestId);
        finishNotebookRequest(requestId, { ok: false, error: 'The notebook did not answer.' });
      }, notebookRequestMs(type));
      notebookEmbed.requests.set(requestId, { type, resolve, timer, onResult });
      const message = { target: 'osa-notebook', type, requestId, ...fields };
      notebookEmbed.outbox.push(message);
      if (notebookEmbed.state === 'ready') flushNotebookOutbox();
    });
  }

  // The notebook's answer to a request; one for a request this widget did not
  // make, or already settled, is not acted on.
  function settleNotebookRequest(data) {
    if (typeof data.requestId !== 'string') return;
    finishNotebookRequest(data.requestId, {
      ok: data.ok === true,
      path: typeof data.path === 'string' ? data.path : undefined,
      error: typeof data.error === 'string' ? data.error : undefined
    });
  }

  // The list of notebooks the page reported. Anything malformed is dropped, so
  // the strip never shows a tab the page did not list.
  function applyNotebookList(container, data) {
    if (!Array.isArray(data.items)) {
      console.warn('[OSA] Ignoring a list of notebooks that is not a list:', data);
      return;
    }
    const items = [];
    for (const item of data.items) {
      if (!item || typeof item.path !== 'string' || typeof item.title !== 'string' ||
          !NOTEBOOK_KINDS.includes(item.kind) || typeof item.open !== 'boolean') continue;
      items.push({
        path: item.path, title: item.title, kind: item.kind, open: item.open,
        undoable: item.undoable === true
      });
    }
    const active = typeof data.active === 'string' && items.some((item) => item.path === data.active) ? data.active : null;
    notebookEmbed.tabs = { items, active };
    const current = notebookEmbed.import;
    if (current && current.path) {
      const item = items.find((candidate) => candidate.path === current.path);
      current.undoable = !!item && item.undoable;
    }
    if (notebookEmbed.renaming && !items.some((item) => item.path === notebookEmbed.renaming)) {
      notebookEmbed.renaming = null;
    }
    renderNotebookTabs(container);
    renderNotebookBanner(container);
  }

  function pluralize(count, one, other) {
    return `${count} ${count === 1 ? one : other}`;
  }

  // Hands a chat's notebook to the notebook page, which writes it as
  // `<community>/<dataset> · <title>.ipynb`, opens it as a tab, and offers Run all
  // and Undo here. The caller (the "Continue in notebook" card, E4.3) passes what
  // buildConversationNotebook returned: {datasetId, title, notebook, stats}.
  // Opens the notebook tab, and the panel, and waits for the notebook to be ready;
  // resolves with the page's answer {ok, path?, error?}. Never throws.
  function importNotebookToTab(input) {
    return startNotebookImport(input).pending;
  }

  // importNotebookToTab, with the banner's record it made ({record, pending}):
  // `record` is null when the import was refused before it began. For a caller
  // that must know its own record (the card), not read it back from the shared
  // state, where a refusal leaves another import's.
  function startNotebookImport(input) {
    const refuse = (reason) => {
      console.warn(`[OSA] importNotebookToTab: ${reason}`);
      return { record: null, pending: Promise.resolve({ ok: false, error: reason }) };
    };
    const container = document.querySelector('.osa-chat-widget');
    if (!container || !container.classList.contains('osa-capsule')) return refuse('this widget has no notebook tab');
    if (!input || typeof input !== 'object') return refuse('nothing to import');
    const { datasetId, title, notebook, stats } = input;
    if (typeof datasetId !== 'string' || datasetId === '') return refuse('no dataset id');
    if (typeof title !== 'string') return refuse('no title');
    if (!notebook || typeof notebook !== 'object' || Array.isArray(notebook)) return refuse('no notebook');
    if (!isNotebookAvailable() || currentDataset.id !== datasetId) {
      return refuse(`the notebook on screen is not the one for ${datasetId}`);
    }
    setTab(container, 'notebook');
    if (!isOpen) toggleChat(container);
    if (notebookEmbed.state === 'failed' || !notebookEmbed.frame) return refuse('the notebook did not open here');
    const steps = Number.isFinite(stats && stats.steps) ? stats.steps : 0;
    const leftOut = Array.isArray(stats && stats.leftOut) ? stats.leftOut.length : 0;
    const record = { state: 'importing', title, steps, leftOut, path: null, undoable: false, error: null };
    notebookEmbed.import = record;
    renderNotebookBanner(container);
    const pending = sendNotebookRequest('import-notebook', { datasetId, title, notebook }, (result) => {
      if (notebookEmbed.import !== record || record.state !== 'importing') return;
      // An answer that is not ok but names a path means the file was saved and
      // only showing it failed: the notebook is there, so Run all and Undo are
      // offered, with what went wrong beside them.
      if (result.ok || result.path) {
        record.state = 'imported';
        record.path = result.path || null;
        record.undoable = true;
        if (!result.ok) record.notice = result.error || 'It was saved, but not opened.';
      } else {
        record.state = 'error';
        record.error = result.error || 'The notebook could not be imported.';
      }
      renderNotebookBanner(container);
    });
    return { record, pending };
  }

  // Run all and Undo: the banner's two buttons.
  function runImportedNotebook(container) {
    const record = notebookEmbed.import;
    if (!record || !['imported', 'ran', 'failed'].includes(record.state) || !record.path) return;
    record.state = 'running';
    record.notice = null;
    renderNotebookBanner(container);
    sendNotebookRequest('run-all', { path: record.path }, (result) => {
      // Only the run that started this state may end it.
      if (notebookEmbed.import !== record || record.state !== 'running') return;
      record.state = result.ok ? 'ran' : 'failed';
      record.error = result.ok ? null : (result.error || 'The cells did not all run.');
      renderNotebookBanner(container);
    });
  }

  function undoImportedNotebook(container) {
    const record = notebookEmbed.import;
    if (!record || !record.path || !record.undoable || record.state === 'running') return;
    const before = record.state;
    record.state = 'undoing';
    renderNotebookBanner(container);
    sendNotebookRequest('undo-import', { path: record.path }, (result) => {
      if (notebookEmbed.import !== record || record.state !== 'undoing') return;
      if (result.ok) {
        record.state = 'undone';
        record.undoable = false;
      } else {
        // Most often: the reader edited it, so it was kept.
        record.state = before;
        record.undoable = false;
        record.notice = result.error || 'It could not be undone.';
      }
      renderNotebookBanner(container);
    });
  }

  // The banner under the strip, for the notebook the import made.
  function renderNotebookBanner(container) {
    const banner = container.querySelector('.osa-notebook-banner');
    if (!banner) return;
    const record = notebookEmbed.import;
    const showing = !!record && (record.state === 'importing' || !record.path ||
      notebookEmbed.tabs.active === null || notebookEmbed.tabs.active === record.path);
    banner.hidden = !showing;
    banner.textContent = '';
    if (!showing) return;
    const steps = pluralize(record.steps, 'step', 'steps');
    const left = record.leftOut > 0
      ? ` ${record.leftOut} ${record.leftOut === 1 ? 'run was' : 'runs were'} left out.`
      : '';
    const text = {
      importing: `Importing ${steps} from your chat…`,
      imported: `Imported ${steps} from your chat.${left} Python is starting; run all cells when it is ready.`,
      running: 'Running the cells one at a time…',
      ran: `All cells ran.${left}`,
      undoing: 'Removing the imported notebook…',
      undone: 'The imported notebook was removed.',
      failed: record.error,
      error: record.error
    }[record.state] || '';
    const message = document.createElement('span');
    message.className = 'osa-notebook-banner-text';
    message.textContent = record.notice ? `${text} ${record.notice}` : text;
    banner.appendChild(message);
    const addButton = (label, className, onClick, disabled = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = className;
      button.textContent = label;
      button.disabled = disabled;
      button.addEventListener('click', onClick);
      banner.appendChild(button);
    };
    const live = ['imported', 'running', 'ran', 'failed'].includes(record.state);
    if (live) {
      addButton('Run all', 'osa-notebook-run-all', () => runImportedNotebook(container), record.state === 'running');
    }
    // Not while the cells run: removing the file under a run would fail it.
    if (live && record.undoable && record.state !== 'running') {
      addButton('Undo', 'osa-notebook-undo', () => undoImportedNotebook(container));
    }
    if (['ran', 'failed', 'undone', 'error'].includes(record.state)) {
      addButton('Dismiss', 'osa-notebook-dismiss', () => {
        if (notebookEmbed.import === record) notebookEmbed.import = null;
        renderNotebookBanner(container);
      });
    }
  }

  // The strip: the open notebooks as tabs, then the "+" button and its menu.
  // Rebuilt from notebookEmbed.tabs each time; a rename in progress keeps its
  // text and its focus across the rebuild.
  function renderNotebookTabs(container) {
    const bar = container.querySelector('.osa-nb-bar');
    if (!bar) return;
    const strip = bar.querySelector('.osa-nb-strip');
    const menu = bar.querySelector('.osa-nb-menu');
    const add = bar.querySelector('.osa-nb-add');
    const open = notebookEmbed.tabs.items.filter((item) => item.open);
    const closed = notebookEmbed.tabs.items.filter((item) => !item.open);
    bar.hidden = notebookEmbed.tabs.items.length === 0;
    const editing = strip.querySelector('.osa-nb-rename');
    if (editing) notebookEmbed.renameDraft = editing.value;
    const hadFocus = !!editing && document.activeElement === editing;
    if (editing) editing.dataset.rebuilding = '1';
    // What has focus in the strip, so it can be given back to the same control
    // once the strip is rebuilt: a tab by its path, Rename or Close by the
    // notebook they belong to.
    const focused = document.activeElement && strip.contains(document.activeElement) ? document.activeElement : null;
    const focusedGroup = focused ? focused.closest('.osa-nb-tab') : null;
    const focusedPath = focusedGroup ? (focusedGroup.querySelector('.osa-nb-tab-label') || {}).dataset?.path : undefined;
    const focusedAction = focused && focused.classList.contains('osa-nb-action')
      ? (focused.classList.contains('osa-nb-rename-btn') ? 'osa-nb-rename-btn' : 'osa-nb-close-btn')
      : null;
    strip.textContent = '';
    open.forEach((item) => {
      const selected = item.path === notebookEmbed.tabs.active;
      const group = document.createElement('div');
      group.className = `osa-nb-tab${selected ? ' osa-nb-tab-on' : ''}`;
      if (notebookEmbed.renaming === item.path) {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'osa-nb-rename';
        input.value = notebookEmbed.renameDraft || item.title;
        input.setAttribute('aria-label', 'Notebook name');
        input.maxLength = 64;
        let finished = false;
        const finish = (commit) => {
          if (finished) return;
          finished = true;
          notebookEmbed.renaming = null;
          const title = input.value.trim();
          notebookEmbed.renameDraft = '';
          if (commit && title !== '' && title !== item.title) {
            sendNotebookRequest('rename-notebook', { path: item.path, title }, (result) => {
              if (!result.ok) console.warn(`[OSA] The notebook was not renamed: ${result.error}`);
              else if (notebookEmbed.import && notebookEmbed.import.path === item.path && result.path) {
                notebookEmbed.import.path = result.path;
              }
            });
          }
          renderNotebookTabs(container);
        };
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            finish(true);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          }
        });
        // Not while the strip is rebuilt around it: removing a focused input blurs it.
        input.addEventListener('blur', () => {
          if (!input.dataset.rebuilding) finish(true);
        });
        group.appendChild(input);
        strip.appendChild(group);
        if (hadFocus) input.focus();
        return;
      }
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'osa-nb-tab-label';
      if (selected) tab.setAttribute('aria-current', 'true');
      tab.title = item.title;
      tab.textContent = item.title;
      tab.dataset.path = item.path;
      tab.addEventListener('click', () => {
        if (!selected) sendNotebookRequest('open-notebook', { path: item.path });
      });
      tab.addEventListener('keydown', (event) => {
        const tabs = [...strip.querySelectorAll('.osa-nb-tab-label')];
        const at = tabs.indexOf(tab);
        const target = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
        if (target === undefined || tabs.length === 0) return;
        event.preventDefault();
        const next = tabs[(target + tabs.length) % tabs.length];
        next.focus();
      });
      group.appendChild(tab);
      if (selected && item.kind !== 'playground') {
        const rename = document.createElement('button');
        rename.type = 'button';
        rename.className = 'osa-nb-action osa-nb-rename-btn';
        rename.setAttribute('aria-label', `Rename ${item.title}`);
        rename.innerHTML = NOTEBOOK_ICONS.pencil;
        rename.addEventListener('click', () => {
          notebookEmbed.renaming = item.path;
          notebookEmbed.renameDraft = item.title;
          renderNotebookTabs(container);
          const input = container.querySelector('.osa-nb-rename');
          if (input) {
            input.focus();
            input.select();
          }
        });
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'osa-nb-action osa-nb-close-btn';
        close.setAttribute('aria-label', `Close ${item.title}`);
        close.innerHTML = NOTEBOOK_ICONS.close;
        close.addEventListener('click', () => {
          sendNotebookRequest('close-notebook', { path: item.path });
        });
        group.append(rename, close);
      }
      strip.appendChild(group);
    });

    // Focus goes back where it was. A control that is gone (its notebook was
    // closed or renamed, or its Rename and Close went with the selection) hands
    // it to the tab of the same notebook, or else to the notebook now on screen.
    if (focused && !strip.contains(document.activeElement)) {
      const labels = [...strip.querySelectorAll('.osa-nb-tab-label')];
      const byPath = labels.find((label) => label.dataset.path === focusedPath);
      const action = focusedAction && byPath ? byPath.closest('.osa-nb-tab').querySelector(`.${focusedAction}`) : null;
      const next = action || byPath || labels.find((label) => label.hasAttribute('aria-current')) || labels[0];
      if (next) {
        next.focus();
      }
    }

    add.setAttribute('aria-expanded', notebookEmbed.menuOpen ? 'true' : 'false');
    menu.hidden = !notebookEmbed.menuOpen;
    // The same goes for the menu: a list that arrives while an entry has focus
    // gives focus to the entry at that place in the rebuilt menu.
    const focusedEntry = [...menu.querySelectorAll('.osa-nb-menu-item')].indexOf(document.activeElement);
    menu.textContent = '';
    const entry = (label, onClick) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'osa-nb-menu-item';
      button.setAttribute('role', 'menuitem');
      button.textContent = label;
      button.addEventListener('click', () => {
        closeNotebookMenu(container, true);
        onClick();
      });
      menu.appendChild(button);
    };
    entry('Blank notebook', () => { sendNotebookRequest('new-notebook', {}); });
    if (closed.length > 0) {
      const heading = document.createElement('div');
      heading.className = 'osa-nb-menu-heading';
      heading.setAttribute('role', 'presentation');
      heading.textContent = 'Reopen';
      menu.appendChild(heading);
      for (const item of closed) {
        entry(item.title, () => { sendNotebookRequest('open-notebook', { path: item.path }); });
      }
    }
    if (focusedEntry >= 0 && notebookEmbed.menuOpen) {
      const entries = menu.querySelectorAll('.osa-nb-menu-item');
      entries[Math.min(focusedEntry, entries.length - 1)].focus();
    }
  }

  function closeNotebookMenu(container, restoreFocus = false) {
    if (!notebookEmbed.menuOpen) return;
    notebookEmbed.menuOpen = false;
    renderNotebookTabs(container);
    if (restoreFocus) container.querySelector('.osa-nb-add')?.focus();
  }

  // The strip's "+" button and its menu: opens on click, closes on Escape, on a
  // click anywhere else in the widget, and when an entry is chosen.
  function wireNotebookTabs(view) {
    const add = view.querySelector('.osa-nb-add');
    const menu = view.querySelector('.osa-nb-menu');
    add.addEventListener('click', () => {
      const container = view.closest('.osa-chat-widget');
      if (!container) return;
      notebookEmbed.menuOpen = !notebookEmbed.menuOpen;
      renderNotebookTabs(container);
      if (notebookEmbed.menuOpen) menu.querySelector('.osa-nb-menu-item')?.focus();
    });
    view.addEventListener('keydown', (event) => {
      const container = view.closest('.osa-chat-widget');
      if (!container || !notebookEmbed.menuOpen) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeNotebookMenu(container, true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = [...menu.querySelectorAll('.osa-nb-menu-item')];
        const at = items.indexOf(document.activeElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        if (items.length > 0) {
          event.preventDefault();
          items[(at + step + items.length) % items.length].focus();
        }
      }
    });
    view.addEventListener('click', (event) => {
      const container = view.closest('.osa-chat-widget');
      if (container && notebookEmbed.menuOpen && !event.target.closest('.osa-nb-add, .osa-nb-menu')) {
        closeNotebookMenu(container);
      }
    });
    // Focus moving to something else in the widget closes the menu (Tab away).
    // A target of null is no evidence: some browsers do not focus a button on
    // click, so that case is left to the click handler above.
    view.addEventListener('focusout', (event) => {
      const container = view.closest('.osa-chat-widget');
      const to = event.relatedTarget;
      if (container && notebookEmbed.menuOpen && to && !to.closest('.osa-nb-add, .osa-nb-menu')) {
        closeNotebookMenu(container);
      }
    });
    // A click in the cross-origin frame is no event the widget can see, but it
    // moves focus there and so blurs this window.
    window.addEventListener('blur', () => {
      const container = view.closest('.osa-chat-widget');
      // An entry that has focus when the window loses it would be removed with
      // the menu; focus goes to the "+" button instead. A click into the frame
      // leaves focus on the frame, which this must not take back.
      if (container && notebookEmbed.menuOpen) closeNotebookMenu(container, menu.contains(document.activeElement));
    });
  }

  // The notebook tab's header line and its loading and fallback overlays.
  function renderNotebookStatus(container) {
    const text = container.querySelector('.osa-notebook-status-text');
    const loading = container.querySelector('.osa-notebook-loading');
    const fallback = container.querySelector('.osa-notebook-fallback');
    if (!text || !loading || !fallback) return;
    const id = notebookEmbed.datasetId || (currentDataset && currentDataset.id) || '';
    let status = 'Opening the notebook…';
    if (notebookEmbed.state === 'failed') {
      status = 'The notebook did not open here';
    } else if (notebookEmbed.state === 'ready') {
      status = {
        done: 'Python ready',
        none: 'Ready',
        error: 'Setup did not finish; see the notebook',
      }[notebookEmbed.setup] || 'Starting Python…';
    }
    text.textContent = id ? `${id} · ${status}` : status;
    loading.classList.toggle('osa-overlay-hidden', notebookEmbed.state !== 'loading');
    fallback.classList.toggle('osa-overlay-hidden', notebookEmbed.state !== 'failed');
    const link = fallback.querySelector('.osa-notebook-open-tab');
    if (link && id) link.href = notebookUrlFor(id);
    const reason = fallback.querySelector('.osa-notebook-overlay-text');
    if (reason) {
      reason.textContent = notebookEmbed.failure === 'startup'
        ? 'The notebook loaded but could not start here.'
        : 'The notebook did not load in this page. This page may not allow it, or it may be slow to start.';
    }
  }

  // The notebook view (#470): the frame goes in first, when the tab first opens;
  // the overlays cover it while it loads, and if it never speaks.
  function buildNotebookView() {
    const view = document.createElement('div');
    view.className = 'osa-view osa-view-notebook osa-view-off';
    view.setAttribute('inert', '');
    view.innerHTML = `
      <div class="osa-nb-bar" hidden>
        <div class="osa-nb-strip" role="group" aria-label="Notebooks"></div>
        <button type="button" class="osa-nb-add" aria-label="New notebook" aria-haspopup="menu" aria-expanded="false">${NOTEBOOK_ICONS.plus}</button>
        <div class="osa-nb-menu" role="menu" aria-label="New notebook" hidden></div>
      </div>
      <div class="osa-notebook-banner" role="status" hidden></div>
      <div class="osa-notebook-overlay osa-notebook-loading osa-overlay-hidden" role="status">
        <div class="osa-notebook-overlay-title">Opening the notebook</div>
        <div class="osa-notebook-bar-track"><div class="osa-notebook-bar"></div></div>
        <div class="osa-notebook-overlay-text">Python runs here, in this browser tab. The first time takes longer, while it downloads.</div>
      </div>
      <div class="osa-notebook-overlay osa-notebook-fallback osa-overlay-hidden" role="alert">
        <div class="osa-notebook-overlay-title">The notebook did not open here</div>
        <div class="osa-notebook-overlay-text"></div>
        <div class="osa-notebook-actions">
          <button type="button" class="osa-notebook-retry">Try again</button>
          <a class="osa-notebook-open-tab" target="_blank" rel="noopener">Open in a new tab</a>
        </div>
      </div>
      <span class="osa-nb-guard" data-osa-guard tabindex="-1"></span>`;
    wireNotebookTabs(view);
    guardNotebookFrame(view);
    view.querySelector('.osa-notebook-retry').addEventListener('click', () => {
      const container = view.closest('.osa-chat-widget');
      if (!container) return;
      discardNotebookFrame();
      ensureNotebookFrame(container);
      renderLauncherIcons(container);
      // The fallback, and Try again with it, is gone: in the dialog focus goes to the
      // selected tab rather than to the inert page.
      if (hostMode === 'center') focusActiveView(container);
    });
    return view;
  }

  // Convert an already-rendered bubble widget into a capsule community's, in place:
  // the launcher and the panel's tabs. Called both right after creation
  // (CONFIG.launcher was already 'capsule', e.g. set via setConfig before init, or a
  // pop-out's preset) and again whenever the community config arrives with launcher:
  // capsule after the bubble was already built (the ordinary case:
  // fetchCommunityConfig resolves after createWidget). A no-op for every
  // bubble-mode widget, which is what keeps a bubble community's markup and computed
  // styles exactly as they were before this feature existed.
  //
  // A pop-out (fullscreen) has no launcher at all, so it gets the panel's tabs with
  // a strip under the header in place of the circles (#470). `osa-capsule` on the
  // container marks a capsule community's widget, with its tabs, in either; the
  // launcher itself is `.osa-launcher-capsule`, and only a page's widget has one.
  function applyLauncherMode(container) {
    if (CONFIG.launcher !== 'capsule' || container.classList.contains('osa-capsule')) return;

    const chatButton = container.querySelector('.osa-chat-button');
    if (!chatButton) return;

    if (!CONFIG.fullscreen) buildCapsuleLauncher(chatButton);

    // The panel: the header's two titles, and the chat and notebook views.
    const chatWindow = container.querySelector('.osa-chat-window');
    const header = chatWindow && chatWindow.querySelector('.osa-chat-header');
    const titleArea = header && header.querySelector('.osa-chat-title-area');
    if (titleArea) {
      const chatTitle = document.createElement('div');
      chatTitle.className = 'osa-ttl osa-ttl-chat';
      while (titleArea.firstChild) chatTitle.appendChild(titleArea.firstChild);
      const notebookTitle = document.createElement('div');
      notebookTitle.className = 'osa-ttl osa-ttl-notebook osa-ttl-off';
      notebookTitle.setAttribute('aria-hidden', 'true');
      notebookTitle.innerHTML = `
        <h3 class="osa-notebook-heading">Notebook</h3>
        <div class="osa-chat-status"><span class="osa-notebook-status-text"></span></div>`;
      titleArea.appendChild(chatTitle);
      titleArea.appendChild(notebookTitle);
    }
    if (header) {
      const views = document.createElement('div');
      views.className = 'osa-views';
      const chatView = document.createElement('div');
      chatView.className = 'osa-view osa-view-chat osa-view-on';
      // Everything between the header and the overlays is the chat's own.
      let node = header.nextElementSibling;
      while (node && !node.classList.contains('osa-settings-overlay')) {
        const next = node.nextElementSibling;
        chatView.appendChild(node);
        node = next;
      }
      views.appendChild(chatView);
      views.appendChild(buildNotebookView());
      header.after(views);
      if (CONFIG.fullscreen) header.after(buildTabStrip(container));
    }

    container.classList.add('osa-capsule', 'osa-tab-chat');

    renderLauncherIcons(container);
    positionIndicator(container);
    // The row and column layouts put the circles in different places.
    if (!CONFIG.fullscreen) {
      window.addEventListener('resize', () => {
        arrangeCapsule(container);
        positionIndicator(container);
      });
    }
    // The notebook tab's frame speaks through messages (#470). Only a capsule has
    // that frame, so only a capsule listens.
    window.addEventListener('message', handleNotebookMessage);
  }

  // The capsule's launcher (#436): moves the EXISTING .osa-chat-button node (its
  // listeners intact) into a new wrapper alongside two new icon buttons, rather
  // than rebuilding the widget's markup from scratch.
  function buildCapsuleLauncher(chatButton) {
    const capsule = document.createElement('div');
    capsule.className = 'osa-launcher-capsule';
    chatButton.parentNode.insertBefore(capsule, chatButton);

    const indicator = document.createElement('div');
    indicator.className = 'osa-capsule-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    const hpcButton = buildLauncherIcon('hpc', ICONS.hpc);
    const notebookButton = buildLauncherIcon('notebook', ICONS.notebook);
    notebookButton.insertAdjacentHTML('beforeend',
      '<svg class="osa-notebook-ring" viewBox="0 0 46 46" aria-hidden="true"><circle cx="23" cy="23" r="21.5"></circle></svg>');
    // DOM order is bottom-to-top / left-to-right: hpc, notebook, chat. A fixed
    // container anchored on the bottom and one side (right, or left under
    // osa-pos-left; never the top) grows away from that corner as hidden siblings
    // reveal, so the chat button, the one nearest the anchor, never moves regardless
    // of how many icons appear beside it.
    // This is also the Tab order (Tab follows DOM order, not visual position), and
    // it matches the visual order in the layouts anchored on the right: top-to-bottom
    // on desktop (HPC above notebook above chat) and left-to-right at 600px and under
    // (HPC, then notebook, then chat, reading toward the bubble). Keep the
    // appendChild calls in this order for that reason, not just habit. The one
    // layout it does not match, a row anchored on the left, is reordered by
    // arrangeCapsule. The indicator goes first and is drawn behind the three.
    capsule.appendChild(indicator);
    capsule.appendChild(hpcButton);
    capsule.appendChild(notebookButton);
    capsule.appendChild(chatButton);

    // The capsule's chat circle always shows the chat icon (a bubble opened before
    // the community config arrived swapped it for a close icon), and its tooltip
    // says what a click does while the panel is open.
    chatButton.innerHTML = ICONS.chat;
    const chatTooltip = document.createElement('span');
    chatTooltip.className = 'osa-icon-tooltip';
    chatTooltip.setAttribute('aria-hidden', 'true');
    chatButton.appendChild(chatTooltip);

    notebookButton.addEventListener('click', () => handleNotebookClick(notebookButton));
    // The HPC button has no click action (#436: coming soon everywhere); the
    // listener exists only so a click event never bubbles into anything else.
    hpcButton.addEventListener('click', () => {});
  }

  // Undo applyLauncherMode (#475): a load drawn from a remembered capsule whose
  // fresh config no longer asks for one goes back to the bubble's own markup, a
  // pop-out's tab strip included. The capsule's window listeners stay; with its
  // elements gone they find nothing.
  function revertLauncherMode(container) {
    if (!container.classList.contains('osa-capsule')) return;
    discardNotebookFrame();
    activeTab = 'chat';
    const capsule = container.querySelector('.osa-launcher-capsule');
    const chatButton = capsule && capsule.querySelector('.osa-chat-button');
    if (chatButton) {
      chatButton.removeAttribute('aria-pressed');
      chatButton.innerHTML = isOpen ? ICONS.close : ICONS.chat;
      chatButton.setAttribute('aria-label', isOpen ? 'Close chat' : 'Open chat');
      capsule.before(chatButton);
    }
    if (capsule) capsule.remove();
    const titleArea = container.querySelector('.osa-chat-title-area');
    const chatTitle = titleArea && titleArea.querySelector('.osa-ttl-chat');
    if (chatTitle) {
      while (chatTitle.firstChild) titleArea.insertBefore(chatTitle.firstChild, chatTitle);
      chatTitle.remove();
    }
    const notebookTitle = titleArea && titleArea.querySelector('.osa-ttl-notebook');
    if (notebookTitle) notebookTitle.remove();
    const strip = container.querySelector('.osa-tab-strip');
    if (strip) strip.remove();
    const views = container.querySelector('.osa-views');
    if (views) {
      const chatView = views.querySelector('.osa-view-chat');
      while (chatView && chatView.firstChild) views.before(chatView.firstChild);
      views.remove();
    }
    container.classList.remove('osa-capsule', 'osa-tab-chat', 'osa-tab-notebook');
    // The dialog's tab row goes back to its markup too: hidden, Chat selected, no panels.
    syncCenterTabs(container);
  }

  // Apply a setDataset(value) call: validates, stores the result (even before the
  // widget's DOM exists, so a call made before init() is applied once it does), and
  // re-renders if the capsule is already there. A different dataset, or one without
  // a Zarr copy any more, takes the notebook tab back to chat; its frame is replaced
  // the next time the tab opens (#470).
  const DATASET_TITLE_MAX = 200;
  function applySetDataset(value) {
    if (value === null) {
      currentDataset = null;
    } else if (value && typeof value === 'object') {
      if (!isValidDatasetId(value.id)) {
        console.warn('[OSA] setDataset: invalid dataset id, ignoring:', value.id);
        return;
      }
      // The dataset's title (E6.1) only completes the center-stage header's line, so a
      // bad one is dropped alone, as a bad subject or task is.
      let title;
      if (value.title !== undefined) {
        if (typeof value.title === 'string' && value.title.trim() && value.title.trim().length <= DATASET_TITLE_MAX) {
          title = value.title.trim();
        } else {
          console.warn(`[OSA] setDataset: invalid title (a string of 1 to ${DATASET_TITLE_MAX} characters), dropping it:`, value.title);
        }
      }
      let zarr;
      if (value.zarr === true || value.zarr === false || value.zarr === undefined) {
        zarr = value.zarr;
      } else {
        console.warn('[OSA] setDataset: invalid zarr value, ignoring:', value.zarr);
        return;
      }
      // subject and task only fill question blanks (#477), so a bad one is dropped
      // alone: refusing the whole call would keep the previous dataset on screen, and
      // with it the notebook icon, for a mistake in a fact that gates nothing.
      const facts = {};
      for (const fact of ['subject', 'task']) {
        if (value[fact] === undefined) continue;
        if (isValidBidsLabel(value[fact])) {
          facts[fact] = value[fact];
        } else {
          console.warn(`[OSA] setDataset: invalid ${fact} label, dropping it:`, value[fact]);
        }
      }
      currentDataset = { id: value.id, title, zarr, subject: facts.subject, task: facts.task };
    } else {
      console.warn('[OSA] setDataset: invalid value, ignoring:', value);
      return;
    }
    const container = document.querySelector('.osa-chat-widget');
    if (!container) return;
    // Stale: the dataset on screen can no longer open a notebook (null, or no Zarr
    // copy), or it is a different dataset from the one the frame was made for.
    const stale = !!notebookEmbed.frame &&
      (!isNotebookAvailable() || notebookEmbed.datasetId !== currentDataset?.id);
    if (stale) {
      discardNotebookFrame();
      if (activeTab === 'notebook') setTab(container, isNotebookAvailable() ? 'notebook' : 'chat');
    } else if (activeTab === 'notebook' && !isNotebookAvailable()) {
      setTab(container, 'chat');
    }
    renderNotebookStatus(container);
    renderLauncherIcons(container);
    if (container.querySelector('.osa-suggestions')) renderSuggestions(container);
    renderCenterStart(container);
    forwardDatasetToPopout();
    evaluateContextSwitch();
  }

  // An open pop-out has no host page of its own to call setDataset, so it is told
  // the dataset on screen when it opens (window.__OSA_DATASET__, in openPopout) and
  // again whenever the host page names another, as applyColorSchemeEverywhere does
  // for the color scheme (#477: its suggestions are about the dataset). A pop-out
  // whose script is still loading has no API yet, and its init() reads the preset,
  // over anything its API was told first, so the preset is kept current too.
  function forwardDatasetToPopout() {
    if (!chatPopup || chatPopup.closed) return;
    let popupWidget = null;
    let dataset;
    try {
      // The pop-out's own copy, for its preset and its API alike, as openPopout's.
      dataset = toPopupRealm(chatPopup, currentDataset);
      chatPopup.__OSA_DATASET__ = dataset;
      popupWidget = chatPopup.OSAChatWidget;
    } catch (e) {
      console.warn('[OSA] Could not reach the pop-out to pass the dataset on:', e);
      return;
    }
    if (!popupWidget || typeof popupWidget.setDataset !== 'function') return;
    try {
      popupWidget.setDataset(dataset);
    } catch (e) {
      console.error('[OSA] The pop-out failed to apply the dataset:', e);
    }
  }

  // BEGIN copy-text. The one way the widget copies text (#491, #665): reply code
  // blocks, the whole-reply copy, the run card, the run gate and the error reference
  // all go through copyCodeFromButton. It is a block of its own, between these markers,
  // so a test can read it out of the shipped source; it uses ICONS, the document and
  // the navigator, and nothing else of the widget.
  //
  // Put text on the clipboard: the Clipboard API first, then, where the page may not
  // use it (an insecure page, a frame without clipboard-write, a browser that
  // refuses), the older copy command on a hidden textarea. Resolves true or false;
  // never throws and never opens a dialog.
  async function writeClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        console.warn('[OSA] The browser refused the clipboard; trying the copy command instead:', (err && err.name) || err);
      }
    }
    return copyWithCommand(text);
  }

  // The copy command, on a textarea off screen, focus handed back afterward.
  // False where the command is gone or refused.
  function copyWithCommand(text) {
    if (typeof document.execCommand !== 'function' || !document.body) return false;
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '-9999px';
    area.style.opacity = '0';
    const focused = document.activeElement;
    document.body.appendChild(area);
    area.focus();
    area.select();
    let copied = false;
    try {
      copied = document.execCommand('copy') === true;
    } catch (err) {
      console.warn('[OSA] The copy command failed:', (err && err.message) || err);
    } finally {
      area.remove();
      if (focused && typeof focused.focus === 'function') focused.focus();
    }
    return copied;
  }

  function isApplePlatform() {
    const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
    return /Mac|iPhone|iPad|iPod/i.test(platform);
  }

  // How long "Copied" shows on a code block's bar.
  const CODE_COPIED_MS = 2000;

  // Where a refused "Copy error" selects: a block holding exactly the text the button
  // promised (the type, the message and the failing line), since the error as drawn
  // splits those across two places. Built only when the copy is refused (copyCodeFromButton
  // calls for it then), and kept until the card redraws.
  function errorFallbackFor(card, text) {
    let pre = card.querySelector('.osa-run-card-error-fallback');
    if (!pre) {
      pre = document.createElement('pre');
      pre.className = 'osa-execution-output osa-run-card-error-fallback';
      pre.tabIndex = 0;
      pre.setAttribute('role', 'group');
      pre.setAttribute('aria-label', 'The error, to copy');
      const actions = card.querySelector('.osa-run-card-actions');
      if (actions) actions.insertAdjacentElement('afterend', pre);
      else card.appendChild(pre);
    }
    pre.textContent = text;
    return pre;
  }

  // A reply message's source, to select when the copy is refused: the reply the
  // button promised ("Copy as markdown"), not the page text as drawn. Built only then,
  // and kept until the message redraws.
  function replyFallbackFor(messageEl, text) {
    let pre = messageEl.querySelector('.osa-message-copy-fallback');
    if (!pre) {
      pre = document.createElement('pre');
      pre.className = 'osa-execution-output osa-message-copy-fallback';
      pre.tabIndex = 0;
      pre.setAttribute('role', 'group');
      pre.setAttribute('aria-label', 'The reply as markdown, to copy');
      const content = messageEl.querySelector('.osa-message-content');
      if (content) content.insertAdjacentElement('afterend', pre);
      else messageEl.appendChild(pre);
    }
    pre.textContent = text;
    return pre;
  }

  // Where a refused copy says so when the button is not in a run card's code block
  // (which has a status line of its own): a plain line made when first needed, next to
  // what was selected: right after the reply's code block for that block's button, after
  // the message header for the whole reply, inside the error reference for its button.
  // It is not a live region (a redraw would make the conversation say it again): the
  // widget's one status announcer says it.
  function copyNoteFor(home, button) {
    const pre = button.closest('pre');
    if (pre && home.contains(pre)) {
      const next = pre.nextElementSibling;
      if (next && next.classList.contains('osa-copy-status')) return next;
      const note = document.createElement('div');
      note.className = 'osa-copy-status';
      pre.insertAdjacentElement('afterend', note);
      return note;
    }
    let note = Array.from(home.children).find((child) => child.classList.contains('osa-copy-status'));
    if (!note) {
      note = document.createElement(home.classList.contains('osa-error-reference') ? 'span' : 'div');
      note.className = 'osa-copy-status';
      const header = home.querySelector('.osa-message-header');
      if (header) header.insertAdjacentElement('afterend', note);
      else home.appendChild(note);
    }
    return note;
  }

  // The "Copied" timer of each button, so a second copy inside the wait restarts it
  // instead of being cut short by the first one's.
  const copiedTimers = new WeakMap();

  // Copy (#491, #665): the exact text, never the highlighted page text, onto the
  // clipboard, and "Copied" said twice: on the button, and to a screen reader. A run
  // card's buttons are worded ("Copy code", "Copy error": data-copy-label) and say
  // "Copied" in place of their words, and the icon buttons of the gate and of a failed
  // run's code swap to a check; in a code block both say it in the block's status line
  // (a live region). Any other icon button (a reply's code block, the whole reply, the
  // error reference) swaps to a check with "Copied" beside it, and the widget's status
  // announcer says it. Where the browser allows neither way to copy, the text is
  // selected in place and a line names the keys that copy it, since nothing the page
  // can do will: for a run's code, the code is opened first; `selectable` is what to
  // select instead (an element, or a function that makes one, called only when the copy
  // is refused).
  async function copyCodeFromButton(button, code, selectable = null) {
    const block = button.closest('.osa-code-block');
    const blockStatus = block && block.querySelector('.osa-code-status');
    const widgetEl = button.closest('.osa-chat-widget');
    const announcer = widgetEl && widgetEl.querySelector('.osa-status-announcer');
    const home = button.closest('.osa-message, .osa-error-reference');
    const label = button.getAttribute('data-copy-label');
    const say = (text) => {
      const live = blockStatus || announcer;
      if (!live) return;
      if (live.textContent !== text) {
        live.textContent = text;
        return;
      }
      // The same words again (a second copy inside the wait): a live region only speaks a
      // change, so clear it and set it on the next turn.
      live.textContent = '';
      setTimeout(() => { live.textContent = text; }, 0);
    };
    const unsay = (text) => {
      const live = blockStatus || announcer;
      if (live && live.textContent === text) live.textContent = '';
    };
    // A new copy takes away every refusal line this message (or reference) is showing.
    if (!blockStatus && home) home.querySelectorAll('.osa-copy-status').forEach((note) => { note.textContent = ''; });
    if (await writeClipboard(code)) {
      button.classList.add('copied');
      if (label) {
        button.classList.add('osa-run-card-copied');
        button.textContent = 'Copied';
      } else {
        button.innerHTML = ICONS.check + (block ? '' : '<span class="osa-copied-text">Copied</span>');
      }
      say('Copied');
      clearTimeout(copiedTimers.get(button));
      copiedTimers.set(button, setTimeout(() => {
        copiedTimers.delete(button);
        button.classList.remove('copied', 'osa-run-card-copied');
        if (label) button.textContent = label;
        else button.innerHTML = ICONS.copy;
        unsay('Copied');
      }, CODE_COPIED_MS));
      return true;
    }
    const toggle = block && block.querySelector('.osa-run-card-code-toggle');
    if (!selectable && toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    const enclosingPre = button.closest('pre');
    const codeElement = (typeof selectable === 'function' ? selectable() : selectable) ||
      (block && block.querySelector('pre code')) ||
      (enclosingPre && enclosingPre.querySelector('code'));
    let selected = false;
    if (codeElement && typeof window.getSelection === 'function') {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(codeElement);
      selection.removeAllRanges();
      selection.addRange(range);
      selected = true;
    }
    const keys = `${isApplePlatform() ? 'Cmd' : 'Ctrl'}+C`;
    const prompt = selected
      ? `This page cannot copy for you: the ${selectable || !block ? 'text' : 'code'} is selected, so press ${keys}`
      : `This page cannot copy for you: select the ${selectable || !block ? 'text' : 'code'} yourself, then press ${keys}`;
    if (blockStatus) blockStatus.classList.remove('osa-code-status-quiet');
    else if (home) copyNoteFor(home, button).textContent = prompt;
    say(prompt);
    return false;
  }
  // END copy-text

  // Hand the reader a file built in the page (#491), as the workspace export
  // does: a Blob's address on a link with `download`, clicked, and the address
  // freed once the download has had a chance to start, since revoking it at once
  // can cancel the download itself. A variable, not a constant, only so the
  // test hooks can shorten the wait.
  let SAVE_FILE_REVOKE_MS = 5000;

  function saveFile(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), SAVE_FILE_REVOKE_MS);
  }

  // Generate unique ID for code blocks
  let codeBlockId = 0;
  function getCodeBlockId() {
    return 'osa-code-' + (++codeBlockId);
  }

  // Render inline markdown (code, bold, italic, links, image references, plain URLs,
  // citation markers)
  // citationsByMarker: optional {"1": {source, title, cited_text}, ...} map.
  // When provided, a bare "[1]" (not followed by "(", so it never collides
  // with a real markdown link) whose number is a known marker renders as a
  // superscript link to its source; any other "[n]" is left as plain text.
  // options.figureAbove (#666): true when the reply's message has a run figure, so an
  // image reference can point to it ("figure above"); otherwise it shows its alt text only.
  function renderInlineMarkdown(text, citationsByMarker, options) {
    if (!text) return '';
    const figureAbove = Boolean(options && options.figureAbove);

    // An image reference, "![alt](address)": the address may hold one level of balanced
    // parentheses ("y_(1).png"). A link whose text holds image references is the linked
    // badge "[![alt](img)](link)"; its text may hold plain characters and those references.
    const IMAGE_REFERENCE = /!\[([^\]]*)\]\(((?:[^()]|\([^()]*\))+)\)/;
    const LINK_WITH_IMAGES = /\[((?:[^\[\]]|!\[[^\]]*\]\((?:[^()]|\([^()]*\))+\))+)\]\(([^)]+)\)/;

    // Code spans are lifted out before anything else is matched, so what is inside
    // one is never read as markup and an italic, bold or link match that starts
    // earlier in the run cannot swallow a later span: "Use *.set or `*.fdt` files"
    // has one span and no emphasis. Each span stays in the run as a placeholder, is
    // put back as <code> where the run's text is output, and as its own backticks
    // where the run's text is an address. Code inside bold, italic or a link's
    // text therefore renders too. The placeholder's brackets are private-use
    // characters; any already in the text are replaced first, so text cannot
    // forge a placeholder.
    const codeSpans = [];
    const spanOpen = String.fromCharCode(0xE000);
    const spanClose = String.fromCharCode(0xE001);
    const placeholder = new RegExp(spanOpen + '(\\d+)' + spanClose, 'g');
    const lifted = String(text)
      .split(spanOpen).join(String.fromCharCode(0xFFFD))
      .split(spanClose).join(String.fromCharCode(0xFFFD))
      .replace(/`([^`]+)`/g, (match, code) => {
        codeSpans.push(code);
        return spanOpen + (codeSpans.length - 1) + spanClose;
      });
    const withRawCode = (raw) => raw.replace(placeholder, (match, index) => '`' + codeSpans[index] + '`');
    const escapeRun = (raw) => escapeHtml(raw).replace(placeholder, (match, index) => '<code>' + escapeHtml(codeSpans[index]) + '</code>');

    // One run of text, rendered. Bold and italic render their content through this
    // again (#666), so a link, a code span or an image reference inside them renders
    // too; the code spans are the ones lifted above, and every href goes through
    // isSafeUrl wherever it is written.
    // An image reference: a span, escaped, never an img and never the address. The pointer to
    // the run's figure is added only where `withHint` (not inside a link, where it would
    // read as part of the link).
    const imageReference = (rawAlt, withHint) => {
      const alt = escapeRun(rawAlt.trim());
      const hint = withHint && figureAbove
        ? '<span class="osa-image-hint">' + (alt ? ' (see the figure above)' : '(see the figure above)') + '</span>'
        : '';
      return alt || hint ? '<span class="osa-image-reference">' + alt + hint + '</span>' : '';
    };

    // A link's text, which may hold image references (a badge that is a link):
    // "[![badge](https://img/b.svg)](https://link)". Each reference becomes its alt text;
    // the rest is escaped as it always was.
    const renderLinkText = (linkText) => {
      let html = '';
      let last = 0;
      for (const image of linkText.matchAll(new RegExp(IMAGE_REFERENCE.source, 'g'))) {
        html += escapeRun(linkText.substring(last, image.index)) + imageReference(image[1], false);
        last = image.index + image[0].length;
      }
      return html + escapeRun(linkText.substring(last));
    };

    const renderRun = (run) => {
      let remaining = run;
      let result = '';

      while (remaining.length > 0) {
        const boldMatch = remaining.match(/\*\*(.+?)\*\*/);
        const italicMatch = remaining.match(/(?<!\*)\*([^*]+)\*(?!\*)/);
        const imageMatch = remaining.match(IMAGE_REFERENCE);
        const linkMatch = remaining.match(LINK_WITH_IMAGES);
        const urlMatch = remaining.match(/(?<!\]\()(https?:\/\/[^\s\)]+)/);
        let citationMatch = null;
        if (citationsByMarker) {
          // Scan every bracketed number, not just the first: prose of its own
          // like "see item [42]" must not hide a real marker later in the same
          // run. Matching only the first would leave that marker unlinked, and
          // if nothing else matched either, the rest of the run would be
          // emitted as plain text and the loop would exit.
          for (const candidate of remaining.matchAll(/\[(\d+)\](?!\()/g)) {
            if (citationsByMarker[candidate[1]]) {
              citationMatch = candidate;
              break;
            }
          }
        }

        const boldIndex = boldMatch ? remaining.indexOf(boldMatch[0]) : -1;
        const italicIndex = italicMatch ? remaining.indexOf(italicMatch[0]) : -1;
        const imageIndex = imageMatch ? remaining.indexOf(imageMatch[0]) : -1;
        const linkIndex = linkMatch ? remaining.indexOf(linkMatch[0]) : -1;
        const urlIndex = urlMatch ? remaining.indexOf(urlMatch[0]) : -1;
        const citationIndex = citationMatch ? citationMatch.index : -1;

        const indices = [boldIndex, italicIndex, imageIndex, linkIndex, urlIndex, citationIndex].filter(i => i !== -1);
        if (indices.length === 0) {
          result += escapeRun(remaining);
          break;
        }
        const minIndex = Math.min(...indices);

        if (minIndex === boldIndex && boldMatch) {
          if (boldIndex > 0) result += escapeRun(remaining.substring(0, boldIndex));
          result += '<strong>' + renderRun(boldMatch[1]) + '</strong>';
          remaining = remaining.substring(boldIndex + boldMatch[0].length);
        } else if (minIndex === italicIndex && italicMatch) {
          if (italicIndex > 0) result += escapeRun(remaining.substring(0, italicIndex));
          result += '<em>' + renderRun(italicMatch[1]) + '</em>';
          remaining = remaining.substring(italicIndex + italicMatch[0].length);
        } else if (minIndex === imageIndex && imageMatch) {
          if (imageIndex > 0) result += escapeRun(remaining.substring(0, imageIndex));
          // The widget never loads an image a reply names: a model-written address is
          // somebody else's server. The alt text stands in, with a pointer to the run's own
          // figure when the message has one.
          result += imageReference(imageMatch[1], true);
          remaining = remaining.substring(imageIndex + imageMatch[0].length);
        } else if (minIndex === linkIndex && linkMatch && linkIndex > 0 && remaining[linkIndex - 1] === '!') {
          // An image reference IMAGE_REFERENCE could not parse (an address nested deeper than
          // one level of parentheses): still never a link and never a "!". Drop the "!", show
          // the alt text, and skip the whole address by balancing its parentheses.
          result += escapeRun(remaining.substring(0, linkIndex - 1));
          result += imageReference(linkMatch[1], true);
          let end = linkIndex + linkMatch[0].length;
          let depth = 1;
          for (let i = linkIndex + linkMatch[1].length + 3; i < remaining.length; i++) {
            if (remaining[i] === '(') depth++;
            else if (remaining[i] === ')' && --depth === 0) { end = i + 1; break; }
          }
          remaining = remaining.substring(end);
        } else if (minIndex === linkIndex && linkMatch) {
          if (linkIndex > 0) result += escapeRun(remaining.substring(0, linkIndex));
          // Validate URL to prevent javascript: XSS
          const linkUrl = withRawCode(linkMatch[2]);
          if (isSafeUrl(linkUrl)) {
            result += '<a href="' + escapeHtml(linkUrl) + '" target="_blank" rel="noopener noreferrer">' + renderLinkText(linkMatch[1]) + '</a>';
          } else {
            result += renderLinkText(linkMatch[1]); // Just show text, no link
          }
          remaining = remaining.substring(linkIndex + linkMatch[0].length);
        } else if (minIndex === urlIndex && urlMatch) {
          if (urlIndex > 0) result += escapeRun(remaining.substring(0, urlIndex));
          // Plain URLs are already validated by regex to start with https?://
          const plainUrl = withRawCode(urlMatch[0]);
          result += '<a href="' + escapeHtml(plainUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(plainUrl) + '</a>';
          remaining = remaining.substring(urlIndex + urlMatch[0].length);
        } else if (minIndex === citationIndex && citationMatch) {
          if (citationIndex > 0) result += escapeRun(remaining.substring(0, citationIndex));
          const citation = citationsByMarker[citationMatch[1]];
          const label = escapeHtml(citationMatch[1]);
          if (isSafeUrl(citation.source)) {
            // Every attribute value here is escaped inline rather than via a
            // pre-escaped local, so the "attribute values go through escapeHtml"
            // check in tests/test_frontend/test_widget_drift.py can stay literal.
            result += '<sup class="osa-citation"><a href="' + escapeHtml(citation.source) +
              '" target="_blank" rel="noopener noreferrer" title="' +
              escapeHtml(citation.cited_text || citation.title || '') + '">[' + label + ']</a></sup>';
          } else {
            result += '<sup class="osa-citation">[' + label + ']</sup>';
          }
          remaining = remaining.substring(citationIndex + citationMatch[0].length);
        }
      }

      return result;
    };

    return renderRun(lifted);
  }

  // Full markdown to HTML converter
  function markdownToHtml(text, citationsByMarker, options) {
    if (!text) return '';

    const lines = text.split('\n');
    let result = '';
    let inCodeBlock = false;
    let codeBlockContent = [];
    let inTable = false;
    let tableRows = [];
    let currentList = [];
    let currentListType = null; // 'ul' or 'ol'

    const flushList = () => {
      if (currentList.length > 0 && currentListType) {
        result += '<' + currentListType + '>' + currentList.join('') + '</' + currentListType + '>';
        currentList = [];
        currentListType = null;
      }
    };

    const flushTable = () => {
      if (tableRows.length > 0) {
        let tableHtml = '<div class="osa-table-wrapper"><table class="osa-table">';
        tableRows.forEach((row, idx) => {
          const cells = row.split('|').filter(c => c.trim() !== '');
          // Skip separator row (contains only dashes and colons)
          if (cells.every(c => /^[\s\-:]+$/.test(c))) return;
          const tag = idx === 0 ? 'th' : 'td';
          tableHtml += '<tr>';
          cells.forEach(cell => {
            tableHtml += '<' + tag + '>' + renderInlineMarkdown(cell.trim(), citationsByMarker, options) + '</' + tag + '>';
          });
          tableHtml += '</tr>';
        });
        tableHtml += '</table></div>';
        result += tableHtml;
        tableRows = [];
        inTable = false;
      }
    };

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx];

      // Handle code blocks
      if (line.trim().startsWith('```')) {
        if (inCodeBlock) {
          const codeContent = codeBlockContent.join('\n');
          const blockId = getCodeBlockId();
          result += '<pre data-code-id="' + blockId + '"><button type="button" class="osa-copy-btn" data-copy-target="' + blockId + '" title="Copy code" aria-label="Copy code">' + ICONS.copy + '</button><code>' + escapeHtml(codeContent) + '</code></pre>';
          codeBlockContent = [];
          inCodeBlock = false;
        } else {
          flushList();
          flushTable();
          inCodeBlock = true;
        }
        continue;
      }

      if (inCodeBlock) {
        codeBlockContent.push(line);
        continue;
      }

      // Handle tables (lines with | characters)
      if (line.includes('|') && (line.trim().startsWith('|') || line.match(/\|.*\|/))) {
        flushList();
        inTable = true;
        tableRows.push(line);
        continue;
      } else if (inTable) {
        flushTable();
      }

      // Handle horizontal rules
      if (/^[-*_]{3,}\s*$/.test(line.trim())) {
        flushList();
        flushTable();
        result += '<hr>';
        continue;
      }

      // Handle headers
      const headerMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headerMatch) {
        flushList();
        const level = headerMatch[1].length;
        result += '<h' + level + '>' + renderInlineMarkdown(headerMatch[2], citationsByMarker, options) + '</h' + level + '>';
        continue;
      }

      // Handle bullet points (* item or - item). Indented items (nested
      // lists) are flattened into the current list rather than falling
      // through to a paragraph that shows a literal "*".
      const bulletMatch = line.match(/^\s*[\*\-]\s+(.+)$/);
      if (bulletMatch) {
        if (currentListType !== 'ul') flushList();
        currentListType = 'ul';
        currentList.push('<li>' + renderInlineMarkdown(bulletMatch[1], citationsByMarker, options) + '</li>');
        continue;
      }

      // Handle numbered lists
      const numberedMatch = line.match(/^\s*\d+\.\s+(.+)$/);
      if (numberedMatch) {
        if (currentListType !== 'ol') flushList();
        currentListType = 'ol';
        currentList.push('<li>' + renderInlineMarkdown(numberedMatch[1], citationsByMarker, options) + '</li>');
        continue;
      }

      flushList();

      if (line.trim()) {
        result += '<p>' + renderInlineMarkdown(line, citationsByMarker, options) + '</p>';
      }
    }

    // Flush any remaining content
    flushList();
    flushTable();
    if (inCodeBlock && codeBlockContent.length > 0) {
      const codeContent = codeBlockContent.join('\n');
      const blockId = getCodeBlockId();
      result += '<pre data-code-id="' + blockId + '"><button type="button" class="osa-copy-btn" data-copy-target="' + blockId + '" title="Copy code" aria-label="Copy code">' + ICONS.copy + '</button><code>' + escapeHtml(codeContent) + '</code></pre>';
    }

    // Nothing rendered (a reply that is only an opening fence): the text still goes into
    // innerHTML, so it is escaped, never returned as markup.
    return result || escapeHtml(text);
  }

  // Validate message structure for security
  function isValidMessage(msg) {
    return msg &&
      typeof msg === 'object' &&
      typeof msg.role === 'string' &&
      (msg.role === 'user' || msg.role === 'assistant') &&
      typeof msg.content === 'string' &&
      msg.content.length <= 100000; // Prevent DoS; the server keeps a reply up to this long
  }

  // Older history entries may not have citations, and corrupted storage can
  // contain a non-array value. Normalize the optional field before rendering
  // so a malformed saved reply cannot crash widget initialization.
  function normalizePersistedMessage(msg) {
    if (!isValidMessage(msg)) return null;
    if (msg.role !== 'assistant') {
      // `seeded` is the mark of an assistant message only.
      const { dataset, seeded, ...rest } = msg;
      return isValidDatasetId(dataset) ? { ...rest, dataset } : rest;
    }
    // The cut-off mark is kept only as the boolean the widget writes, and the server's
    // words for it only as a bounded string.
    const { cutOff, cutOffMessage, usage, handover, mode, _handoverOpen, plan, seeded, ...rest } = msg;
    const storedPlan = normalizePersistedPlan(plan);
    const cleanedUsage = cleanUsage(usage);
    const cleanedHandover = normalizeHandover(handover);
    const cleanedMode = normalizeReplyMode(mode);
    return {
      ...rest,
      ...(seeded === true ? { seeded: true } : {}),
      ...(cleanedUsage ? { usage: cleanedUsage } : {}),
      ...(cleanedHandover ? { handover: cleanedHandover } : {}),
      ...(cleanedMode ? { mode: cleanedMode } : {}),
      ...(cutOff === true ? { cutOff: true } : {}),
      ...(cutOff === true && typeof cutOffMessage === 'string' && cutOffMessage
        ? { cutOffMessage: cutOffMessage.slice(0, CUT_OFF_MESSAGE_LIMIT) }
        : {}),
      citations: Array.isArray(msg.citations)
        ? msg.citations.filter((citation) => citation && typeof citation === 'object'
          && !Array.isArray(citation)
          && Number.isInteger(citation.marker)
          && citation.marker > 0
          && typeof citation.source === 'string')
        : [],
      executions: normalizePersistedExecutions(msg.executions),
      ...(storedPlan ? { plan: storedPlan } : {}),
    };
  }

  // A reply's browser runs, as stored: the fields executionRecord writes, as
  // strings, bounded, and never images (see executionRecord). How many figures the
  // run drew is kept, as `figureCount` (only when there were some), so a restored
  // chat knows to read them back from the workspace (hydrateFigures).
  function normalizePersistedExecutions(executions) {
    if (!Array.isArray(executions)) return [];
    return executions
      .filter((run) => run && typeof run === 'object' && !Array.isArray(run))
      .slice(0, MAX_BROWSER_RUNS_PER_REPLY)
      .map((run) => {
        const figureCount = normalizeFigureCount(run.figureCount);
        const heapMb = normalizeHeapMb(run.heapMb);
        return {
          callId: clipField(run.callId, 'callId'),
          tool: clipField(run.tool, 'tool'),
          description: clipField(run.description, 'description'),
          code: clipField(run.code, 'code'),
          status: clipField(run.status, 'status'),
          stdout: clipField(run.stdout, 'stdout'),
          stderr: clipField(run.stderr, 'stderr'),
          traceback: clipField(run.traceback, 'traceback'),
          images: [],
          ...(figureCount > 0 ? { figureCount } : {}),
          // Whether the READER ran this themselves (runLocal), not the
          // assistant: always a real boolean, never left undefined, so a run
          // read back from storage renders identically to one just produced.
          local: run.local === true,
          workspaceNote: clipField(run.workspaceNote, 'workspaceNote'),
          ...(heapMb ? { heapMb, budgetMb: normalizeMemoryBudget(run.budgetMb) } : {}),
          ...(heapMb && normalizeHeapMb(run.heapBeforeMb) ? { heapBeforeMb: normalizeHeapMb(run.heapBeforeMb) } : {}),
          ...normalizePlanRunFields(run),
        };
      });
  }

  // The most figures a run keeps: the server's own cap on a result's images
  // (MAX_IMAGES in osa-output.js, which the widget cannot import).
  const MAX_FIGURES_PER_RUN = 3;

  // A stored heap size in MB (E5.1): a whole number from 1 to MAX_HEAP_MB, else null. The
  // limit is osa-memory.js's MAX_HEAP_MB, which a restored chat needs before the bundle
  // has loaded; test-widget-memory-budget.js holds the two to each other.
  const MAX_HEAP_MB = 4096;
  function normalizeHeapMb(value) {
    return Number.isInteger(value) && value >= 1 ? Math.min(value, MAX_HEAP_MB) : null;
  }

  // A stored figure count: a whole number from 0 to MAX_FIGURES_PER_RUN, else 0.
  function normalizeFigureCount(value) {
    return Number.isInteger(value) && value > 0 ? Math.min(value, MAX_FIGURES_PER_RUN) : 0;
  }

  // Older widget versions persisted citation markers at the stream delta
  // boundary (for example, "ru[1]nica"). Move only markers that belong to a
  // known citation, leaving unknown bracketed numbers and Markdown links
  // alone. New responses are normalized by the backend before this code runs;
  // this is a one-time repair for replies already in browser storage.
  function migrateLegacyCitationMarkers(content, citations) {
    if (typeof content !== 'string' || !content || !Array.isArray(citations) || !citations.length) {
      return content;
    }

    const knownMarkers = new Set(
      citations.map((citation) => String(citation.marker))
    );
    const markerPattern = /\[(\d+)\](?!\()/g;
    const sentenceEndAtEnd = /[.!?](?:\]\([^\)\n]*\)|["'”’)\]`*_])*$/;
    const sentenceEnd = /[.!?](?:\]\([^\)\n]*\)|["'”’)\]`*_])*(?=\s|$)/g;
    const blockBoundary = /\n[ \t]*(?:(?:[-*+]\s+)|(?:\d+[.)]\s+)|(?:#{1,6}\s+)|(?:>\s+)|(?:```)|(?:\n))/g;
    const markers = [];
    let match;

    const isInsideInlineCode = (position) => {
      let backtickCount = 0;
      let escaped = false;
      for (const character of content.slice(0, position)) {
        if (character === '`' && !escaped) backtickCount += 1;
        escaped = character === '\\' && !escaped;
        if (character !== '\\') escaped = false;
      }
      return backtickCount % 2 === 1;
    };

    while ((match = markerPattern.exec(content)) !== null) {
      if (knownMarkers.has(match[1]) && !isInsideInlineCode(match.index)) {
        markers.push({
          start: match.index,
          end: markerPattern.lastIndex,
          marker: match[1],
        });
      }
    }
    if (!markers.length) return content;

    const moves = [];
    for (const marker of markers) {
      const prefix = content.slice(0, marker.start).trimEnd();
      if (sentenceEndAtEnd.test(prefix)) continue;

      // A code-style index such as arr[1] is only exempted from migration
      // when it is actually marked as code (inline backticks, checked via
      // isInsideInlineCode above). A bare word immediately before [n] with
      // no other signal is indistinguishable from a real, unlinked citation
      // marker (e.g. "the documentation[1] explains"), so it is not treated
      // as code here; wrap array-index-style text in backticks to preserve it.

      sentenceEnd.lastIndex = marker.end;
      const sentence = sentenceEnd.exec(content);
      blockBoundary.lastIndex = marker.end;
      const block = blockBoundary.exec(content);
      const boundary = block && (!sentence || block.index < sentence.index) ? block : sentence;
      moves.push({
        marker: `[${marker.marker}]`,
        start: marker.start,
        end: marker.end,
        target: boundary
          ? (boundary === block ? boundary.index : boundary.index + boundary[0].length)
          : content.length,
      });
    }
    if (!moves.length) return content;

    const insertions = new Map();
    for (const move of moves) {
      const atTarget = insertions.get(move.target) || [];
      atTarget.push(move.marker);
      insertions.set(move.target, atTarget);
    }

    // Rebuild against the original positions so multiple markers can share a
    // sentence end without disturbing one another's offsets.
    const removals = new Set(moves.flatMap((move) => {
      const positions = [];
      for (let index = move.start; index < move.end; index += 1) positions.push(index);
      const lineStart = content.lastIndexOf('\n', move.start - 1) + 1;
      const linePrefix = content.slice(lineStart, move.start);
      const isListIndent = /^\s*(?:[-*+]\s+|\d+[.)]\s+)$/.test(linePrefix);
      if (!isListIndent) {
        for (let index = move.start - 1; index >= lineStart && /[ \t]/.test(content[index]); index -= 1) {
          positions.push(index);
        }
      }
      return positions;
    }));
    let cleaned = '';
    for (let index = 0; index <= content.length; index += 1) {
      const values = insertions.get(index);
      if (values) cleaned += values.join('');
      if (index < content.length && !removals.has(index)) cleaned += content[index];
    }
    return cleaned;
  }

  // Load chat history from localStorage: the active conversation becomes the
  // working copy (`messages`, `sessionId`). Returns whether the stored record
  // should be written back now (a migration or a repair).
  function loadHistory() {
    let historyLoadFailed = false;
    let historyNeedsSave = false;
    // Whatever the outcome, no active conversation means an empty working copy.
    messages = [];
    sessionId = null;
    serverConfirmedAt = null;
    activeConversation = null;
    try {
      const { read: result } = readStoredHistoryRecord();
      if (result.kind === 'unreadable') {
        historyLoadFailed = true;
        if (result.reason === 'newer') {
          // Written by a newer widget: leave it exactly as it is.
          queuePendingNotice('Saved chat history was written by a newer version of this widget, so it was left untouched and this chat will not be saved.');
        } else {
          queuePendingNotice(unreadableHistoryNotice());
        }
      } else {
        historyNeedsSave = result.needsSave;
        const active = result.envelope.conversations.find((c) => c.id === result.envelope.activeId);
        if (active) {
          messages = active.messages;
          sessionId = active.sessionId;
          activeConversation = { id: active.id, context: active.context, createdAt: active.createdAt };
        }
        if (result.dropped > 0) console.warn('Some chat messages were invalid and filtered out');
      }
    } catch (e) {
      console.error('Failed to load chat history:', e);
      historyLoadFailed = true;
      // Storage that cannot be read at all; an unreadable record is reported above.
      queuePendingNotice('Saved chat history is corrupted and could not be loaded.');
    }
    if (messages.length === 0) {
      messages = [{ role: 'assistant', content: CONFIG.initialMessage }];
    }
    if (!activeConversation) beginConversation(null);
    // A read/parse failure must never trigger a write: preserving the
    // existing storage value is safer than replacing it with the greeting.
    return !historyLoadFailed && historyNeedsSave;
  }

  // The identity of a new, empty working copy.
  function beginConversation(context) {
    activeConversation = {
      id: newConversationId(),
      context: normalizeConversationContext(context),
      createdAt: Date.now(),
    };
  }

  // Where a copy of a record the widget could not read is kept before the first
  // save replaces it.
  function unreadableHistoryKey() {
    return `${CONFIG.storageKey}-unreadable`;
  }

  function unreadableHistoryNotice() {
    return 'Saved chat history is corrupted and could not be loaded. '
      + `It is left as it is until your next message is saved, then replaced; a copy is kept in browser storage under "${unreadableHistoryKey()}" when there is room.`;
  }

  // The stored record: {raw, record, read}. `raw` is the stored string (null when
  // there is none), `record` its parsed JSON, and `read` what readConversationStore
  // makes of it, the one place that decides what is unreadable. A string that is not
  // JSON reads as unreadable, reason 'damaged', with a null `record`. A storage that
  // cannot be read at all throws.
  function readStoredHistoryRecord() {
    const raw = localStorage.getItem(CONFIG.storageKey);
    if (!raw) return { raw: null, record: null, read: readConversationStore(null, Date.now()) };
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return {
        raw,
        record: null,
        read: { kind: 'unreadable', reason: 'damaged', envelope: null, needsSave: false, dropped: 0 },
      };
    }
    return { raw, record, read: readConversationStore(record, Date.now()) };
  }

  function isStorageFullError(error) {
    return !!error && (error.name === 'QuotaExceededError' || error.code === 22 || error.code === 1014);
  }

  // A notice about what a save cost, for a save the reader did not ask to see: with
  // the panel open it stays until dismissed; otherwise it is queued for the next
  // time the panel opens, so it is not timed out unseen.
  function showStorageNotice(message) {
    const container = isOpen ? document.querySelector('.osa-chat-widget') : null;
    if (container) {
      showError(container, message, { persist: true });
    } else {
      queuePendingNotice(message);
    }
  }

  // Save chat history to localStorage
  let saveErrorShown = false;
  function saveHistory() {
    if (!CONFIG.storageKey) {
      console.warn('[OSA] Cannot save history - no storage key configured');
      return;
    }

    try {
      // Persist only durable feedback state: drop transient flags and the
      // in-progress draft, and never persist a vote that has not been confirmed
      // by the server (so a reload can't show a false "recorded" state). The usage of
      // a reply's earlier runs (`_usageSoFar`, `_usageRuns`) only means something while the
      // reply is unfinished, so it is dropped too.
      const persistable = messages.map((m) => {
        const { _feedbackCommitting, _feedbackJustOpened, _responseId, _usageSoFar, _usageRuns, _handoverOpen, feedbackDraft, ...rest } = m;
        if (rest.feedback && !rest.feedbackCommitted) delete rest.feedback;
        // The plan card's open editor and unsent note are in-page state too.
        if (rest.plan) {
          const { _ui, ...plan } = rest.plan;
          rest.plan = plan;
        }
        // Figures are shown for the life of the page and not stored. An open
        // "Edit and run" editor, its draft and its live echo, and an opened
        // code or output panel (#491), are the same kind of transient, in-page-only state
        // as the feedback flags above: a reload always starts back at the plain
        // recorded view.
        if (Array.isArray(rest.executions)) {
          rest.executions = rest.executions.map((run) => {
            const {
              _editing, _draft, _runningLocal, _localResult, _codeOpen, _panelsOpen,
              _figuresLoading, _figuresMissing, _figuresUnavailable, figureCount: previousCount, ...keep
            } = run;
            // What was drawn is remembered as a count, and the figures themselves are
            // read back from the workspace (hydrateFigures): with no image in memory
            // (not read back yet, or not found) the count already stored stands.
            const shown = Array.isArray(run.images) ? run.images.length : 0;
            const figureCount = shown > 0 ? normalizeFigureCount(shown) : normalizeFigureCount(previousCount);
            return { ...keep, images: [], ...(figureCount > 0 ? { figureCount } : {}) };
          });
        }
        return rest;
      });
      if (!activeConversation) beginConversation(null);
      const stored = readStoredHistoryRecord();
      // The first save over a damaged record keeps a copy of it first. The copy is
      // best effort: a full storage cannot hold it, and refusing to replace a
      // record the widget cannot use would stop every save, so then the reader is
      // told it was not kept and the record is replaced. Any other failure stops
      // the save, so nothing is overwritten unseen.
      if (stored.read.kind === 'unreadable' && stored.read.reason === 'damaged') {
        try {
          localStorage.setItem(unreadableHistoryKey(), stored.raw);
        } catch (copyError) {
          if (!isStorageFullError(copyError)) throw copyError;
          showStorageNotice('Browser storage was full, so the unreadable saved chat history could not be kept aside before it was replaced.');
        }
      }
      let envelope = mergeActiveConversation(stored.record, {
        id: activeConversation.id,
        context: activeConversation.context,
        createdAt: activeConversation.createdAt,
        sessionId,
        messages: persistable,
      }, Date.now(), [...droppedConversationIds]);
      if (!envelope) {
        const newer = new Error('Saved chat history was written by a newer version of this widget');
        newer.name = 'HistoryVersionError';
        throw newer;
      }
      // A full storage gives up the oldest other conversation and tries again,
      // until the active one is all there is.
      let evicted = 0;
      for (;;) {
        try {
          localStorage.setItem(CONFIG.storageKey, JSON.stringify(envelope));
          break;
        } catch (writeError) {
          const smaller = isStorageFullError(writeError) ? evictOldestInactive(envelope) : null;
          if (!smaller) throw writeError;
          envelope = smaller;
          evicted += 1;
        }
      }
      droppedConversationIds.clear();
      saveErrorShown = false;
      if (evicted > 0) {
        // The chat is saved, but the reader should know what it cost.
        showStorageNotice(evicted === 1
          ? 'Browser storage was full, so the oldest saved conversation was removed to keep this one.'
          : `Browser storage was full, so the ${evicted} oldest saved conversations were removed to keep this one.`);
      }
    } catch (e) {
      console.error('[OSA] localStorage save failed:', {
        errorName: e.name,
        errorMessage: e.message,
        messageCount: messages.length,
        isQuotaError: e.name === 'QuotaExceededError'
      });

      // Determine error type for better user messaging
      let errorMsg = 'Chat history could not be saved';
      const isQuotaError = e.name === 'QuotaExceededError';
      const isSecurityError = e.name === 'SecurityError';

      if (e.name === 'HistoryVersionError') {
        errorMsg = 'Saved chat history is from a newer widget version, so this chat is not being saved.';
      } else if (isQuotaError) {
        errorMsg = 'Storage full - conversation NOT saved. Clear browser data or export chat.';
      } else if (isSecurityError) {
        errorMsg = 'Browser privacy settings prevent saving. Enable local storage.';
      } else {
        errorMsg = 'Storage unavailable - conversation will be lost on refresh.';
      }

      // Show error (not just once - user needs to know every time save fails)
      const container = document.querySelector('.osa-chat-widget');
      if (container && !saveErrorShown) {
        showError(container, errorMsg);
        saveErrorShown = true; // Show once per session to avoid spam
      }

      // Re-throw so callers know save failed
      throw e;
    }
  }

  // The saved conversations as the store has them now (a second tab or the pop-out
  // may have added or dropped some), newest first; [] when there is no usable
  // record.
  function readStoredConversations() {
    try {
      const result = readStoredHistoryRecord().read;
      return result.kind === 'v3' ? result.envelope.conversations : [];
    } catch (e) {
      console.error('[OSA] Failed to read saved conversations:', e);
      return [];
    }
  }

  // Whether the save went through; saveHistory has already shown the reason on
  // screen when it did not.
  function saveHistoryQuietly(what) {
    try {
      saveHistory();
      return true;
    } catch (saveError) {
      console.error(`[OSA] Failed to save history on ${what}:`, saveError);
      return false;
    }
  }

  // Commit an open thumbs-down comment on the conversation about to leave the
  // screen, as resetChat does, so a swap never silently drops the vote.
  function flushFeedbackBeforeSwap() {
    const container = document.querySelector('.osa-chat-widget');
    if (container) flushPendingResponseFeedback(container);
  }

  // Take the active conversation out of the way before another becomes active:
  // kept, as it stands, when the reader said something in it or the page seeded it,
  // and gone when it is only the greeting.
  function retireActiveConversation() {
    if (!activeConversation) return;
    flushFeedbackBeforeSwap();
    if (hasContent({ messages })) {
      saveHistoryQuietly('leaving a conversation');
    } else {
      droppedConversationIds.add(activeConversation.id);
    }
  }

  function greetingMessages() {
    return [{ role: 'assistant', content: CONFIG.initialMessage }];
  }

  // Whether the chat is the empty one: only the greeting. A reply the page seeded
  // (seed(), #730) is the chat's one message and still a chat with something in it.
  function chatIsEmpty() {
    return messages.length <= 1 && !messages.some(isSeededMessage);
  }

  // The conversations the widget can offer, newest first: {id, context, title,
  // sessionId, createdAt, updatedAt, messages, active}. This is the whole store
  // API the History panel (E1.4) and the context switch (E1.3) build on, along
  // with startConversation, activateConversation and deleteConversation: none of
  // them draws anything, and the caller re-renders after them.
  function listConversations() {
    const stored = readStoredConversations();
    const list = stored.slice();
    if (activeConversation && !list.some((c) => c.id === activeConversation.id)) {
      list.push({
        id: activeConversation.id,
        context: activeConversation.context,
        title: conversationTitle(messages),
        sessionId,
        createdAt: activeConversation.createdAt,
        updatedAt: Date.now(),
        messages: messages.slice(),
      });
    }
    return list
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((c) => ({ ...c, active: !!activeConversation && c.id === activeConversation.id }));
  }

  // Start a new, empty conversation in the given context (null, {type:'dataset',
  // id} or {type:'search'}) and make it the active one; the previous one stays
  // unless it was empty. Returns the new id, or null while a reply is on its way.
  function startConversation({ context = null } = {}) {
    if (isLoading) return null;
    retireActiveConversation();
    messages = greetingMessages();
    sessionId = null;
    serverConfirmedAt = null;
    beginConversation(context);
    saveHistoryQuietly('starting a conversation');
    return activeConversation.id;
  }

  // Make a saved conversation the active one, its messages and session the
  // working copy. False when there is no such conversation or a reply is on its
  // way.
  function activateConversation(id) {
    if (isLoading || !isValidConversationId(id)) return false;
    if (activeConversation && activeConversation.id === id) return true;
    const target = readStoredConversations().find((c) => c.id === id);
    if (!target) return false;
    retireActiveConversation();
    messages = target.messages.length ? target.messages : greetingMessages();
    sessionId = target.sessionId;
    // A conversation opened from History or the resume card is the one most likely to
    // have outlived its server session: the next request carries it (E1.6).
    serverConfirmedAt = null;
    activeConversation = { id: target.id, context: target.context, createdAt: target.createdAt };
    droppedConversationIds.delete(target.id);
    saveHistoryQuietly('opening a conversation');
    hydrateFigures();
    return true;
  }

  // Delete a saved conversation. Deleting the active one starts an empty one in
  // its place, as resetChat does. False when there is no such conversation, or the
  // active one is mid-reply.
  function deleteConversation(id) {
    if (!isValidConversationId(id)) return false;
    if (activeConversation && activeConversation.id === id) {
      if (isLoading) return false;
      flushFeedbackBeforeSwap();
      droppedConversationIds.add(id);
      messages = greetingMessages();
      sessionId = null;
      serverConfirmedAt = null;
      beginConversation(null);
    } else if (readStoredConversations().some((c) => c.id === id)) {
      droppedConversationIds.add(id);
    } else {
      return false;
    }
    saveHistoryQuietly('deleting a conversation');
    return true;
  }

  // Delete every saved conversation, this browser's whole history, and start an
  // empty one in place of the active chat. False while a reply is on its way.
  function clearAllConversations() {
    if (isLoading) return false;
    flushFeedbackBeforeSwap();
    for (const saved of readStoredConversations()) droppedConversationIds.add(saved.id);
    if (activeConversation) droppedConversationIds.add(activeConversation.id);
    messages = greetingMessages();
    sessionId = null;
    serverConfirmedAt = null;
    beginConversation(null);
    welcomeBack = null;
    pendingSwitch = null;
    contextMove = null;
    saveHistoryQuietly('clearing the history');
    return true;
  }

  // --- Notebook entry points (E4.3) ---
  // The ways out of a chat's code (#675, board B1): a quiet card under the last
  // reply once a run has succeeded, two items in the History row menu, and
  // "Download code" as .ipynb or .py. The notebook and the script come from the
  // runtime bundle's buildConversationNotebook (E4.1), so a community with no
  // runtime has none of this; the import goes through importNotebookToTab (E4.2),
  // which refuses unless the notebook on screen is the chat's dataset's.
  // Nothing here puts conversation text in markup: the card is built with
  // createElement and textContent, and the History items hold only fixed text and
  // escaped ids.

  const NOTEBOOK_ENTRY_FORMATS = [
    { id: 'ipynb', label: 'Notebook (.ipynb)' },
    { id: 'py', label: 'Python script with cells (.py)' }
  ];
  const NOTEBOOK_ENTRY_NOTE = 'Opens as cells in VS Code, Spyder and Jupytext.';
  const NOTEBOOK_ENTRY_MENU_ID = 'osa-nb-entry-menu';
  const NOTEBOOK_ENTRY_NOTE_ID = 'osa-nb-entry-note';

  // The card's memory, per conversation id, for the life of the page: imports
  // under way, imports that finished (with the step count they held and the
  // banner's record of them), the last failure, and which conversation's
  // "Download code" menu is open. Not persisted: after a reload the card offers
  // Continue again.
  const notebookEntry = {
    importing: new Set(),
    imported: new Map(),
    errors: new Map(),
    menuFor: null
  };

  // Pure: a conversation's stored runs in message order, without the reading of
  // output back (get_full_output), which is not analysis.
  function conversationRuns(conversation) {
    const runs = [];
    for (const message of conversation && Array.isArray(conversation.messages) ? conversation.messages : []) {
      if (!message || !Array.isArray(message.executions)) continue;
      for (const run of message.executions) {
        if (run && typeof run === 'object' && run.tool !== FULL_OUTPUT_TOOL) runs.push(run);
      }
    }
    return runs;
  }

  // Pure: whether any of those runs succeeded and has code, which is what the
  // builder counts as a step. This must track planCells in osa-notebook-builder.js
  // (status 'ok' and non-blank code): a drift shows an item the builder then
  // refuses, which is said as an error, not a wrong notebook.
  function hasSuccessfulRun(conversation) {
    return conversationRuns(conversation).some((run) => run.status === 'ok' && typeof run.code === 'string' && run.code.trim() !== '');
  }

  // Pure: the dataset a conversation was about, or null.
  function conversationDatasetId(conversation) {
    const context = conversation && conversation.context;
    return context && context.type === 'dataset' && isValidDatasetId(context.id) ? context.id : null;
  }

  // Pure: `on002718-chat.ipynb`, named from the dataset.
  function codeFileName(datasetId, format) {
    return `${datasetId}-chat.${format}`;
  }

  // The active conversation in the shape the builder reads.
  function activeConversationRecord() {
    if (!activeConversation) return null;
    return {
      id: activeConversation.id,
      context: activeConversation.context,
      createdAt: activeConversation.createdAt,
      title: conversationTitle(messages),
      messages
    };
  }

  // The notebook and the script for a conversation, from the real builder:
  // {datasetId, title, notebook, script, stats}, or {error} with something to
  // say. Never throws, so a builder that fails cannot break a render.
  function buildConversationCode(conversation) {
    const datasetId = conversationDatasetId(conversation);
    if (!datasetId) return { error: 'This chat is not about a dataset, so there is no notebook to build from it.' };
    if (!runtimeApi || typeof runtimeApi.buildConversationNotebook !== 'function') {
      return { error: 'The notebook builder is not available here.' };
    }
    try {
      const built = runtimeApi.buildConversationNotebook({
        datasetId,
        title: conversation.title || '',
        createdAt: conversation.createdAt,
        communityName: CONFIG.title,
        executions: conversationRuns(conversation)
      });
      const steps = built && built.stats && built.stats.steps;
      if (!built || !built.notebook || typeof built.script !== 'string' || !(steps > 0)) {
        return { error: 'No run in this chat succeeded, so there is no code to take out.' };
      }
      return {
        datasetId,
        title: conversation.title || `Notebook for ${datasetId}`,
        notebook: built.notebook,
        script: built.script,
        stats: built.stats
      };
    } catch (err) {
      console.warn('[OSA] Could not build the notebook for a chat:', err);
      return { error: `The notebook could not be built: ${(err && err.message) || err}` };
    }
  }

  // The card's build, kept for the last conversation it drew: the card is redrawn
  // on every message render and every launcher refresh, and the builder parses
  // every run. The key holds everything the builder reads, so a run added, a
  // status changed or a title edited builds again; a failure is kept too, so it is
  // logged once, not on every redraw. Clicks build fresh, not from here.
  let cardBuild = { key: null, builder: null, built: null };

  function cachedConversationCode(conversation) {
    const key = JSON.stringify([
      conversation.id, conversation.title, conversation.createdAt, conversation.context,
      conversationRuns(conversation).map((run) => [
        run.status, run.code, run.description, run.stepTitle, run.local === true, run.status === 'error' ? run.stderr : null
      ])
    ]);
    // The builder too: a bundle loaded late, or replaced, is a different builder.
    const builder = runtimeApi && runtimeApi.buildConversationNotebook;
    if (cardBuild.key !== key || cardBuild.builder !== builder) {
      cardBuild = { key, builder, built: buildConversationCode(conversation) };
    }
    return cardBuild.built;
  }

  // Whether the chat's notebook can be continued in the notebook on screen:
  // `offered` is false for a widget with no notebook tab (nothing to continue
  // in), and `reason` says why not when it is offered but cannot be done now.
  function notebookContinueState(datasetId) {
    const container = document.querySelector('.osa-chat-widget');
    if (!container || !container.classList.contains('osa-capsule')) return { offered: false, reason: '' };
    if (!currentDataset || currentDataset.id !== datasetId) {
      return { offered: true, reason: `Open the ${datasetId} page to continue this chat in a notebook.` };
    }
    if (!isNotebookAvailable()) return { offered: true, reason: `The ${datasetId} notebook is not available yet.` };
    return { offered: true, reason: '' };
  }

  // Hand the file to the reader, built from the builder's own output.
  function saveConversationCode(built, format) {
    const blob = format === 'py'
      ? new Blob([built.script], { type: 'text/x-python' })
      : new Blob([`${JSON.stringify(built.notebook, null, 1)}\n`], { type: 'application/x-ipynb+json' });
    saveFile(blob, codeFileName(built.datasetId, format));
  }

  // Continue in notebook, for a conversation the caller already built: marks it
  // importing, imports, and records the outcome for the card. Resolves with the
  // import's answer; never throws.
  // `refocus` is true when the reader started it from the card's Continue button
  // (which is disabled while it waits, so focus leaves it): a failure puts focus
  // back on the card, on Continue to try again.
  async function runNotebookImport(conversationId, built, { refocus = false } = {}) {
    if (notebookEntry.importing.has(conversationId)) return { ok: false, error: 'This chat is already being sent to the notebook.' };
    const container = document.querySelector('.osa-chat-widget');
    notebookEntry.importing.add(conversationId);
    notebookEntry.errors.delete(conversationId);
    if (container) refreshNotebookEntry(container);
    let started;
    try {
      started = startNotebookImport({
        datasetId: built.datasetId,
        title: built.title,
        notebook: built.notebook,
        stats: built.stats
      });
    } catch (err) {
      started = { record: null, pending: Promise.resolve({ ok: false, error: (err && err.message) || String(err) }) };
    }
    let result;
    try {
      result = await started.pending;
    } catch (err) {
      result = { ok: false, error: (err && err.message) || String(err) };
    }
    notebookEntry.importing.delete(conversationId);
    const succeeded = !!result && (result.ok || !!result.path);
    if (succeeded) {
      // A later import (another chat's) took the banner's record: this one's was
      // never finished by the page, so what is known of it is the answer's path.
      const superseded = !started.record || notebookEmbed.import !== started.record;
      const record = superseded ? { state: 'imported', path: result.path || null } : started.record;
      notebookEntry.imported.set(conversationId, { datasetId: built.datasetId, steps: built.stats.steps, record });
    } else {
      notebookEntry.errors.set(conversationId, {
        steps: built.stats.steps,
        text: (result && result.error) || 'The notebook could not be imported.'
      });
    }
    const live = document.querySelector('.osa-chat-widget');
    if (live) {
      // Focus is put back only if it is nowhere (the page body, or the card).
      const active = document.activeElement;
      const free = !active || active === document.body || live.querySelector('.osa-nb-entry')?.contains(active);
      if (!succeeded && refocus && free) refreshNotebookEntry(live, { focus: '[data-focus="continue"]', fallbackFocus: '[data-focus="download"]' });
      else refreshNotebookEntry(live);
    }
    return result || { ok: false };
  }

  // Whether an import is still in the notebook: not undone, and for the dataset on screen.
  function notebookImportStillThere(imported) {
    return !!currentDataset && imported.datasetId === currentDataset.id &&
      !(imported.record && imported.record.state === 'undone');
  }

  // "Open notebook": the notebook tab, on the notebook the import made.
  function openImportedNotebook(container, conversationId) {
    const imported = notebookEntry.imported.get(conversationId);
    if (!imported) return;
    setTab(container, 'notebook');
    if (!isOpen) toggleChat(container);
    const path = imported.record && imported.record.path;
    if (path && notebookEmbed.tabs.active !== path) sendNotebookRequest('open-notebook', { path });
  }

  // The card for the reply at msgIndex, or null: only under the last assistant
  // reply, once it is whole, when a run succeeded and the builder found a step.
  function notebookEntryCard(msgIndex) {
    // Once it is whole: not while a reply that has shown text still has runs to come.
    if (!runtimeApi || isLoading || currentReply !== null || !activeConversation || msgIndex === revealingIndex) return null;
    // Scan back from the end and stop at the first assistant reply: O(1) for the
    // usual transcript, and no array built per rendered message.
    let lastAssistant = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i] && messages[i].role === 'assistant') { lastAssistant = i; break; }
    }
    if (msgIndex !== lastAssistant) return null;
    const conversation = activeConversationRecord();
    if (!hasSuccessfulRun(conversation)) return null;
    const built = cachedConversationCode(conversation);
    if (built.error) return null;
    const id = conversation.id;
    const steps = built.stats.steps;
    const state = notebookContinueState(built.datasetId);
    const canContinue = state.offered && !state.reason;
    const imported = notebookEntry.imported.get(id);
    const opened = canContinue && !!imported && imported.steps === steps && notebookImportStillThere(imported);
    const importing = notebookEntry.importing.has(id);
    const failure = notebookEntry.errors.get(id);
    const error = failure && failure.steps === steps ? failure.text : '';
    const menuOpen = notebookEntry.menuFor === id;
    const container = document.querySelector('.osa-chat-widget');

    const make = (tag, className, text) => {
      const node = document.createElement(tag);
      node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const button = (className, focus, label, onClick) => {
      const node = make('button', className, label);
      node.type = 'button';
      node.dataset.focus = focus;
      node.addEventListener('click', onClick);
      return node;
    };
    // The current conversation's code, for a click: built again, since a run may
    // have been added since the card was drawn.
    const freshCode = () => {
      const current = activeConversationRecord();
      return current && current.id === id ? buildConversationCode(current) : { error: 'This chat is no longer open.' };
    };
    const card = make('div', 'osa-nb-entry');
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', 'Keep going in a notebook');
    card.dataset.entryIndex = String(msgIndex);
    card.dataset.key = JSON.stringify([msgIndex, id, steps, canContinue, opened, importing, error, menuOpen]);
    const count = pluralize(steps, 'step', 'steps');
    const code = steps === 1 ? 'its' : 'their';
    card.appendChild(make('p', 'osa-nb-entry-text', canContinue
      ? `${count} ran in this chat. Keep going in a notebook with all of ${code} code.`
      : `${count} ran in this chat. Download all of ${code} code to keep going in a notebook.`));

    const actions = make('div', 'osa-nb-entry-actions');
    if (canContinue && opened) {
      actions.appendChild(button('osa-nb-entry-open', 'open', 'Open notebook', () => openImportedNotebook(container, id)));
    } else if (canContinue) {
      const go = button('osa-nb-entry-continue', 'continue', 'Continue in notebook', () => {
        const refocus = document.activeElement === go;
        const fresh = freshCode();
        if (fresh.error) {
          notebookEntry.errors.set(id, { steps, text: fresh.error });
          refreshNotebookEntry(container);
          return;
        }
        runNotebookImport(id, fresh, { refocus });
      });
      go.disabled = importing;
      if (importing) go.setAttribute('aria-busy', 'true');
      actions.appendChild(go);
    }
    const download = button('osa-nb-entry-download', 'download', 'Download code', () => {
      notebookEntry.menuFor = notebookEntry.menuFor === id ? null : id;
      refreshNotebookEntry(container, { focus: notebookEntry.menuFor === id ? '[data-focus="ipynb"]' : '[data-focus="download"]' });
    });
    download.setAttribute('aria-haspopup', 'menu');
    download.setAttribute('aria-controls', NOTEBOOK_ENTRY_MENU_ID);
    download.setAttribute('aria-expanded', menuOpen ? 'true' : 'false');
    actions.appendChild(download);
    card.appendChild(actions);

    // The panel the button opens holds the menu, which is only its two items (a
    // menu may hold nothing else), and the note beside it, which describes it.
    const panel = make('div', 'osa-nb-entry-menu');
    panel.id = NOTEBOOK_ENTRY_MENU_ID;
    panel.hidden = !menuOpen;
    const menu = make('div', 'osa-nb-entry-list');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Download code');
    menu.setAttribute('aria-describedby', NOTEBOOK_ENTRY_NOTE_ID);
    for (const format of NOTEBOOK_ENTRY_FORMATS) {
      const item = button('osa-nb-entry-item', format.id, format.label, () => {
        notebookEntry.menuFor = null;
        const fresh = freshCode();
        try {
          if (fresh.error) throw new Error(fresh.error);
          saveConversationCode(fresh, format.id);
          notebookEntry.errors.delete(id);
        } catch (err) {
          console.error('[OSA] Could not build the code download:', err);
          notebookEntry.errors.set(id, { steps, text: `Could not download the code: ${(err && err.message) || err}` });
        }
        refreshNotebookEntry(container, { focus: '[data-focus="download"]' });
      });
      item.setAttribute('role', 'menuitem');
      menu.appendChild(item);
    }
    panel.appendChild(menu);
    const note = make('p', 'osa-nb-entry-note', NOTEBOOK_ENTRY_NOTE);
    note.id = NOTEBOOK_ENTRY_NOTE_ID;
    panel.appendChild(note);
    card.appendChild(panel);

    if (importing) {
      const status = make('p', 'osa-nb-entry-status', 'Sending the code to the notebook…');
      status.setAttribute('role', 'status');
      card.appendChild(status);
    }
    if (error) {
      const alert = make('p', 'osa-nb-entry-error', error);
      alert.setAttribute('role', 'alert');
      card.appendChild(alert);
    }

    card.addEventListener('keydown', (event) => {
      if (notebookEntry.menuFor !== id) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        notebookEntry.menuFor = null;
        refreshNotebookEntry(container, { focus: '[data-focus="download"]' });
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const items = [...menu.querySelectorAll('.osa-nb-entry-item')];
        if (items.length === 0) return;
        event.preventDefault();
        const at = items.indexOf(document.activeElement);
        let to;
        if (event.key === 'Home') to = 0;
        else if (event.key === 'End') to = items.length - 1;
        // From outside the items (the button that opened them), Down goes to the
        // first and Up to the last.
        else if (at === -1) to = event.key === 'ArrowDown' ? 0 : items.length - 1;
        else to = (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[to].focus();
      }
    });
    // Tabbing away closes the menu. A null target is no evidence (some browsers
    // do not focus a button on click), so that case is left alone.
    card.addEventListener('focusout', (event) => {
      const to = event.relatedTarget;
      if (notebookEntry.menuFor === id && to && !card.contains(to)) {
        notebookEntry.menuFor = null;
        refreshNotebookEntry(container);
      }
    });
    return card;
  }

  // Redraw the card in place when what it says has changed (a dataset arriving,
  // a tab switch, an import ending), keeping focus on the same control. A no-op
  // when there is no card on screen, or its state is the same.
  function refreshNotebookEntry(container, { focus = null, fallbackFocus = null } = {}) {
    // The center header's Continue button follows the same state as the card (E6.1).
    syncCenterNotebook(container);
    const slot = container.querySelector('.osa-nb-entry');
    if (!slot) return;
    let next = null;
    try {
      next = notebookEntryCard(Number(slot.dataset.entryIndex));
    } catch (err) {
      console.error('[OSA] Could not draw the notebook card:', err);
    }
    if (!next) {
      slot.remove();
      return;
    }
    if (next.dataset.key === slot.dataset.key && !focus) return;
    const active = document.activeElement;
    const kept = !focus && slot.contains(active) && active.dataset ? active.dataset.focus : null;
    slot.replaceWith(next);
    const target = focus
      ? (next.querySelector(focus) || (fallbackFocus && next.querySelector(fallbackFocus)))
      : (kept ? [...next.querySelectorAll('[data-focus]')].find((node) => node.dataset.focus === kept) : null);
    if (target && !target.disabled) target.focus();
  }

  // What the History row's menu offers for a conversation, or null: nothing for a
  // community with no runtime, a chat with no dataset, or one with no successful run.
  function historyCodeEntry(conversation) {
    if (!runtimeApi) return null;
    const datasetId = conversationDatasetId(conversation);
    if (!datasetId || !hasSuccessfulRun(conversation)) return null;
    const state = notebookContinueState(datasetId);
    return { datasetId, offerContinue: state.offered, reason: state.reason };
  }

  // The two items, as markup: fixed text and an escaped id only. Continue is
  // disabled with its reason shown, not only in a tooltip.
  function historyCodeItemsHtml(id, code, off) {
    const reasonId = `osa-history-reason-${id}`;
    const choices = NOTEBOOK_ENTRY_FORMATS.map((format) =>
      `<button type="button" class="osa-history-menu-save" data-id="${escapeHtml(id)}" data-format="${escapeHtml(format.id)}"${off}>${escapeHtml(format.label)}</button>`).join('');
    const continueItem = !code.offerContinue ? '' : `
          <button type="button" class="osa-history-menu-continue" data-id="${escapeHtml(id)}"${code.reason ? ` disabled aria-describedby="${escapeHtml(reasonId)}"` : off}>Continue in notebook</button>${code.reason ? `
          <span class="osa-history-menu-reason" id="${escapeHtml(reasonId)}">${escapeHtml(code.reason)}</span>` : ''}`;
    return `${continueItem}
          <button type="button" class="osa-history-menu-download" data-id="${escapeHtml(id)}" aria-expanded="false" aria-controls="osa-history-save-${escapeHtml(id)}"${off}>Download code</button>
          <div class="osa-history-save-choices" id="osa-history-save-${escapeHtml(id)}" role="group" aria-label="Download code" hidden>${choices}<span class="osa-history-menu-reason">${escapeHtml(NOTEBOOK_ENTRY_NOTE)}</span></div>`;
  }

  // History: Continue in notebook for any saved chat, the active one or not. The
  // sheet closes first, since the import takes the panel to the notebook tab.
  async function continueHistoryConversation(container, id) {
    if (isLoading) return;
    const conversation = listConversations().find((candidate) => candidate.id === id);
    const built = conversation ? buildConversationCode(conversation) : { error: 'That chat could not be found. It may have been deleted in another tab.' };
    if (!built.error) {
      const state = notebookContinueState(built.datasetId);
      if (!state.offered || state.reason) built.error = state.reason || 'The notebook is not available here.';
    }
    if (built.error) {
      historyNote = built.error;
      renderHistorySheet(container);
      return;
    }
    closeHistory(container, { restoreFocus: false });
    const result = await runNotebookImport(id, built);
    // A refusal that left the reader on the chat has nowhere else to say so.
    if (!result.ok && !result.path && activeTab !== 'notebook') {
      showError(container, `Could not continue in the notebook: ${result.error || 'it did not open here'}`);
      // The sheet closed without returning focus, and the menu item that had it is
      // gone: put it on the History button, where the reader opened this from.
      (container.querySelector('.osa-history-btn') || container.querySelector('.osa-chat-input input'))?.focus();
    }
  }

  // History: Download code, for any saved chat.
  function saveHistoryConversationCode(container, id, format) {
    const conversation = listConversations().find((candidate) => candidate.id === id);
    const built = conversation ? buildConversationCode(conversation) : { error: 'That chat could not be found. It may have been deleted in another tab.' };
    try {
      if (built.error) throw new Error(built.error);
      saveConversationCode(built, format);
      historyNote = '';
    } catch (err) {
      console.error('[OSA] Could not build the code download:', err);
      historyNote = `Could not download the code: ${(err && err.message) || err}`;
    }
    renderHistorySheet(container);
    historySheet(container).focus();
  }

  // --- History panel ---
  // The sheet over the chat that lists every saved conversation by day, with its
  // dataset, how many steps ran and figures were drawn, and a thumbnail of its first
  // figure (board A4, E1.4, #657). It draws nothing of the store itself: it asks
  // listConversations, and acts through activateConversation, deleteConversation,
  // startConversation and clearAllConversations, each of which says no mid-reply.

  // The tool whose runs are not steps: reading output back, not analysis.
  const FULL_OUTPUT_TOOL = 'get_full_output';

  // How many figures a run drew: those kept (figureCount) or, for a run just made
  // that has not been saved yet, the ones in memory.
  function runFigureCount(run) {
    const inMemory = Array.isArray(run.images) ? Math.min(run.images.length, MAX_FIGURES_PER_RUN) : 0;
    return Math.max(normalizeFigureCount(run.figureCount), inMemory);
  }

  // Pure: what a row of the panel says about a saved conversation. A step is a run
  // the assistant made, not one the reader made from "Edit and run" or the reading
  // of an output.
  function conversationSummary(conversation) {
    let steps = 0;
    let figures = 0;
    for (const message of Array.isArray(conversation.messages) ? conversation.messages : []) {
      if (!message || !Array.isArray(message.executions)) continue;
      for (const run of message.executions) {
        if (!run || typeof run !== 'object') continue;
        if (run.local !== true && run.tool !== FULL_OUTPUT_TOOL) steps += 1;
        figures += runFigureCount(run);
      }
    }
    return {
      id: conversation.id,
      title: typeof conversation.title === 'string' ? conversation.title : '',
      context: conversation.context || null,
      steps,
      figures,
      updatedAt: conversation.updatedAt,
    };
  }

  // The call id of the first run in a conversation that drew a figure, whose first
  // figure is the row's thumbnail; null when none did.
  function firstFigureCallId(conversation) {
    for (const message of Array.isArray(conversation.messages) ? conversation.messages : []) {
      if (!message || !Array.isArray(message.executions)) continue;
      for (const run of message.executions) {
        if (run && typeof run.callId === 'string' && run.callId !== '' && runFigureCount(run) > 0) return run.callId;
      }
    }
    return null;
  }

  // Pure: summaries, newest first, in the days the panel lists them under: Today,
  // Yesterday, and Earlier (whose rows say their date). A day with none is left out.
  function groupByDay(list, now = Date.now()) {
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const startOfYesterday = new Date(startOfToday);
    startOfYesterday.setDate(startOfYesterday.getDate() - 1);
    const groups = [
      { key: 'today', label: 'Today', items: [] },
      { key: 'yesterday', label: 'Yesterday', items: [] },
      { key: 'earlier', label: 'Earlier', items: [] },
    ];
    for (const item of list) {
      if (item.updatedAt >= startOfToday.getTime()) groups[0].items.push(item);
      else if (item.updatedAt >= startOfYesterday.getTime()) groups[1].items.push(item);
      else groups[2].items.push(item);
    }
    return groups.filter((group) => group.items.length > 0);
  }

  // A row's time: the clock for today and yesterday, the date for the rest.
  function historyWhen(updatedAt, groupKey, now) {
    try {
      const date = new Date(updatedAt);
      if (groupKey !== 'earlier') return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      const sameYear = date.getFullYear() === new Date(now).getFullYear();
      return date.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (e) {
      return '';
    }
  }

  function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
  }

  // Whether the panel is open, what it last had to say (a failed action), whether
  // "Clear all" is one click from clearing, the thumbnails made for it (call id to an
  // object URL, or null for a figure that could not be read; revoked on close), and
  // what draws them as rows scroll into view.
  let historyOpen = false;
  let historyNote = '';
  let historyClearConfirming = false;
  const historyThumbs = new Map();
  let historyThumbObserver = null;
  // Rows waiting for a read, whether one is queued, the rows awaiting a read already
  // under way (by call id), and which opening of the sheet reads belong to.
  let historyThumbQueue = [];
  let historyThumbFlushQueued = false;
  const historyThumbWaiting = new Map();
  let historyThumbGeneration = 0;
  // Watches the header's height while the sheet is open, to keep the scrim below it.
  let historyHeaderObserver = null;
  // The elements the sheet made inert while it is open, to give back on close.
  let historyInerted = [];

  // What Delete and Clear all history remove is the chats: the runs, code and figures
  // they made stay in the workspace (IndexedDB) until the workspace is deleted in Settings.
  const HISTORY_FOOTER = `Saved in this browser only, the last ${MAX_CONVERSATIONS} chats. Figures and code stay in this browser's workspace until you delete it in Settings.`;
  const HISTORY_CLEAR_NOTE = 'This removes the chats only. Their figures and code stay in this browser\'s workspace until you delete it in Settings.';
  const HISTORY_BUSY_NOTE = 'History is not available while a reply is loading.';

  function historySheet(container) {
    return container.querySelector('.osa-history-sheet');
  }

  // The panel's own children that are not the chat behind the sheet: its header, the
  // pop-out's tab strip, the grip, the overlays and the sheet itself.
  function historyBackdropNodes(container) {
    const chatWindow = container.querySelector('.osa-chat-window');
    if (!chatWindow) return [];
    const keep = ['osa-chat-header', 'osa-tab-strip', 'osa-resize-handle', 'osa-settings-overlay', 'osa-history-sheet', 'osa-history-scrim'];
    return [...chatWindow.children].filter((node) => !keep.some((name) => node.classList.contains(name)));
  }

  function historyThumbHtml(callId) {
    return `<span class="osa-history-thumb" aria-hidden="true"${callId ? ` data-call-id="${escapeHtml(callId)}"` : ''}>${ICONS.search}</span>`;
  }

  function historyRowHtml(summary, extra, groupKey, now, locked) {
    const dataset = summary.context && summary.context.type === 'dataset'
      ? `<code>${escapeHtml(summary.context.id)}</code>`
      : (summary.context && summary.context.type === 'search' ? '<span>Dataset search</span>' : '');
    const facts = [];
    if (summary.steps > 0) facts.push(plural(summary.steps, 'step'));
    if (summary.figures > 0) facts.push(plural(summary.figures, 'figure'));
    const when = historyWhen(summary.updatedAt, groupKey, now);
    if (when) facts.push(when);
    const factsText = facts.join(' · ');
    const title = summary.title || 'Untitled chat';
    const off = locked ? ' disabled' : '';
    return `
      <li class="osa-history-row${extra.active ? ' osa-history-row-active' : ''}" data-id="${escapeHtml(summary.id)}">
        <button type="button" class="osa-history-open" data-id="${escapeHtml(summary.id)}"${extra.active ? ' aria-current="true"' : ''}${off}>
          ${historyThumbHtml(extra.thumbCallId)}
          <span class="osa-history-text">
            <span class="osa-history-title">${escapeHtml(title)}</span>
            <span class="osa-history-meta">${dataset}<span class="osa-history-facts">${dataset && factsText ? ' &middot; ' : ''}${escapeHtml(factsText)}</span></span>
          </span>
        </button>
        <button type="button" class="osa-history-more" data-id="${escapeHtml(summary.id)}" aria-label="More actions for ${escapeHtml(title)}" aria-expanded="false" aria-controls="osa-history-menu-${escapeHtml(summary.id)}"${off}>${ICONS.more}</button>
        <div class="osa-history-menu" id="osa-history-menu-${escapeHtml(summary.id)}" role="group" aria-label="Actions for ${escapeHtml(title)}" hidden>
          <button type="button" class="osa-history-menu-open" data-id="${escapeHtml(summary.id)}"${off}>Open</button>${extra.code ? historyCodeItemsHtml(summary.id, extra.code, off) : ''}
          <button type="button" class="osa-history-menu-delete" data-id="${escapeHtml(summary.id)}"${off}>Delete</button>
        </div>
      </li>`;
  }

  // Draw the sheet's list, buttons and note from the store as it is now.
  function renderHistorySheet(container) {
    const sheet = historySheet(container);
    if (!sheet) return;
    const locked = isLoading;
    const now = Date.now();
    const saved = listConversations().filter(hasContent);
    const extras = new Map(saved.map((c) => [c.id, { active: c.active, thumbCallId: firstFigureCallId(c), code: historyCodeEntry(c) }]));
    const groups = groupByDay(saved.map(conversationSummary), now);
    const list = sheet.querySelector('.osa-history-list');
    list.innerHTML = groups.length === 0
      ? '<p class="osa-history-empty">No saved chats yet. Your conversations appear here, in this browser.</p>'
      : groups.map((group) => `
        <section class="osa-history-day" aria-label="${escapeHtml(group.label)}">
          <h3 class="osa-history-day-label">${escapeHtml(group.label)}</h3>
          <ul class="osa-history-rows">${group.items.map((summary) => historyRowHtml(summary, extras.get(summary.id), group.key, now, locked)).join('')}</ul>
        </section>`).join('');
    const note = locked ? HISTORY_BUSY_NOTE : (historyClearConfirming ? HISTORY_CLEAR_NOTE : historyNote);
    sheet.querySelector('.osa-history-note').textContent = note;
    const newBtn = sheet.querySelector('.osa-history-new');
    const clearBtn = sheet.querySelector('.osa-history-clear');
    newBtn.disabled = locked;
    clearBtn.disabled = locked || saved.length === 0;
    clearBtn.textContent = historyClearConfirming ? 'Confirm: delete all chats' : 'Clear all history';
    clearBtn.classList.toggle('osa-history-confirm', historyClearConfirming);
    observeHistoryThumbs(sheet);
  }

  // The thumbnail of each row's first figure, read only for the rows that scroll into
  // view (a panel of 30 chats must not read 30 figures from IndexedDB at once). With
  // no IntersectionObserver the first rows are read.
  function observeHistoryThumbs(sheet) {
    if (historyThumbObserver) historyThumbObserver.disconnect();
    historyThumbObserver = null;
    const thumbs = [...sheet.querySelectorAll('.osa-history-thumb[data-call-id]')];
    if (thumbs.length === 0) return;
    if (typeof window.IntersectionObserver === 'function') {
      const observer = new window.IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          observer.unobserve(entry.target);
          loadHistoryThumb(entry.target);
        }
      }, { root: sheet.querySelector('.osa-history-list') });
      historyThumbObserver = observer;
      thumbs.forEach((thumb) => observer.observe(thumb));
    } else {
      thumbs.slice(0, 12).forEach(loadHistoryThumb);
    }
  }

  // Rows that came into view are read together: each call to figuresForCalls scans
  // every run record of the community, so the thumbnails asked for in one turn of the
  // event loop (the rows an observer reports at once) cost one scan, and figure 1 of
  // each run only is read.
  function loadHistoryThumb(thumb) {
    if (!thumb.getAttribute('data-call-id')) return;
    historyThumbQueue.push(thumb);
    if (historyThumbFlushQueued) return;
    historyThumbFlushQueued = true;
    Promise.resolve().then(readHistoryThumbs);
  }

  function showHistoryThumb(thumb, url) {
    // The sheet may have been redrawn or closed while the figure was read.
    if (!url || !thumb.isConnected || !historyOpen) return;
    thumb.innerHTML = `<img alt="" src="${escapeHtml(url)}">`;
  }

  async function readHistoryThumbs() {
    historyThumbFlushQueued = false;
    const queued = historyThumbQueue;
    historyThumbQueue = [];
    const toRead = [];
    for (const thumb of queued) {
      const callId = thumb.getAttribute('data-call-id');
      if (historyThumbs.has(callId)) {
        showHistoryThumb(thumb, historyThumbs.get(callId));
      } else if (historyThumbWaiting.has(callId)) {
        historyThumbWaiting.get(callId).push(thumb);
      } else {
        historyThumbWaiting.set(callId, [thumb]);
        toRead.push(callId);
      }
    }
    if (toRead.length === 0) return;
    const generation = historyThumbGeneration;
    let found = new Map();
    try {
      const store = await workspaceStoreWhenReady();
      if (store) found = await store.figuresForCalls(toRead, { limit: 1 });
    } catch (err) {
      console.warn('[OSA] Could not read a history thumbnail:', err && err.message);
    }
    // Closed while it was read (and perhaps opened again, which started its own reads):
    // nothing made here is wanted, so no object URL is made for it.
    if (generation !== historyThumbGeneration) return;
    for (const callId of toRead) {
      const waiting = historyThumbWaiting.get(callId) || [];
      historyThumbWaiting.delete(callId);
      const first = (found.get(callId) || [])[0];
      const url = first ? URL.createObjectURL(new Blob([first], { type: 'image/png' })) : null;
      historyThumbs.set(callId, url);
      waiting.forEach((thumb) => showHistoryThumb(thumb, url));
    }
  }

  function releaseHistoryThumbs() {
    if (historyThumbObserver) historyThumbObserver.disconnect();
    historyThumbObserver = null;
    historyThumbGeneration += 1;
    historyThumbQueue = [];
    historyThumbWaiting.clear();
    for (const url of historyThumbs.values()) {
      if (url) URL.revokeObjectURL(url);
    }
    historyThumbs.clear();
  }

  function syncHistoryButton(container) {
    const button = container.querySelector('.osa-history-btn');
    if (!button) return;
    button.setAttribute('aria-expanded', historyOpen ? 'true' : 'false');
    // A reply on its way holds the store still (see the store API), so there is
    // nothing the panel could do; an open panel stays closable. aria-disabled, not
    // disabled: the button stays focusable, and its description says why it does
    // nothing (a title is neither read on touch nor on focus).
    const busy = isLoading && !historyOpen;
    if (busy) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
    button.title = busy ? HISTORY_BUSY_NOTE : 'History';
    const why = container.querySelector('#osa-history-busy');
    if (why) why.textContent = busy ? HISTORY_BUSY_NOTE : '';
  }

  // Keep the panel true to a reply starting or ending: called with every redraw of
  // the conversation, since both move through one.
  let historyLockDrawn = false;
  function syncHistoryAvailability(container) {
    syncHistoryButton(container);
    if (historyOpen && historyLockDrawn !== isLoading) {
      historyLockDrawn = isLoading;
      renderHistorySheet(container);
    }
  }

  // The scrim covers everything below the header, which stays live so the button that
  // opened the sheet can close it. The header's height is not fixed (its title wraps),
  // so the scrim follows it for as long as the sheet is open.
  function syncHistoryScrim(container) {
    const header = container.querySelector('.osa-chat-header');
    const scrim = container.querySelector('.osa-history-scrim');
    if (!scrim) return;
    scrim.style.top = header && header.offsetHeight > 0 ? `${header.offsetHeight}px` : '0px';
  }

  function watchHistoryHeader(container) {
    unwatchHistoryHeader();
    const header = container.querySelector('.osa-chat-header');
    if (!header || typeof window.ResizeObserver !== 'function') return;
    historyHeaderObserver = new window.ResizeObserver(() => syncHistoryScrim(container));
    historyHeaderObserver.observe(header);
  }

  function unwatchHistoryHeader() {
    if (historyHeaderObserver) historyHeaderObserver.disconnect();
    historyHeaderObserver = null;
  }

  function openHistory(container) {
    if (historyOpen || isLoading || activeTab === 'notebook') return;
    const sheet = historySheet(container);
    if (!sheet) return;
    closeSettings(container);
    flushPendingResponseFeedback(container);
    historyOpen = true;
    historyNote = '';
    historyClearConfirming = false;
    historyLockDrawn = isLoading;
    renderHistorySheet(container);
    const scrim = container.querySelector('.osa-history-scrim');
    syncHistoryScrim(container);
    watchHistoryHeader(container);
    scrim.classList.add('open');
    sheet.classList.add('open');
    historyInerted = historyBackdropNodes(container).filter((node) => !node.hasAttribute('inert'));
    historyInerted.forEach((node) => node.setAttribute('inert', ''));
    syncHistoryButton(container);
    sheet.focus();
  }

  function closeHistory(container, { restoreFocus = true } = {}) {
    if (!historyOpen) return;
    historyOpen = false;
    historyClearConfirming = false;
    historyNote = '';
    releaseHistoryThumbs();
    unwatchHistoryHeader();
    const sheet = historySheet(container);
    if (sheet) sheet.classList.remove('open');
    const scrim = container.querySelector('.osa-history-scrim');
    if (scrim) scrim.classList.remove('open');
    historyInerted.forEach((node) => node.removeAttribute('inert'));
    historyInerted = [];
    syncHistoryButton(container);
    if (restoreFocus) container.querySelector('.osa-history-btn')?.focus();
  }

  function toggleHistory(container) {
    if (historyOpen) closeHistory(container);
    else openHistory(container);
  }

  // The actions on the conversation as a whole, enabled as it allows: the corner's Clear
  // chat, and the dialog's New chat (#759), which also waits for a reply to finish.
  function syncChatActions(container) {
    const empty = chatIsEmpty();
    const resetBtn = container.querySelector('.osa-reset-btn');
    if (resetBtn) resetBtn.disabled = empty;
    // isLoading turns false at a reply's first visible text; currentReply lasts until the
    // reply has ended, so New chat waits for that.
    const newBtn = container.querySelector('.osa-center-new-btn');
    if (newBtn) newBtn.disabled = empty || isLoading || currentReply !== null;
  }

  // The dialog's New chat (#759): what History's New chat does, without opening History.
  // The conversation on screen stays in History, and the dialog shows its start screen.
  function startDialogConversation(container) {
    if (isLoading || currentReply !== null || chatIsEmpty()) return;
    startHistoryConversation(container);
  }

  // What the chat shows after the active conversation changed under it: the same
  // redraw the resume card makes.
  function redrawChat(container) {
    renderMessages(container);
    renderSuggestions(container);
    syncChatActions(container);
    evaluateContextSwitch();
  }

  // A row's menu is drawn under its row, inside the scrolling list, and with the
  // notebook items it can be taller than the list (and a list clips what runs past
  // it): cap it at the list's height, where it scrolls on its own, and scroll the
  // list so the menu is in view.
  function revealHistoryMenu(menu) {
    if (!menu) return;
    const list = menu.closest('.osa-history-list');
    if (list && list.clientHeight > 0) menu.style.maxHeight = `${Math.max(120, list.clientHeight - 8)}px`;
    if (typeof menu.scrollIntoView === 'function') menu.scrollIntoView({ block: 'nearest' });
  }

  function closeHistoryMenus(sheet) {
    sheet.querySelectorAll('.osa-history-menu').forEach((menu) => { menu.hidden = true; });
    sheet.querySelectorAll('.osa-history-more[aria-expanded="true"]').forEach((button) => button.setAttribute('aria-expanded', 'false'));
    // Fold the Download code choices and drop the cap revealHistoryMenu set, so a
    // reopened menu starts as it did the first time.
    sheet.querySelectorAll('.osa-history-save-choices').forEach((choices) => { choices.hidden = true; });
    sheet.querySelectorAll('.osa-history-menu-download[aria-expanded="true"]').forEach((button) => button.setAttribute('aria-expanded', 'false'));
    sheet.querySelectorAll('.osa-history-menu').forEach((menu) => { menu.style.maxHeight = ''; });
  }

  function openHistoryConversation(container, id) {
    if (isLoading) return;
    if (!activateConversation(id)) {
      historyNote = 'That chat could not be opened. It may have been deleted in another tab.';
      renderHistorySheet(container);
      return;
    }
    closeHistory(container, { restoreFocus: false });
    redrawChat(container);
    container.querySelector('.osa-chat-input input')?.focus();
  }

  function deleteHistoryConversation(container, id) {
    if (isLoading) return;
    historyClearConfirming = false;
    historyNote = deleteConversation(id) ? '' : 'That chat could not be deleted.';
    // Deleting the active chat leaves an empty one in its place.
    redrawChat(container);
    renderHistorySheet(container);
    historySheet(container).focus();
  }

  function startHistoryConversation(container) {
    if (isLoading) return;
    if (startConversation({ context: pageContext() }) === null) return;
    closeHistory(container, { restoreFocus: false });
    redrawChat(container);
    // The field on screen: in the dialog, the start screen's, since the chat is empty.
    focusChatField(container, true);
  }

  // Two clicks, as the workspace's Delete: a stray click leaves it one click from
  // clearing, and closing the panel or any other action puts it back.
  function clearHistoryClick(container) {
    if (isLoading) return;
    if (!historyClearConfirming) {
      historyClearConfirming = true;
      renderHistorySheet(container);
      return;
    }
    historyClearConfirming = false;
    clearAllConversations();
    historyNote = '';
    redrawChat(container);
    renderHistorySheet(container);
    historySheet(container).focus();
  }

  function bindHistoryPanel(container) {
    const sheet = historySheet(container);
    if (!sheet) return;
    const button = container.querySelector('.osa-history-btn');
    button?.addEventListener('click', () => toggleHistory(container));
    container.querySelector('.osa-history-scrim')?.addEventListener('click', () => closeHistory(container));
    sheet.querySelector('.osa-history-new').addEventListener('click', () => startHistoryConversation(container));
    sheet.querySelector('.osa-history-clear').addEventListener('click', () => clearHistoryClick(container));
    sheet.addEventListener('click', (event) => {
      const target = event.target && typeof event.target.closest === 'function' ? event.target : null;
      if (!target) return;
      const control = (selector) => target.closest(selector);
      let hit;
      if ((hit = control('.osa-history-open')) || (hit = control('.osa-history-menu-open'))) {
        openHistoryConversation(container, hit.getAttribute('data-id'));
      } else if ((hit = control('.osa-history-menu-delete'))) {
        deleteHistoryConversation(container, hit.getAttribute('data-id'));
      } else if ((hit = control('.osa-history-menu-continue'))) {
        continueHistoryConversation(container, hit.getAttribute('data-id'));
      } else if ((hit = control('.osa-history-menu-download'))) {
        const choices = hit.parentElement.querySelector('.osa-history-save-choices');
        const opening = choices.hidden;
        choices.hidden = !opening;
        hit.setAttribute('aria-expanded', opening ? 'true' : 'false');
        if (opening) {
          choices.querySelector('button')?.focus();
          revealHistoryMenu(hit.closest('.osa-history-menu'));
        }
      } else if ((hit = control('.osa-history-menu-save'))) {
        saveHistoryConversationCode(container, hit.getAttribute('data-id'), hit.getAttribute('data-format'));
      } else if ((hit = control('.osa-history-more'))) {
        const menu = hit.parentElement.querySelector('.osa-history-menu');
        const opening = menu.hidden;
        closeHistoryMenus(sheet);
        if (opening) {
          menu.hidden = false;
          hit.setAttribute('aria-expanded', 'true');
          menu.querySelector('button')?.focus();
          revealHistoryMenu(menu);
        }
      } else if (!control('.osa-history-menu')) {
        closeHistoryMenus(sheet);
      }
      if (!control('.osa-history-clear') && historyClearConfirming) {
        historyClearConfirming = false;
        renderHistorySheet(container);
      }
    });
    container.addEventListener('keydown', (event) => {
      if (!historyOpen) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        const openMenu = [...sheet.querySelectorAll('.osa-history-menu')].find((menu) => !menu.hidden);
        if (openMenu) {
          const more = openMenu.parentElement.querySelector('.osa-history-more');
          closeHistoryMenus(sheet);
          more?.focus();
        } else {
          closeHistory(container);
        }
        return;
      }
      if (event.key !== 'Tab') return;
      // Focus stays in the sheet while it is open: the chat behind is inert.
      const focusable = [...sheet.querySelectorAll('button:not([disabled])')].filter((el) => !el.closest('[hidden]'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = container.ownerDocument.activeElement;
      if (event.shiftKey && (active === first || active === sheet)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  // The markup of the sheet, drawn once with the widget; renderHistorySheet fills it.
  function historySheetHtml() {
    return `
        <div class="osa-history-scrim" aria-hidden="true"></div>
        <section class="osa-history-sheet" id="osa-history-sheet" role="dialog" aria-modal="true" aria-label="History" tabindex="-1">
          <div class="osa-history-grip" aria-hidden="true"></div>
          <div class="osa-history-head">
            <h2 class="osa-history-title-text">History</h2>
            <button type="button" class="osa-history-new">+ New chat</button>
          </div>
          <div class="osa-history-note" role="status" aria-live="polite"></div>
          <div class="osa-history-list"></div>
          <div class="osa-history-clear-row">
            <button type="button" class="osa-history-clear">Clear all history</button>
          </div>
          <div class="osa-history-footer">${escapeHtml(HISTORY_FOOTER)}</div>
        </section>`;
  }

  // --- Fresh chat on return ---
  // A reader who comes back to the page, in a new browser session or after the
  // server has forgotten the chat, starts a new conversation; the one they left stays
  // in the store, and the empty state offers it back (E1.2, #655).

  // How long the server keeps a session after its last request: SESSION_TTL_HOURS in
  // src/api/routers/community.py, kept equal by tests/test_frontend/test_widget_drift.py.
  const SESSION_TTL_HOURS = 24;
  const SESSION_TTL_MS = SESSION_TTL_HOURS * 60 * 60 * 1000;

  // The pop-out is told its configuration by the page that opened it, and has a
  // sessionStorage of its own, so it never decides on its own to start over: it
  // shows the chat its opener shows.
  function isPopoutWindow() {
    return !!window.__OSA_CHAT_CONFIG__;
  }

  // Whether this browser session has loaded the widget before; the first load of a
  // session sets the marker. A sessionStorage that cannot be used (blocked, or full)
  // reads as "yes", so a reader whose browser forgets nothing is not reset on every load.
  function takeSessionMarker() {
    try {
      const key = `${CONFIG.storageKey}-session`;
      if (window.sessionStorage.getItem(key) !== null) return true;
      window.sessionStorage.setItem(key, '1');
      return false;
    } catch (e) {
      return true;
    }
  }

  // Pure: whether a conversation the reader returned to should give way to a new one.
  // An empty conversation never does (one the page seeded is not empty, #730);
  // otherwise a new browser session does, and so does a conversation idle for longer
  // than the server keeps its session.
  function isFreshReturn({ hasContent, sessionMarkerPresent, updatedAt, now }) {
    if (!hasContent) return false;
    return !sessionMarkerPresent || now - updatedAt > SESSION_TTL_MS;
  }

  // --- Reseed a conversation the server forgot (E1.6) ---
  // The server keeps a session for SESSION_TTL_HOURS after its last request, and loses
  // it on a restart or when it is the least recently used. The widget cannot tell, so
  // until the server has confirmed the session in this page load, a request carries the
  // conversation so far (`prior_turns`, with the tier as `mode`); the server uses it only
  // when it just made the session, and ignores it for one it holds. The server builds
  // the framing and the fence from this untrusted text; the widget only bounds it.
  //
  // BEGIN reseed. Pure, and evaluated on its own by frontend/test-widget-reseed.js:
  // nothing between here and END may use the rest of the widget.
  const RESEED_MAX_TURNS = 12;
  const RESEED_TURN_MAX_CHARS = 2000;
  // What the server keeps of a transcript (its SUMMARY_INPUT_MAX_CHARS). Whole oldest
  // turns are left out to stay within it, so nothing is sent that it would cut, and
  // each turn is counted with the speaker label and separator the server adds to it.
  const RESEED_TOTAL_CHARS = 12000;
  const RESEED_TURN_OVERHEAD = 14;

  // `text` cut from the middle to at most `limit` characters, an ellipsis where the
  // cut is, so the start (what was asked) and the end (what was concluded) both stay.
  // Never cuts a surrogate pair in two.
  function clipTurnMiddle(text, limit = RESEED_TURN_MAX_CHARS) {
    if (text.length <= limit) return text;
    const keep = limit - 1;
    let head = text.slice(0, Math.ceil(keep / 2));
    let tail = text.slice(text.length - Math.floor(keep / 2));
    if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1);
    if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
    return `${head}\u2026${tail}`;
  }

  // The turns to carry: the user's and the assistant's text, nothing else (a reply's
  // code runs, tool results and figures are other fields of the message, never read
  // here), each bounded, and the newest RESEED_MAX_TURNS that fit RESEED_TOTAL_CHARS. The assistant's greeting,
  // which comes before the reader has said anything, is not a turn; a reply the host
  // page seeded (seed(), #730) is, since the reader has seen it and may ask about it.
  function selectReseedTurns(list) {
    const turns = [];
    let started = false;
    for (const message of Array.isArray(list) ? list : []) {
      if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue;
      if (typeof message.content !== 'string') continue;
      if (message.role === 'user') started = true;
      if (!started && !(message.role === 'assistant' && message.seeded === true)) continue;
      // A bubble that is only an error (`failed`) is not a reply the server could build on.
      if (message.failed) continue;
      const text = message.content.trim();
      if (text) turns.push({ role: message.role, text: clipTurnMiddle(text) });
    }
    const newest = turns.slice(-RESEED_MAX_TURNS);
    let total = newest.reduce((sum, turn) => sum + turn.text.length + RESEED_TURN_OVERHEAD, 0);
    while (newest.length > 1 && total > RESEED_TOTAL_CHARS) {
      total -= newest.shift().text.length + RESEED_TURN_OVERHEAD;
    }
    return newest;
  }

  // The tier the conversation was last on: the newest assistant message that says one.
  function lastReplyMode(list) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index];
      if (message && message.role === 'assistant' && !message.failed && (message.mode === 'quick' || message.mode === 'analysis')) {
        return message.mode;
      }
    }
    return null;
  }

  // What to add to a chat request: {prior_turns, mode?} or null. `list` is the
  // conversation before the message being sent. Nothing is added while the server has
  // confirmed the session within `ttlMs` (it holds it), nor when there is no assistant
  // reply to carry (an empty chat, or a first message that never got an answer).
  function reseedFields({ list, confirmedAt, now, ttlMs }) {
    if (confirmedAt !== null && now - confirmedAt <= ttlMs) return null;
    const turns = selectReseedTurns(list);
    if (!turns.some((turn) => turn.role === 'assistant')) return null;
    const fields = { prior_turns: turns };
    const mode = lastReplyMode(list);
    if (mode) fields.mode = mode;
    return fields;
  }
  // END reseed

  // --- Notice a conversation the server forgot while the page stays open (#698) ---
  // Once the server has confirmed the session, a request stops carrying the turns, so a
  // server that restarts or evicts the session would start an empty one without a word.
  // A request that carries no turns for a session it names therefore says it expects the
  // server to hold it (`expect_session`); the server then refuses with a 409 whose `code`
  // is `session_unknown`, and the widget sends the request once more with the turns.
  //
  // BEGIN session-lost. Pure, and evaluated on its own by frontend/test-widget-session-lost.js:
  // nothing between here and END may use the rest of the widget.
  const SESSION_UNKNOWN_CODE = 'session_unknown';

  // What to add to a chat request that names a session: {expect_session: true} when the
  // request carries no turns (`reseed` is what reseedFields returned for it), else null.
  function expectSessionFields({ sessionId, reseed }) {
    if (typeof sessionId !== 'string' || !sessionId || reseed) return null;
    return { expect_session: true };
  }

  // Whether a response is the server saying it holds no session for the request.
  function isSessionUnknown(status, body) {
    return status === 409 && !!body && typeof body === 'object' && body.code === SESSION_UNKNOWN_CODE;
  }
  // END session-lost

  // The conversation just left, while the empty state offers it back: {conversationId
  // (the new one), previousId, previousTitle}. Not stored: a reload shows nothing.
  let welcomeBack = null;

  // Called by init() once the history is loaded. The new conversation takes the page's
  // context (see pageContext).
  function startFreshChatOnReturn() {
    if (isPopoutWindow()) return;
    const sessionMarkerPresent = takeSessionMarker();
    if (!activeConversation) return;
    const stored = listConversations().find((c) => c.active);
    const updatedAt = stored ? stored.updatedAt : Date.now();
    if (!isFreshReturn({ hasContent: hasContent({ messages }), sessionMarkerPresent, updatedAt, now: Date.now() })) return;
    const previous = { id: activeConversation.id, title: conversationTitle(messages) };
    const id = startConversation({ context: pageContext() });
    if (id) welcomeBack = { conversationId: id, previousId: previous.id, previousTitle: previous.title };
  }

  // Whether the empty state is showing: the new conversation is still empty, and the
  // one it replaced is still saved.
  function welcomeBackShown() {
    if (!welcomeBack || !activeConversation || activeConversation.id !== welcomeBack.conversationId) return false;
    if (hasContent({ messages })) return false;
    return readStoredConversations().some((c) => c.id === welcomeBack.previousId);
  }

  // The welcome and the resume card, drawn after the greeting.
  function appendWelcomeBack(container, messagesEl) {
    if (!welcomeBackShown()) return;
    const context = activeConversation.context;
    const about = context && context.type === 'dataset'
      ? ` about <code>${escapeHtml(context.id)}</code>`
      : '';
    const wrapper = document.createElement('div');
    wrapper.className = 'osa-welcome-back';
    wrapper.innerHTML = `
      <div class="osa-welcome-back-text">Welcome back. This is a new chat${about}.</div>
      <button type="button" class="osa-resume-card">
        ${ICONS.history}
        <span class="osa-resume-card-text">Pick up where you left off: <strong>${escapeHtml(welcomeBack.previousTitle || 'your last chat')}</strong></span>
      </button>`;
    wrapper.querySelector('.osa-resume-card').addEventListener('click', () => {
      const previousId = welcomeBack && welcomeBack.previousId;
      if (!previousId || !activateConversation(previousId)) return;
      welcomeBack = null;
      renderMessages(container);
      renderSuggestions(container);
      syncChatActions(container);
      evaluateContextSwitch();
      // The card the reader pressed is gone with the welcome: focus goes to the input.
      container.querySelector('.osa-chat-input input')?.focus();
    });
    messagesEl.appendChild(wrapper);
  }

  // --- Handover (E8.3) ---
  // A community that routes between a quick and an analysis model answers most turns on
  // the quick one. A turn that asks for code or a plot moves the chat to the analysis
  // model on a NEW server session, and the stream says so with `handover` events
  // (src/api/handover.py): `summarizing`, then `summarized` (what the quick model wrote
  // down for the analysis model), then `started` (the new session and its model). The
  // analysis run follows through the ordinary path. This block draws what the reader
  // sees of that (board A6): a card for the steps, a divider where the session changes,
  // and a label for the mode a reply ran in.
  //
  // The handover is kept on the assistant message that the analysis run answers
  // (`msg.handover`), and the mode on every reply that reports one (`msg.mode`, from
  // `done.mode`), so a reload, or a chat opened from History, draws the same card,
  // divider and label from stored data. The summary is model output: it is only ever
  // set as text, never as markup.

  const HANDOVER_STAGES = ['summarizing', 'summarized', 'started'];
  // The summary is at most 150 words (SUMMARY_MAX_WORDS in src/agents/model_routing.py);
  // this bounds what is kept whatever a stream or a stored record says.
  const HANDOVER_SUMMARY_LIMIT = 2000;
  const HANDOVER_COUNT_LIMIT = 100000;
  const REPLY_MODES = ['quick', 'analysis'];
  const MODE_LABELS = { quick: 'Quick', analysis: 'Analysis' };
  const MODE_NOTE = 'Quick answers use a smaller, faster model. Running code and plots use the analysis model.';
  const HANDOVER_CHECK_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M5 12l5 5 9-10"></path></svg>';

  // The mode a reply reports, or null for anything else.
  function normalizeReplyMode(value) {
    return typeof value === 'string' && REPLY_MODES.includes(value) ? value : null;
  }

  function handoverCount(value) {
    return Number.isInteger(value) && value >= 0 ? Math.min(value, HANDOVER_COUNT_LIMIT) : null;
  }

  // A handover as the widget keeps it, from a stream event's fields or a stored record:
  // {stage, messages, words, summary, degraded, model}. Each field is checked and
  // bounded; a field that is not valid is left out, and a record without a known stage
  // is nothing (null).
  function normalizeHandover(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!HANDOVER_STAGES.includes(raw.stage)) return null;
    const handover = { stage: raw.stage };
    const messageCount = handoverCount(raw.messages);
    if (messageCount !== null) handover.messages = messageCount;
    const wordCount = handoverCount(raw.words);
    if (wordCount !== null) handover.words = wordCount;
    if (typeof raw.summary === 'string' && raw.summary) {
      handover.summary = raw.summary.slice(0, HANDOVER_SUMMARY_LIMIT);
    }
    if (raw.degraded === true) handover.degraded = true;
    if (isValidModelId(raw.model)) handover.model = raw.model;
    return handover;
  }

  // The handover a stream event moves a reply's to, or null when the event is not one
  // this widget knows (an unknown stage), which changes nothing. Fields it does not
  // know are not read.
  function nextHandover(current, event) {
    if (!event || !HANDOVER_STAGES.includes(event.stage)) return null;
    if (event.stage === 'summarizing') return normalizeHandover({ stage: 'summarizing' });
    const kept = current || {};
    if (event.stage === 'summarized') {
      return normalizeHandover({
        stage: 'summarized',
        messages: event.messages,
        words: event.words,
        summary: event.summary,
        degraded: event.degraded,
      });
    }
    return normalizeHandover({ ...kept, stage: 'started', model: event.model });
  }

  // The stream's `handover` event: record it on the reply it belongs to and draw it.
  function noticeHandover(container, message, event) {
    if (!message) return;
    const before = message.handover;
    const next = nextHandover(before, event);
    if (!next) return;
    message.handover = next;
    renderMessages(container);
    // Said once to a screen reader, after the redraw (which empties the announcer when
    // there is no status of its own to say). `summarized` and `started` arrive back to
    // back and the one polite region would drop the first, so `started` says both.
    const announcer = container.querySelector('.osa-status-announcer');
    let spoken = handoverSpoken(next);
    if (next.stage === 'started' && before && before.stage === 'summarized') {
      spoken = `${handoverSpoken(before)}. ${spoken}`;
    }
    if (announcer && spoken) announcer.textContent = spoken;
  }

  function handoverSpoken(handover) {
    if (handover.stage === 'summarizing') return 'Summarizing our conversation';
    if (handover.stage === 'started') return 'Handing it to the analysis model with your question';
    return handover.degraded ? 'The summary could not be written' : 'Summarized our conversation';
  }

  function plural(count, noun) {
    return `${count} ${noun}${count === 1 ? '' : 's'}`;
  }

  // The first line of the card once the summary step is over.
  function summarizedText(handover) {
    if (handover.degraded) {
      return 'The summary could not be written, so the analysis model is told your own words.';
    }
    if (handover.messages === undefined || handover.words === undefined) {
      return 'Summarized our conversation';
    }
    return `Summarized our conversation (${plural(handover.messages, 'message')}, ${plural(handover.words, 'word')})`;
  }

  // One step of the card: a marker (a turning ring while it is under way, a check once
  // done, a dash for a step that did not finish) and its words.
  function handoverStep(kind, text) {
    const row = document.createElement('div');
    row.className = 'osa-handover-step';
    const marker = document.createElement('span');
    marker.className = `osa-handover-marker osa-handover-${kind}`;
    marker.setAttribute('aria-hidden', 'true');
    if (kind === 'done') marker.innerHTML = HANDOVER_CHECK_ICON;
    else if (kind === 'stopped') marker.textContent = '–';
    row.appendChild(marker);
    const words = document.createElement('span');
    words.textContent = text;
    row.appendChild(words);
    return row;
  }

  // The card, and under it the divider where the analysis session begins, for a reply
  // that has a handover: one element, drawn before the reply.
  function handoverElement(msg, msgIndex, handover) {
    // Under way while this reply is the one being written; a stored card is over.
    const live = isLoading && msgIndex === messages.length - 1;
    const group = document.createElement('div');
    group.className = 'osa-handover-group';

    // A group, not a region: a long chat holds one card per handover, and each would be
    // a landmark.
    const card = document.createElement('div');
    card.className = 'osa-handover';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', 'Handing over to the analysis model');
    const title = document.createElement('div');
    title.className = 'osa-handover-title';
    title.textContent = 'Starting an analysis session';
    card.appendChild(title);

    if (handover.stage === 'summarizing') {
      card.appendChild(live
        ? handoverStep('live', 'Summarizing our conversation…')
        : handoverStep('stopped', 'Did not finish summarizing our conversation'));
    } else {
      card.appendChild(handoverStep('done', summarizedText(handover)));
    }
    if (handover.stage === 'started') {
      const waiting = live && !hasVisibleText(msg.content);
      card.appendChild(handoverStep(waiting ? 'live' : 'done', 'Handing it to the analysis model with your question'));
    }
    if (handover.summary) {
      const details = document.createElement('details');
      details.className = 'osa-handover-told';
      details.open = msg._handoverOpen === true;
      const summary = document.createElement('summary');
      summary.textContent = 'What the analysis model is told';
      const told = document.createElement('p');
      told.textContent = handover.summary;
      details.appendChild(summary);
      details.appendChild(told);
      // Kept on the reply, so a redraw (a streamed chunk) does not close what the reader opened.
      details.addEventListener('toggle', () => { msg._handoverOpen = details.open; });
      card.appendChild(details);
    }
    group.appendChild(card);

    if (handover.stage === 'started') {
      const divider = document.createElement('div');
      divider.className = 'osa-handover-divider';
      divider.setAttribute('role', 'separator');
      const text = handover.model
        ? `Analysis session · ${getModelLabel(handover.model)}`
        : 'Analysis session';
      divider.setAttribute('aria-label', text);
      const label = document.createElement('span');
      label.textContent = text;
      divider.appendChild(label);
      group.appendChild(divider);
    }
    return group;
  }

  // What renderMessages draws for a reply on account of a handover or a mode: an
  // element to put before the reply (the card and divider, or null), and the tag a
  // quick reply carries beside its label ('' for any other). The one hook the render
  // loop calls.
  function handoverParts(msg, msgIndex) {
    if (msg.role !== 'assistant') return { before: null, tag: '' };
    const handover = normalizeHandover(msg.handover);
    return {
      before: handover ? handoverElement(msg, msgIndex, handover) : null,
      tag: msg.mode === 'quick' ? '<span class="osa-quick-tag">Quick answers</span>' : '',
    };
  }

  // The mode the conversation is in now: the last reply that reported one, or null (a
  // community whose stream sends no mode, or a chat with no reply yet).
  function currentReplyMode() {
    for (let index = messages.length - 1; index >= 0; index--) {
      const mode = messages[index] && messages[index].role === 'assistant'
        ? normalizeReplyMode(messages[index].mode)
        : null;
      if (mode) return mode;
    }
    return null;
  }

  // The header's mode label and the footnote under the conversation, shown only while a
  // mode is known. Called after every redraw of the messages, so a new chat clears them
  // and a chat opened from History brings them back.
  function syncModeChrome(container) {
    const mode = currentReplyMode();
    const label = container.querySelector('.osa-mode-label');
    if (label) {
      label.hidden = !mode;
      label.textContent = mode ? MODE_LABELS[mode] : '';
      if (mode) label.setAttribute('aria-label', `Mode: ${MODE_LABELS[mode]}`);
      else label.removeAttribute('aria-label');
    }
    const note = container.querySelector('.osa-mode-note');
    if (note) note.hidden = !mode;
  }

  // --- Context switch ---
  // A conversation has a context: the dataset the page names (setDataset), or the
  // dataset search (a page under CONFIG.searchPaths), or none (E1.3, #656).

  // Pure: the context a page gives a conversation, or null when it gives none and the
  // conversation keeps the one it has. A dataset wins over a search path; a search path
  // matches the pathname itself and anything below it at a path-segment boundary
  // (/discover matches /discover/x, not /discovery); "/" matches the home page only.
  function contextForPage(dataset, pathname, searchPaths) {
    if (dataset && isValidDatasetId(dataset.id)) return { type: 'dataset', id: dataset.id };
    const path = typeof pathname === 'string' ? pathname : '';
    for (const raw of Array.isArray(searchPaths) ? searchPaths : []) {
      if (typeof raw !== 'string' || !raw.startsWith('/')) continue;
      const base = raw.replace(/\/+$/, '');
      // "/" is the home page alone: as a prefix it would be every page.
      if (base === '') {
        if (/^\/+$/.test(path)) return { type: 'search' };
        continue;
      }
      if (path === base || path.startsWith(`${base}/`)) return { type: 'search' };
    }
    return null;
  }

  // The context of the page on screen now.
  function pageContext() {
    return contextForPage(currentDataset, window.location.pathname, CONFIG.searchPaths);
  }

  // A context as the notice and the continue button name it: a dataset by its id, the
  // search page as "search".
  function contextName(context) {
    return context && context.type === 'dataset' ? context.id : 'search';
  }

  // The same, as a place in a sentence.
  function contextPlace(context) {
    return context && context.type === 'dataset' ? context.id : 'the dataset search';
  }

  // Pure: whether two contexts are the same one (null is a context: none).
  function sameContext(a, b) {
    if (!a || !b) return !a && !b;
    return a.type === b.type && (a.type !== 'dataset' || a.id === b.id);
  }

  // The notice is on screen while the page's context differs from a chat that holds
  // the reader's questions or a reply the page seeded: {conversationId, from, to}. Not stored.
  let pendingSwitch = null;
  // What choosing "Continue" left in a chat: {conversationId, from, to, atIndex, told}.
  // `atIndex` is where the divider goes (the message count when it was chosen); `told`
  // is set once the server has answered a request that carried the move, so a send
  // that failed keeps it for the next. Not stored: the divider is for this page view.
  let contextMove = null;

  function pendingSwitchShown() {
    return pendingSwitch && activeConversation && pendingSwitch.conversationId === activeConversation.id
      ? pendingSwitch
      : null;
  }

  // The move chosen in the active chat that no answered request has carried yet.
  function untoldMove() {
    if (!contextMove || contextMove.told || !activeConversation) return null;
    return contextMove.conversationId === activeConversation.id ? contextMove : null;
  }

  // The move the request being built carries, or null. The server is told where the
  // reader is from the dataset the request names (none: the search page), so a move is
  // carried only while the page is still where the reader moved to; a page that has
  // since become neither would have the server told something false.
  function carriedMove() {
    const move = untoldMove();
    if (!move) return null;
    const page = pageContext();
    return page && sameContext(move.to, page) ? move : null;
  }

  // The move the next request tells the server about, as {type, id?}, or null.
  function pendingMovedFrom() {
    const move = carriedMove();
    return move ? normalizeConversationContext(move.from) : null;
  }

  // Decide what the page's context means for the active conversation, and draw or
  // remove the notice. Called when the widget loads, when the page names another
  // dataset, when the community config arrives (a search path may be new), and before
  // a send (a single-page site moves without telling the widget). A page that gives no
  // context keeps the conversation's. With nothing in the chat (no question from the
  // reader, no reply the page seeded), or a chat that has no context yet, the new context
  // is adopted silently: there is nothing earlier it could be confused with. A chat the
  // page seeded does ask, so a seeded summary of one dataset is never carried silently
  // under another page's context. A pop-out never asks: it shows its
  // opener's chat.
  function evaluateContextSwitch() {
    if (isPopoutWindow() || !activeConversation) return;
    const page = pageContext();
    let adopted = false;
    if (!page || sameContext(page, activeConversation.context)) {
      pendingSwitch = null;
    } else if (!hasContent({ messages }) || !activeConversation.context) {
      activeConversation.context = page;
      pendingSwitch = null;
      adopted = true;
    } else {
      pendingSwitch = { conversationId: activeConversation.id, from: activeConversation.context, to: page };
    }
    const container = document.querySelector('.osa-chat-widget');
    if (!container) return;
    if (adopted && welcomeBackShown()) renderMessages(container);
    renderContextNotice(container);
  }

  let pageMovesWatched = false;

  // A site that moves without calling setDataset (the back and forward buttons of a
  // single-page site) is noticed when the browser reports it, so the notice appears
  // before the next send. A pushState navigation reports nothing: it is found at the
  // send, or when the host calls setDataset. Only the path matters, so a hash change
  // is not watched.
  function watchPageMoves() {
    if (pageMovesWatched) return;
    pageMovesWatched = true;
    window.addEventListener('popstate', () => evaluateContextSwitch());
  }

  // The notice above the input (board A1), or none. It goes into a live region that is
  // always in the page (an announcement is made when content is added to a region
  // already there, not when the region arrives with its content). Rebuilt only when what
  // it says changes, so a streamed reply's redraws leave a focused button alone.
  function renderContextNotice(container) {
    const live = pendingSwitchShown();
    const key = live ? JSON.stringify([live.from, live.to]) : '';
    const existing = container.querySelector('.osa-context-notice');
    if (existing && existing.getAttribute('data-key') === key) return;
    if (existing) existing.remove();
    if (!live) return;
    const slot = container.querySelector('.osa-context-notice-slot');
    if (!slot) return;
    const where = live.to.type === 'dataset'
      ? `You're on a new dataset, <code>${escapeHtml(live.to.id)}</code>.`
      : "You're on the dataset search.";
    const old = escapeHtml(contextName(live.from));
    const notice = document.createElement('div');
    notice.className = 'osa-context-notice';
    notice.setAttribute('data-key', key);
    notice.innerHTML = `
      <div class="osa-context-notice-body">
        ${ICONS.swap}
        <p>${where} <strong>Your next message starts a new chat;</strong> the ${old} chat is saved.</p>
      </div>
      <button type="button" class="osa-context-continue">Continue the ${old} chat instead</button>`;
    notice.querySelector('.osa-context-continue').addEventListener('click', () => continueInContext(container));
    slot.appendChild(notice);
  }

  // "Continue the <old> chat instead": the chat takes the page's context, shows the
  // divider, and the next request tells the server the reader moved.
  function continueInContext(container) {
    const live = pendingSwitchShown();
    if (!live) return;
    // A second move before the first was told is one move, from where the chat started;
    // a move back to where it started is no move at all.
    const earlier = untoldMove();
    const from = earlier ? earlier.from : live.from;
    activeConversation.context = normalizeConversationContext(live.to);
    contextMove = sameContext(from, live.to)
      ? null
      : {
        conversationId: activeConversation.id,
        from,
        to: live.to,
        atIndex: messages.length,
        told: false,
      };
    pendingSwitch = null;
    saveHistoryQuietly('continuing in a new context');
    renderMessages(container);
    renderContextNotice(container);
    container.querySelector('.osa-chat-input input')?.focus();
  }

  // The divider and the note on what the assistant is told, drawn in the messages at
  // the point the reader continued, or null when this is not that point.
  function contextMoveElementAt(index) {
    const move = contextMove;
    if (!move || !activeConversation || move.conversationId !== activeConversation.id) return null;
    if (move.atIndex !== index) return null;
    const from = escapeHtml(contextPlace(move.from));
    const to = escapeHtml(contextPlace(move.to));
    const toCode = move.to.type === 'dataset' ? `<code>${to}</code>` : to;
    const element = document.createElement('div');
    element.className = 'osa-context-move';
    element.innerHTML = `
      <div class="osa-context-divider"><span>Moved to ${toCode} &middot; continuing this chat</span></div>
      <div class="osa-context-told">The assistant is told: <em>the reader moved from ${from} to ${to}; compare or continue as they ask.</em></div>`;
    return element;
  }

  // Before a message is sent: a page context that differs from the chat's, with the
  // reader's questions in it, starts a new chat in the page's context, unless the
  // reader chose to continue (which already made the contexts the same).
  function prepareContextForSend() {
    evaluateContextSwitch();
    const live = pendingSwitchShown();
    if (!live) return;
    pendingSwitch = null;
    contextMove = null;
    startConversation({ context: live.to });
  }

  // The server has answered a request that carried `move` (see carriedMove); an answer
  // to a request built before the move was chosen does not use it up.
  function markContextMoveTold(move) {
    if (move) move.told = true;
  }

  // Get page context (URL, title, widget instructions, the dataset and a move) for contextual
  // answers. `withBudget` adds the reader's memory budget, for a request that declares the
  // client tools (see withMemoryBudget for the one that is sent before they are known).
  function getPageContext(withBudget = false) {
    // Widget instructions are always sent if configured, even if page context is off
    const hasWidgetInstructions = typeof CONFIG.widgetInstructions === 'string'
      && CONFIG.widgetInstructions.trim() !== '';
    syncPrivacyChoices();
    const hasPageContext = CONFIG.allowPageContext && pageContextEnabled;
    // The dataset on screen and a move the reader chose are about the chat itself, so,
    // like the widget instructions, they are sent whether or not the reader shares the
    // page's URL.
    const datasetId = currentDataset ? currentDataset.id : null;
    const movedFrom = pendingMovedFrom();
    // The reader's memory budget goes with a request that declares the client tools
    // (`withBudget`) on a page that can run code in the browser (the controller exists),
    // and with none of a page that cannot: there is nothing to size there. Like the
    // dataset, it is about the chat, so it is sent whether or not the reader shares the
    // page's URL.
    const memoryBudget = withBudget && browserTools ? normalizeMemoryBudget(userSettings.memoryBudgetMb) : null;

    if (!hasPageContext && !hasWidgetInstructions && !datasetId && !movedFrom && !memoryBudget) {
      return null;
    }

    const context = {};
    if (hasPageContext) {
      context.url = window.location.href;
      context.title = document.title || null;
    }
    if (hasWidgetInstructions) {
      context.widget_instructions = CONFIG.widgetInstructions;
    }
    if (datasetId) context.dataset_id = datasetId;
    if (movedFrom) context.moved_from = movedFrom;
    if (memoryBudget) context.memory_budget_mb = memoryBudget;
    return context;
  }

  // `context` (getPageContext's, or null) with the reader's memory budget added. For the
  // first request, whose page context is captured when the question is sent, before the
  // wait for the runtime: only the budget is decided after it, and only for a request that
  // declares tools to run code with (one sent with streaming off declares none).
  function withMemoryBudget(context) {
    return { ...(context || {}), memory_budget_mb: normalizeMemoryBudget(userSettings.memoryBudgetMb) };
  }

  // Load page context preference from localStorage
  function loadPageContextPreference() {
    if (!CONFIG.allowPageContext) {
      pageContextEnabled = false;
      return;
    }
    pageContextEnabled = CONFIG.pageContextDefaultEnabled;
    syncPrivacyChoices();
  }

  // Save page context preference to localStorage; false when the browser would not keep it.
  function savePageContextPreference() {
    try {
      localStorage.setItem(CONFIG.pageContextStorageKey, pageContextEnabled.toString());
      unsavedChoices.delete(CONFIG.pageContextStorageKey);
      return true;
    } catch (e) {
      console.warn('Could not save page context preference:', e);
      unsavedChoices.add(CONFIG.pageContextStorageKey);
      return false;
    }
  }

  // Load user settings from localStorage
  function loadUserSettings() {
    const storageKey = `osa-settings-${CONFIG.communityId}`;
    try {
      const saved = localStorage.getItem(storageKey);
      if (!saved) {
        userSettings = defaultUserSettings();
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(saved);
      } catch (jsonErr) {
        console.error('[OSA] Saved settings contain invalid JSON:', jsonErr.message);
        queuePendingNotice('Saved settings are corrupted. Using defaults.');
        userSettings = defaultUserSettings();
        // Clear corrupted data
        try { localStorage.removeItem(storageKey); } catch {}
        return;
      }

      // Parsed to something that is not an object (null, a number, a string): corrupt too.
      // Reading its fields below would throw, and the storage message would hide why.
      if (!parsed || typeof parsed !== 'object') {
        console.error('[OSA] Saved settings are not an object, ignoring');
        queuePendingNotice('Saved settings are corrupted. Using defaults.');
        userSettings = defaultUserSettings();
        try { localStorage.removeItem(storageKey); } catch {}
        return;
      }

      // Validate API key format if present: either an Anthropic or an
      // OpenRouter key. keyProvider is never read from storage directly;
      // it is always re-derived from the key itself below, so settings
      // saved before this phase (with no keyProvider at all) still work.
      if (parsed.apiKey && !isValidApiKey(parsed.apiKey)) {
        console.error('[OSA] Saved API key has invalid format, ignoring');
        queuePendingNotice('Your saved API key is invalid and was ignored.');
        parsed.apiKey = null;
      }

      // Validate model format if present
      if (parsed.model && !isValidModelId(parsed.model)) {
        console.error('[OSA] Saved model has invalid format, ignoring');
        queuePendingNotice('Your saved model selection is invalid and was ignored.');
        parsed.model = null;
      }
      // An alias moves to the offered model it stands for, and the rules Settings applies
      // when it saves are applied to what it saved before: an older widget, or a server
      // that changed since, may have left a pair the server now refuses. Only the rules
      // the widget's own lists can settle run here; the rest wait for the community's
      // offered list (see reconcileSavedModel).
      if (parsed.model) {
        parsed.model = canonicalModelId(parsed.model);
        const problem = modelKeyProblem(parsed.model, parsed.apiKey);
        if (problem) {
          console.error('[OSA] Saved model cannot be used with the saved key, ignoring:', problem);
          queuePendingNotice(`Your saved model ${parsed.model} was reset to the community default. ${problem}`);
          parsed.model = null;
        }
      }

      userSettings = {
        apiKey: parsed.apiKey || null,
        model: parsed.model || null,
        keyProvider: inferKeyProvider(parsed.apiKey || ''),
        // Settings saved before the budget existed have none, which is the default and
        // no cause for a notice. One that is there but not an offered size reads as the
        // default too: the server refuses any other, so it must not be sent.
        memoryBudgetMb: normalizeMemoryBudget(parsed.memoryBudgetMb)
      };
    } catch (e) {
      // localStorage access error
      console.error('[OSA] Cannot access localStorage for settings:', e.message);
      queuePendingNotice('Cannot access browser storage. Settings will not persist.');
      userSettings = defaultUserSettings();
    }
  }

  // The saved model against the rules that need the community's own offered list, run
  // when that list arrives (loadUserSettings could not: see modelKeyProblem). A pair the
  // server would refuse on every send is reset to the community default for this session,
  // with the reason; what is stored is left for the reader to replace in Settings.
  function reconcileSavedModel() {
    if (!userSettings.model) return;
    const problem = modelKeyProblem(userSettings.model, userSettings.apiKey);
    if (!problem) return;
    console.error('[OSA] Saved model cannot be used with the saved key, using the community default:', problem);
    queuePendingNotice(`Your saved model ${userSettings.model} was reset to the community default. ${problem}`);
    userSettings.model = null;
    const container = document.querySelector('.osa-chat-widget');
    if (container && isOpen) flushPendingNotice(container);
  }

  // Save user settings to localStorage
  function saveUserSettings() {
    const storageKey = `osa-settings-${CONFIG.communityId}`;
    try {
      localStorage.setItem(storageKey, JSON.stringify(userSettings));
    } catch (e) {
      console.error('[OSA] Could not save user settings:', e);
      // Show error to user - this is critical
      const container = document.querySelector('.osa-chat-widget');
      if (container) {
        showError(container, 'Could not save settings. Storage may be full or disabled. Your settings will not persist.');
      }
      throw e; // Re-throw so caller knows save failed
    }
  }

  // Disable widget when configuration is invalid
  function disableWidget(container, message) {
    if (!container) return;

    showError(container, message);

    // Disable input and send button
    const input = container.querySelector('.osa-chat-input input');
    const sendBtn = container.querySelector('.osa-send-btn');

    if (input) {
      input.disabled = true;
      input.placeholder = 'Widget unavailable';
    }
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.style.opacity = '0.5';
      sendBtn.style.cursor = 'not-allowed';
    }
  }

  // Fetch community config (default model + widget display settings) from API
  // However the fetch ends (applied, refused, unreachable), a launcher waiting for
  // it is shown (#475).
  // Copy a community config's `widget` block into CONFIG, for every field the
  // embedder has not set itself (setConfig outranks the community). Returns whether
  // anything changed. Explicit null/undefined checks, not truthiness, so that a null
  // initial_message from the API correctly replaces the hardcoded HED default. Used
  // for the fresh config, and for the one remembered from the last load (#475).
  function applyWidgetDisplay(w) {
    let changed = false;
    if (w.title != null && !_userSetKeys.has('title')) {
      CONFIG.title = w.title;
      changed = true;
    }
    if ('initial_message' in w && !_userSetKeys.has('initialMessage')) {
      CONFIG.initialMessage = w.initial_message || '';
      changed = true;
    }
    if (w.placeholder != null && !_userSetKeys.has('placeholder')) {
      CONFIG.placeholder = w.placeholder;
      changed = true;
    }
    if (w.suggested_questions != null && !_userSetKeys.has('suggestedQuestions')) {
      CONFIG.suggestedQuestions = w.suggested_questions;
      changed = true;
    }
    if (w.dataset_suggested_questions != null && !_userSetKeys.has('datasetSuggestedQuestions')) {
      CONFIG.datasetSuggestedQuestions = w.dataset_suggested_questions;
      changed = true;
    }
    if (w.search_paths != null && !_userSetKeys.has('searchPaths')) {
      // Paths only: anything else the server sent is not a place the reader can be.
      CONFIG.searchPaths = Array.isArray(w.search_paths)
        ? w.search_paths.filter((path) => typeof path === 'string' && path.startsWith('/'))
        : [];
      changed = true;
    }
    if (w.center_start != null && !_userSetKeys.has('centerStart')) {
      CONFIG.centerStart = w.center_start;
      changed = true;
    }
    if (w.analysis_docs != null && !_userSetKeys.has('analysisDocs')) {
      CONFIG.analysisDocs = w.analysis_docs;
      changed = true;
    }
    if (w.privacy_url != null && !_userSetKeys.has('privacyUrl')) {
      CONFIG.privacyUrl = w.privacy_url;
      changed = true;
    }
    if (w.theme_color != null && !_userSetKeys.has('themeColor')) {
      CONFIG.themeColor = w.theme_color;
      changed = true;
    }
    if (w.user_bubble_color != null && !_userSetKeys.has('userBubbleColor')) {
      CONFIG.userBubbleColor = w.user_bubble_color;
      changed = true;
    }
    if (w.theme_text_color != null && !_userSetKeys.has('themeTextColor')) {
      CONFIG.themeTextColor = w.theme_text_color;
      changed = true;
    }
    if (w.accent_color != null && !_userSetKeys.has('accentColor')) {
      CONFIG.accentColor = w.accent_color;
      changed = true;
    }
    if (w.user_bubble_text_color != null && !_userSetKeys.has('userBubbleTextColor')) {
      CONFIG.userBubbleTextColor = w.user_bubble_text_color;
      changed = true;
    }
    if (w.logo_url != null && !_userSetKeys.has('logo')) {
      // Resolve path-only logo URLs (starting with '/') against the API endpoint
      if (w.logo_url.startsWith('/')) {
        CONFIG.logo = CONFIG.apiEndpoint + w.logo_url;
      } else {
        CONFIG.logo = w.logo_url;
      }
      changed = true;
    }
    if (w.launcher != null && !_userSetKeys.has('launcher')) {
      CONFIG.launcher = w.launcher;
      changed = true;
    }
    if (w.launcher_label != null && !_userSetKeys.has('launcherLabel')) {
      CONFIG.launcherLabel = w.launcher_label;
      changed = true;
    }
    for (const [field, key] of LAUNCHER_GEOMETRY_KEYS) {
      if (w[field] != null && !_userSetKeys.has(key)) {
        CONFIG[key] = w[field];
        changed = true;
      }
    }
    if (w.color_scheme != null && !_userSetKeys.has('colorScheme')) {
      if (COMMUNITY_COLOR_SCHEMES.includes(w.color_scheme)) {
        CONFIG.colorScheme = w.color_scheme;
        changed = true;
      } else {
        warnInvalidColorScheme('color_scheme from the community config', w.color_scheme, COMMUNITY_COLOR_SCHEMES);
      }
    }
    if (w.expand != null && !_userSetKeys.has('expand')) {
      if (EXPAND_MODES.includes(w.expand)) {
        CONFIG.expand = w.expand;
        changed = true;
      } else {
        warnInvalidExpand('expand from the community config', w.expand);
      }
    }
    return changed;
  }

  // The community's look, remembered from the last load (#475), so the widget is
  // drawn in it from the first frame instead of in the built-in defaults until the
  // config request returns. Only the `widget` block the server sent, applied through
  // applyWidgetDisplay's checks exactly as a fresh one is; the fresh config still
  // arrives, wins, and replaces it. The API endpoint is stored beside it, so a page
  // pointed at another deployment starts fresh.
  function widgetMemoryKey(communityId = CONFIG.communityId) {
    return `osa-widget-config-${communityId}`;
  }

  function readRememberedWidget() {
    try {
      const raw = localStorage.getItem(widgetMemoryKey());
      if (!raw) return null;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object' || saved.apiEndpoint !== CONFIG.apiEndpoint) return null;
      const widget = saved.widget;
      if (!widget || typeof widget !== 'object' || Array.isArray(widget)) return null;
      return widget;
    } catch (e) {
      console.warn('[OSA] Ignoring the remembered widget config:', e.message || e);
      return null;
    }
  }

  // `requested` is the community and endpoint the config was fetched for, which a
  // setConfig during the fetch may no longer match.
  function rememberWidget(widget, requested) {
    try {
      localStorage.setItem(widgetMemoryKey(requested.communityId),
        JSON.stringify({ apiEndpoint: requested.apiEndpoint, widget }));
    } catch (e) {
      // Storage full or blocked: the next load draws the defaults first, as before.
      console.warn('[OSA] Could not remember the widget config:', e.message || e);
    }
  }

  // Show a launcher that was waiting for the community config (#475). The waiting
  // class also turns transitions off, so reading the layout first commits the
  // community's colors while they are off; removing the class then shows the button
  // already in them, with no fade from the defaults.
  function revealLauncher() {
    launcherWaiting = false;
    const container = document.querySelector('.osa-chat-widget');
    if (container && container.classList.contains('osa-launcher-waiting')) {
      container.getBoundingClientRect();
      container.classList.remove('osa-launcher-waiting');
    }
    for (const run of launcherShownCallbacks.splice(0)) run();
  }

  // Run `fn` once the launcher is on screen: now, or when a first visit's wait ends.
  function whenLauncherShown(fn) {
    if (launcherWaiting) launcherShownCallbacks.push(fn);
    else fn();
  }

  async function fetchCommunityConfig() {
    try {
      await loadCommunityConfig();
    } finally {
      revealLauncher();
    }
  }

  async function loadCommunityConfig() {
    const requested = { communityId: CONFIG.communityId, apiEndpoint: CONFIG.apiEndpoint };
    // Validate communityId before making request
    if (!isValidCommunityId(CONFIG.communityId)) {
      console.error('[OSA] Invalid communityId, cannot fetch default model');
      const container = document.querySelector('.osa-chat-widget');
      if (container && isOpen) {
        disableWidget(container, 'Invalid community configuration. Please check your widget setup.');
      }
      return;
    }

    try {
      const response = await fetch(`${CONFIG.apiEndpoint}/${CONFIG.communityId}`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000)
      });

      if (!response.ok) {
        console.error(`[OSA] Community config fetch failed: HTTP ${response.status}`);
        const container = document.querySelector('.osa-chat-widget');
        if (container && isOpen) {
          disableWidget(container, `Failed to load community configuration (HTTP ${response.status}). Please try again later.`);
        }
        return;
      }

      const data = await response.json();
      if (data && data.default_model) {
        communityDefaultModel = data.default_model;
        console.log(`[OSA] Loaded default model: ${communityDefaultModel}`);
      } else {
        console.error('[OSA] Community default model not found in API response');
        const container = document.querySelector('.osa-chat-widget');
        if (container && isOpen) {
          disableWidget(container, 'Community configuration is incomplete. Please contact support.');
        }
      }

      // Offered models drive the settings model menu; DEFAULT_MODELS remains
      // the fallback if this is missing (older backend) or empty.
      if (data && Array.isArray(data.offered_models) && data.offered_models.length > 0) {
        offeredModels = data.offered_models.map(m => ({
          value: m.id,
          label: m.label,
          platformOnly: m.platform_only === true
        }));
        reconcileSavedModel();
      } else {
        console.warn(
          '[OSA] Community config response has no offered_models; falling back to DEFAULT_MODELS. ' +
          'This is expected against an older backend during a rolling deploy, but should not persist.'
        );
      }

      // Apply widget display config from API for fields not explicitly set by the embedder,
      // and remember it for the next load (#475).
      if (data && data.widget && typeof data.widget === 'object' && !Array.isArray(data.widget)) {
        if (displayDefaults) {
          // A remembered look was drawn first: back to the defaults, then the fresh
          // config, so that it wins for every field, including one it leaves out.
          for (const key of DISPLAY_KEYS) {
            if (!_userSetKeys.has(key)) CONFIG[key] = displayDefaults[key];
          }
          displayDefaults = null;
          applyWidgetDisplay(data.widget);
          applyWidgetConfig();
        } else if (applyWidgetDisplay(data.widget)) {
          applyWidgetConfig();
        }
        rememberWidget(data.widget, requested);
        // A search path the config names may make this page the search page.
        evaluateContextSwitch();
      } else if (data) {
        console.warn('[OSA] API response missing widget config; using local defaults');
      }

      setUpBrowserTools(data);
    } catch (e) {
      console.error('[OSA] Could not fetch community config:', e.message || e);
      const container = document.querySelector('.osa-chat-widget');
      if (container && isOpen) {
        disableWidget(container, 'Network error loading configuration. Please check your connection and try again.');
      }
    }
  }

  // --- Browser code execution (#431) ---------------------------------------
  //
  // A community that configures client tools gets a Python runtime in this
  // page, loaded from a separate file whose hash this script carries (see
  // RUNTIME_BUNDLE_INTEGRITY). Everything here degrades to "no code execution"
  // rather than failing the widget: the tools are declared to the server only
  // once the runtime has loaded, so a page that blocks it never receives a
  // request to run code it cannot answer.

  // Mirrors MAX_BROWSER_RUNS_PER_REPLY in src/core/limits.py, which the server
  // enforces: the run with no budget left refuses a further browser call in
  // writing. The widget stops at the same number so an older server cannot
  // make it loop either. test-widget-tools.js checks the two agree.
  const MAX_BROWSER_RUNS_PER_REPLY = 20;

  // How long to wait before each retry of a result the worker's per-minute
  // limit refused. That limit counts every resume, and a reply that runs code
  // quickly can reach it. The code has already run and the parked call stays
  // answerable for 15 minutes, so the result is worth waiting for rather than
  // dropping. The limiter's window is 60 seconds.
  const RESUME_RATE_LIMIT_WAITS_MS = Object.freeze([30000, 35000]);

  // How much of each field of a run survives on the reply and in storage.
  // executionRecord writes with these and normalizePersistedExecutions reads
  // back with them; if they disagreed, a reload would quietly change what a
  // run shows.
  const EXECUTION_FIELD_LIMITS = Object.freeze({
    callId: 256,
    tool: 64,
    description: 500,
    code: 20000,
    status: 32,
    stdout: 4000,
    stderr: 4000,
    // The full Python traceback of a failed run, which the browser keeps for
    // get_full_output (recordedTraceback). Most of it is the runtime's own frames,
    // so it is cut like the other output, from the middle.
    traceback: 4000,
    // A save-failure note (see withWorkspaceNote, osa-controller.js), shown
    // regardless of the run's own status, unlike stderr below.
    workspaceNote: 2000,
  });

  // The streams of a run that are kept from the middle when they are too long:
  // the worker's own cut (osa-output.js _clip) does the same, for the same reason,
  // and an error is written at the END of stderr, which a cut from the end loses.
  const OUTPUT_FIELDS = Object.freeze(['stdout', 'stderr', 'traceback']);

  // The marker the worker's _clip and the widget's own clipOutput leave where text
  // was cut: "... N characters omitted ...", on a line of its own (its line breaks are
  // part of the marker, not of the output).
  const OMITTED_MARKER = /\n?\.\.\. (\d+) characters omitted \.\.\.\n?/g;

  // How many characters of the output are not in `text`, from the markers in it.
  function omittedCharacters(text) {
    let total = 0;
    for (const match of String(text || '').matchAll(OMITTED_MARKER)) total += Number(match[1]);
    return total;
  }

  function omittedMarker(count) {
    return `\n... ${count} characters omitted ...\n`;
  }

  // `text` held to `limit` characters, keeping both ends (60% and 40%, as the
  // worker does) and a marker that says how much was dropped. The count is of the
  // original output, so a worker marker that falls in the dropped middle adds its
  // own count to ours instead of vanishing, and a marker is never kept in half.
  function clipOutput(text, limit) {
    if (text.length <= limit) return text;
    const markers = Array.from(text.matchAll(OMITTED_MARKER), (match) => ({
      start: match.index,
      end: match.index + match[0].length,
      count: Number(match[1]),
    }));
    let markerLength = omittedMarker(text.length).length;
    let headEnd = 0;
    let tailStart = text.length;
    let dropped = text.length;
    // The marker's own length depends on the digits of the count, which depend on
    // how much room it leaves: the digits only ever grow, so this settles.
    for (let pass = 0; pass < 4; pass++) {
      const room = limit - markerLength;
      headEnd = Math.floor(room * 0.6);
      tailStart = text.length - (room - headEnd);
      for (const marker of markers) {
        if (marker.start < headEnd && headEnd < marker.end) headEnd = marker.start;
        if (marker.start < tailStart && tailStart < marker.end) tailStart = marker.end;
      }
      dropped = tailStart - headEnd;
      for (const marker of markers) {
        if (marker.start >= headEnd && marker.end <= tailStart) dropped += marker.count - (marker.end - marker.start);
      }
      const next = omittedMarker(dropped).length;
      if (next === markerLength) break;
      markerLength = next;
    }
    return (text.slice(0, headEnd) + omittedMarker(dropped) + text.slice(tailStart)).slice(0, limit);
  }

  // The heading of a run's record, by result status.
  const EXECUTION_LABELS = Object.freeze({
    ok: 'Ran Python',
    error: 'Python raised an error',
    denied: 'Not run',
    timeout: 'Stopped: took too long',
    cancelled: 'Stopped',
    oom: 'Stopped: out of memory',
  });

  // Where the runtime bundle lives: next to this script. A copy with no script
  // URL of its own is handed one through its config (widgetScriptUrl).
  // SRI pins the bytes, so which URL serves them is not a trust decision.
  function runtimeBundleUrl() {
    const base = WIDGET_SCRIPT_URL || CONFIG.widgetScriptUrl;
    if (typeof base !== 'string' || !base) return null;
    try {
      return new URL('osa-runtime.bundle.js', base).href;
    } catch {
      return null;
    }
  }

  // Code execution is off for this page. Logged in one fixed shape, so a
  // systemic cause (a stale hash after a deploy, an embedder's policy) is
  // recognizable in any report of it, and kept for getBrowserRuntimeStatus.
  function markBrowserToolsUnavailable(reason, detail) {
    browserToolsUnavailable = { reason, detail: detail || '' };
    console.warn(
      `[OSA] browser-runtime-unavailable reason=${reason}${detail ? `: ${detail}` : ''}. ` +
      'Code execution is off; the assistant still answers.'
    );
  }

  // Resolves with the OSARuntime global the bundle defines, or null.
  function loadRuntimeBundle() {
    const url = runtimeBundleUrl();
    if (!url) {
      markBrowserToolsUnavailable('no-script-url', 'the widget cannot tell where it was loaded from');
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = url;
      // The browser refuses the file before any of it runs unless it matches.
      script.integrity = RUNTIME_BUNDLE_INTEGRITY;
      script.crossOrigin = 'anonymous';
      script.async = true;
      script.onload = () => {
        const api = window.OSARuntime || null;
        // Loaded and verified, yet it defined nothing: it threw while running,
        // or something on the page removed the global.
        if (!api) markBrowserToolsUnavailable('bad-bundle', 'it loaded but did not define the runtime');
        resolve(api);
      };
      script.onerror = () => {
        // The browser does not say which: blocked by the page's policy,
        // unreachable, or not matching its integrity hash.
        markBrowserToolsUnavailable('load-failed', url);
        resolve(null);
      };
      document.head.appendChild(script);
    });
  }

  function setUpBrowserTools(data) {
    const tools = data && Array.isArray(data.client_tools) ? data.client_tools : [];
    const python = data && data.runtime && data.runtime.python;
    if (tools.length === 0 || !python || browserToolsSetup) return;
    // The wheels the community adds to Pyodide, served by the same API that sent
    // their hashes.
    const lock = data.runtime_lock && data.runtime_lock.packages
      ? { packages: data.runtime_lock.packages, baseUrl: `${CONFIG.apiEndpoint}/${CONFIG.communityId}/runtime/` }
      : null;
    browserToolsSetup = { tools, python, lock };
    startBrowserTools();
  }

  function startBrowserTools() {
    const { tools, python, lock } = browserToolsSetup;
    browserToolsUnavailable = null;
    browserToolsReady = loadRuntimeBundle().then((api) => {
      if (!api) return null;
      if (typeof api.ClientToolController !== 'function' || typeof api.PyodideRuntime !== 'function'
        || !api.GATE_DECISION) {
        markBrowserToolsUnavailable('bad-bundle', 'the runtime it defined is incomplete');
        return null;
      }
      try {
        browserRuntime = new api.PyodideRuntime({
          runtime: python,
          lock,
          onProgress: onRuntimeProgress,
          onStateChange: onRuntimeStateChange,
        });
        // One workspace per community (#433), constructed here so the
        // controller can persist through it and the Settings panel can read
        // and export through the same instance (getWorkspaceStore).
        workspaceStore = new api.WorkspaceStore({ community: CONFIG.communityId });
        browserTools = new api.ClientToolController({
          runtime: browserRuntime,
          tools,
          gate: askToRunCode,
          workspace: workspaceStore,
        });
        runtimeApi = api;
        // The notebook card (E4.3) needs the builder, and a restored chat holds
        // plans the progress strip could not read before this, so a chat
        // already on screen is drawn again now that both are available.
        renderIfMounted();
      } catch (err) {
        browserRuntime = null;
        browserTools = null;
        workspaceStore = null;
        markBrowserToolsUnavailable('setup-failed', err && err.message);
        return null;
      }
      if (isOpen) preloadRuntime();
      // The reader may have already sent their first message while this bundle
      // was still loading (the runtime object did not exist yet to boot then);
      // catch up now that it does.
      if (firstMessageSent) preloadRuntimeOnFirstMessage();
      return browserTools;
    });
  }

  // A failed load may have been a network blip rather than a block or a bad
  // hash, which the browser does not tell apart, so it is retried once, the
  // next time the chat is opened. Only once: a block or a bad hash fails the
  // same way every time.
  function retryBrowserToolsOnce() {
    if (!browserToolsUnavailable || browserToolsUnavailable.reason !== 'load-failed' || browserToolsRetried) return;
    browserToolsRetried = true;
    startBrowserTools();
  }

  // `state` describes the WIRING: whether a bundle was requested, is loading, failed,
  // or is ready to hand the controller a runtime to boot. It does NOT describe Pyodide
  // itself, which boots separately (lazily under first_run, eagerly under widget_open
  // or first_message) and can be idle, booting, ready, failed or terminated at any
  // point after `state` already reads 'ready'. `runtime` carries that separately, from
  // the PyodideRuntime instance's own `.state` (see RUNTIME_STATE in osa-runtime.js),
  // and is null whenever no such instance exists yet (every state but 'ready').
  function browserRuntimeStatus() {
    if (!browserToolsSetup) return { state: 'off', reason: null, runtime: null };
    if (browserToolsUnavailable) return { state: 'unavailable', ...browserToolsUnavailable, runtime: null };
    if (!browserTools) return { state: 'loading', reason: null, runtime: null };
    return { state: 'ready', reason: null, runtime: browserRuntime ? browserRuntime.state : null };
  }

  // The workspace exists only for a community that declares client tools, and
  // only once the runtime bundle (which carries WorkspaceStore) has loaded;
  // null otherwise, which every caller below treats as "nothing to persist
  // or show" rather than an error.
  // The SAME instance the controller persists through (see startBrowserTools):
  // one open IndexedDB connection per community, not two, and the Settings
  // panel's view of "what is saved" is never a beat behind the controller's.
  function getWorkspaceStore() {
    return workspaceStore;
  }

  // --- Saved figures in restored chats (E1.5, #658) ---
  // A chat's own storage never holds figures (saveHistory drops them), but every
  // figure a run drew was saved in the workspace's IndexedDB, which any window of
  // this origin can read, the pop-out included. A restored or opened chat keeps
  // each run's `figureCount`; hydrateFigures reads those figures back into memory.

  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  // The workspace once the runtime that carries it has loaded, or null when this
  // page has none. Waits for the community config, which says whether the runtime
  // is wanted at all.
  async function workspaceStoreWhenReady() {
    if (communityConfigReady) await communityConfigReady;
    const ready = browserToolsReady ? await browserToolsReady : null;
    return ready ? getWorkspaceStore() : null;
  }

  // The runs of the chat on screen that drew figures which are not in memory, and
  // are not being read right now.
  function runsAwaitingFigures() {
    const runs = [];
    for (const message of messages) {
      if (!message || !Array.isArray(message.executions)) continue;
      for (const run of message.executions) {
        if (!run || typeof run.callId !== 'string' || run.callId === '' || run._figuresLoading === true) continue;
        const inMemory = Array.isArray(run.images) && run.images.length > 0;
        if (normalizeFigureCount(run.figureCount) > 0 && !inMemory) runs.push(run);
      }
    }
    return runs;
  }

  // Read the figures of the chat's runs back from the workspace once the runtime
  // (which carries the workspace's code) is ready, put them on the runs as the
  // images a run just produced would be, and redraw. Memory only: saveHistory
  // still stores no image. Two outcomes are told apart. When the workspace was
  // reached and answered, a figure it lacks (deleted, never saved) is counted on the
  // run (_figuresMissing), which shows a one-line note instead. When it could not be
  // reached or read (no runtime, no IndexedDB, a deadline), or cannot say which run a
  // call id is (the reader's own person-run-N), nothing is known about the figures:
  // the run is marked _figuresUnavailable, keeps its count, and is read again the next
  // time this is called. Safe to call at any time and as often as asked: a run being
  // read is not read twice, and one with nothing to read is left alone.
  async function hydrateFigures() {
    const runs = runsAwaitingFigures();
    if (runs.length === 0) return;
    for (const run of runs) run._figuresLoading = true;
    // null until the workspace has answered.
    let figures = null;
    // Never draws inside the call that asked: a caller that has just changed the chat
    // draws it itself.
    await null;
    try {
      const store = await workspaceStoreWhenReady();
      if (store) figures = await store.figuresForCalls(runs.map((run) => run.callId));
    } catch (err) {
      console.warn('[OSA] Could not read the saved figures:', err && err.message);
    }
    for (const run of runs) {
      delete run._figuresLoading;
      if (!figures || (figures.ambiguous instanceof Set && figures.ambiguous.has(run.callId))) {
        run._figuresUnavailable = true;
        delete run._figuresMissing;
        continue;
      }
      delete run._figuresUnavailable;
      const wanted = normalizeFigureCount(run.figureCount);
      run.images = (figures.get(run.callId) || []).slice(0, wanted)
        .map((bytes) => ({ mime: 'image/png', data_base64: bytesToBase64(bytes) }));
      if (run.images.length < wanted) run._figuresMissing = wanted - run.images.length;
      else delete run._figuresMissing;
    }
    const container = document.querySelector('.osa-chat-widget');
    if (container && messages.some((m) => m && Array.isArray(m.executions) && m.executions.some((run) => runs.includes(run)))) {
      renderMessages(container, { follow: false });
    }
  }

  // The line a run shows in place of figures it has no image for: gone from the
  // workspace, or not readable this time.
  function missingFiguresHtml(run) {
    if (run._figuresUnavailable === true) {
      return '<div class="osa-figure-note">Figures from this run could not be loaded.</div>';
    }
    const count = Number.isInteger(run._figuresMissing) ? run._figuresMissing : 0;
    if (count <= 0) return '';
    const what = count === 1 ? 'A figure from this run is' : `${count} figures from this run are`;
    return `<div class="osa-figure-note">${what} no longer saved in this browser.</div>`;
  }

  function formatWorkspaceBytes(n) {
    if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(n || 0))} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value.toFixed(1)} ${units[unit]}`;
  }

  // Shown only for a community that declares client tools (getWorkspaceStore
  // is null until the runtime bundle carrying WorkspaceStore has loaded,
  // which only happens for one, see startBrowserTools). Re-run every time
  // Settings opens, the same way the model dropdown is, so a workspace
  // written after the panel last opened is reflected.
  async function refreshWorkspacePanel(container) {
    const field = container.querySelector('.osa-workspace-field');
    const usage = container.querySelector('.osa-workspace-usage');
    const deleteBtn = container.querySelector('.osa-workspace-delete-btn');
    if (!field) return;
    workspaceDeleteConfirming = false;
    if (deleteBtn) {
      deleteBtn.textContent = 'Delete workspace';
      deleteBtn.classList.remove('osa-workspace-confirm');
    }
    const store = getWorkspaceStore();
    if (!store) {
      field.style.display = 'none';
      return;
    }
    field.style.display = '';
    if (usage) usage.textContent = 'Checking workspace size...';
    try {
      const bytes = await store.sizeUsed();
      if (usage) usage.textContent = `Using ${formatWorkspaceBytes(bytes)} in this browser.`;
    } catch (err) {
      if (usage) usage.textContent = `Workspace size is not available: ${(err && err.message) || err}`;
    }
  }

  async function downloadWorkspace(container) {
    const store = getWorkspaceStore();
    if (!store) return;
    try {
      const bytes = await store.exportZip();
      saveFile(new Blob([bytes], { type: 'application/zip' }), `${CONFIG.communityId}-workspace.zip`);
    } catch (err) {
      console.error('[OSA] Workspace export failed:', err);
      showError(container, `Could not build the workspace download: ${(err && err.message) || err}`);
    }
  }

  // A second click on the same button confirms, rather than confirm()/
  // alert(): those are unusable in an embedded, possibly-sandboxed iframe,
  // and this widget uses no browser dialog anywhere else.
  async function handleWorkspaceDeleteClick(container) {
    const deleteBtn = container.querySelector('.osa-workspace-delete-btn');
    if (!workspaceDeleteConfirming) {
      workspaceDeleteConfirming = true;
      if (deleteBtn) {
        deleteBtn.textContent = 'Confirm delete';
        deleteBtn.classList.add('osa-workspace-confirm');
      }
      return;
    }
    workspaceDeleteConfirming = false;
    if (deleteBtn) {
      deleteBtn.textContent = 'Delete workspace';
      deleteBtn.classList.remove('osa-workspace-confirm');
    }
    const store = getWorkspaceStore();
    if (!store) return;
    const result = await store.deleteAll();
    if (!result.ok) {
      showError(container, `Could not delete the workspace: ${result.reason}`);
      return;
    }
    await refreshWorkspacePanel(container);
  }

  // Boot on open rather than on the first run, for a community that asks.
  function preloadRuntime() {
    if (!browserRuntime || !browserRuntime.preloadsOnOpen) return;
    browserRuntime.boot().catch((err) => {
      // Not shown: nobody asked for anything yet. The next run boots again and
      // reports the failure in its result, which the assistant then explains.
      console.warn('[OSA] Preloading the browser runtime failed:', err && err.message);
    });
  }

  // Boot as soon as the reader's first message is sent, rather than waiting for a
  // run, for a community configured with preload_on: first_message. Overlaps the
  // Python download with the model's first turn instead of paying for it serially.
  // Fire-and-forget exactly like preloadRuntime(): boot() is idempotent, so calling
  // this more than once (open + first message, or a retry once the bundle loads)
  // never starts a second boot.
  function preloadRuntimeOnFirstMessage() {
    if (!browserRuntime || !browserRuntime.preloadsOnFirstMessage) return;
    browserRuntime.boot().catch((err) => {
      console.warn('[OSA] Preloading the browser runtime on first message failed:', err && err.message);
    });
  }

  // The client tools this page can run, once known. Waits briefly for the
  // config and the runtime, so a question typed the moment the page opens is
  // not sent without them; after that it resolves at once.
  function declaredClientTools() {
    return declaredClientToolsWithin(communityConfigReady, () => browserToolsReady, 3000).then(withPlanTool);
  }

  // `propose_plan` rides along with the tools the controller declares, and only once the
  // runtime that carries the plan logic has loaded: that is what can answer one. A page
  // that declared it without could park a plan nobody could decide.
  function withPlanTool(declared) {
    if (!Array.isArray(declared) || declared.length === 0) return declared;
    if (!runtimeApi || !runtimeApi.plan || declared.includes(PROPOSE_PLAN_TOOL)) return declared;
    return [...declared, PROPOSE_PLAN_TOOL];
  }

  // ONE deadline covers both waits, deliberately: it bounds how long a first
  // message can be held, and a deadline per wait would double that. The tools
  // are read through a getter because they only exist once the config is in.
  async function declaredClientToolsWithin(configReady, toolsReady, ms) {
    let timer = null;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    });
    try {
      if (configReady) await Promise.race([configReady, deadline]);
      const ready = toolsReady();
      if (!ready) return [];
      const tools = await Promise.race([ready, deadline]);
      return tools ? tools.declared : [];
    } finally {
      clearTimeout(timer);
    }
  }

  // Re-render from outside a click handler, where no container is at hand.
  // A render failure is logged rather than thrown: the callers are the gate
  // and runtime progress, and neither may stop because the display failed.
  // A gate that never resolves leaves the server's call parked with nobody to
  // answer it and the widget frozen.
  function renderIfMounted() {
    const container = document.querySelector('.osa-chat-widget');
    if (!container) return;
    try {
      renderMessages(container);
    } catch (err) {
      console.error('[OSA] Could not render the conversation:', err);
    }
  }

  // The two shapes toolActivity takes, built only here.
  function askingActivity(prompt, decide) {
    return { phase: 'asking', prompt, decide };
  }

  function runningActivity(prompt) {
    // A preload_on: first_message boot can already be under way when the reader
    // clicks Run, having advanced past steps this panel never existed to receive
    // (onRuntimeProgress only writes into a 'running' toolActivity, and there was
    // none until now). Seed the panel with the runtime's last known step instead
    // of a blank bar; null whenever the runtime is not actually mid-boot, so a
    // run that starts with no preload under way behaves exactly as before.
    const progress = (browserRuntime && browserRuntime.state === 'booting') ? lastBootProgress : null;
    return { phase: 'running', prompt, progress };
  }

  // Shown when the interpreter has loaded and its packages are about to: the
  // point where a reader might wonder whether this happens every time, so it
  // says it does not. No size, which depends on the community and the cache.
  const RUNTIME_LOADED_LABEL =
    'Python started. It downloads once, and your browser keeps it after that.';

  // The code and description a tool_request carries, as strings. The request
  // came from the model, so neither is assumed to be one.
  function requestPrompt(request) {
    const args = (request && request.args) || {};
    return {
      code: typeof args.code === 'string' ? args.code : '',
      description: typeof args.description === 'string' ? args.description : '',
    };
  }

  function onRuntimeProgress(event) {
    const phase = event && event.phase;
    let text;
    if (phase === 'loading_runtime') {
      text = 'Starting Python in your browser...';
    } else if (phase === 'runtime_loaded') {
      text = RUNTIME_LOADED_LABEL;
    } else if ((phase === 'loading_package' || phase === 'installing') && event.package) {
      text = `Loading ${event.package}...`;
    } else if (phase === 'prelude') {
      text = 'Setting up the Python environment...';
    } else {
      return;
    }
    const rawStep = Number.isInteger(event.step) && event.step > 0 ? event.step : null;
    const rawSteps = Number.isInteger(event.steps) && event.steps > 0 ? event.steps : null;
    const hasBar = rawStep !== null && rawSteps !== null && rawStep <= rawSteps;
    const progress = { text, step: hasBar ? rawStep : null, steps: hasBar ? rawSteps : null };
    // Cached independent of toolActivity (see runningActivity()): a
    // preload_on: first_message boot can emit several of these before any
    // 'running' panel exists to show them.
    lastBootProgress = progress;
    if (!toolActivity || toolActivity.phase !== 'running') return;
    toolActivity.progress = progress;
    renderIfMounted();
  }

  // Boot progress describes a boot. Once the runtime leaves `booting`, for
  // ready, failed, terminated or idle, the boot's last label and bar no longer
  // say what is happening, so the panel goes back to its running label until
  // the answer ends it, and a later boot's runningActivity() has nothing stale
  // to inherit.
  function onRuntimeStateChange(state) {
    if (state !== 'booting') lastBootProgress = null;
    if (state === 'booting' || !toolActivity || toolActivity.phase !== 'running') return;
    if (!toolActivity.progress) return;
    toolActivity.progress = null;
    renderIfMounted();
  }

  // The gate the controller calls. Resolves with the person's decision, and
  // always resolves: see renderIfMounted.
  function askToRunCode(prompt) {
    // An approved plan is consent to its own steps (E2.3): a run that is the next step,
    // or the next attempt of one that failed, is not asked about. Any other run is, and
    // so is every run once the plan is stopped, or changes were asked for.
    if (runtimeApi.plan && runtimeApi.plan.nextRunOf(messages)) {
      return Promise.resolve(runtimeApi.GATE_DECISION.RUN);
    }
    return new Promise((resolve) => {
      toolActivity = askingActivity(prompt, (decision, alwaysRun) => {
        try {
          if (decision === runtimeApi.GATE_DECISION.RUN) {
            if (alwaysRun && browserTools) browserTools.autoRun = true;
            toolActivity = runningActivity(prompt);
          } else {
            toolActivity = null;
          }
          renderIfMounted();
        } finally {
          resolve(decision);
        }
      });
      renderIfMounted();
    });
  }

  function clipField(value, field) {
    if (typeof value !== 'string') return '';
    return OUTPUT_FIELDS.includes(field)
      ? clipOutput(value, EXECUTION_FIELD_LIMITS[field])
      : value.slice(0, EXECUTION_FIELD_LIMITS[field]);
  }

  // The full Python traceback the browser kept for this call (get_full_output's
  // "traceback" stream), or ''. It is kept in this tab only, and only for the runs
  // the runtime remembers, so a run it no longer holds simply has none.
  function recordedTraceback(callId) {
    const store = browserRuntime && browserRuntime.outputs;
    if (!store || typeof store.get !== 'function' || typeof callId !== 'string' || !callId) return '';
    const entry = store.get(callId);
    return entry && typeof entry.traceback === 'string' ? entry.traceback : '';
  }

  // What the reader is shown of a run, kept on the reply. The images are shown
  // now and never stored: three figures can be megabytes, and browser storage
  // for a whole conversation is a few.
  function executionRecord(request, result, traceback = '') {
    const prompt = requestPrompt(request);
    return {
      callId: clipField(request && request.call_id, 'callId'),
      tool: clipField(request && request.tool, 'tool'),
      description: clipField(prompt.description, 'description'),
      code: clipField(prompt.code, 'code'),
      status: clipField(result && result.status, 'status'),
      stdout: clipField(result && result.stdout, 'stdout'),
      stderr: clipField(result && result.stderr, 'stderr'),
      traceback: clipField(traceback, 'traceback'),
      images: result && Array.isArray(result.images) ? result.images : [],
      local: false,
      // Non-enumerable on `result` (osa-controller.js's withWorkspaceNote),
      // so a plain property read is the only way to see it; it never rode
      // along in what was sent to the server.
      workspaceNote: clipField(result && result.workspaceFailureNote, 'workspaceNote'),
      ...heapFields(request && request.call_id),
    };
  }

  // The heap after the run `callId` and the budget it ran under, as the run's record keeps
  // them (E5.1); nothing when the runtime reported no heap (a run refused before it
  // started, a timeout) or has not loaded. Read from the runtime beside the result, which
  // does not carry it (see PyodideRuntime#heapBytes).
  function heapFields(callId) {
    if (!browserRuntime || typeof browserRuntime.heapBytes !== 'function'
      || !runtimeApi || !runtimeApi.memory || typeof callId !== 'string' || !callId) return {};
    const heapMb = runtimeApi.memory.heapMbFromBytes(browserRuntime.heapBytes(callId));
    if (!heapMb) return {};
    // The heap the runtime reported before this run, whichever chat that run was in, so the
    // card can tell the run that took the heap past the budget from the ones that only report
    // what it left (heapReport). A restarted runtime reports a smaller figure than this one,
    // which heapReport reads as a run that grew it.
    const heapBeforeMb = lastReportedHeapMb;
    lastReportedHeapMb = heapMb;
    return {
      heapMb,
      budgetMb: normalizeMemoryBudget(userSettings.memoryBudgetMb),
      ...(heapBeforeMb ? { heapBeforeMb } : {}),
    };
  }

  // The same shape, for a run the READER started with "Edit and run"
  // (ClientToolController#runLocal) rather than one the assistant asked for:
  // no request came from the server, so this is built from the edited code
  // and description directly instead of requestPrompt().
  function localExecutionRecord(tool, description, code, result, traceback = '') {
    return {
      callId: clipField(result && result.call_id, 'callId'),
      tool: clipField(tool, 'tool'),
      description: clipField(description, 'description'),
      code: clipField(code, 'code'),
      status: clipField(result && result.status, 'status'),
      stdout: clipField(result && result.stdout, 'stdout'),
      stderr: clipField(result && result.stderr, 'stderr'),
      traceback: clipField(traceback, 'traceback'),
      images: result && Array.isArray(result.images) ? result.images : [],
      local: true,
      // The reader's own run never reaches the server at all, so this note
      // is the ONLY place a save failure on it is ever visible to anyone.
      workspaceNote: clipField(result && result.workspaceFailureNote, 'workspaceNote'),
      ...heapFields(result && result.call_id),
    };
  }

  // The run record a rerun control's data-msg-index/data-run-index name, or
  // null if either index is stale (the reply was cleared from under it).
  function runAt(el) {
    const msgIndex = parseInt(el.getAttribute('data-msg-index'), 10);
    const runIndex = parseInt(el.getAttribute('data-run-index'), 10);
    const message = messages[msgIndex];
    return (message && Array.isArray(message.executions) && message.executions[runIndex]) || null;
  }

  // Run the reader's own edit of a recorded run: consent is the click
  // itself, so this skips the permission gate entirely (runLocal), shares
  // the runtime and its namespace with the assistant's own runs, and sends
  // nothing to the server. The result becomes its own entry in the reply's
  // runs (kept there so it survives a reload, see executionsHtml/saveHistory)
  // and, while the editor stays open, is also shown live right under it.
  async function runEditedCode(container, msgIndex, runIndex) {
    const message = messages[msgIndex];
    const run = message && Array.isArray(message.executions) && message.executions[runIndex];
    if (!run || !browserTools) return;
    const blocked = localRunBlockedReason();
    if (blocked) {
      showError(container, blocked);
      return;
    }
    const code = clipField(typeof run._draft === 'string' ? run._draft : (run.code || ''), 'code');
    if (code.trim() === '') {
      showError(container, 'There is no code to run.');
      return;
    }
    run._runningLocal = true;
    renderMessages(container);
    let outcome;
    try {
      outcome = await browserTools.runLocal(code, { description: run.description || '', session: sessionId || '' });
    } catch (err) {
      // runLocal's own contract is to never throw for anything that can
      // happen while running; this is defensive, for a genuine bug here or
      // in the controller, so a failure here cannot leave the UI stuck on
      // "Running your code..." forever with nothing logged and no way out.
      run._runningLocal = false;
      console.error('[OSA] runLocal failed unexpectedly:', err);
      renderMessages(container);
      showError(container, `Could not run this code: ${(err && err.message) || err}`);
      return;
    }
    run._runningLocal = false;
    if (!outcome.ok) {
      renderMessages(container);
      showError(container, `Could not run this code: ${outcome.reason}`);
      return;
    }
    const record = localExecutionRecord(run.tool, run.description || '', code, outcome.result, recordedTraceback(outcome.result && outcome.result.call_id));
    message.executions = message.executions.concat(record);
    run._localResult = {
      callId: record.callId,
      status: record.status,
      stdout: record.stdout,
      stderr: record.stderr,
      images: record.images,
      workspaceNote: record.workspaceNote,
    };
    renderMessages(container);
    try {
      saveHistory();
    } catch (saveError) {
      // saveHistory() already shows the SPECIFIC reason on screen (storage
      // full, privacy settings blocking localStorage); a second, generic
      // message here would overwrite it with something less useful. Matches
      // commitResponseFeedback's own saveHistory() catch, the other place a
      // save failure here must not cost the reader the real reason.
      console.error('[OSA] Failed to save history:', saveError);
    }
  }

  // Answer one tool_request and record it on the reply it belongs to.
  //
  // Workspace persistence (#433) happens INSIDE browserTools.answer(): the
  // controller is handed a WorkspaceStore when it is constructed (see
  // startBrowserTools) and writes a run's files there itself, before this
  // function's caller ever sees the result, so `result` here already
  // reflects any save failure (a dropped artifact, a stderr note).
  async function answerToolRequest(container, request, messageIndex) {
    if (!browserTools) {
      // Tools are declared only once the controller exists, so the server
      // should never ask. If it does, the parked call is abandoned (and
      // repaired) by the next message, which declares nothing.
      throw new Error(
        'Code execution is not available on this page, so the code could not run. ' +
        'Send your message again and the assistant will answer without it.'
      );
    }
    // A plan is answered by the reader, not the runtime (see the Plan card block).
    if (request.tool === PROPOSE_PLAN_TOOL && runtimeApi.plan) {
      return answerPlanRequest(container, request, messageIndex);
    }
    const runsCode = request.tool !== runtimeApi.FULL_OUTPUT_TOOL_NAME;
    // The step of the approved plan this run is, read before the gate asks about it.
    const planned = runsCode && runtimeApi.plan ? runtimeApi.plan.nextRunOf(messages) : null;
    if (planned && currentReply) currentReply.forPlan = true;
    let result;
    try {
      if (runsCode) toolActivity = runningActivity(requestPrompt(request));
      isThinking = false;
      renderMessages(container);
      result = await browserTools.answer(request);
    } finally {
      // Cleared however the answer ends, so the panel can never outlive it.
      toolActivity = null;
    }
    const message = messages[messageIndex];
    if (message && runsCode) {
      const record = executionRecord(request, result, recordedTraceback(request.call_id));
      message.executions = (message.executions || []).concat(
        planned ? { ...record, ...plannedRunFields(planned, result) } : record
      );
    }
    // The result goes back to the model next, which reads it before anything else
    // happens: said until the continuing stream shows what comes of it (#538). The run
    // panel stood for the wait while the code ran; the wait for that stream begins.
    activity = { kind: 'analyze', label: ACTIVITY_ANALYZING, messageIndex };
    beginWait();
    renderMessages(container);
    return result;
  }

  // Record on the reply itself that it stopped, since a reply that only ran
  // code has no text to carry the error the banner shows for a few seconds.
  function noteStoppedReply(messageIndex, error) {
    const message = messages[messageIndex];
    if (!message) return;
    const reason = (error && error.message) || 'an error occurred';
    message.content = `${message.content ? `${message.content}\n\n` : ''}_[The reply stopped: ${reason}]_`;
  }

  // Answer tool_requests until the reply finishes. Each run of a reply that
  // runs code ends on one; its answer goes back on /chat/resume, whose stream
  // continues the same message. `steps` answers, resumes and streams, and is a
  // parameter so this loop, which owns the budget and the bookkeeping, can be
  // tested without a network or a runtime.
  async function continueBrowserReply(outcome, steps) {
    let runs = 0;
    let current = outcome;
    while (current && current.toolRequest) {
      const { toolRequest, messageIndex } = current;
      // Stop plan: this request is left unanswered on purpose, like the one past the cap
      // below, and the next message abandons it. The reply ends here without an error.
      if (currentReply && currentReply.stopped) {
        if (typeof steps.stopped === 'function') steps.stopped(messageIndex);
        return;
      }
      // Pause: the step that was running has finished and been answered; the next one is
      // left unanswered, like Stop plan's, and the next message ("Run step N") abandons
      // it. The plan stays approved, so it waits as a paused plan does.
      if (planPauseDue(toolRequest)) {
        const current = runtimeApi.plan.currentPlan(messages);
        const next = runtimeApi.plan.nextRunOf(messages);
        if (current && next) current.plan.held = next.step;
        if (typeof steps.stopped === 'function') steps.stopped(messageIndex);
        return;
      }
      // A plan is the reader's to answer and runs no code, so it is not a run (the
      // server does not count it against the cap either).
      if (toolRequest.tool !== PROPOSE_PLAN_TOOL) runs += 1;
      let resumed;
      try {
        if (runs > MAX_BROWSER_RUNS_PER_REPLY) {
          // Left unanswered on purpose: the next message abandons the parked
          // call, which the server repairs.
          throw new Error(`it ran code ${MAX_BROWSER_RUNS_PER_REPLY} times, the most one reply may`);
        }
        const result = await steps.answer(toolRequest, messageIndex);
        resumed = await steps.resume(toolRequest, result);
      } catch (error) {
        // A decision the server never recorded (the post failed, or the parked call had
        // expired) must not leave the plan approved on the page: that would run code
        // without asking, for a plan the model knows nothing of.
        if (toolRequest.tool === PROPOSE_PLAN_TOOL) revokePlanDecision(messageIndex, toolRequest.call_id);
        noteStoppedReply(messageIndex, error);
        throw error;
      }
      // Streaming reports its own failures into the message.
      current = await steps.stream(resumed, messageIndex);
    }
  }

  // The request headers every chat call carries: content type and any BYOK key.
  function chatRequestHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    // The provider is checked explicitly rather than treating "not anthropic"
    // as "openrouter", so an unrecognized provider never silently sends the
    // key on the wrong header.
    if (userSettings.apiKey) {
      if (userSettings.keyProvider === 'anthropic') {
        headers['X-Anthropic-API-Key'] = userSettings.apiKey;
      } else if (userSettings.keyProvider === 'openrouter') {
        headers['X-OpenRouter-Key'] = userSettings.apiKey;
      } else {
        console.error('[OSA] BYOK key has unknown provider; not sent with the request:', userSettings.keyProvider);
      }
    }
    return headers;
  }

  // What the reader sees when the server forgot the conversation and sending it again
  // did not work. The next send carries the turns, so only this message has to be sent again.
  const SESSION_LOST_MESSAGE = 'Earlier messages in this chat were not kept by the server. Your message was not sent; send it again.';
  // How long to wait for the Turnstile widget to hand out a token after a reset.
  // Settable only by a test (window.__OSA_TEST__).
  let turnstileRefreshWaitMs = 10000;

  // Whether a chat response is the server's refusal of a session it does not hold. The body
  // is read from a copy, so a response that is anything else goes on to be read as usual.
  async function refusedAsSessionUnknown(response) {
    if (response.status !== 409) return false;
    try {
      return isSessionUnknown(response.status, await response.clone().json());
    } catch {
      return false;
    }
  }

  // A fresh Turnstile token, or null when none arrived in time. A token is verified once, so
  // a request that was refused before it reached the model has used the one it carried.
  async function freshTurnstileToken() {
    turnstileToken = null;
    if (turnstileWidgetId === null || !window.turnstile) return null;
    window.turnstile.reset(turnstileWidgetId);
    const until = Date.now() + turnstileRefreshWaitMs;
    while (!turnstileToken && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return turnstileToken;
  }

  // Turn a failed response into an Error carrying the most useful message.
  async function responseError(response) {
    let errorMessage = `Request failed (${response.status})`;
    let errorId = null;
    try {
      const error = await response.json();
      // The reference a 502 for an empty or cut-off reply carries (`error_id`), the one
      // the streamed `error` event carries too, so a reader can quote it either way.
      errorId = errorReference(error && error.error_id);
      if (error && typeof error.detail === 'string') {
        errorMessage = error.detail.substring(0, 500);
      } else if (error && typeof error.error === 'string') {
        // The worker says which limit in `details`, which is the useful half.
        const details = typeof error.details === 'string' ? `: ${error.details}` : '';
        errorMessage = `${error.error}${details}`.substring(0, 500);
      }
    } catch {
      // Response wasn't JSON - use status-based message
      if (response.status >= 500) {
        errorMessage = 'The service is temporarily unavailable. Please try again later.';
      } else if (response.status === 429) {
        errorMessage = 'Too many requests. Please wait a moment and try again.';
      } else if (response.status === 403) {
        errorMessage = 'Access denied. Please complete the security verification.';
      }
    }
    const failure = new Error(errorMessage);
    failure.errorId = errorId;
    return failure;
  }

  // Whether a 429 came from the worker's per-minute limit, the one worth
  // waiting out. Its hourly budgets are not: they last the hour.
  async function isPerMinuteLimit(response) {
    try {
      const body = await response.clone().json();
      return typeof body.details === 'string' && /per minute/i.test(body.details);
    } catch {
      return false;
    }
  }

  // Send a browser run's result and return the stream that continues the reply.
  async function postResume(request, result, waits = RESUME_RATE_LIMIT_WAITS_MS) {
    const body = {
      session_id: request.session_id || sessionId,
      result,
      client_tools: browserTools ? withPlanTool(browserTools.declared) : [],
      ...usageRequestFields(),
    };
    const carried = carriedMove();
    const pageContext = getPageContext(true);
    if (pageContext) body.page_context = pageContext;
    const model = modelOverride || userSettings.model;
    if (model) body.model = model;
    for (let attempt = 0; ; attempt += 1) {
      // A run's stream is bounded by its silence, as the first one's is.
      const idle = createIdleTimeout();
      let response;
      try {
        response = await fetch(`${CONFIG.apiEndpoint}/${CONFIG.communityId}/chat/resume`, {
          method: 'POST',
          headers: chatRequestHeaders(),
          body: JSON.stringify(body),
          signal: idle.signal,
        });
      } catch (error) {
        idle.stop();
        throw error;
      }
      if (response.status === 429 && attempt < waits.length && await isPerMinuteLimit(response).finally(() => idle.stop())) {
        const container = document.querySelector('.osa-chat-widget');
        if (container) {
          showWarning(container, 'Many code runs in a short time: waiting briefly before continuing the reply.');
        }
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
        continue;
      }
      if (!response.ok) {
        try {
          throw await responseError(response);
        } finally {
          idle.stop();
        }
      }
      markContextMoveTold(carried);
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.includes('text/event-stream')) {
        idle.stop();
        throw new Error('Invalid response from server');
      }
      idleTimers.set(response, idle);
      return response;
    }
  }

  // Model-written code as HTML: highlighted once the runtime has loaded,
  // escaped plainly before that. Either way every character is escaped.
  function highlightOrEscape(code) {
    return runtimeApi ? runtimeApi.highlightPython(code) : escapeHtml(code);
  }

  // Only a PNG whose data is plain base64 reaches an <img src>: the data is
  // interpolated into an attribute, so anything else could close it.
  function isShowableImage(image) {
    return !!image && image.mime === 'image/png' && typeof image.data_base64 === 'string'
      && /^[A-Za-z0-9+/]+=*$/.test(image.data_base64);
  }

  // Whether this page can run code the reader wrote themselves: the runtime
  // exists only once a community declares client tools AND the bundle has
  // loaded (startBrowserTools), which is also everything runLocal() itself
  // needs. A page with neither shows no "Edit and run" affordance at all,
  // rather than one that fails the moment it is clicked.
  function canRunLocalCode() {
    return !!browserTools;
  }

  // Why Run is disabled right now, or null when it is free. Read fresh at
  // render time: booting and busy are the ONE shared runtime's state, never
  // this run record's own, so two edited-and-open records always agree.
  function localRunBlockedReason() {
    if (!browserTools) return 'Python is not available on this page.';
    if (browserRuntime && runtimeApi && browserRuntime.state === runtimeApi.RUNTIME_STATE.BOOTING) {
      return 'Python is starting in your browser. Try again in a moment.';
    }
    if (browserTools.busy) return 'Busy: the runtime is already running code.';
    return null;
  }

  // stdout, stderr and figures, bounded and escaped exactly the way a
  // recorded run's own body already is. Shared by the normal per-run block
  // and by the live echo runEditedCode() shows under an open editor, so the
  // two can never disagree about what "bounded on screen" means.
  //
  // `located` ({msgIndex, runIndex}) names the run record the figures belong
  // to, and gives each one a Download (#492); without it they show alone.
  function runOutputHtml(run, located = null) {
    const stdout = run.stdout ? `<pre class="osa-execution-output">${escapeHtml(run.stdout)}</pre>` : '';
    const stderr = run.stderr && run.status !== 'ok'
      ? `<pre class="osa-execution-output">${escapeHtml(run.stderr)}</pre>`
      : '';
    // Shown regardless of status, unlike stderr above: a save failure matters
    // most on a run whose Python succeeded (status ok), and for the reader's
    // own runs this is the ONLY place it is ever visible to anyone, since
    // that call never reaches the server for the model to mention it from.
    const workspaceNote = run.workspaceNote
      ? `<div class="osa-execution-workspace-note">${escapeHtml(run.workspaceNote)}</div>`
      : '';
    const images = runFiguresHtml(run, located);
    return `${stdout}${stderr}${workspaceNote}${images}`;
  }

  // A figure's file name (#492): its run's, then the figure's number among the
  // ones the run shows: nm000132-run-3-figure-1.png.
  function figureFileName(msgIndex, runIndex, figureNumber) {
    return `${runFileStem(msgIndex, runIndex)}-figure-${figureNumber}.png`;
  }

  // A figure's PNG bytes, from the base64 the run returned (isShowableImage has
  // already held it to the base64 alphabet).
  function pngBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // The inline "Edit and run" editor for one run record: a labeled textarea
  // prefilled with the code, Run/Cancel, and -- while the reader's own
  // attempt is in flight or just finished -- its status and output, right
  // there under the editor. _draft/_runningLocal/_localResult are transient,
  // in-memory-only fields on the run record (never saved, see saveHistory);
  // reading and writing them here is what lets this survive a re-render
  // triggered by something else, such as runtime progress, without losing
  // what the reader was typing.
  function rerunEditorHtml(run, msgIndex, runIndex) {
    const draft = typeof run._draft === 'string' ? run._draft : (run.code || '');
    const running = run._runningLocal === true;
    const blocked = running ? null : localRunBlockedReason();
    const busyNote = blocked
      ? `<div class="osa-rerun-note">${escapeHtml(blocked)}</div>`
      : '';
    const controls = running
      ? `<div class="osa-rerun-buttons">
          <span class="osa-rerun-note">Running your code...</span>
          <button type="button" class="osa-rerun-stop" data-msg-index="${msgIndex}" data-run-index="${runIndex}">Stop</button>
        </div>`
      : `<div class="osa-rerun-buttons">
          <button type="button" class="osa-rerun-run" data-msg-index="${msgIndex}" data-run-index="${runIndex}"${blocked ? ' disabled' : ''}>Run</button>
          <button type="button" class="osa-rerun-cancel" data-msg-index="${msgIndex}" data-run-index="${runIndex}">Cancel</button>
        </div>`;
    let result = '';
    if (run._localResult) {
      const label = Object.prototype.hasOwnProperty.call(EXECUTION_LABELS, run._localResult.status)
        ? EXECUTION_LABELS[run._localResult.status]
        : 'Python';
      // The echo is of the record the run added to this reply, which its
      // figures' Download names and reads from.
      const runs = messages[msgIndex] && messages[msgIndex].executions;
      const recordIndex = Array.isArray(runs) ? runs.findIndex((entry) => entry && entry.callId === run._localResult.callId) : -1;
      result = `
        <div class="osa-execution-local-note">This run is yours. The assistant has not seen it.</div>
        <div class="osa-rerun-result-status">${escapeHtml(label)}</div>
        ${runOutputHtml(run._localResult, recordIndex >= 0 ? { msgIndex, runIndex: recordIndex } : null)}`;
    }
    return `
      <div class="osa-rerun">
        <label class="osa-rerun-label">Edit the code and run it yourself
          <textarea class="osa-rerun-textarea" data-msg-index="${msgIndex}" data-run-index="${runIndex}"
            maxlength="${EXECUTION_FIELD_LIMITS.code}"${running ? ' readonly' : ''}>${escapeHtml(draft)}</textarea>
        </label>
        ${busyNote}
        ${controls}
        ${result}
      </div>`;
  }

  // The bar over a code block (#491): a status line for "Copied", Copy and, given a
  // file name, Download. `where` names the run the buttons act on, so a click reads
  // the code from the run's record rather than from the page; the permission gate's
  // bar has neither, and its Copy reads the gate's own prompt. A run card has its own
  // status line and, until the run failed, its own Copy button, so it asks for neither.
  function codeToolbarHtml({ where = '', filename = '', copy = true, status = true } = {}) {
    const download = filename
      ? `<button type="button" class="osa-code-action osa-code-download"${where} aria-label="Download the code as ${escapeHtml(filename)}" title="Download ${escapeHtml(filename)}">${ICONS.download}</button>`
      : '';
    const copyButton = copy
      ? `<button type="button" class="osa-code-action osa-code-copy"${where} aria-label="Copy the code" title="Copy the code">${ICONS.copy}</button>`
      : '';
    const statusLine = status
      ? '<span class="osa-code-status" role="status" aria-live="polite"></span>'
      : '';
    return `<div class="osa-code-toolbar">
        ${statusLine}
        ${copyButton}${download}
      </div>`;
  }

  function codeLineCount(code) {
    const lines = code.split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    return lines.length;
  }

  // What a run's files are called when the reader saves them (#491): the dataset
  // the reply was about, as the page named it when the reader sent the question
  // (#477), or the community when it named none, then the run's place among the
  // conversation's runs, counted from 1: nm000132-run-3. Both parts are held to
  // characters any file system takes, and a leading dot, which would hide the
  // file, is dropped.
  function runFileStem(msgIndex, runIndex) {
    let dataset = null;
    for (let i = msgIndex - 1; i >= 0; i--) {
      if (messages[i] && messages[i].role === 'user') {
        dataset = isValidDatasetId(messages[i].dataset) ? messages[i].dataset : null;
        break;
      }
    }
    let ordinal = runIndex + 1;
    for (let i = 0; i < msgIndex; i++) {
      const runs = messages[i] && messages[i].executions;
      if (Array.isArray(runs)) ordinal += runs.length;
    }
    const prefix = String(dataset || CONFIG.communityId || 'osa').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'osa';
    return `${prefix}-run-${ordinal}`;
  }

  // --- Run card ---
  //
  // One card for everything a browser run is: the question whether to run it
  // (asking), the run itself (running) and what came of it (done, in any status).
  // The builders here take state and return HTML: they read no page state, so a
  // card restored from storage renders the same before the runtime bundle has
  // loaded as after, and a test can render any card from a plain object. Only the
  // two adapters at the end (toolPanelHtml, executionsHtml) read the widget's own
  // state, to hand the builders what they need.
  //
  // This script is one classic file pinned by SRI, so the card cannot be a module
  // of its own; this block is that module, kept in one piece.
  //
  // Every interpolated value is escaped: the description and the code are the
  // model's, the output is whatever the code printed, and a stored record is
  // whatever storage holds.

  // A run that went wrong, as opposed to one the reader declined or stopped.
  const RUN_FAILED_STATUSES = Object.freeze(['error', 'timeout', 'oom']);

  function runIcon(paths) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
      `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${paths}</svg>`;
  }

  const RUN_ICONS = Object.freeze({
    ok: runIcon('<polyline points="20 6 9 17 4 12"></polyline>'),
    failed: runIcon('<circle cx="12" cy="12" r="9"></circle><line x1="12" y1="7" x2="12" y2="13"></line><line x1="12" y1="16.5" x2="12" y2="17"></line>'),
    stopped: runIcon('<circle cx="12" cy="12" r="9"></circle><line x1="9" y1="12" x2="15" y2="12"></line>'),
    asking: runIcon('<polyline points="8 7 3 12 8 17"></polyline><polyline points="16 7 21 12 16 17"></polyline>'),
    running: runIcon('<circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline>'),
    warning: runIcon('<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12" y2="17.5"></line>'),
    code: runIcon('<polyline points="8 7 3 12 8 17"></polyline><polyline points="16 7 21 12 16 17"></polyline>'),
    chevron: runIcon('<polyline points="6 9 12 15 18 9"></polyline>').replace('<svg ', '<svg class="osa-run-card-chevron" '),
  });

  function runFailed(run) {
    return RUN_FAILED_STATUSES.includes(run.status);
  }

  // "Ran Python", "Python raised an error" and the rest (EXECUTION_LABELS); a
  // status nobody named, which includes the names Object.prototype has, reads
  // "Python". The reader's own runs say so.
  function runTitle(run) {
    const label = Object.prototype.hasOwnProperty.call(EXECUTION_LABELS, run.status)
      ? EXECUTION_LABELS[run.status]
      : 'Python';
    return `${run.local === true ? 'Your run: ' : ''}${label}`;
  }

  function lineCountLabel(count) {
    return `${count} ${count === 1 ? 'line' : 'lines'}`;
  }

  function textLineCount(text) {
    return text === '' ? 0 : codeLineCount(text);
  }

  // The name of an exception, as osa-output.js _error_text writes it before the
  // colon: dotted, ending in Error, Exception, Exit, Interrupt or Iteration.
  const EXCEPTION_NAME = /^[A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt|Iteration)$/;
  // Any capitalized name, for the line directly above an offending-line marker.
  const ANY_TYPE_LINE = /^([A-Za-z_][\w.]*)(?::[ \t]?(.*))?$/;
  // "  line 4: erp[name] = ..." (the offending line, which _error_text adds when
  // the exception came from a line of the run's own code).
  const MAX_SHOWN_LINE_NUMBER = 1000000;
  const ERROR_LINE_MARK = /^ {2}line (\d+)(?:: (.*))?$/;

  // The type the exception itself has, read from the full traceback the browser kept:
  // the first unindented line after the last indented one (a frame's "File" line or its
  // source), which is where Python starts writing the exception. stderr alone cannot say
  // this, since a message of several lines may hold a line that reads like "Name: text".
  // '' when there is no traceback or it ends some other way.
  function tracebackTypeName(traceback) {
    const lines = String(traceback || '').replace(/\s+$/, '').split('\n');
    let lastIndented = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/^[ \t]/.test(lines[i])) {
        lastIndented = i;
        break;
      }
    }
    const first = lines[lastIndented + 1];
    const match = first === undefined ? null : ANY_TYPE_LINE.exec(first);
    return match ? match[1] : '';
  }

  // What a failed run's stderr says went wrong. The runtime writes "Type: message",
  // then "  line N: code" when it knows the line (osa-output.js _error_text), after
  // whatever the code itself wrote to stderr. A run it stopped (timeout, out of
  // memory) has one "[runtime] ..." sentence instead.
  //
  // Returns {type, message, line, lineCode, before, text}: `before` is what stderr
  // held ahead of the error, `text` the error as written (what "Copy error" copies).
  // A stderr that does not parse comes back whole as the message, so nothing a
  // failed run printed is ever hidden for want of a pattern.
  function runErrorInfo(run) {
    const stderr = String(run.stderr || '').replace(/\s+$/, '');
    if (stderr === '') return null;
    if (run.status !== 'error') {
      return { type: '', message: stderr.replace(/^\[runtime\] /, ''), line: 0, lineCode: '', before: '', text: stderr };
    }
    const lines = stderr.split('\n');
    let anchor = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (ERROR_LINE_MARK.test(lines[i])) {
        anchor = i;
        break;
      }
    }
    const from = anchor >= 0 ? anchor - 1 : lines.length - 1;
    let typeAt = -1;
    let typeName = '';
    let rest = '';
    // The exception's own type, when the traceback names it, wins over a line of its
    // message that looks like one: the nearest line above the marker with that name.
    // The traceback writes a library's exception with its module ("json.decoder.JSONDecodeError"),
    // stderr without ("JSONDecodeError"), so names are compared by their last segment.
    const lastSegment = (name) => name.split('.').pop();
    const known = lastSegment(tracebackTypeName(run.traceback));
    const findType = (matches) => {
      for (let i = from; i >= 0; i--) {
        const match = ANY_TYPE_LINE.exec(lines[i]);
        if (match && matches(match[1])) {
          typeAt = i;
          [, typeName, rest = ''] = match;
          return;
        }
      }
    };
    if (known !== '') findType((name) => lastSegment(name) === known);
    // A traceback that disagrees with stderr never does worse than having none.
    if (typeAt < 0) findType((name) => EXCEPTION_NAME.test(name));
    if (typeAt < 0 && anchor > 0) {
      // A name that does not end like an exception's, directly above the marker.
      const match = ANY_TYPE_LINE.exec(lines[anchor - 1]);
      if (match && /^[A-Z]/.test(match[1].split('.').pop())) {
        typeAt = anchor - 1;
        [, typeName, rest = ''] = match;
      }
    }
    if (typeAt < 0) {
      return { type: '', message: stderr, line: 0, lineCode: '', before: '', text: stderr };
    }
    const markMatch = anchor >= 0 ? ERROR_LINE_MARK.exec(lines[anchor]) : null;
    const messageLines = [rest, ...lines.slice(typeAt + 1, anchor >= 0 ? anchor : typeAt + 1)];
    return {
      type: typeName,
      // "(<cell>, line 1)" is a SyntaxError's own suffix; the line is said below it.
      message: messageLines.join('\n').trim().replace(/ \(<cell>, line \d+\)$/, ''),
      // A line number no code has (a run's code is bounded far below this) is not drawn.
      line: markMatch && Number(markMatch[1]) <= MAX_SHOWN_LINE_NUMBER ? Number(markMatch[1]) : 0,
      lineCode: markMatch && markMatch[2] ? markMatch[2] : '',
      before: lines.slice(0, typeAt).join('\n').trim(),
      text: lines.slice(typeAt, anchor >= 0 ? anchor + 1 : typeAt + 1).join('\n'),
    };
  }

  // How many warnings stderr holds: each line that says "Warning:" (Python writes
  // "<cell>:2: UserWarning: ..." for each one).
  function warningCount(stderr) {
    return String(stderr || '').split('\n').filter((line) => line.includes('Warning:')).length;
  }

  // The code around the failing line, with that line marked: a glyph and a hidden
  // label as well as the color, so it reads without one. Taken from the run's code;
  // the line the runtime quoted stands in when the code does not reach that far.
  function runExcerptHtml(run, error) {
    const source = String(run.code || '').split('\n');
    const rows = [];
    if (error.line <= source.length) {
      for (let n = Math.max(1, error.line - 1); n <= Math.min(source.length, error.line + 1); n++) {
        rows.push([n, source[n - 1]]);
      }
    } else {
      rows.push([error.line, error.lineCode]);
    }
    const lines = rows.map(([number, text]) => {
      const marked = number === error.line;
      return `<div class="osa-run-card-line${marked ? ' osa-run-card-line-marked' : ''}">` +
        `<span class="osa-run-card-marker" aria-hidden="true">${marked ? '&gt;' : ''}</span>` +
        `<span class="osa-run-card-lineno">${escapeHtml(String(number))}</span>` +
        `<span class="osa-run-card-linetext">${marked ? '<span class="osa-sr-only">Failing line: </span>' : ''}${escapeHtml(text)}</span></div>`;
    }).join('');
    return `<div class="osa-run-card-excerpt" tabindex="0" role="group" aria-label="${escapeHtml(`Code around line ${error.line}`)}">${lines}</div>`;
  }

  // The failure in words, then the failing line in its place.
  function runErrorHtml(run, error) {
    const type = error.type ? `<span class="osa-run-card-error-type">${escapeHtml(error.type)}</span>` : '';
    const text = `${type}${error.type && error.message ? ': ' : ''}${escapeHtml(error.message)}`;
    if (text === '') return '';
    return `<div class="osa-run-card-error"><div class="osa-run-card-error-text" tabindex="0" role="group" aria-label="Error message">${text}</div>` +
      `${error.line ? runExcerptHtml(run, error) : ''}</div>`;
  }

  // Whether a reply's runs drew a figure the card shows, so a reply's image reference can
  // point to "the figure above" (#666).
  function messageHasFigure(msg) {
    return Array.isArray(msg && msg.executions) && msg.executions.some((run) =>
      run && Array.isArray(run.images) && run.images.some((image) => isShowableImage(image)));
  }

  // The figures a run drew, each with its Download once the reply it belongs to is
  // known (`located`, {msgIndex, runIndex}). Numbered among the ones shown, from 1,
  // as the workspace numbers a run's figure-K.png; data-image-index is the figure's
  // place in the record, which the click reads the bytes from.
  function runFiguresHtml(run, located = null) {
    let figureNumber = 0;
    return (Array.isArray(run.images) ? run.images : [])
      .map((image, imageIndex) => {
        if (!isShowableImage(image)) return '';
        figureNumber += 1;
        const img = `<img alt="Figure ${figureNumber} produced by the code" src="data:image/png;base64,${image.data_base64}">`;
        if (!located) return img;
        const filename = figureFileName(located.msgIndex, located.runIndex, figureNumber);
        return `<div class="osa-execution-figure">${img}<div class="osa-figure-actions">` +
          `<button type="button" class="osa-figure-download" data-msg-index="${escapeHtml(String(located.msgIndex))}" data-run-index="${escapeHtml(String(located.runIndex))}" data-image-index="${escapeHtml(String(imageIndex))}" ` +
          `aria-label="Download figure ${figureNumber} as ${escapeHtml(filename)}" title="Download ${escapeHtml(filename)}">${ICONS.download}<span>Download</span></button></div></div>`;
      })
      .join('') + missingFiguresHtml(run);
  }

  // A button that shows and hides a panel of the card: aria-expanded says which,
  // aria-controls names the panel, and the click handler (see the run listeners in
  // renderMessages) flips both in place and remembers the choice on the record.
  // `openLabel`, when given, is what the button says while its panel is open.
  // The label swap (Show code, Hide code) is a deliberate choice for a reader who can see
  // it, and aria-expanded carries the state for one who cannot; the accessible name is the
  // visible text (WCAG 2.5.3, label in name), so it is not held apart in an aria-label.
  function runToggleHtml({ panel, id, where, label, openLabel = '', open, className = '', icon = '' }) {
    const labels = openLabel
      ? ` data-label-closed="${escapeHtml(label)}" data-label-open="${escapeHtml(openLabel)}"`
      : '';
    return `<button type="button" class="osa-run-card-button osa-run-card-toggle ${className}"${where} data-panel="${escapeHtml(panel)}" ` +
      `aria-expanded="${escapeHtml(String(open === true))}" aria-controls="${escapeHtml(id)}"${labels}>` +
      `${icon}<span class="osa-run-card-label">${escapeHtml(open && openLabel ? openLabel : label)}</span>${RUN_ICONS.chevron}</button>`;
  }

  function runPanelHtml({ id, open, className = '', inner }) {
    return `<div class="osa-run-card-panel ${className}" id="${escapeHtml(id)}"${open ? '' : ' hidden'}>${inner}</div>`;
  }

  // A finished run. `state`: {run, located, retry, editable, editorHtml}.
  //   run       a stored record (executionRecord's shape; transient _flags may ride on it)
  //   located   {msgIndex, runIndex} of the reply it belongs to, or null, in which case
  //             no button that acts on the record is drawn
  //   retry     {used, of} while the reply is waiting on the assistant after this
  //             failed run (it may run again, or answer in prose), else null
  //   editable  whether "Edit and run" is offered
  //   editorHtml the inline editor, when the reader has it open
  function runDoneCardHtml({ run, located = null, retry = null, editable = false, editorHtml = '' }) {
    const failed = runFailed(run);
    // A planned step the runtime refused (`denied`) failed as a step, so it reads as one
    // and names the refusal ("denied_import: scipy"), though it is not a raised error.
    const stepFailed = planStepFailed(run);
    const error = failed || stepFailed ? runErrorInfo(run) : null;
    const msgIndex = located ? located.msgIndex : '';
    const runIndex = located ? located.runIndex : '';
    const where = located ? ` data-msg-index="${msgIndex}" data-run-index="${runIndex}"` : '';
    const idBase = located ? `osa-run-${msgIndex}-${runIndex}` : 'osa-run';
    const open = run._panelsOpen && typeof run._panelsOpen === 'object' ? run._panelsOpen : {};
    const outcome = run.status === 'ok' ? 'ok' : (failed || stepFailed ? 'failed' : 'stopped');

    const output = [run.stdout, error ? error.before : ''].filter(Boolean).join('\n');
    const outputLines = textLineCount(output);
    const warnings = run.status === 'ok' ? warningCount(run.stderr) : 0;
    const cut = omittedCharacters(run.stdout) + omittedCharacters(run.stderr);
    const codeLines = run.code ? codeLineCount(run.code) : 0;
    const codeId = `${idBase}-code`;
    const outputId = `${idBase}-output`;
    const tracebackId = `${idBase}-traceback`;
    const warningsId = `${idBase}-warnings`;
    const codeOpen = run._codeOpen === true;
    // The reader's own run is the thing they came to see, so its output opens; the
    // assistant's, which the reply usually sums up, waits to be asked for.
    const outputOpen = open.output === undefined ? run.local === true : open.output === true;

    const buttons = [];
    if (run.code) {
      buttons.push(runToggleHtml({
        panel: 'code',
        id: codeId,
        where,
        label: `${failed ? 'All code' : 'Show code'} · ${lineCountLabel(codeLines)}`,
        openLabel: `Hide code · ${lineCountLabel(codeLines)}`,
        open: codeOpen,
        className: 'osa-run-card-code-toggle',
        icon: RUN_ICONS.code,
      }));
      if (!failed && located) {
        buttons.push(`<button type="button" class="osa-run-card-button osa-code-copy"${where} data-copy-label="Copy code">Copy code</button>`);
      }
    }
    if (failed && error && located) {
      if (run.traceback) {
        buttons.push(runToggleHtml({ panel: 'traceback', id: tracebackId, where, label: 'Full traceback', open: open.traceback === true }));
      }
      buttons.push(`<button type="button" class="osa-run-card-button osa-run-card-copy-error"${where} data-copy-label="Copy error">Copy error</button>`);
    }
    if (output) {
      buttons.push(runToggleHtml({ panel: 'output', id: outputId, where, label: `Output · ${lineCountLabel(outputLines)}`, open: outputOpen }));
    }
    if (warnings > 0) {
      buttons.push(runToggleHtml({
        panel: 'warnings',
        id: warningsId,
        where,
        label: `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`,
        open: open.warnings === true,
        className: 'osa-run-card-warnings-toggle',
        icon: RUN_ICONS.warning,
      }));
    }
    if (editable && located && !run._editing) {
      buttons.push(`<button type="button" class="osa-run-card-button osa-rerun-open"${where}>Edit and run</button>`);
    }

    const panels = [];
    if (run.code) {
      const toolbar = located
        ? codeToolbarHtml({ where, filename: `${runFileStem(msgIndex, runIndex)}.py`, copy: failed, status: false })
        : '';
      panels.push(runPanelHtml({
        id: codeId,
        open: codeOpen,
        className: 'osa-code-panel',
        inner: `${toolbar}<pre class="osa-tool-code"><code>${highlightOrEscape(run.code)}</code></pre>`,
      }));
    }
    if (output) {
      panels.push(runPanelHtml({ id: outputId, open: outputOpen, inner: `<pre class="osa-execution-output">${escapeHtml(output)}</pre>` }));
    }
    if (failed && run.traceback && located) {
      panels.push(runPanelHtml({ id: tracebackId, open: open.traceback === true, inner: `<pre class="osa-execution-output osa-run-card-traceback">${escapeHtml(run.traceback)}</pre>` }));
    }
    if (warnings > 0) {
      panels.push(runPanelHtml({ id: warningsId, open: open.warnings === true, inner: `<pre class="osa-execution-output">${escapeHtml(run.stderr)}</pre>` }));
    }

    // A failed step has attempts, not a budget of runs: the line says which one is next.
    const retryText = retry && retry.step
      ? `Fixing step ${retry.step} and running it again... attempt ${retry.attempt} of ${retry.of}`
      : (retry ? `The assistant is looking at this error and may run the code again (${retry.used} of ${retry.of} runs used)` : '');
    const retryLine = retry
      ? `<div class="osa-run-card-retry"><span class="osa-activity-pulse" aria-hidden="true"></span>` +
        `<span>${escapeHtml(retryText)}</span></div>`
      : '';
    // Shown regardless of status, unlike stderr: a save failure matters most on a
    // run whose Python succeeded, and for the reader's own runs this is the only
    // place it is ever visible to anyone, since that call never reaches the server
    // for the model to mention it from.
    const workspaceNote = run.workspaceNote
      ? `<div class="osa-execution-workspace-note">${escapeHtml(run.workspaceNote)}</div>`
      : '';
    // The runtime's memory after the run against the budget it ran under (E5.1), and, when it
    // passed, which step took it there. The runs after that one only report what it left, in
    // the plain style: the amber box is for the run that grew the heap. Needs the runtime
    // bundle's logic, so a restored chat gets it when the bundle has loaded (which draws the
    // chat again).
    const heap = runtimeApi && runtimeApi.memory ? runtimeApi.memory.heapReport(run.heapMb, run.budgetMb, run.heapBeforeMb) : null;
    const heapLine = heap
      ? `<div class="osa-run-card-heap${heap.grew ? ' osa-run-card-heap-over' : ''}">${escapeHtml(heap.text)}</div>`
      : '';
    const heapNoteText = heap && heap.exceeded
      ? escapeHtml(runtimeApi.memory.overBudgetWarning(heap, { step: run.step, title: run.stepTitle }))
      : '';
    const heapWarning = !heapNoteText ? ''
      : (heap.grew
        ? `<div class="osa-run-card-memory-warning">${heapNoteText}</div>`
        : `<div class="osa-run-card-note osa-run-card-heap-held">${heapNoteText}</div>`);
    const noMessage = run.status === 'error' && !error
      ? '<div class="osa-run-card-note osa-run-card-no-message">No error message was recorded.</div>'
      : '';
    const cutNote = cut > 0
      ? `<div class="osa-run-card-note osa-run-card-cut">Output was cut: ${escapeHtml(String(cut))} characters not shown.</div>`
      : '';
    const localNote = run.local === true
      ? '<div class="osa-execution-local-note">This run is yours. The assistant has not seen it.</div>'
      : '';
    const status = buttons.length
      ? '<span class="osa-code-status osa-code-status-quiet" role="status" aria-live="polite"></span>'
      : '';

    return `
        <div class="osa-run-card osa-run-card-done osa-run-card-${outcome} osa-execution-run osa-code-block" data-status="${escapeHtml(run.status)}"${isPlannedRun(run) ? ` data-plan-step="${escapeHtml(String(run.step))}"` : ''}>
          <div class="osa-run-card-head">
            <span class="osa-run-card-icon" aria-hidden="true">${RUN_ICONS[outcome]}</span>
            <div class="osa-run-card-title">${runHeadingHtml(run, error)}</div>
            ${runElapsedHtml(run)}
          </div>
          ${run.description ? `<div class="osa-run-card-description">${escapeHtml(run.description)}</div>` : ''}
          ${localNote}
          ${error ? runErrorHtml(run, error) : noMessage}
          ${runFiguresHtml(run, located)}
          ${heapLine}
          ${heapWarning}
          ${workspaceNote}
          ${cutNote}
          ${retryLine}
          ${buttons.length ? `<div class="osa-run-card-actions">${buttons.join('')}${status}</div>` : ''}
          ${panels.join('')}
          ${editorHtml}
        </div>`;
  }

  // The question whether to run the code the assistant wrote, with the code in
  // view: Run, Don't run, and "until I reload".
  function runAskingCardHtml({ description, code }) {
    const described = description
      ? `<div class="osa-run-card-description osa-tool-panel-description">${escapeHtml(description)}</div>`
      : '';
    return `
      <div class="osa-run-card osa-run-card-asking osa-tool-panel" role="group" aria-label="Run code in your browser?">
        <div class="osa-run-card-head">
          <span class="osa-run-card-icon" aria-hidden="true">${RUN_ICONS.asking}</span>
          <div class="osa-run-card-title osa-tool-panel-title">Run this Python in your browser?</div>
        </div>
        ${described}
        <div class="osa-code-block">
          ${codeToolbarHtml()}
          <pre class="osa-tool-code"><code>${highlightOrEscape(code || '')}</code></pre>
        </div>
        <div class="osa-tool-actions">
          <button type="button" class="osa-tool-run">Run</button>
          <button type="button" class="osa-tool-deny">Don't run</button>
          <label class="osa-tool-autorun"><input type="checkbox" class="osa-tool-autorun-input"> Run without asking until I reload</label>
        </div>
      </div>`;
  }

  // The code running: what the runtime is doing (booting reports steps, then the
  // label stands alone while the code itself runs) and Stop.
  function runRunningCardHtml({ description, progress }) {
    const described = description
      ? `<div class="osa-run-card-description osa-tool-panel-description">${escapeHtml(description)}</div>`
      : '';
    const status = progress ? progress.text : 'Running Python in your browser...';
    // A determinate bar only once the boot reports a step within a known total;
    // before that (or once the boot is done and code is actually running) the label
    // stands alone rather than showing a bar frozen at whatever step last reported.
    const hasBar = Boolean(progress) && progress.step !== null && progress.steps !== null;
    const percent = hasBar ? Math.round((progress.step / progress.steps) * 100) : 0;
    const bar = hasBar
      ? `<div class="osa-tool-progress" role="progressbar" aria-valuemin="0" aria-valuemax="${progress.steps}" ` +
        `aria-valuenow="${progress.step}" aria-label="${escapeHtml(status)}">` +
        `<div class="osa-tool-progress-fill" style="width: ${percent}%"></div></div>`
      : '';
    return `
      <div class="osa-run-card osa-run-card-running osa-tool-panel" role="status">
        <div class="osa-run-card-head">
          <span class="osa-run-card-icon" aria-hidden="true">${RUN_ICONS.running}</span>
          <div class="osa-run-card-title osa-tool-panel-title">Running Python</div>
        </div>
        ${described}
        <div class="osa-tool-actions">
          <div class="osa-tool-progress-row">
            <span class="osa-tool-status">${escapeHtml(status)}</span>
            ${bar}
          </div>
          <button type="button" class="osa-tool-stop">Stop</button>
        </div>
      </div>`;
  }

  // The card for `state.phase`: 'asking', 'running' or 'done'.
  function runCardHtml(state) {
    if (state.phase === 'asking') return runAskingCardHtml(state);
    if (state.phase === 'done') return runDoneCardHtml(state);
    return runRunningCardHtml(state);
  }

  // The card shown while a tool_request is answered, as HTML.
  function toolPanelHtml(activity) {
    if (!activity) return '';
    // The plan card, in the reply above, is what is being waited on.
    if (activity.phase === 'plan') return '<div class="osa-plan-waiting" role="status">Waiting for your decision on the plan.</div>';
    const prompt = activity.prompt || {};
    return runCardHtml({
      phase: activity.phase === 'asking' ? 'asking' : 'running',
      description: prompt.description,
      code: prompt.code,
      progress: activity.progress,
    });
  }

  // What ran for a reply, as HTML: one card per run, in order. msgIndex names the
  // reply the runs belong to, so a card's buttons know which record to act on;
  // omitted, none of them render. `pending` is whether the reply is still waiting
  // on the assistant, which is when a failed last run says it will be run again.
  //
  // A run whose OWN editor is open and has a live result (run._localResult) is shown
  // inline under that editor rather than as its own separate card, even though it
  // is already a real entry in `executions` (kept there so it survives a reload
  // once the editor closes): the two would otherwise show the same run twice.
  function executionsHtml(executions, msgIndex, { pending = false } = {}) {
    if (!Array.isArray(executions) || executions.length === 0) return '';
    const mirrored = new Set(
      executions
        .filter((run) => run && run._editing === true && run._localResult && typeof run._localResult.callId === 'string')
        .map((run) => run._localResult.callId)
    );
    const located = typeof msgIndex === 'number';
    const canEdit = canRunLocalCode();
    const assistantRuns = executions.filter((run) => run && run.local !== true).length;
    return executions.map((run, runIndex) => {
      if (mirrored.has(run.callId)) return '';
      const last = runIndex === executions.length - 1;
      const stepRetry = planRetryOf(run);
      const retry = pending && last && (runFailed(run) || planStepFailed(run)) && run.local !== true && assistantRuns < MAX_BROWSER_RUNS_PER_REPLY
        ? (stepRetry === undefined ? { used: assistantRuns, of: MAX_BROWSER_RUNS_PER_REPLY } : stepRetry)
        : null;
      return runCardHtml({
        phase: 'done',
        run,
        located: located ? { msgIndex, runIndex } : null,
        retry,
        editable: canEdit,
        editorHtml: located && canEdit && run._editing === true ? rerunEditorHtml(run, msgIndex, runIndex) : '',
      });
    }).join('');
  }
  // --- End run card ---

  // --- Plan card (E2.3, E2.4) ---
  //
  // The server's `propose_plan` call (src/tools/client_tools.py) ends a run on a
  // tool_request like a code call does, but it asks the reader, not the runtime: the
  // plan card is the question and `/chat/resume` carries the answer, a PlanDecision
  // (src/api/tool_results.py). After an approval each `execute_code` run of the reply
  // belongs to a step of the plan, which is what the step headers, the progress strip,
  // the bar under the conversation (Run step N, Change step N, Stop plan) and the
  // permission gate read. The rules (which step a run is, what the strip says) are
  // frontend/osa-plan.js, in the runtime bundle as OSARuntime.plan, since this script
  // cannot import it; what is here is state, markup and handlers. Without the bundle
  // the widget does not declare `propose_plan`, and a restored plan still draws.
  //
  // The plan lives on the reply that proposed it (`message.plan`), the runs on the
  // replies that ran them, so everything on screen is read back from the conversation
  // and a reload shows the same. A paused plan continues in a LATER reply ("Continue
  // with step 2."), so the newest plan in the conversation is the current one.
  //
  // Everything the model wrote (findings, titles, details) and everything the reader
  // typed is escaped on its way into the markup.

  const PROPOSE_PLAN_TOOL = 'propose_plan';
  // The server's bounds (MAX_PLAN_* in src/tools/client_tools.py), as osa-plan.js
  // PLAN_LIMITS holds them for the runtime; the stored copy is bounded here because a
  // restored chat is read before the runtime bundle has loaded. test-widget-plan-card.js
  // holds the two to each other.
  const PLAN_STORAGE_LIMITS = Object.freeze({
    steps: 8, title: 120, detail: 600, findings: 2000, feedback: 1000, peakMb: 8192, attempts: 2,
  });
  const PLAN_STATUS_LABELS = Object.freeze({
    draft: 'Draft',
    approved: 'Approved',
    changes_requested: 'Changes requested',
    stopped: 'Stopped',
    unanswered: 'Not answered',
  });
  const PLAN_MODE_LABELS = Object.freeze({ pause: 'Pauses after each step', run_all: 'Runs all steps' });
  // A run longer than a day is a clock that is wrong, not a run.
  const PLAN_MAX_ELAPSED_MS = 86400000;

  // The decision being waited for: {callId, messageIndex, resolve}, or null.
  let planWait = null;
  // The reply being sent, for Stop plan and Pause to reach: {stopped, pausing}. Set by
  // sendMessage. `pausing` is the reader's Pause on a run-all plan: the next step's
  // request is left parked (see continueBrowserReply). It is not stored: a reply that
  // has ended has either paused or finished, and the plan's own state says which.
  let currentReply = null;
  // Set by the bar's Run step N just before it sends: {plan, held}, read once by sendMessage.
  let pendingPlanSend = null;
  // The selector of the control that should have focus once the card has been redrawn.
  let planFocusAfterRender = null;

  // The first `limit` code points, as osa-plan.js clip does: the server counts code points.
  function planText(value, limit) {
    if (typeof value !== 'string') return '';
    return value.length <= limit ? value : Array.from(value).slice(0, limit).join('');
  }

  function planOneLine(value) {
    return typeof value === 'string' ? value.split(/\s+/).filter(Boolean).join(' ') : '';
  }

  function planCount(value, max) {
    return Number.isInteger(value) && value > 0 ? Math.min(value, max) : 0;
  }

  // A reply's plan as stored: bounded, with a status the card knows. A draft was never
  // answered and nothing waits for it now, so it comes back as such. Null when it is not
  // a plan. Transient state (`_ui`) is never read back.
  function normalizePersistedPlan(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.steps) || raw.steps.length === 0) {
      return null;
    }
    const steps = raw.steps.slice(0, PLAN_STORAGE_LIMITS.steps).map((step) => {
      const entry = step && typeof step === 'object' ? step : {};
      return {
        title: planText(planOneLine(planText(entry.title, PLAN_STORAGE_LIMITS.title * 4)), PLAN_STORAGE_LIMITS.title),
        detail: planText(entry.detail, PLAN_STORAGE_LIMITS.detail),
      };
    });
    if (steps.some((step) => step.title === '')) return null;
    const status = Object.prototype.hasOwnProperty.call(PLAN_STATUS_LABELS, raw.status) ? raw.status : 'unanswered';
    const feedback = planText(raw.feedback, PLAN_STORAGE_LIMITS.feedback);
    return {
      callId: planText(raw.callId, EXECUTION_FIELD_LIMITS.callId),
      findings: planText(raw.findings, PLAN_STORAGE_LIMITS.findings),
      estPeakMb: planCount(raw.estPeakMb, PLAN_STORAGE_LIMITS.peakMb),
      steps,
      runMode: raw.runMode === 'run_all' ? 'run_all' : 'pause',
      status: status === 'draft' ? 'unanswered' : status,
      ...(feedback ? { feedback } : {}),
      // The step the reader's Pause held, until Run step says so to the model.
      ...(planCount(raw.held, PLAN_STORAGE_LIMITS.steps) ? { held: planCount(raw.held, PLAN_STORAGE_LIMITS.steps) } : {}),
    };
  }

  // The step fields of a stored run: which step of the plan it was, which attempt, what
  // the step was called and how long it took. Only a run attributed to a step has them.
  function normalizePlanRunFields(run) {
    if (!Number.isInteger(run.step) || run.step < 1 || run.step > PLAN_STORAGE_LIMITS.steps) return {};
    return {
      step: run.step,
      attempt: planCount(run.attempt, 99) || 1,
      stepTitle: planText(planOneLine(planText(run.stepTitle, PLAN_STORAGE_LIMITS.title * 4)), PLAN_STORAGE_LIMITS.title),
      elapsedMs: Number.isFinite(run.elapsedMs) ? Math.max(0, Math.min(Math.round(run.elapsedMs), PLAN_MAX_ELAPSED_MS)) : 0,
    };
  }

  // The step fields of a run the plan covers (see OSARuntime.plan.nextRun).
  function plannedRunFields(planned, result) {
    return normalizePlanRunFields({
      step: planned.step,
      attempt: planned.attempt,
      stepTitle: planned.title,
      elapsedMs: result && result.elapsed_ms,
    });
  }

  // The stream handler's one hook: a `propose_plan` request puts its draft on the reply,
  // so the card is on screen as soon as the run that asked has ended.
  function notePlanProposal(message, event) {
    if (!message || !event || event.tool !== PROPOSE_PLAN_TOOL || !runtimeApi || !runtimeApi.plan) return;
    const plan = runtimeApi.plan.normalizeProposal(event.args, event.call_id);
    if (plan) {
      message.plan = plan;
      // A pause was asked of the plan that was running; this is another plan.
      if (currentReply) {
        currentReply.pausing = false;
        currentReply.forPlan = true;
      }
    }
  }

  // Answer a `propose_plan` request: the card is the question, and this resolves with
  // the PlanDecision once the reader has decided. Left parked, with the input off, until
  // they do; Ask for changes is how they send it back. Rejects when the request holds no
  // plan the card can show, which ends the reply like any other request it cannot answer.
  function answerPlanRequest(container, request, messageIndex) {
    const message = messages[messageIndex];
    if (!message || !message.plan || message.plan.callId !== request.call_id) {
      const proposal = runtimeApi.plan.normalizeProposal(request.args, request.call_id);
      if (!message || !proposal) {
        return Promise.reject(new Error('the assistant proposed a plan that could not be shown'));
      }
      message.plan = proposal;
    }
    return new Promise((resolve) => {
      planWait = { callId: request.call_id, messageIndex, resolve };
      toolActivity = { phase: 'plan' };
      isThinking = false;
      renderMessages(container);
    }).then((decision) => {
      // Said until the continuing stream shows what comes of it, as after a run (#538).
      activity = { kind: 'analyze', label: ACTIVITY_ANALYZING, messageIndex };
      beginWait();
      renderMessages(container);
      return decision;
    });
  }

  // A decision that did not reach the server is undone: the plan reads Not answered, is
  // read-only, and covers no run (OSARuntime.plan.nextRun needs it approved).
  function revokePlanDecision(messageIndex, callId) {
    const message = messages[messageIndex];
    const plan = message && message.plan;
    if (!plan || plan.callId !== callId) return;
    if (plan.status === 'approved' || plan.status === 'changes_requested' || plan.status === 'draft') {
      plan.status = 'unanswered';
    }
    delete plan._ui;
    if (planWait && planWait.callId === callId) planWait = null;
  }

  // The card's transient state: which step is being edited (and its unsaved text), the
  // "Ask for changes" note, an error to show. Never stored (saveHistory drops it).
  function planUi(plan) {
    if (!plan._ui) plan._ui = { editing: -1, draft: null, asking: false, feedback: '', error: '' };
    return plan._ui;
  }

  const PLAN_ICONS = Object.freeze({
    edit: runIcon('<path d="M4 20h4L19 9l-4-4L4 16z"></path>'),
    remove: runIcon('<line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line>'),
  });

  function planStepsLabel(count) {
    return `${count} ${count === 1 ? 'step' : 'steps'}`;
  }

  function planStepHtml(plan, ui, index, id) {
    const step = plan.steps[index];
    const number = index + 1;
    if (ui && ui.editing === index && ui.draft) {
      return `<li class="osa-plan-step osa-plan-step-editing">
          <span class="osa-plan-num" aria-hidden="true">${number}</span>
          <div class="osa-plan-edit">
            <label class="osa-plan-label" for="${escapeHtml(id)}-title">Step ${number} title</label>
            <input class="osa-plan-input" id="${escapeHtml(id)}-title" type="text" data-plan-field="title"
              maxlength="${escapeHtml(String(PLAN_STORAGE_LIMITS.title))}" value="${escapeHtml(ui.draft.title)}">
            <label class="osa-plan-label" for="${escapeHtml(id)}-detail">Step ${number} detail</label>
            <textarea class="osa-plan-textarea" id="${escapeHtml(id)}-detail" rows="3" data-plan-field="detail"
              maxlength="${escapeHtml(String(PLAN_STORAGE_LIMITS.detail))}">${escapeHtml(ui.draft.detail)}</textarea>
            ${ui.error ? `<div class="osa-plan-error" role="alert">${escapeHtml(ui.error)}</div>` : ''}
            <div class="osa-plan-edit-actions">
              <button type="button" class="osa-plan-btn osa-plan-save" data-plan-action="save">Save</button>
              <button type="button" class="osa-plan-btn osa-plan-cancel" data-plan-action="cancel">Cancel</button>
            </div>
          </div>
        </li>`;
    }
    const editing = Boolean(ui) && ui.editing >= 0;
    const controls = ui
      ? `<div class="osa-plan-step-actions">
            <button type="button" class="osa-plan-icon-btn osa-plan-edit-btn" data-plan-action="edit" data-step="${escapeHtml(String(index))}"
              aria-label="Edit step ${number}"${editing ? ' disabled' : ''}>${PLAN_ICONS.edit}</button>
            <button type="button" class="osa-plan-icon-btn osa-plan-remove-btn" data-plan-action="remove" data-step="${escapeHtml(String(index))}"
              aria-label="Remove step ${number}"${editing || plan.steps.length <= 1 ? ' disabled' : ''}>${PLAN_ICONS.remove}</button>
          </div>`
      : '';
    return `<li class="osa-plan-step">
        <span class="osa-plan-num" aria-hidden="true">${number}</span>
        <div class="osa-plan-step-text">
          <span class="osa-plan-step-title">${escapeHtml(step.title)}</span>
          ${step.detail ? `<span class="osa-plan-step-detail">${escapeHtml(step.detail)}</span>` : ''}
        </div>
        ${controls}
      </li>`;
  }

  // The plan on a reply, as a card: editable while the reader is being asked, read-only
  // after (and in a restored chat). '' for a reply with no plan.
  function planCardHtml(msg, msgIndex) {
    const plan = msg && msg.role === 'assistant' ? msg.plan : null;
    if (!plan || !Array.isArray(plan.steps) || plan.steps.length === 0) return '';
    const live = plan.status === 'draft' && planWait !== null && planWait.messageIndex === msgIndex;
    const status = plan.status === 'draft' && !live ? 'unanswered' : plan.status;
    const ui = live ? planUi(plan) : null;
    const id = `osa-plan-${msgIndex}`;
    const findings = plan.findings
      ? `<div class="osa-plan-findings"><strong>What I found.</strong> ${escapeHtml(plan.findings)}</div>`
      : '';
    // Beside it, while the reader can still act on it (edit the steps, or raise the budget),
    // the warning that the estimate passes their memory budget.
    const overBudget = live && plan.estPeakMb > 0 && runtimeApi && runtimeApi.memory
      ? runtimeApi.memory.planBudgetWarning(plan.estPeakMb, userSettings.memoryBudgetMb)
      : '';
    const peak = plan.estPeakMb > 0
      ? `<div class="osa-plan-meta">Largest step needs about ${escapeHtml(String(plan.estPeakMb))} MB</div>`
        + (overBudget ? `<div class="osa-plan-meta osa-plan-meta-warn">${escapeHtml(overBudget)}</div>` : '')
      : '';
    const steps = plan.steps.map((_, index) => planStepHtml(plan, ui, index, id)).join('');
    let tail;
    if (ui) {
      const editing = ui.editing >= 0;
      const mode = plan.runMode === 'run_all' ? 'run_all' : 'pause';
      const radio = (value, label) => `<label class="osa-plan-mode${mode === value ? ' osa-plan-mode-on' : ''}">
              <input type="radio" name="${escapeHtml(id)}-mode" value="${escapeHtml(value)}" data-plan-field="mode"${mode === value ? ' checked' : ''}> ${label}
            </label>`;
      const asking = ui.asking
        ? `<div class="osa-plan-feedback">
            <label class="osa-plan-label" for="${escapeHtml(id)}-feedback">What should change? (optional)</label>
            <textarea class="osa-plan-textarea" id="${escapeHtml(id)}-feedback" rows="3" data-plan-field="feedback"
              maxlength="${escapeHtml(String(PLAN_STORAGE_LIMITS.feedback))}">${escapeHtml(ui.feedback)}</textarea>
            <div class="osa-plan-edit-actions">
              <button type="button" class="osa-plan-btn osa-plan-send-feedback" data-plan-action="send-feedback">Send to the assistant</button>
              <button type="button" class="osa-plan-btn osa-plan-cancel" data-plan-action="cancel-feedback">Back</button>
            </div>
          </div>`
        : '';
      tail = `
        ${plan.steps.length < PLAN_STORAGE_LIMITS.steps
          ? `<button type="button" class="osa-plan-add" data-plan-action="add"${editing ? ' disabled' : ''}>+ Add a step</button>`
          : ''}
        <fieldset class="osa-plan-modes">
          <legend class="osa-sr-only">When a step finishes</legend>
          <div class="osa-plan-modes-title" aria-hidden="true">When a step finishes</div>
          <div class="osa-plan-modes-row">
            ${radio('pause', 'Pause so I can look')}
            ${radio('run_all', 'Run all steps')}
          </div>
        </fieldset>
        ${!editing && ui.error ? `<div class="osa-plan-error" role="alert">${escapeHtml(ui.error)}</div>` : ''}
        <div class="osa-plan-actions">
          <button type="button" class="osa-plan-approve" data-plan-action="approve"${editing ? ' disabled' : ''}>Approve and run step 1</button>
          <button type="button" class="osa-plan-ask" data-plan-action="ask" aria-expanded="${escapeHtml(ui.asking ? 'true' : 'false')}"${editing ? ' disabled' : ''}>Ask for changes</button>
        </div>
        ${editing ? '<div class="osa-plan-note">Save or cancel the step you are editing first.</div>' : ''}
        ${asking}
        <div class="osa-plan-note">Approving lets these steps run their code in your browser. You can stop any step.</div>`;
    } else {
      const feedback = status === 'changes_requested' && plan.feedback
        ? `<div class="osa-plan-meta osa-plan-mode-line">Your note: ${escapeHtml(plan.feedback)}</div>`
        : '';
      tail = `<div class="osa-plan-meta osa-plan-mode-line">${escapeHtml(PLAN_MODE_LABELS[plan.runMode === 'run_all' ? 'run_all' : 'pause'])}</div>${feedback}`;
    }
    return `<section class="osa-plan-card osa-plan-${escapeHtml(status)}${live ? ' osa-plan-live' : ''}" aria-label="Proposed plan" data-msg-index="${msgIndex}">
        ${findings}
        <div class="osa-plan-top">
          <div class="osa-plan-head">
            <h4 class="osa-plan-title" tabindex="-1">Proposed plan · ${planStepsLabel(plan.steps.length)}</h4>
            <span class="osa-plan-badge">${escapeHtml(PLAN_STATUS_LABELS[status])}</span>
          </div>
          ${peak}
        </div>
        <ol class="osa-plan-steps">${steps}</ol>
        ${tail}
      </section>`;
  }

  // The decision the card's buttons make. `kind` is 'approved' or 'changes_requested'.
  // The answer is built by OSARuntime.plan.buildDecision, which refuses what the server
  // would (a step with no title); a refusal is shown on the card and nothing is sent.
  function decidePlan(container, msgIndex, kind) {
    const wait = planWait;
    const plan = messages[msgIndex] && messages[msgIndex].plan;
    if (!wait || wait.messageIndex !== msgIndex || !plan || !plan._ui) return;
    const ui = plan._ui;
    let decision;
    try {
      decision = runtimeApi.plan.buildDecision(plan, kind, kind === 'approved' ? '' : ui.feedback);
    } catch (err) {
      ui.error = (err && err.message) || 'The plan could not be sent.';
      renderMessages(container, { follow: false });
      return;
    }
    plan.steps = decision.steps;
    plan.runMode = decision.run_mode;
    plan.status = kind === 'approved' ? 'approved' : 'changes_requested';
    if (decision.feedback) plan.feedback = decision.feedback;
    delete plan._ui;
    planWait = null;
    toolActivity = null;
    // The controls that had focus are gone with the redraw; the card's heading is where
    // the reader's attention was.
    planFocusAfterRender = `[data-msg-index="${msgIndex}"] .osa-plan-title`;
    wait.resolve(decision);
    // Drawn now, so the pending focus is used by this render and cannot outlive it.
    renderMessages(container, { follow: false });
  }

  // What a click on one of the live card's controls does. `step` is the 0-based step it
  // names, for the ones that name one.
  function planAction(container, msgIndex, action, step) {
    const plan = messages[msgIndex] && messages[msgIndex].plan;
    if (!plan || !plan._ui || !runtimeApi || !runtimeApi.plan) return;
    const ui = plan._ui;
    const api = runtimeApi.plan;
    const focus = (selector) => { planFocusAfterRender = `[data-msg-index="${msgIndex}"] ${selector}`; };
    const redraw = () => renderMessages(container, { follow: false });
    if (action === 'edit' && ui.editing < 0 && plan.steps[step]) {
      ui.editing = step;
      ui.draft = { ...plan.steps[step], isNew: false };
      ui.error = '';
      focus('.osa-plan-input');
      redraw();
    } else if (action === 'add' && ui.editing < 0 && api.canAddStep(plan.steps)) {
      plan.steps = api.addStep(plan.steps);
      ui.editing = plan.steps.length - 1;
      ui.draft = { title: '', detail: '', isNew: true };
      ui.error = '';
      focus('.osa-plan-input');
      redraw();
    } else if (action === 'remove' && ui.editing < 0 && api.canRemoveStep(plan.steps)) {
      plan.steps = api.removeStep(plan.steps, step);
      ui.error = '';
      focus(plan.steps.length < PLAN_STORAGE_LIMITS.steps ? '.osa-plan-add' : '.osa-plan-edit-btn');
      redraw();
    } else if (action === 'save' && ui.editing >= 0 && ui.draft) {
      const edited = api.cleanStep(ui.draft);
      if (edited.title === '') {
        ui.error = 'Give the step a title.';
        focus('.osa-plan-input');
      } else {
        plan.steps = api.editStep(plan.steps, ui.editing, edited);
        focus(`.osa-plan-step:nth-child(${ui.editing + 1}) .osa-plan-edit-btn`);
        ui.editing = -1;
        ui.draft = null;
        ui.error = '';
      }
      redraw();
    } else if (action === 'cancel' && ui.editing >= 0) {
      if (ui.draft && ui.draft.isNew) {
        plan.steps = api.removeStep(plan.steps, ui.editing);
        focus('.osa-plan-add');
      } else {
        focus(`.osa-plan-step:nth-child(${ui.editing + 1}) .osa-plan-edit-btn`);
      }
      ui.editing = -1;
      ui.draft = null;
      ui.error = '';
      redraw();
    } else if (action === 'ask' && ui.editing < 0) {
      ui.asking = !ui.asking;
      ui.error = '';
      if (ui.asking) focus('.osa-plan-feedback textarea');
      redraw();
    } else if (action === 'cancel-feedback') {
      ui.asking = false;
      focus('.osa-plan-ask');
      redraw();
    } else if (action === 'send-feedback' && ui.editing < 0) {
      decidePlan(container, msgIndex, 'changes_requested');
    } else if (action === 'approve' && ui.editing < 0) {
      decidePlan(container, msgIndex, 'approved');
    }
  }

  // The live card's handlers. Delegated to the card, which is rebuilt on every redraw:
  // clicks by the control's data-plan-action, typing kept on the plan (so a redraw
  // caused by something else does not lose it), Enter and Escape in the step editor.
  function wirePlanCard(container, card) {
    const msgIndex = parseInt(card.getAttribute('data-msg-index'), 10);
    const plan = messages[msgIndex] && messages[msgIndex].plan;
    if (!plan || !plan._ui) return;
    const ui = plan._ui;
    card.addEventListener('click', (event) => {
      const control = event.target && event.target.closest ? event.target.closest('[data-plan-action]') : null;
      if (!control || !card.contains(control) || control.disabled) return;
      event.stopPropagation();
      const step = parseInt(control.getAttribute('data-step'), 10);
      planAction(container, msgIndex, control.getAttribute('data-plan-action'), Number.isInteger(step) ? step : -1);
    });
    card.addEventListener('input', (event) => {
      const field = event.target && event.target.getAttribute ? event.target.getAttribute('data-plan-field') : null;
      if (field === 'title' && ui.draft) ui.draft.title = event.target.value;
      else if (field === 'detail' && ui.draft) ui.draft.detail = event.target.value;
      else if (field === 'feedback') ui.feedback = event.target.value;
    });
    card.addEventListener('change', (event) => {
      const target = event.target;
      if (!target || !target.getAttribute || target.getAttribute('data-plan-field') !== 'mode' || !target.checked) return;
      plan.runMode = target.value === 'run_all' ? 'run_all' : 'pause';
      card.querySelectorAll('.osa-plan-mode').forEach((label) => {
        const input = label.querySelector('input');
        label.classList.toggle('osa-plan-mode-on', Boolean(input && input.checked));
      });
    });
    card.addEventListener('keydown', (event) => {
      if (!event.target || !event.target.getAttribute) return;
      const field = event.target.getAttribute('data-plan-field');
      if (event.key === 'Enter' && field === 'title') {
        event.preventDefault();
        planAction(container, msgIndex, 'save', -1);
      } else if (event.key === 'Escape' && (field === 'title' || field === 'detail')) {
        event.preventDefault();
        planAction(container, msgIndex, 'cancel', -1);
      }
    });
  }

  // "1.2 s", "340 ms", "1 min 5 s": how long a step took, or '' when it is not known.
  function formatStepElapsed(ms) {
    if (!(ms > 0)) return '';
    if (ms < 1000) return `${Math.round(ms)} ms`;
    const seconds = ms / 1000;
    if (seconds < 59.95) return `${seconds.toFixed(1)} s`;
    // Whole seconds first, so 119.6 s is "2 min 0 s", not "1 min 60 s".
    const total = Math.round(seconds);
    const minutes = Math.floor(total / 60);
    return `${minutes} min ${total - minutes * 60} s`;
  }

  function isPlannedRun(run) {
    return Number.isInteger(run.step) && run.step >= 1;
  }

  // A step that did not work, and is tried again: the statuses runFailed names, and
  // `denied`, which under an approved plan is the runtime's refusal (a package it does
  // not have, "denied_import"), since the gate answers Run. OSARuntime.plan.nextRun counts
  // every run that is not ok as an attempt, so the card, the strip and the retry line
  // agree with it.
  function planStepFailed(run) {
    return isPlannedRun(run) && (runFailed(run) || run.status === 'denied');
  }

  // The head of a run card: "Step 3 · title", "Step 4 failed · KeyError: 'x'" for a
  // run that was a step of a plan, and the card's usual title for any other.
  function runHeadingHtml(run, error) {
    if (!isPlannedRun(run)) return escapeHtml(runTitle(run));
    const title = planOneLine(run.stepTitle || run.description);
    let head;
    if (run.status === 'ok') {
      head = `<strong>Step ${run.step}</strong>${title ? ` · ${escapeHtml(title)}` : ''}`;
    } else if (planStepFailed(run)) {
      const what = error ? [error.type, planOneLine(error.message)].filter(Boolean).join(': ') : '';
      head = `<strong>Step ${run.step} failed</strong>${what ? ` · ${escapeHtml(what.slice(0, 160))}` : ''}`;
    } else {
      head = `<strong>Step ${run.step} stopped</strong>${title ? ` · ${escapeHtml(title)}` : ''}`;
    }
    return `<span class="osa-run-card-step-text">${head}</span>`;
  }

  function runElapsedHtml(run) {
    const text = isPlannedRun(run) ? formatStepElapsed(run.elapsedMs) : '';
    return text ? `<span class="osa-run-card-elapsed">${escapeHtml(text)}</span>` : '';
  }

  // The retry line of a failed step: it has an attempt left, and the assistant is about
  // to use it. Null when the step has none; undefined when the run is not a step at all.
  function planRetryOf(run) {
    if (!isPlannedRun(run)) return undefined;
    const attempt = planCount(run.attempt, 99) || 1;
    return attempt < PLAN_STORAGE_LIMITS.attempts
      ? { step: run.step, attempt: attempt + 1, of: PLAN_STORAGE_LIMITS.attempts }
      : null;
  }

  // Where the newest plan stands, for the strip and the bar: null when there is no plan
  // to follow (none, still a draft, or asked to change) or the runtime has not loaded.
  function planProgressNow() {
    if (!runtimeApi || !runtimeApi.plan) return null;
    return runtimeApi.plan.progressOfConversation(messages, { active: planReplyActive() });
  }

  // Whether a reply is in flight, for where the plan stands. Not `isLoading`: that means
  // "no visible text yet" and is cleared as soon as the reply shows any, so between two
  // steps, once the model has written a sentence, it is false while the reply goes on
  // and the plan would read as paused, with a Run step button that sends a second
  // request alongside the one running (#731). `currentReply` is set when a message is
  // sent and cleared when the whole reply, every run of it, has ended.
  //
  // Only a reply that is the plan's counts: one that proposed the plan and went on after
  // its approval, one the bar's Run step N started, or one in which a run of the approved
  // plan arrived (`forPlan`). An unrelated question asked while the plan waits is not,
  // so the bar stays the waiting one for the length of its answer.
  function planReplyActive() {
    return (currentReply !== null && currentReply.forPlan === true) || toolActivity !== null;
  }

  function planStripLabel(progress) {
    if (progress.state === 'stopped') return `Plan stopped · step ${progress.step} of ${progress.total}`;
    if (progress.state === 'done') return `Plan · all ${planStepsLabel(progress.total)} done`;
    return `Plan · step ${progress.step} of ${progress.total}`;
  }

  function planStripHtml(progress) {
    const stopped = progress.state === 'stopped';
    const done = progress.state === 'done';
    const label = planStripLabel(progress);
    const mode = stopped || done ? '' : `<span class="osa-plan-strip-mode">${escapeHtml(PLAN_MODE_LABELS[progress.mode])}</span>`;
    const segments = progress.segments.map((state) => `<span class="osa-plan-seg osa-plan-seg-${escapeHtml(state)}"></span>`).join('');
    return `<span class="osa-plan-strip-label">${escapeHtml(label)}</span>
        <span class="osa-plan-segments" aria-hidden="true" style="grid-template-columns: repeat(${progress.total}, minmax(0, 1fr))">${segments}</span>
        <span class="osa-sr-only">${escapeHtml(`${progress.doneCount} of ${planStepsLabel(progress.total)} done`)}</span>
        ${mode}`;
  }

  // The words in the bar under the conversation, and which of its buttons show.
  //
  // A plan that runs all steps goes on by itself, so while its reply is going the bar
  // does not offer Run step N: it would be a button for a click the plan does not wait
  // for, and left out is clearer than a disabled one that looks like something to wait
  // out. Pause takes its place beside Stop plan (osa-plan.js canPause). A plan that
  // pauses after each step already does, so it is offered no Pause.
  function planBarParts(progress) {
    const { state, step, total, attempt } = progress;
    const planApi = runtimeApi && runtimeApi.plan ? runtimeApi.plan : null;
    const canPause = Boolean(planApi) && planApi.canPause(progress);
    // Shown for as long as the pause is pending, so also once the running step was the
    // second to last and the held one is the last, where Pause is no longer offered.
    const pausing = Boolean(planApi) && planApi.runsOnItsOwn(progress) && Boolean(currentReply && currentReply.pausing);
    // Asked, not yet done: the step that is running finishes first.
    if (pausing) {
      return { text: 'Pausing: the plan will wait before the next step starts.', buttons: ['stop'] };
    }
    if (state === 'paused') {
      return {
        text: step > 1 ? `Paused after step ${step - 1}.` : 'Approved. Step 1 has not run yet.',
        buttons: ['run', 'change', 'stop'],
      };
    }
    if (state === 'retrying') {
      return {
        text: step < total ? `Step ${step + 1} waits until step ${step} works.` : `The plan finishes when step ${step} works.`,
        buttons: canPause ? ['pause', 'stop'] : ['stop'],
      };
    }
    if (state === 'failed') {
      return {
        text: attempt >= PLAN_STORAGE_LIMITS.attempts ? `Step ${step} did not work after ${attempt} attempts.` : `Step ${step} did not work.`,
        buttons: ['change', 'stop'],
      };
    }
    return { text: `Working on step ${step} of ${total}.`, buttons: canPause ? ['pause', 'stop'] : ['stop'] };
  }

  function planBarHtml(progress) {
    const { text, buttons } = planBarParts(progress);
    const labels = {
      run: `Run step ${progress.step}`,
      pause: 'Pause',
      change: `Change step ${progress.step}`,
      stop: 'Stop plan',
    };
    // Run step N while a reply that is not the plan's is going (a question asked while the
    // plan waits): a second request cannot start, so the button says so rather than
    // doing nothing when pressed.
    const busy = currentReply !== null;
    const buttonHtml = buttons.map((name) =>
      `<button type="button" class="osa-plan-bar-btn osa-plan-bar-${escapeHtml(name)}" data-plan-bar="${escapeHtml(name)}"${name === 'run' && busy ? ' aria-disabled="true"' : ''}>${escapeHtml(labels[name])}</button>`
    ).join('');
    return `<span class="osa-plan-bar-text">${escapeHtml(text)}</span><span class="osa-plan-bar-buttons">${buttonHtml}</span>`;
  }

  // Stop plan: no step of this plan runs again. Whatever is running is cancelled, and
  // the reply stops answering requests for code (continueBrowserReply), leaving the
  // parked call for the next message to repair, as the cap on runs does.
  function stopPlan(container) {
    const current = runtimeApi && runtimeApi.plan ? runtimeApi.plan.currentPlan(messages) : null;
    if (!current) return;
    current.plan.status = 'stopped';
    if (currentReply) currentReply.stopped = true;
    if (browserTools) browserTools.cancel();
    try {
      saveHistory();
    } catch (saveError) {
      console.error('[OSA] Failed to save history:', saveError);
    }
    renderMessages(container, { follow: false });
  }

  // Pause: the plan waits before the next step starts. The step that is running finishes
  // and goes back to the model as usual; the request for the next one is then left
  // parked, as Stop plan leaves it, and the reply ends with the plan approved and
  // waiting, so the bar is the paused one: Run step N, Change step N, Stop plan.
  function pausePlan(container) {
    const progress = planProgressNow();
    if (!currentReply || !runtimeApi || !runtimeApi.plan || !runtimeApi.plan.canPause(progress)) return;
    currentReply.pausing = true;
    // The bar the button was in is replaced; focus goes to the strip, as after Run step.
    planFocusAfterRender = '.osa-plan-strip';
    renderMessages(container, { follow: false });
  }

  // Whether the reply must leave this request for code unanswered because the reader
  // paused it. Not a request that only reads a run's output, which is part of a step.
  function planPauseDue(request) {
    if (!currentReply || !currentReply.pausing || !runtimeApi || !runtimeApi.plan) return false;
    if (request.tool === PROPOSE_PLAN_TOOL || request.tool === runtimeApi.FULL_OUTPUT_TOOL_NAME) return false;
    return runtimeApi.plan.pauseDue(messages);
  }

  // What Run step N says. A plan that runs all steps goes on in that mode, so the reply
  // must not stop again. After the reader's Pause the model's request for step N was left
  // unanswered and the server repaired it as a call that did not complete; the message
  // says the step never ran, so it is not counted as a failed attempt.
  // Returns {text, plan, held}: `held` is the step the note is about, which sendMessage
  // forgets only once the server has the message, so a send that fails keeps the note.
  function planContinueMessage(progress) {
    const current = runtimeApi && runtimeApi.plan ? runtimeApi.plan.currentPlan(messages) : null;
    const plan = current ? current.plan : null;
    const held = plan && plan.held === progress.step ? progress.step : 0;
    const rest = progress.step < progress.total ? ', then run the remaining steps without stopping' : '';
    const text = held
      ? `Continue with step ${progress.step}. It has not run: I paused before it started, so it is not a failed attempt. Run it now${rest}.`
      : `Continue with step ${progress.step}${progress.mode === 'run_all' ? rest : ''}.`;
    return { text, plan, held };
  }

  function fillChatInput(container, text) {
    const input = container.querySelector('.osa-chat-input input');
    if (!input) return;
    input.value = text;
    input.focus();
    if (typeof input.setSelectionRange === 'function') input.setSelectionRange(text.length, text.length);
  }

  function onPlanBarClick(container, name, progress) {
    if (name === 'stop') {
      stopPlan(container);
    } else if (name === 'pause') {
      pausePlan(container);
    } else if (name === 'run') {
      // sendMessage returns without drawing while a reply is going on (`isLoading` is
      // not that: it is false once text shows); nothing is then pending, so focus is not
      // moved by some later, unrelated render.
      if (currentReply) return;
      // The bar the button was in is replaced; focus goes to the strip, which says what runs.
      planFocusAfterRender = '.osa-plan-strip';
      const next = planContinueMessage(progress);
      pendingPlanSend = { plan: next.plan, held: next.held };
      sendMessage(container, next.text);
      // sendMessage reads it before its first await; a send that was refused leaves none.
      pendingPlanSend = null;
    } else if (name === 'change') {
      fillChatInput(container, `Change step ${progress.step}: `);
    }
  }

  // renderMessages' one hook, called once the conversation is drawn: the cards'
  // handlers, the progress strip at the top, the bar at the bottom, and focus returned
  // to the control the reader just used.
  function renderPlanChrome(container, messagesEl) {
    messagesEl.querySelectorAll('.osa-plan-card.osa-plan-live[data-msg-index]').forEach((card) => wirePlanCard(container, card));
    const progress = planProgressNow();
    // Said by the plan's own announcer, which a redraw does not replace: where the plan
    // stands after each step, which the strip and the bar (rebuilt every time) cannot say.
    const announcer = container.querySelector('.osa-plan-announcer');
    if (announcer) {
      // A finished or stopped plan has no bar, so there is nothing to add to the strip's words.
      const ended = progress && (progress.state === 'done' || progress.state === 'stopped');
      const spoken = !progress ? '' : ended ? `${planStripLabel(progress)}.` : `${planStripLabel(progress)}. ${planBarParts(progress).text}`;
      if (announcer.textContent !== spoken) announcer.textContent = spoken;
    }
    if (progress) {
      const strip = document.createElement('div');
      strip.className = `osa-plan-strip osa-plan-strip-${progress.state}`;
      strip.setAttribute('role', 'group');
      strip.setAttribute('tabindex', '-1');
      strip.setAttribute('aria-label', 'Plan progress');
      strip.innerHTML = planStripHtml(progress);
      messagesEl.insertBefore(strip, messagesEl.firstChild);
      if (progress.state !== 'done' && progress.state !== 'stopped') {
        const bar = document.createElement('div');
        bar.className = 'osa-plan-bar';
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', 'Plan controls');
        bar.innerHTML = planBarHtml(progress);
        bar.querySelectorAll('[data-plan-bar]').forEach((button) => {
          button.addEventListener('click', (event) => {
            event.stopPropagation();
            onPlanBarClick(container, button.getAttribute('data-plan-bar'), progress);
          });
        });
        messagesEl.appendChild(bar);
      }
    }
    // The center-stage dialog's rail and header button read the same conversation (E6.1).
    // The rail first: focus below may have to land on it.
    syncPlanRail(container);
    syncCenterNotebook(container);
    if (planFocusAfterRender) {
      const wanted = messagesEl.querySelector(planFocusAfterRender);
      planFocusAfterRender = null;
      // focus() on an element that is not drawn does nothing, and the control that had
      // focus has been replaced, so focus would fall to the page: the strip is hidden
      // while the rail shows. The rail says the same, so it takes the focus, then the thread.
      const fallback = Boolean(wanted) && !isDrawn(wanted);
      const target = fallback
        ? [container.querySelector('.osa-plan-rail'), messagesEl].find(isDrawn)
        : wanted;
      if (target && typeof target.focus === 'function') {
        // Only a fallback is made focusable here: the wanted control is a real tab stop
        // and a tabindex of -1 would take it out of the Tab order.
        if (fallback && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
        target.focus();
      }
    }
  }
  // Whether an element is on screen, which focus() needs: display:none, or an ancestor
  // with it, leaves no boxes.
  function isDrawn(el) {
    return Boolean(el) && typeof el.focus === 'function' && typeof el.getClientRects === 'function' && el.getClientRects().length > 0;
  }
  // --- End plan card ---

  // A malformed value is named here rather than dropped in silence: an embedder's
  // typo through setConfig() (or a hand-edited widget: block) otherwise looks
  // exactly like "not set", with no way to tell the two apart short of reading
  // this source.
  // The color schemes a widget can have (#469); see CONFIG.colorScheme. A host page
  // may choose any of the three; a community config only 'light' or 'auto', because a
  // widget forced dark on a light page is the host page's call, not the community's
  // (WidgetConfig.color_scheme refuses 'dark' on the server as well).
  const COLOR_SCHEMES = ['light', 'dark', 'auto'];
  const COMMUNITY_COLOR_SCHEMES = ['light', 'auto'];
  // CONFIG.expand's values (#756), the community's and a host page's alike.
  const EXPAND_MODES = ['popout', 'center', 'none'];

  function warnInvalidExpand(what, value) {
    const expected = EXPAND_MODES.map(v => `'${v}'`).join(', ');
    console.warn(`[OSA] Ignoring invalid ${what} ${JSON.stringify(value)}; expected one of ${expected}`);
  }

  function isValidColorScheme(value) {
    return COLOR_SCHEMES.includes(value);
  }

  function warnInvalidColorScheme(what, value, allowed) {
    const expected = allowed.map(v => `'${v}'`).join(', ');
    console.warn(`[OSA] Ignoring invalid ${what} ${JSON.stringify(value)}; expected one of ${expected}`);
  }

  // The dark surfaces the accent is read on: the panel itself (borders, focus rings,
  // the footer checkbox) and the assistant's bubble, where links sit, which is the
  // lighter of the two and so the one that decides. The same values as --osa-bg and
  // --osa-assistant-bg under .osa-dark, which a test holds them to.
  const DARK_PANEL_BG = '#111827';
  const DARK_BUBBLE_BG = '#1f2937';
  // The stylesheet's own --osa-primary, for a community with no theme_color (also
  // held to the stylesheet by a test).
  const DEFAULT_PRIMARY = '#2563eb';
  // WCAG AA for body text: the accent colors links and the local-run note.
  const MIN_TEXT_CONTRAST = 4.5;
  const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

  // WCAG relative luminance of a #RRGGBB color.
  function relativeLuminance(hex) {
    const channel = (i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  }

  function contrastRatio(a, b) {
    const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  function readsOnDark(color) {
    return Math.min(contrastRatio(color, DARK_PANEL_BG), contrastRatio(color, DARK_BUBBLE_BG)) >= MIN_TEXT_CONTRAST;
  }

  // The accent the dark panel uses, from the community's theme color: null when that
  // color already reads on both dark surfaces (the stylesheet's var(--osa-primary)
  // stands, so NEMAR's teal is used exactly), otherwise the color mixed with white in
  // 10% steps until it does. A theme color that is not #RRGGBB is one
  // applyWidgetConfig never applies (and warns about), so the stylesheet's default is
  // what is on screen, and so what is measured.
  function darkAccentFor(themeColor) {
    const primary = HEX_COLOR.test(themeColor || '') ? themeColor : DEFAULT_PRIMARY;
    if (readsOnDark(primary)) return null;
    const rgb = [1, 3, 5].map(i => parseInt(primary.slice(i, i + 2), 16));
    // Step 10 is white, which reads on both surfaces, so the loop always returns.
    for (let step = 1; step <= 10; step++) {
      const mixed = '#' + rgb
        .map(c => Math.round(c + (255 - c) * step / 10).toString(16).padStart(2, '0'))
        .join('');
      if (readsOnDark(mixed)) return mixed;
    }
  }

  // Follows the device's setting while colorScheme is 'auto'. Created the first time
  // a widget is 'auto', so a 'light' widget never registers a listener at all.
  let darkSchemeQuery = null;
  let deviceSchemeWarned = false;

  // Whether the widget draws its dark appearance right now.
  function isDarkScheme() {
    if (CONFIG.colorScheme === 'dark') return true;
    return CONFIG.colorScheme === 'auto' && !!darkSchemeQuery && darkSchemeQuery.matches;
  }

  // Start following the device's setting (see darkSchemeQuery). A browser with no
  // matchMedia leaves 'auto' light, and one whose query cannot report a change keeps
  // the setting the page opened with; the console says so, once. Safari before 14
  // has only the older addListener, which is used when addEventListener is missing.
  function watchDeviceScheme() {
    if (typeof window.matchMedia !== 'function') {
      if (!deviceSchemeWarned) {
        deviceSchemeWarned = true;
        console.warn("[OSA] This browser has no matchMedia, so color_scheme 'auto' cannot follow the device and stays light.");
      }
      return;
    }
    darkSchemeQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const follow = () => {
      const mounted = document.querySelector('.osa-chat-widget');
      if (mounted) applyColorScheme(mounted);
    };
    if (typeof darkSchemeQuery.addEventListener === 'function') {
      darkSchemeQuery.addEventListener('change', follow);
    } else if (typeof darkSchemeQuery.addListener === 'function') {
      darkSchemeQuery.addListener(follow);
    } else {
      console.warn("[OSA] This browser cannot report a change of the device's color scheme; 'auto' keeps the setting the page opened with.");
    }
  }

  // Put .osa-dark on the container, or take it off, to match CONFIG.colorScheme, and
  // set the dark panel's accent from the current theme color: only when that color
  // is too dark to read there, and cleared otherwise so a changed theme color does
  // not keep a stale one. A 'light' widget gets neither, so its markup is exactly
  // what it was before dark mode existed. Runs from createWidget, from
  // applyWidgetConfig, from setColorScheme and setConfig (through
  // applyColorSchemeEverywhere), and from the device-change listener in
  // watchDeviceScheme while colorScheme is 'auto'.
  function applyColorScheme(container) {
    const darkAccent = CONFIG.colorScheme === 'light' ? null : darkAccentFor(CONFIG.themeColor);
    if (darkAccent) {
      container.style.setProperty('--osa-accent-on-dark', darkAccent);
    } else if (container.style.getPropertyValue('--osa-accent-on-dark')) {
      container.style.removeProperty('--osa-accent-on-dark');
    }

    if (CONFIG.colorScheme === 'auto' && !darkSchemeQuery) watchDeviceScheme();
    container.classList.toggle('osa-dark', isDarkScheme());
    // The notebook tab follows the widget's scheme (#470).
    postNotebookTheme(false);
  }

  // After the host page changes the scheme: this page's widget, if mounted, and an
  // open pop-out, which is its own copy of the widget and has no host page of its
  // own to tell it. The pop-out shares this page's origin (it is opened from here),
  // so its API is reachable; a pop-out still loading has no API yet and reads the
  // scheme from its preset instead (see openPopout), which is kept current here for
  // that reason. Reaching the pop-out and the pop-out applying the scheme fail for
  // different reasons, so they are reported apart: the second is a bug in the
  // pop-out's own copy of this code.
  function applyColorSchemeEverywhere() {
    const container = document.querySelector('.osa-chat-widget');
    if (container) applyColorScheme(container);
    if (!chatPopup || chatPopup.closed) return;
    let popupWidget = null;
    try {
      chatPopup.__OSA_HOST_COLOR_SCHEME__ = CONFIG.colorScheme;
      popupWidget = chatPopup.OSAChatWidget;
    } catch (e) {
      console.warn('[OSA] Could not reach the pop-out to pass the color scheme on:', e);
      return;
    }
    if (!popupWidget || typeof popupWidget.setColorScheme !== 'function') return;
    try {
      popupWidget.setColorScheme(CONFIG.colorScheme);
    } catch (e) {
      console.error('[OSA] The pop-out failed to apply the color scheme:', e);
    }
  }

  // Once per field and value: a remembered config is applied before the widget is
  // drawn and again when the fresh one arrives, and one bad color needs one warning.
  const warnedInvalidColors = new Set();
  function warnInvalidColor(field, value) {
    const key = `${field}:${JSON.stringify(value)}`;
    if (warnedInvalidColors.has(key)) return;
    warnedInvalidColors.add(key);
    console.warn(`[OSA] Ignoring invalid ${field} (not a recognized color): ${JSON.stringify(value)}`);
  }

  // A value as a warning shows it. A number that is not finite prints as null through
  // JSON, and JSON refuses a BigInt or a cycle, so neither may be the one thing that stops
  // the widget from starting over a cosmetic setting.
  function describeLauncherValue(value) {
    if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
    try {
      const text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch (e) {
      try {
        return String(value);
      } catch (e2) {
        return Object.prototype.toString.call(value);
      }
    }
  }

  // Once per source, field and value, as for colors: the widget's settings are applied
  // before it is drawn and again when the fresh community config arrives, and one bad
  // value needs one warning.
  const warnedInvalidLauncherValues = new Set();
  function warnInvalidLauncherValue(field, value, expected, source = 'the launcher settings') {
    const shown = describeLauncherValue(value);
    const key = `${source}:${field}:${typeof value}:${shown}`;
    if (warnedInvalidLauncherValues.has(key)) return;
    warnedInvalidLauncherValues.add(key);
    console.warn(`[OSA] Ignoring invalid ${field} in ${source} (expected ${expected}): ${shown}`);
  }

  // The launcher's position, sizes and offsets from CONFIG (#553), checked. The server
  // refuses a value outside these ranges when it loads a community, and setConfig refuses
  // one from a page, but a config remembered from before the limits last changed has no
  // such check in front of it, so a bad value is ignored here, once, with a warning. No DOM.
  //   position  'bottom-right' or 'bottom-left'; null is unset, and is the default
  //   sizes     null when neither size is set (the stylesheet's own sizes apply), else
  //             {closed, open} in whole pixels, open never above closed
  //   offsetX, offsetY, mobileOffsetX, mobileOffsetY   whole pixels, or null when unset
  //             or refused
  function resolveLauncherGeometry(capsule) {
    const { sizeMin, bubbleSize, capsuleSize, openRatio } = LAUNCHER_LIMITS;
    const setting = (key) => {
      const value = CONFIG[key];
      if (value == null) return null;
      const rule = LAUNCHER_SETTING_RULES[key];
      if (rule.ok(value)) return value;
      warnInvalidLauncherValue(key, value, rule.expected);
      return null;
    };

    const position = setting('launcherPosition') || 'bottom-right';

    let closed = setting('launcherSize');
    let open = setting('launcherOpenSize');
    let sizes = null;
    if (closed !== null || open !== null) {
      if (closed === null) closed = capsule ? capsuleSize : bubbleSize;
      if (open === null) open = Math.min(closed, Math.max(sizeMin, Math.round(closed * openRatio)));
      if (open > closed) {
        warnInvalidLauncherValue('launcherOpenSize', open, `at most the closed size, ${closed}`);
        open = closed;
      }
      sizes = { closed, open };
    }

    return {
      position,
      sizes,
      offsetX: setting('launcherOffsetX'),
      offsetY: setting('launcherOffsetY'),
      mobileOffsetX: setting('launcherMobileOffsetX'),
      mobileOffsetY: setting('launcherMobileOffsetY')
    };
  }

  // The capsule's circles in the order the reader sees them, which is also the Tab order
  // (Tab follows DOM order, never position; WCAG 2.4.3). The fixed container grows away
  // from its anchor, so the chat circle, which never moves, is the one nearest it: last in
  // a column, and last in a row anchored on the right. In a row anchored on the left (600px
  // wide and narrower, #553) it is first, with the others following it to the right. The
  // indicator stays first in the DOM, drawn behind all three.
  function arrangeCapsule(container) {
    const capsule = container.querySelector('.osa-launcher-capsule');
    if (!capsule) return;
    const chat = capsule.querySelector('.osa-chat-button');
    const notebook = capsule.querySelector('.osa-notebook-btn');
    const hpc = capsule.querySelector('.osa-hpc-btn');
    if (!chat || !notebook || !hpc) return;
    const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 600px)').matches;
    const order = container.classList.contains('osa-pos-left') && narrow
      ? [chat, notebook, hpc]
      : [hpc, notebook, chat];
    const inPlace = [...capsule.children].filter((child) => order.includes(child));
    if (inPlace.every((child, i) => child === order[i])) return;
    // Moving a node takes keyboard focus from it, and a resize across 600px is not the
    // reader's doing: whichever circle had focus gets it back.
    const focused = container.ownerDocument.activeElement;
    for (const child of order) capsule.appendChild(child);
    if (focused && order.some((child) => child.contains(focused)) && container.ownerDocument.activeElement !== focused) {
      focused.focus({ preventScroll: true });
    }
  }

  // Put the launcher's geometry on the widget (#553): the custom properties the
  // stylesheet reads (each set only when configured, and removed when a fresh config
  // drops it, so an unset one is the stylesheet's own value), the side class, and, for
  // a bubble whose closed size is larger than its open one, the class that gives it the
  // capsule's grow-and-shrink. Also run by createWidget right after it builds the widget,
  // in the same task and so before the first paint, so a remembered look, or a page's
  // setConfig with no community config at all, has the launcher in its place from the
  // first frame. Whether it is a capsule is read from the widget itself, since that is
  // what is drawn (a page's setConfig({launcher}) after init() converts nothing).
  function applyLauncherGeometry(container) {
    const capsule = container.classList.contains('osa-capsule');
    const g = resolveLauncherGeometry(capsule);
    const px = (n) => (n === null ? null : `${n}px`);
    const set = (name, value) => {
      if (value === null) container.style.removeProperty(name);
      else container.style.setProperty(name, value);
    };
    set('--osa-size-closed', g.sizes && px(g.sizes.closed));
    set('--osa-size-open', g.sizes && px(g.sizes.open));
    set('--osa-closed-scale', g.sizes && String(g.sizes.closed / g.sizes.open));
    set('--osa-edge-x', px(g.offsetX));
    set('--osa-edge-y', px(g.offsetY));
    set('--osa-edge-x-narrow', px(g.mobileOffsetX));
    set('--osa-edge-y-narrow', px(g.mobileOffsetY));
    container.classList.toggle('osa-pos-left', g.position === 'bottom-left');
    container.classList.toggle('osa-launcher-resizes',
      !capsule && g.sizes !== null && g.sizes.closed > g.sizes.open);
    arrangeCapsule(container);
    // The capsule's indicator sits where the layout puts its circles, which a new size,
    // side or order moves.
    positionIndicator(container);
  }

  // Update DOM elements to reflect current CONFIG values (called after API config load)
  function applyWidgetConfig() {
    const container = document.querySelector('.osa-chat-widget');
    if (!container) return;

    // Convert to the capsule launcher if launcher: capsule just arrived from the
    // community config (the ordinary case: this resolves after createWidget()
    // already built the bubble). A no-op once already converted, or in bubble mode.
    // The other way only after a remembered capsule (#475): the fresh config says
    // bubble.
    if (CONFIG.launcher !== 'capsule') revertLauncherMode(container);
    applyLauncherMode(container);
    renderLauncherIcons(container);
    applyLauncherGeometry(container);

    applyThemeProperties(container);

    applyColorScheme(container);

    syncExpandButton(container);

    // Update header title
    const titleEl = container.querySelector('.osa-chat-title');
    if (titleEl) {
      const badge = titleEl.querySelector('.osa-experimental-badge');
      titleEl.textContent = CONFIG.title;
      if (badge) titleEl.appendChild(badge);
    }

    // Who feedback goes to: drawn before the config arrives, so kept current here, or
    // a first visit tells the reader it goes to the default community's maintainers.
    const feedbackCommunity = container.querySelector('.osa-feedback-community');
    if (feedbackCommunity) feedbackCommunity.textContent = CONFIG.title.replace(' Assistant', '');

    // Update tooltip: launcher_label if set, else the hardcoded default (#436).
    const tooltip = container.querySelector('.osa-chat-tooltip');
    if (tooltip) {
      tooltip.textContent = CONFIG.launcherLabel || ('Ask me about ' + CONFIG.title.replace(' Assistant', ''));
    }

    // Update input placeholder
    const input = container.querySelector('.osa-chat-input input');
    if (input) {
      input.placeholder = CONFIG.placeholder;
    }

    // Update initial assistant message if chat has only the default greeting
    if (messages.length === 1 && chatIsEmpty() && messages[0].role === 'assistant') {
      messages[0].content = CONFIG.initialMessage;
      renderMessages(container);
    }

    // Update suggested questions
    renderSuggestions(container);
    renderCenterStart(container);

    // Update avatar with community logo if available
    const avatar = container.querySelector('.osa-chat-avatar');
    const shownLogo = avatar && avatar.querySelector('img');
    if (avatar && !CONFIG.logo && shownLogo && defaultAvatarHtml !== null) {
      avatar.innerHTML = defaultAvatarHtml;
    }
    if (avatar && CONFIG.logo && !(shownLogo && shownLogo.getAttribute('src') === CONFIG.logo)) {
      const fallback = avatar.innerHTML;
      const img = document.createElement('img');
      img.src = CONFIG.logo;
      img.alt = CONFIG.title;
      img.onerror = function() {
        console.warn('[OSA] Failed to load community logo:', CONFIG.logo);
        avatar.innerHTML = fallback;
        img.onerror = null;
      };
      avatar.innerHTML = '';
      avatar.appendChild(img);
    }

    // Update loading label if currently loading (the generic one reads the title)
    const loadingLabel = container.querySelector('.osa-loading-label');
    const status = statusToShow();
    if (loadingLabel && status && status.where === 'loading') {
      announceStatus(container, status);
      loadingLabel.textContent = status.label;
    }
  }

  // The community's colors as custom properties on the widget. Also run by
  // createWidget before the widget joins the page, so a remembered look (#475) is
  // there from the first frame, with nothing to fade from.
  function applyThemeProperties(container) {
    // Apply theme color if configured (must be valid #RRGGBB hex)
    if (CONFIG.themeColor) {
      if (/^#[0-9a-fA-F]{6}$/.test(CONFIG.themeColor)) {
        container.style.setProperty('--osa-primary', CONFIG.themeColor);
        // Derive a darker shade for hover states
        const r = parseInt(CONFIG.themeColor.slice(1, 3), 16);
        const g = parseInt(CONFIG.themeColor.slice(3, 5), 16);
        const b = parseInt(CONFIG.themeColor.slice(5, 7), 16);
        const darker = '#' +
          Math.max(0, r - 25).toString(16).padStart(2, '0') +
          Math.max(0, g - 25).toString(16).padStart(2, '0') +
          Math.max(0, b - 25).toString(16).padStart(2, '0');
        container.style.setProperty('--osa-primary-dark', darker);
      } else {
        warnInvalidColor('themeColor', CONFIG.themeColor);
      }
    } else {
      // Unset (the default, or a remembered color the fresh config dropped): the
      // stylesheet's own value.
      container.style.removeProperty('--osa-primary');
      container.style.removeProperty('--osa-primary-dark');
    }

    // The reader's bubbles have their own color, so a theme_color alone leaves
    // them the platform blue every community has had (must be valid #RRGGBB hex).
    if (CONFIG.userBubbleColor) {
      if (/^#[0-9a-fA-F]{6}$/.test(CONFIG.userBubbleColor)) {
        container.style.setProperty('--osa-user-bg', CONFIG.userBubbleColor);
      } else {
        warnInvalidColor('userBubbleColor', CONFIG.userBubbleColor);
      }
    } else {
      container.style.removeProperty('--osa-user-bg');
    }

    // Text/icons drawn ON a theme_color surface (header, launcher, Run, Send, Save).
    // Left at the stylesheet's own white default when unset, so a community that never
    // names this sees no change.
    if (CONFIG.themeTextColor) {
      if (/^#[0-9a-fA-F]{6}$/.test(CONFIG.themeTextColor)) {
        container.style.setProperty('--osa-on-primary', CONFIG.themeTextColor);
      } else {
        warnInvalidColor('themeTextColor', CONFIG.themeTextColor);
      }
    } else {
      container.style.removeProperty('--osa-on-primary');
    }

    // theme_color used as a FOREGROUND on the white panel (links, borders, focus rings,
    // native checkbox accent-color). Left at the stylesheet's own `var(--osa-primary)`
    // default when unset, so it tracks theme_color exactly as it always has. Set as
    // --osa-accent-on-light so the dark panel can replace it (see the stylesheet).
    if (CONFIG.accentColor) {
      if (/^#[0-9a-fA-F]{6}$/.test(CONFIG.accentColor)) {
        container.style.setProperty('--osa-accent-on-light', CONFIG.accentColor);
      } else {
        warnInvalidColor('accentColor', CONFIG.accentColor);
      }
    } else {
      container.style.removeProperty('--osa-accent-on-light');
    }

    // Text in the reader's own bubbles, painted on user_bubble_color (or the platform
    // blue, if that is unset too). Left at the stylesheet's own white default otherwise.
    if (CONFIG.userBubbleTextColor) {
      if (/^#[0-9a-fA-F]{6}$/.test(CONFIG.userBubbleTextColor)) {
        container.style.setProperty('--osa-user-text', CONFIG.userBubbleTextColor);
      } else {
        warnInvalidColor('userBubbleTextColor', CONFIG.userBubbleTextColor);
      }
    } else {
      container.style.removeProperty('--osa-user-text');
    }

    // Apply disclaimer colors if configured (must be valid CSS color: hex, named, rgb, hsl)
    const cssColorPattern = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]+|rgba?\([^)]+\)|hsla?\([^)]+\))$/;
    if (CONFIG.disclaimerColor) {
      if (cssColorPattern.test(CONFIG.disclaimerColor.trim())) {
        container.style.setProperty('--osa-disclaimer-color', CONFIG.disclaimerColor.trim());
      } else {
        warnInvalidColor('disclaimerColor', CONFIG.disclaimerColor);
      }
    }
    if (CONFIG.disclaimerBackground) {
      if (cssColorPattern.test(CONFIG.disclaimerBackground.trim())) {
        container.style.setProperty('--osa-disclaimer-bg', CONFIG.disclaimerBackground.trim());
      } else {
        warnInvalidColor('disclaimerBackground', CONFIG.disclaimerBackground);
      }
    }
  }

  // Open settings modal
  // The model choice comes first in Settings. A custom model, and the reader's own API key
  // that pays for it, belong to "Custom", so those two fields appear only when Custom is
  // chosen. A key that is already filled in stays in view so the reader can see and
  // remove it, whatever model is selected, and so does a key field that has keyboard
  // focus: emptying it must not hide it, which would drop focus to the page. It is put
  // away once focus leaves it (see watchApiKeyFocus).
  function syncCustomFields(container) {
    const modelSelect = container.querySelector('#osa-settings-model');
    const customModelField = container.querySelector('#osa-settings-custom-model-field');
    const apiKeyField = container.querySelector('#osa-settings-api-key-field');
    const apiKeyInput = container.querySelector('#osa-settings-api-key');
    const isCustom = !!modelSelect && modelSelect.value === 'custom';
    const hasKey = !!apiKeyInput && apiKeyInput.value.trim() !== '';
    const hasFocus = !!apiKeyInput && apiKeyInput.ownerDocument.activeElement === apiKeyInput;
    if (customModelField) customModelField.style.display = isCustom ? 'block' : 'none';
    if (apiKeyField) apiKeyField.style.display = (isCustom || hasKey || hasFocus) ? 'block' : 'none';
    syncPlatformOnlyOptions(container);
  }

  // Puts an emptied key field away when focus leaves it. Not while a pointer press is
  // in progress in the widget: the dialog is centered, so hiding a field moves the Save
  // button, and a click that began on it would end somewhere else and be lost. Safari
  // and Firefox on a Mac do not focus a button a press lands on, so the press itself is
  // what is watched, not where focus went. The field settles after that click instead.
  function watchApiKeyFocus(container) {
    const apiKeyInput = container.querySelector('#osa-settings-api-key');
    if (!apiKeyInput) return;
    let pressed = false;
    container.addEventListener('pointerdown', () => { pressed = true; }, true);
    container.addEventListener('pointerup', () => { pressed = false; }, true);
    container.addEventListener('pointercancel', () => { pressed = false; }, true);
    apiKeyInput.addEventListener('blur', () => {
      if (!pressed) {
        syncCustomFields(container);
        return;
      }
      container.addEventListener('click', () => syncCustomFields(container), { once: true });
    });
  }

  // With the reader's own Anthropic key in the field, the models only the service's key
  // can run are shown as unavailable, instead of failing when the reader sends a message.
  function ownAnthropicKeyIn(container) {
    const apiKeyInput = container.querySelector('#osa-settings-api-key');
    const apiKey = apiKeyInput ? apiKeyInput.value.trim() : '';
    return !!apiKey && inferKeyProvider(apiKey) === 'anthropic';
  }

  function syncPlatformOnlyOptions(container) {
    const modelSelect = container.querySelector('#osa-settings-model');
    if (!modelSelect) return;
    const blocked = ownAnthropicKeyIn(container);
    for (const option of modelSelect.options) {
      if (!isPlatformOnly(option.value)) continue;
      option.disabled = blocked;
      option.textContent = blocked
        ? `${getModelLabel(option.value)} (not with your own Anthropic key)`
        : getModelLabel(option.value);
    }
  }

  // The heap of the latest run in the chat on screen that reported one, in MB, or null.
  function lastRunHeapMb() {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const runs = messages[i] && messages[i].executions;
      if (!Array.isArray(runs)) continue;
      for (let j = runs.length - 1; j >= 0; j -= 1) {
        if (Number.isInteger(runs[j].heapMb) && runs[j].heapMb > 0) return runs[j].heapMb;
      }
    }
    return null;
  }

  // The memory budget chosen in the dialog, as an offered size, else the saved one.
  function memoryChoiceIn(container) {
    const checked = container.querySelector('.osa-memory-radio:checked');
    return checked ? normalizeMemoryBudget(Number(checked.value)) : normalizeMemoryBudget(userSettings.memoryBudgetMb);
  }

  // The Browser memory field: shown only on a page that can run code in the browser, with
  // the saved budget chosen when the dialog opens (`reset`), the chosen choice marked, and
  // how much the last step used against it. The choice is the dialog's until Save, like the
  // model's; Cancel leaves what was saved.
  function syncMemoryField(container, { reset = false } = {}) {
    const field = container.querySelector('.osa-memory-field');
    if (!field) return;
    field.style.display = browserTools ? '' : 'none';
    if (reset) {
      const saved = normalizeMemoryBudget(userSettings.memoryBudgetMb);
      field.querySelectorAll('.osa-memory-radio').forEach((radio) => { radio.checked = Number(radio.value) === saved; });
    }
    const chosen = memoryChoiceIn(container);
    field.querySelectorAll('.osa-memory-choice').forEach((label) => {
      const radio = label.querySelector('.osa-memory-radio');
      label.classList.toggle('osa-memory-choice-on', !!radio && radio.checked);
    });
    const last = field.querySelector('.osa-memory-last');
    if (!last) return;
    const heapMb = lastRunHeapMb();
    if (heapMb === null) {
      last.hidden = true;
      last.textContent = '';
      return;
    }
    const percent = Math.max(0, Math.min(100, Math.round((heapMb / chosen) * 100)));
    last.hidden = false;
    last.innerHTML = `<div class="osa-memory-last-row"><span>Runtime memory after the last step</span><span>${escapeHtml(String(heapMb))} MB of ${escapeHtml(String(chosen))} MB${heapMb > chosen ? '<span class="osa-sr-only"> (over budget)</span>' : ''}</span></div>`
      + `<div class="osa-memory-bar${heapMb > chosen ? ' osa-memory-bar-over' : ''}" aria-hidden="true"><div class="osa-memory-bar-fill" style="width: ${percent}%"></div></div>`;
  }

  function openSettings(container) {
    // Don't open settings if chat window is closed
    if (!isOpen) return;
    // The sheet is modal and lists the chats as they were: Settings opens above it.
    closeHistory(container, { restoreFocus: false });

    const overlay = container.querySelector('.osa-settings-overlay');
    const apiKeyInput = container.querySelector('#osa-settings-api-key');
    const modelSelect = container.querySelector('#osa-settings-model');
    const customModelInput = container.querySelector('#osa-settings-custom-model');
    const modelHint = container.querySelector('#osa-settings-model-hint');

    // Rebuild the model options from the live offered_models list (falls
    // back to DEFAULT_MODELS until fetchCommunityConfig resolves), so a
    // config that loads after the widget's initial render is still
    // reflected the next time settings are opened.
    if (modelSelect) {
      modelSelect.innerHTML = `<option value="default">Default (Community Setting)</option>${modelOptionsHtml()}<option value="custom">Custom</option>`;
    }

    // Update default option label with community default model
    if (modelSelect) {
      const defaultOption = modelSelect.querySelector('option[value="default"]');
      if (defaultOption) {
        if (!communityDefaultModel) {
          // Make it obvious something is wrong
          defaultOption.textContent = 'Default (ERROR: Not configured)';
          defaultOption.disabled = true;
          console.error('[OSA] Cannot populate model selector - no default model loaded');
        } else {
          // Use human-readable label if available
          const modelLabel = getModelLabel(communityDefaultModel);
          defaultOption.textContent = `Default (${modelLabel})`;
          defaultOption.disabled = false;
        }
      }
    }

    // Populate form with current settings
    if (apiKeyInput) {
      apiKeyInput.value = userSettings.apiKey || '';
    }
    if (modelSelect) {
      // The community's own default is the menu's Default entry, not one of its offered
      // models (see modelOptionsHtml), so a saved model that is the default, or an alias of
      // it, selects Default rather than an option that is not there.
      const saved = userSettings.model ? canonicalModelId(userSettings.model) : null;
      if (!saved || isCommunityDefaultModel(saved)) {
        modelSelect.value = 'default';
        if (customModelInput) customModelInput.value = '';
      } else if (getModelMenuOptions().some(m => m.value === saved)) {
        modelSelect.value = saved;
        if (customModelInput) customModelInput.value = '';
      } else {
        // Custom model
        modelSelect.value = 'custom';
        if (customModelInput) customModelInput.value = userSettings.model;
      }
    }
    syncCustomFields(container);
    syncMemoryField(container, { reset: true });

    // Update hint with current default model
    if (modelHint) {
      if (communityDefaultModel) {
        const modelLabel = getModelLabel(communityDefaultModel);
        modelHint.textContent = `Community default: ${modelLabel}`;
        modelHint.style.color = '';  // Reset to default color
      } else {
        modelHint.textContent = 'ERROR: Default model not loaded. Widget may not function correctly.';
        modelHint.style.color = '#e53e3e';  // Red color for error
      }
    }

    if (overlay) {
      overlay.classList.add('open');
    }

    refreshWorkspacePanel(container).catch((err) => console.error('[OSA] Workspace panel refresh failed:', err));
  }

  // Close settings modal
  function closeSettings(container) {
    const overlay = container.querySelector('.osa-settings-overlay');
    if (overlay) {
      overlay.classList.remove('open');
    }
    workspaceDeleteConfirming = false;
  }

  // Save settings from modal
  function saveSettings(container) {
    const apiKeyInput = container.querySelector('#osa-settings-api-key');
    const apiKeyField = container.querySelector('#osa-settings-api-key-field');
    const modelSelect = container.querySelector('#osa-settings-model');
    const customModelInput = container.querySelector('#osa-settings-custom-model');

    // Get values. A key the dialog is not showing is not part of what the reader chose.
    const keyShown = !!apiKeyField && apiKeyField.style.display !== 'none';
    const apiKey = keyShown && apiKeyInput ? apiKeyInput.value.trim() : '';
    const modelSelection = modelSelect ? modelSelect.value : 'default';

    // Validate API key format if provided: either an Anthropic or an
    // OpenRouter key.
    if (apiKey && !isValidApiKey(apiKey)) {
      showError(container, 'Invalid API key format. Expected an Anthropic key (sk-ant-...) or an OpenRouter key (sk-or-v1-[64 hex chars]).');
      return;
    }

    // Determine final model value
    let model = null;
    if (modelSelection === 'custom') {
      model = customModelInput ? customModelInput.value.trim() : null;
      if (!model) {
        showError(container, 'Please enter a custom model name');
        return;
      }
      if (!isValidModelId(model)) {
        showError(container, 'Invalid model format. Expected a Claude model id or provider/model-name, optionally with a :variant such as :nitro');
        return;
      }
      if (!apiKey) {
        showError(container, 'A custom model needs your own API key');
        return;
      }
    } else if (modelSelection !== 'default') {
      model = modelSelection;
    }

    // The server's own rules for a model and a key (see modelKeyProblem), for a custom
    // model and an offered one alike. Default names no model, so there is none to refuse:
    // a community default that the reader's own Anthropic key cannot run (Luna, which only
    // the service's key can) is swapped for a Claude model by the server, not refused.
    const problem = modelKeyProblem(model, apiKey);
    if (problem) {
      showError(container, problem);
      return;
    }

    // Update settings. keyProvider is always re-derived from the key
    // itself, never stored as an independent choice.
    userSettings.apiKey = apiKey || null;
    userSettings.model = model;
    userSettings.keyProvider = inferKeyProvider(apiKey);
    // The budget is the saved one when the field is not showing (a page with no runtime).
    userSettings.memoryBudgetMb = memoryChoiceIn(container);

    // Save to localStorage
    try {
      saveUserSettings();
    } catch (e) {
      // Error already shown by saveUserSettings()
      // Don't close modal if save failed
      return;
    }

    // Close modal only if save succeeded
    closeSettings(container);
    // The plan rail names the budget (E6.1).
    syncPlanRail(container);
  }

  // --- Feedback -----------------------------------------------------------

  // Low-level POST to the feedback endpoint. In production the request goes
  // through the Cloudflare Worker proxy; in development CONFIG.apiEndpoint
  // points directly to the backend. Best-effort: never throws to the caller.
  async function postFeedback(payload) {
    try {
      const response = await fetch(`${CONFIG.apiEndpoint}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ community_id: CONFIG.communityId, ...payload }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        console.warn('[OSA] Feedback submission returned', response.status);
        return false;
      }
      return true;
    } catch (e) {
      console.error('[OSA] Failed to submit feedback:', e);
      return false;
    }
  }

  // Select a thumbs up/down on a specific assistant reply. One vote per reply
  // per browser session (stored in localStorage). Thumbs-up commits immediately;
  // thumbs-down reveals an optional "what went wrong?" box and commits when the
  // user sends/skips (or when the vote is flushed on send/reset/close).
  function submitResponseFeedback(container, msgIndex, sentiment) {
    const msg = messages[msgIndex];
    if (!msg || msg.role !== 'assistant') return;
    if (msg.feedback) return; // already voted on this reply
    if (sentiment !== 'up' && sentiment !== 'down') return;

    msg.feedback = sentiment;
    if (sentiment === 'down') {
      // Defer the post; reveal the optional comment box first.
      msg._feedbackJustOpened = true;
      renderMessages(container);
    } else {
      renderMessages(container); // show the selection immediately
      commitResponseFeedback(container, msgIndex, { interactive: true });
    }
  }

  function isSameResponseMessage(original, current) {
    return current === original
      || (original?._responseId && current?._responseId === original._responseId)
      || (original?.requestId && current?.requestId === original.requestId);
  }

  // Post a per-response vote (with the optional down-vote comment) exactly once.
  // Confirm-then-commit: the "Thanks!" / committed state is only shown AFTER the
  // POST succeeds, so a failure never leaves a false success (in the UI or in
  // localStorage). interactive=true (Send/Skip/up click) surfaces failures so the
  // user can retry; interactive=false (a flush on send/reset/close) is best-effort
  // and never writes to the UI, since the conversation may be mid-teardown.
  async function commitResponseFeedback(container, msgIndex, { interactive = false } = {}) {
    const msg = messages[msgIndex];
    if (!msg || !msg.feedback) return;
    if (msg.feedbackCommitted || msg._feedbackCommitting) return;
    msg._feedbackCommitting = true;

    const sentiment = msg.feedback;
    const comment = (msg.feedbackDraft || '').trim();

    const ok = await postFeedback({
      feedback_type: 'response',
      sentiment,
      comment: comment || null,
      request_id: msg.requestId || null,
      session_id: sessionId || null,
      message_index: msgIndex,
    });
    // The streaming completion path may replace the assistant object while
    // this request is in flight. Re-acquire the current object so the result
    // is not applied only to the stale object captured before the await.
    const currentMsg = messages[msgIndex];
    const sameResponse = isSameResponseMessage(msg, currentMsg);
    if (!currentMsg || currentMsg.role !== 'assistant' || !sameResponse) {
      return;
    }
    currentMsg._feedbackCommitting = false;

    if (ok) {
      currentMsg.feedbackCommitted = true;
      delete currentMsg.feedbackDraft;
      delete currentMsg._feedbackJustOpened;
      // Reveal "Thanks!" (and replace any open box). Safe in every path: harmless
      // on a hidden window, and a no-op for a reply already removed by a reset.
      renderMessages(container);
      try {
        saveHistory();
      } catch (e) {
        console.error('[OSA] Failed to persist feedback locally:', e);
      }
      return;
    }

    // Failed. An up-vote reverts to unvoted; a down-vote keeps its pending box
    // (and the typed comment) so it can be retried on the next Send or flush.
    if (sentiment === 'up') delete currentMsg.feedback;
    if (!interactive) {
      // Best-effort flush during teardown: do not touch the (possibly hidden or
      // already-reset) UI. A pending down stays pending and retries next flush.
      console.warn('[OSA] Feedback flush did not send; will retry on next attempt.');
      return;
    }
    if (sentiment === 'down') currentMsg._feedbackJustOpened = true; // refocus the box
    renderMessages(container);
    showError(container, 'Could not send feedback. Please try again.');
  }

  // Commit any pending (down) vote whose comment box is still open, so leaving
  // it open and then sending/resetting/closing never silently drops the vote.
  // Best-effort (interactive=false): failures are not surfaced into a tearing-down UI.
  function flushPendingResponseFeedback(container) {
    messages.forEach((msg, idx) => {
      if (msg && msg.role === 'assistant' && msg.feedback
          && !msg.feedbackCommitted && !msg._feedbackCommitting) {
        commitResponseFeedback(container, idx, { interactive: false });
      }
    });
  }

  // Open the general (free-text) feedback modal
  function openFeedback(container) {
    const overlay = container.querySelector('.osa-feedback-overlay');
    if (!overlay) return;
    const textarea = container.querySelector('#osa-feedback-text');
    const thanks = container.querySelector('.osa-feedback-modal-thanks');
    const form = container.querySelector('.osa-feedback-modal-form');
    if (textarea) textarea.value = '';
    if (thanks) thanks.style.display = 'none';
    if (form) form.style.display = 'block';
    overlay.classList.add('open');
    if (textarea) textarea.focus();
  }

  function closeFeedback(container) {
    const overlay = container.querySelector('.osa-feedback-overlay');
    if (overlay) overlay.classList.remove('open');
  }

  // Send free-text general feedback (not tied to a single reply)
  async function submitGeneralFeedback(container) {
    const textarea = container.querySelector('#osa-feedback-text');
    const comment = textarea ? textarea.value.trim() : '';
    if (!comment) {
      showError(container, 'Please enter some feedback first.');
      return;
    }
    if (comment.length > 5000) {
      showError(container, 'Feedback is too long (5000 character max).');
      return;
    }

    // Guard against a double-click submitting the comment twice while the POST
    // is in flight (each would store a separate row).
    const sendBtn = container.querySelector('.osa-feedback-send-btn');
    if (sendBtn) {
      if (sendBtn.disabled) return;
      sendBtn.disabled = true;
    }

    let ok = false;
    syncPrivacyChoices();
    try {
      ok = await postFeedback({
        feedback_type: 'general',
        comment,
        session_id: sessionId || null,
        // The page's address goes only when the reader shares it, as with a question.
        page_url: (CONFIG.allowPageContext && pageContextEnabled
          && typeof window !== 'undefined' && window.location) ? window.location.href : null,
      });
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }

    if (ok) {
      const thanks = container.querySelector('.osa-feedback-modal-thanks');
      const form = container.querySelector('.osa-feedback-modal-form');
      if (form) form.style.display = 'none';
      if (thanks) thanks.style.display = 'block';
      setTimeout(() => closeFeedback(container), 1500);
    } else {
      showError(container, 'Could not send feedback. Please try again later.');
    }
  }

  // Check backend health status
  async function checkBackendStatus() {
    const statusDot = document.querySelector('.osa-status-dot');
    const statusText = document.querySelector('.osa-status-text');

    if (!statusDot || !statusText) return;

    try {
      const response = await fetch(`${CONFIG.apiEndpoint}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000)
      });

      if (response.ok) {
        backendOnline = true;
        statusDot.className = 'osa-status-dot';
        statusText.textContent = 'Online';

        // Extract version and commit SHA from health response
        try {
          const data = await response.json();
          if (data.backend) {
            if (data.backend.version) {
              backendVersion = data.backend.version;
            }
            if (data.backend.commit_sha) {
              backendCommitSha = data.backend.commit_sha;
            }
            updateFooterVersion();
          }
        } catch (jsonErr) {
          console.debug('[OSA] Could not parse health response:', jsonErr.message);
        }
      } else {
        backendOnline = false;
        statusDot.className = 'osa-status-dot offline';
        statusText.textContent = 'Offline';
        console.error(`[OSA] Backend health check failed: HTTP ${response.status}`);
        const container = document.querySelector('.osa-chat-widget');
        if (container && isOpen) {
          showError(container, `Backend service unavailable (HTTP ${response.status}). Please try again later.`);
        }
      }
    } catch (e) {
      backendOnline = false;
      statusDot.className = 'osa-status-dot offline';
      statusText.textContent = 'Offline';
      console.error('[OSA] Backend health check error:', e.message || e);
      const container = document.querySelector('.osa-chat-widget');
      if (container && isOpen) {
        showError(container, 'Cannot connect to backend service. Check your network connection.');
      }
    }
  }

  // Update footer with version info
  function updateFooterVersion() {
    const versionSpan = document.querySelector('.osa-version');
    if (versionSpan) {
      let versionText = '';
      if (backendVersion) {
        versionText = ` v${backendVersion}`;
      }
      if (backendCommitSha) {
        // Show short SHA (first 7 characters)
        const shortSha = backendCommitSha.substring(0, 7);
        versionText += ` (${shortSha})`;
      }
      versionSpan.textContent = versionText;
    }
  }

  // Update status display
  function updateStatusDisplay(online) {
    const statusDot = document.querySelector('.osa-status-dot');
    const statusText = document.querySelector('.osa-status-text');

    if (!statusDot || !statusText) return;

    if (online) {
      backendOnline = true;
      statusDot.className = 'osa-status-dot';
      statusText.textContent = 'Online';
    } else {
      backendOnline = false;
      statusDot.className = 'osa-status-dot offline';
      statusText.textContent = 'Offline';
    }
  }

  // Create and inject styles
  function injectStyles() {
    const style = document.createElement('style');
    style.textContent = STYLES;
    document.head.appendChild(style);
  }

  // Setup resize functionality
  function setupResize(chatWindow) {
    const resizeHandle = chatWindow.querySelector('.osa-resize-handle');
    if (!resizeHandle) return;

    let isResizing = false;
    let fromLeft = false;
    let startX, startY, startWidth, startHeight;

    resizeHandle.addEventListener('mousedown', (e) => {
      isResizing = true;
      // A panel anchored on the left (#553) has its handle on the top-right corner.
      fromLeft = !!chatWindow.closest('.osa-pos-left');
      startX = e.clientX;
      startY = e.clientY;
      startWidth = chatWindow.offsetWidth;
      startHeight = chatWindow.offsetHeight;
      // The notebook's frame would take the drag once the pointer crosses it.
      chatWindow.classList.add('osa-resizing');
      e.preventDefault();
    });

    document.addEventListener('mousemove', (e) => {
      if (!isResizing) return;

      // Resize from the corner away from the anchor: the top-left when the window is
      // anchored bottom-right, the top-right when it is anchored bottom-left.
      const dx = e.clientX - startX;
      const newWidth = fromLeft ? startWidth + dx : startWidth - dx;
      const newHeight = startHeight - (e.clientY - startY);

      // Set minimum and maximum sizes. The capsule holds a notebook too (#470), so
      // it may grow to most of the viewport; a bubble keeps its limits.
      const capsule = !!chatWindow.closest('.osa-capsule');
      const maxWidth = capsule ? Math.max(600, Math.min(1400, window.innerWidth - 120)) : 600;
      const maxHeight = capsule ? Math.max(800, window.innerHeight - 40) : 800;
      if (newWidth >= 300 && newWidth <= maxWidth) {
        chatWindow.style.width = newWidth + 'px';
      }
      if (newHeight >= 350 && newHeight <= maxHeight) {
        chatWindow.style.height = newHeight + 'px';
      }
    });

    document.addEventListener('mouseup', () => {
      isResizing = false;
      chatWindow.classList.remove('osa-resizing');
    });
  }

  // Create the widget DOM
  function createWidget() {
    const container = document.createElement('div');
    container.className = 'osa-chat-widget' + (CONFIG.fullscreen ? ' fullscreen' : '') +
      (launcherWaiting ? ' osa-launcher-waiting' : '');

    const experimentalBadge = CONFIG.showExperimentalBadge
      ? '<span class="osa-experimental-badge">Experimental</span>'
      : '';

    container.innerHTML = `
      <button class="osa-chat-button" aria-label="Open chat">
        ${ICONS.chat}
      </button>
      <div class="osa-chat-tooltip">${escapeHtml(CONFIG.launcherLabel || ('Ask me about ' + CONFIG.title.replace(' Assistant', '')))}</div>
      <div class="osa-center-scrim" aria-hidden="true"></div>
      <div class="osa-chat-window" tabindex="-1">
        <div class="osa-resize-handle"></div>
        <div class="osa-chat-header">
          <span class="osa-center-pill">${ICONS.sparkle}AI Mode</span>
          <div class="osa-center-tabs" role="tablist" aria-label="Chat or notebook" hidden>
            <button type="button" role="tab" class="osa-center-tab osa-center-tab-chat" id="osa-center-tab-chat" aria-selected="true" tabindex="0">${ICONS.chat}<span>Chat</span><span class="osa-center-tab-cue" aria-hidden="true"></span><span class="osa-sr-only osa-center-tab-unread"></span></button>
            <button type="button" role="tab" class="osa-center-tab osa-center-tab-notebook" id="osa-center-tab-notebook" aria-selected="false" tabindex="-1">${ICONS.notebook}<span>Notebook</span></button>
          </div>
          <div class="osa-center-context"></div>
          <div class="osa-tab-announcer osa-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
          <div class="osa-chat-avatar">${ICONS.brain}</div>
          <div class="osa-chat-title-area">
            <h3 class="osa-chat-title">
              ${escapeHtml(CONFIG.title)}
              ${experimentalBadge}
            </h3>
            <div class="osa-chat-status">
              <span class="osa-status-dot checking"></span>
              <span class="osa-status-text">Checking...</span>
              <span class="osa-mode-label" role="note" hidden></span>
            </div>
          </div>
          <div class="osa-header-actions">
            <button type="button" class="osa-header-btn osa-center-new-btn" title="New chat" aria-label="New chat" disabled>
              ${ICONS.newChat}<span class="osa-center-label">New chat</span>
            </button>
            <button class="osa-header-btn osa-history-btn" title="History" aria-label="History" aria-expanded="false" aria-controls="osa-history-sheet" aria-describedby="osa-history-busy">
              ${ICONS.historyClock}<span class="osa-center-label">History</span>
            </button>
            <span id="osa-history-busy" class="osa-sr-only"></span>
            <button type="button" class="osa-header-btn osa-center-notebook-btn" aria-label="Continue in notebook" title="Continue in notebook" hidden>
              ${ICONS.notebook}<span class="osa-center-label">Continue in notebook</span>
            </button>
            <button type="button" class="osa-header-btn osa-center-dock-btn" aria-label="Move to corner" title="Move to corner">
              ${ICONS.dock}<span class="osa-center-label">Move to corner</span>
            </button>
            <button class="osa-header-btn osa-settings-btn-open" title="Settings">
              ${ICONS.settings}
            </button>
            <button type="button" class="osa-header-btn osa-expand-btn" aria-label="Expand" title="Expand" hidden>
              ${ICONS.expand}
            </button>
            <button class="osa-header-btn osa-popout-btn" title="Open in new window" aria-label="Open in new window" ${CONFIG.fullscreen || CONFIG.expand !== 'popout' ? 'hidden' : ''}>
              ${ICONS.popout}
            </button>
            <button class="osa-header-btn osa-reset-btn" title="Clear chat">
              ${ICONS.reset}
            </button>
            <button class="osa-header-btn osa-close-btn" title="Close" style="display: ${CONFIG.fullscreen ? 'none' : 'flex'}">
              ${ICONS.close}
            </button>
          </div>
        </div>
        <div class="osa-center-start" hidden>
          <div class="osa-center-start-body">
            <h2 class="osa-center-heading"></h2>
            <form class="osa-center-form">
              <label class="osa-sr-only" for="osa-center-input"></label>
              <input type="text" id="osa-center-input" class="osa-center-input" autocomplete="off" />
              <button type="submit" class="osa-center-send" aria-label="Send">${ICONS.send}</button>
            </form>
            <div class="osa-center-pills" role="group" aria-label="Suggested questions"></div>
            <div class="osa-center-cards"></div>
          </div>
          <footer class="osa-center-footer" hidden></footer>
        </div>
        <div class="osa-chat-messages"></div>
        <div class="osa-status-announcer osa-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
        <div class="osa-plan-announcer osa-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
        <div class="osa-suggestions" style="display: none;">
          <span class="osa-suggestions-label">Try asking:</span>
          <div class="osa-suggestions-list"></div>
        </div>
        <div class="osa-turnstile-container" style="display: none;"></div>
        <div class="osa-error" style="display: none;"></div>
        <div class="osa-warning" style="display: none;"></div>
        <div class="osa-mode-note" hidden>${escapeHtml(MODE_NOTE)}</div>
        <div class="osa-context-notice-slot" role="status" aria-live="polite"></div>
        <div class="osa-chat-input">
          <input type="text" placeholder="${escapeHtml(CONFIG.placeholder)}" />
          <button class="osa-send-btn" aria-label="Send">
            ${ICONS.send}
          </button>
        </div>
        <div class="osa-ai-disclaimer" style="display: ${CONFIG.disclaimerEnabled ? 'flex' : 'none'}">
          <span class="osa-disclaimer-text">${escapeHtml(CONFIG.disclaimerText || '')}</span>
          <button type="button" class="osa-feedback-link">Send feedback</button>
        </div>
        <div class="osa-combined-footer">
          ${privacyChoicesButtonHtml()}
          <div class="osa-footer-powered">
            Powered by <a href="${escapeHtml(CONFIG.repoUrl)}" target="_blank" rel="noopener noreferrer">OSA</a><span class="osa-version"></span>
          </div>
        </div>
        <div class="osa-settings-overlay">
        <div class="osa-settings-modal">
          <div class="osa-settings-header">
            <h3 class="osa-settings-title">Settings</h3>
            <button class="osa-settings-close-btn" aria-label="Close settings">
              ${ICONS.close}
            </button>
          </div>
          <div class="osa-settings-body">
            <div class="osa-settings-field">
              <label class="osa-settings-label" for="osa-settings-model">
                Model Selection
              </label>
              <select id="osa-settings-model" class="osa-settings-select">
                <option value="default">Default (Community Setting)</option>
                ${modelOptionsHtml()}
                <option value="custom">Custom</option>
              </select>
              <span class="osa-settings-hint" id="osa-settings-model-hint">
                Select a model or use the community default
              </span>
            </div>
            <div class="osa-settings-field" id="osa-settings-custom-model-field" style="display: none;">
              <label class="osa-settings-label" for="osa-settings-custom-model">
                Model name, for example from <a href="https://openrouter.ai/models" target="_blank" rel="noopener noreferrer" style="color: var(--osa-accent); text-decoration: underline;">OpenRouter</a>
              </label>
              <input
                type="text"
                id="osa-settings-custom-model"
                class="osa-settings-input"
                placeholder="provider/model-name"
                autocomplete="off"
              />
            </div>
            <div class="osa-settings-field" id="osa-settings-api-key-field" style="display: none;">
              <label class="osa-settings-label" for="osa-settings-api-key">
                Your API key
              </label>
              <input
                type="password"
                id="osa-settings-api-key"
                class="osa-settings-input"
                placeholder="sk-ant-... or sk-or-v1-..."
                autocomplete="off"
              />
              <span class="osa-settings-hint">
                An Anthropic or OpenRouter key. Required for a custom model. Stored in this browser and sent with your requests.
              </span>
            </div>
            <div class="osa-settings-field osa-memory-field" style="display: none;">
              <fieldset class="osa-memory-fieldset">
                <legend class="osa-settings-label">Browser memory</legend>
                <div class="osa-memory-choices">
                  ${MEMORY_BUDGETS_MB.map((mb) => `<label class="osa-memory-choice">
                    <input type="radio" name="osa-settings-memory" class="osa-memory-radio" value="${escapeHtml(String(mb))}">
                    <span>${escapeHtml(memorySizeLabel(mb))}</span>
                  </label>`).join('')}
                </div>
              </fieldset>
              <div class="osa-memory-last" hidden></div>
              <span class="osa-settings-hint">
                The assistant sizes each step to fit this budget, reading long recordings in pieces. A larger budget reads more at once but can slow or crash the tab on a laptop with little memory. One array cannot exceed 2 GB in the browser.
              </span>
            </div>
            <div class="osa-settings-field osa-workspace-field" style="display: none;">
              <label class="osa-settings-label">Workspace</label>
              <span class="osa-settings-hint osa-workspace-usage">Checking workspace size...</span>
              <div class="osa-workspace-actions">
                <button type="button" class="osa-settings-btn osa-workspace-download-btn">
                  Download workspace (.zip)
                </button>
                <button type="button" class="osa-settings-btn osa-workspace-delete-btn">
                  Delete workspace
                </button>
              </div>
            </div>
          </div>
          <div class="osa-settings-footer">
            <button class="osa-settings-btn osa-settings-btn-cancel">
              Cancel
            </button>
            <button class="osa-settings-btn osa-settings-btn-save">
              Save
            </button>
          </div>
        </div>
      </div>
        <div class="osa-settings-overlay osa-feedback-overlay">
        <div class="osa-settings-modal osa-feedback-modal">
          <div class="osa-settings-header">
            <h3 class="osa-settings-title">Send feedback</h3>
            <button class="osa-settings-close-btn osa-feedback-close-btn" aria-label="Close feedback">
              ${ICONS.close}
            </button>
          </div>
          <div class="osa-settings-body osa-feedback-modal-form">
            <div class="osa-settings-field">
              <label class="osa-settings-label" for="osa-feedback-text">
                Tell us what's working or what could be better
              </label>
              <textarea
                id="osa-feedback-text"
                class="osa-settings-input osa-feedback-textarea"
                rows="4"
                maxlength="5000"
                placeholder="Your feedback helps the maintainers improve this assistant..."
              ></textarea>
              <span class="osa-settings-hint">
                Shared with the <span class="osa-feedback-community">${escapeHtml(CONFIG.title.replace(' Assistant', ''))}</span> community maintainers. Please do not include personal information.
              </span>
            </div>
          </div>
          <div class="osa-feedback-modal-thanks" style="display: none;">
            Thanks for your feedback!
          </div>
          <div class="osa-settings-footer">
            <button class="osa-settings-btn osa-settings-btn-cancel osa-feedback-cancel-btn">
              Cancel
            </button>
            <button class="osa-settings-btn osa-settings-btn-save osa-feedback-send-btn">
              Send
            </button>
          </div>
        </div>
      </div>
        ${privacyOverlayHtml()}
      ${historySheetHtml()}
      </div>
    `;
    defaultAvatarHtml = container.querySelector('.osa-chat-avatar')?.innerHTML ?? null;
    // Before the widget joins the page, so its first style is already the
    // community's (a remembered look, #475, or an embedder's setConfig colors).
    applyThemeProperties(container);
    document.body.appendChild(container);

    // Setup resize
    const chatWindow = container.querySelector('.osa-chat-window');
    setupResize(chatWindow);

    // Convert to the capsule launcher if CONFIG.launcher is already 'capsule' at
    // creation time (an embedder that set it via setConfig before init()). The
    // ordinary case, launcher arriving later from the community config, is applied
    // again from applyWidgetConfig().
    applyLauncherMode(container);
    applyLauncherGeometry(container);

    // A host page that chose its scheme before init() gets it with no flash of the
    // light panel; a community's 'auto' is applied once its config arrives.
    applyColorScheme(container);

    return container;
  }

  // What a pending reply is doing (#538), said the way "Thinking..." says it: the tool
  // it is searching with, the code it is writing, the results it is reading. While no
  // reply text is on screen that is the loading bubble's label; once the reply has
  // text, a later activity (text, then a tool call, then more text) is a status line
  // under that text in the same message, so it never makes a second bubble. After
  // STATUS_ELAPSED_AFTER_MS the wait's length follows the label. None of this is on a
  // message, so none of it is saved.
  //
  // BEGIN activity-labels. Pure, and evaluated on its own by
  // tests/test_frontend/test_widget_activity_labels.py, for every tool the registry
  // builds: nothing between here and END may use the rest of the widget.
  const ACTIVITY_VERBS = {
    search: ['search', 'Searching'],
    find: ['search', 'Searching'],
    query: ['search', 'Querying'],
    retrieve: ['search', 'Looking up'],
    lookup: ['search', 'Looking up'],
    get: ['search', 'Looking up'],
    describe: ['search', 'Looking up'],
    fetch: ['search', 'Fetching'],
    list: ['search', 'Listing'],
    read: ['search', 'Reading'],
    validate: ['work', 'Validating'],
    check: ['work', 'Checking'],
    suggest: ['work', 'Suggesting'],
    propose: ['work', 'Proposing'],
    render: ['render', 'Rendering'],
    // Running something is running code only if the name says it is code:
    // nemar_run_query and execute_sql run a query, and read "Working...".
    execute: ['run', ''],
    exec: ['run', ''],
    run: ['run', ''],
  };
  // What makes a name about code: with run or no verb at all, it is code.
  const ACTIVITY_CODE_WORDS = ['code', 'python', 'script'];
  // How a word of a tool's name reads in a label; null leaves it out.
  const ACTIVITY_WORDS = {
    docs: 'documentation',
    doc: 'documentation',
    faq: 'FAQ',
    recent: 'recent activity',
    live: null,
    window: 'recording data',
    api: 'API',
    bep: 'BEP',
    bids: 'BIDS',
    eeg: 'EEG',
    eeglab: 'EEGLAB',
    hed: 'HED',
    meg: 'MEG',
    mne: 'MNE',
    nwb: 'NWB',
    url: 'URL',
  };
  const ACTIVITY_MAX_OBJECT_CHARS = 40;
  const ACTIVITY_MAX_NAME_CHARS = 32;
  const ACTIVITY_ANALYZING = 'Analyzing results...';

  // The label while another community's assistant is asked: by its name when the event
  // gave one. The name is plain text here; what draws the label escapes it.
  function askingLabel(communityName) {
    const words = typeof communityName === 'string' ? communityName.trim().replace(/\s+/g, ' ') : '';
    const name = [...words].slice(0, ACTIVITY_MAX_NAME_CHARS).join('').trim();
    if (!name) return 'Asking another assistant...';
    // One community's name already ends in Assistant.
    return /assistant$/i.test(name) ? `Asking the ${name}...` : `Asking the ${name} assistant...`;
  }

  // What a tool call is doing, read from the tool's name alone, never its arguments
  // (which can be long, or private): {kind, label}, kind being 'search', 'code',
  // 'render', 'work', 'ask' or 'other'. `phase` is 'writing' while the model writes the
  // call and 'running' once it runs; only code and ask_community read differently in the
  // two. `communityName` is the `community_name` of an ask_community call's tool_start,
  // and no other tool's label uses it. The widget's own community id is left out, since
  // in its widget every tool is about it: retrieve_nwb_docs reads "Looking up
  // documentation...".
  function classifyToolActivity(name, phase, communityId, communityName) {
    if (name === 'ask_community') return { kind: 'ask', label: askingLabel(communityName) };
    const has = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
    const words = typeof name === 'string'
      ? name.slice(0, 200).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
      : [];
    const own = typeof communityId === 'string' ? communityId.toLowerCase() : '';
    let verb = null;
    let at = -1;
    for (let i = 0; i < words.length && verb === null; i++) {
      if (words[i] === 'look' && words[i + 1] === 'up') {
        verb = 'lookup';
        at = i + 1;
      } else if (has(ACTIVITY_VERBS, words[i])) {
        verb = words[i];
        at = i;
      }
    }
    let kind = verb === null ? 'other' : ACTIVITY_VERBS[verb][0];
    if (kind === 'run' || kind === 'other') {
      kind = words.some((word) => ACTIVITY_CODE_WORDS.includes(word)) ? 'code' : 'other';
    }
    if (kind === 'code') return { kind, label: phase === 'writing' ? 'Writing code...' : 'Running code...' };
    if (kind === 'render') return { kind, label: 'Rendering...' };
    if (kind === 'other') return { kind, label: 'Working...' };
    let object = '';
    for (const word of words.slice(at + 1)) {
      if (word === own) continue;
      const shown = has(ACTIVITY_WORDS, word) ? ACTIVITY_WORDS[word] : word.slice(0, 20);
      if (!shown) continue;
      const longer = object ? `${object} ${shown}` : shown;
      if (longer.length > ACTIVITY_MAX_OBJECT_CHARS) break;
      object = longer;
    }
    const gerund = ACTIVITY_VERBS[verb][1];
    return { kind, label: object ? `${gerund} ${object}...` : `${gerund}...` };
  }
  // END activity-labels

  // The activity of the reply being written, or null: {kind, label, messageIndex}.
  let activity = null;
  // Tools started and not yet finished, so a batch reads as analyzed only once its
  // last tool has ended.
  let toolsRunning = 0;
  // When the reader's current wait began (a statusClock time), or null. A wait is one
  // stretch with nothing new to read. It begins as each stream is asked for: when a
  // message is sent, and when code run in the page has finished and its result goes
  // back for the continuing stream (the run panel stood for the wait before that).
  // It begins again at each chunk of visible text. Nothing else starts it again: a
  // new label is the same wait, and so is a slow response or a rate-limit pause
  // before the stream arrives, which the reader waits through all the same.
  let waitSince = null;
  let statusTicker = null;
  let statusContainer = null;
  // Where the elapsed time is read from: a monotonic clock, so a wall clock set back or
  // forward mid-wait does not show in it. A variable only so the test hooks can turn
  // the clock by hand.
  let statusClock = {
    now: () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now()),
    every: (fn, ms) => setInterval(fn, ms),
    cancel: (id) => clearInterval(id),
  };
  const STATUS_ELAPSED_AFTER_MS = 5000;
  const STATUS_TICK_MS = 1000;

  function clearActivity() {
    activity = null;
    toolsRunning = 0;
  }

  // A new wait begins now (see waitSince).
  function beginWait() {
    waitSince = statusClock.now();
  }

  // The reply is now doing `next` ({kind, label} or null), and the page says so.
  function setActivity(container, next, messageIndex) {
    const changed = !activity !== !next
      || (activity && next && (activity.label !== next.label || activity.messageIndex !== messageIndex));
    activity = next ? { kind: next.kind, label: next.label, messageIndex } : null;
    if (changed && container) paintStatus(container);
  }

  // Whether this reply is still waiting on the assistant, with no code of its own
  // being asked about or run right now: after a run's result went back (answerToolRequest
  // says "analyzing" for the wait) or, before any text, while it has none to show. A
  // failed run on such a reply is one the assistant is about to answer.
  function replyWaitingOnAssistant(msgIndex) {
    if (toolActivity) return false;
    if (activity) return activity.messageIndex === msgIndex;
    // `isLoading` is false once the reply shows text, while it may still run the step again.
    return currentReply !== null && msgIndex === messages.length - 1;
  }

  // The status the conversation shows, or null. While the reply has no text on screen
  // (`isLoading`) it is the loading bubble's label: the activity, else "Thinking...",
  // else the community's title, as before. Once it has text, only an activity is
  // shown, on a line under that text, and never under a message with no text: a
  // status must not make a bubble of its own. The tool panel speaks for itself.
  function statusToShow() {
    if (toolActivity) return null;
    if (isLoading) {
      // The title is the bubble's placeholder, not news: it is shown, and not announced.
      const said = activity ? activity.label : (isThinking ? 'Thinking...' : null);
      return { where: 'loading', label: said || CONFIG.title, spoken: Boolean(said) };
    }
    if (!activity) return null;
    const message = messages[activity.messageIndex];
    if (!message || message.role !== 'assistant' || !hasVisibleText(message.content)) return null;
    return { where: 'inline', label: activity.label, messageIndex: activity.messageIndex, spoken: true };
  }

  // Say `status`, what the page shows now (null: no status), to a screen reader. The
  // status announcer, one polite live region made with the widget and outside the
  // conversation, so no redraw replaces it, says each new label once and is emptied
  // when the status ends; the visible label is hidden from a screen reader, which
  // would otherwise hear it twice.
  function announceStatus(container, status) {
    const announcer = container.querySelector('.osa-status-announcer');
    const spoken = status && status.spoken ? status.label : '';
    if (announcer && announcer.textContent !== spoken) announcer.textContent = spoken;
  }

  // The elapsed part: nothing for a wait too short to notice, then whole seconds.
  function statusElapsedText() {
    if (waitSince === null) return '';
    const ms = statusClock.now() - waitSince;
    return ms >= STATUS_ELAPSED_AFTER_MS ? `${Math.floor(ms / 1000)} s` : '';
  }

  // The label as shown; a screen reader hears it from the status announcer instead.
  function statusPartsHtml(labelClass, label) {
    return `<span class="${escapeHtml(labelClass)}" aria-hidden="true">${escapeHtml(label)}</span>`
      + `<span class="osa-status-elapsed">${escapeHtml(statusElapsedText())}</span>`;
  }

  function statusLineHtml(status) {
    return `<div class="osa-activity-status" data-msg-index="${escapeHtml(String(status.messageIndex))}">`
      + '<span class="osa-activity-pulse" aria-hidden="true"></span>'
      + `${statusPartsHtml('osa-activity-label', status.label)}</div>`;
  }

  function stopStatusTicker() {
    if (statusTicker !== null) statusClock.cancel(statusTicker);
    statusTicker = null;
  }

  // Once a second, the elapsed time is written into the status's own text node. Not a
  // redraw, which rebuilds the whole conversation.
  function tickStatus() {
    const shown = statusContainer ? statusContainer.querySelectorAll('.osa-status-elapsed') : [];
    if (shown.length === 0) {
      stopStatusTicker();
      return;
    }
    const text = statusElapsedText();
    shown.forEach((el) => {
      if (el.textContent !== text) el.textContent = text;
    });
  }

  function syncStatusTicker(container, showing) {
    if (!showing) {
      stopStatusTicker();
      return;
    }
    statusContainer = container;
    if (statusTicker === null) statusTicker = statusClock.every(tickStatus, STATUS_TICK_MS);
  }

  // Whether the reader is typing in the conversation (a thumbs-down comment), whose
  // caret a redraw would take away.
  function readerIsTyping(container) {
    const typing = document.activeElement;
    const messagesEl = container.querySelector('.osa-chat-messages');
    return Boolean(typing && typing.matches && typing.matches('textarea, input')
      && messagesEl && messagesEl.contains(typing));
  }

  // Show the status the state calls for: in place when its element is on screen, so
  // nothing is rebuilt, else with a redraw. The announcer says it either way, even
  // when the redraw waits for a reader who is typing.
  function paintStatus(container) {
    const messagesEl = container.querySelector('.osa-chat-messages');
    if (!messagesEl) return;
    const status = statusToShow();
    announceStatus(container, status);
    let labelEl = null;
    if (status && status.where === 'loading') {
      labelEl = messagesEl.querySelector('.osa-loading .osa-loading-label');
    } else if (status && status.where === 'inline') {
      const line = [...messagesEl.querySelectorAll('.osa-activity-status')]
        .find((el) => el.getAttribute('data-msg-index') === String(status.messageIndex));
      labelEl = line ? line.querySelector('.osa-activity-label') : null;
    } else if (!messagesEl.querySelector('.osa-activity-status')) {
      return; // nothing to show, and nothing shown
    }
    if (labelEl) {
      if (labelEl.textContent !== status.label) labelEl.textContent = status.label;
      const elapsed = labelEl.parentElement.querySelector('.osa-status-elapsed');
      if (elapsed) elapsed.textContent = statusElapsedText();
      syncStatusTicker(container, true);
      return;
    }
    if (readerIsTyping(container)) return;
    renderMessages(container, { follow: false });
  }

  // Render messages. `follow: false` (a redraw the reader did not ask for, as a stream
  // makes many of) leaves a reader who has scrolled up where they are instead of
  // pulling them back to the bottom.
  const SCROLL_FOLLOW_SLACK_PX = 80;
  function renderMessages(container, { follow = true } = {}) {
    const messagesEl = container.querySelector('.osa-chat-messages');
    const scrolledFrom = messagesEl.scrollTop;
    const awayFromBottom = messagesEl.scrollHeight - messagesEl.clientHeight - scrolledFrom;
    messagesEl.innerHTML = '';
    syncHistoryAvailability(container);
    syncCenterStart(container);
    // The loading bubble's label, or a line under the reply's text (#538), never both.
    const status = statusToShow();
    announceStatus(container, status);

    messages.forEach((msg, msgIndex) => {
      const moveEl = contextMoveElementAt(msgIndex);
      if (moveEl) messagesEl.appendChild(moveEl);
      // The handover card and divider come before the reply they belong to, and while
      // that reply is still hidden behind the loading bubble (E8.3).
      const handover = handoverParts(msg, msgIndex);
      if (handover.before) messagesEl.appendChild(handover.before);
      // The streaming handler keeps an empty assistant entry so the final
      // response can update it in place. While the model is thinking, that
      // state must stay invisible: the loading bubble below is the assistant
      // response placeholder until the first answer text arrives.
      // A reply that has run code, or proposed a plan, is shown even before it has
      // text: the record of what ran, or the plan to decide on, is already part of it.
      const ranCode = Array.isArray(msg.executions) && msg.executions.length > 0 || Boolean(msg.plan);
      if (isLoading && msg.role === 'assistant' && !hasVisibleText(msg.content) && !ranCode && msgIndex === messages.length - 1) {
        return;
      }

      const msgEl = document.createElement('div');
      msgEl.className = `osa-message ${msg.role}`;

      const label = msg.role === 'user' ? 'You' : CONFIG.title;

      // Build a marker -> citation lookup for this message (empty for a
      // message with no citations, e.g. a reply that drew on no retrieved source).
      const citationsByMarker = {};
      const citations = Array.isArray(msg.citations) ? msg.citations : [];
      citations.forEach((c) => {
        if (c && typeof c.marker !== 'undefined') citationsByMarker[c.marker] = c;
      });

      const content = msg.role === 'assistant'
        ? markdownToHtml(replyMarkdown(msg, msgIndex), citationsByMarker, { figureAbove: messageHasFigure(msg) })
        : escapeHtml(msg.content);

      // Compact numbered source list under the answer, when anything was cited. While
      // the reply is still being revealed, only the sources it has reached.
      const listed = msgIndex === revealingIndex
        ? citations.filter((c) => c && String(msg.content || '').includes(`[${c.marker}]`))
        : citations;
      let sourcesRow = '';
      if (msg.role === 'assistant' && listed.length) {
        const items = listed.map((c) => {
          const sourceLabel = escapeHtml(String(c.title || c.source || ''));
          const inner = isSafeUrl(c.source)
            ? '<a href="' + escapeHtml(c.source) + '" target="_blank" rel="noopener noreferrer">' + sourceLabel + '</a>'
            : '<span>' + sourceLabel + '</span>';
          return '<li><span class="osa-source-marker">[' + escapeHtml(String(c.marker)) + ']</span> ' + inner + '</li>';
        }).join('');
        sourcesRow = '<ul class="osa-message-sources">' + items + '</ul>';
      }

      // What the reply used and cost (#582), under its text and sources. It arrives with
      // the `done` event (or the JSON response when not streaming), so it appears when the
      // reply is whole.
      const usage = msg.role === 'assistant' ? cleanUsage(msg.usage) : undefined;
      const usageRow = usage
        ? `<div class="osa-message-usage" title="${escapeHtml(usageTitle(usage))}">${escapeHtml(formatUsage(usage))}</div>`
        : '';

      // Add copy button for assistant messages
      const copyBtn = msg.role === 'assistant'
        ? `<button type="button" class="osa-message-copy-btn" data-msg-index="${msgIndex}" title="Copy as markdown" aria-label="Copy this reply as markdown">${ICONS.copy}</button>`
        : '';

      // Per-response feedback (thumbs up/down) for assistant replies, but not
      // the canned opening greeting (index 0) and a reply the page seeded. Up is a
      // one-click count; down reveals an optional "what went wrong?" box before it is
      // committed.
      const showFeedback = msg.role === 'assistant' && msgIndex > 0 && !msg.seeded;
      const fb = msg.feedback;
      const committed = !!msg.feedbackCommitted;
      const pendingDown = fb === 'down' && !committed;
      let feedbackRow = '';
      if (showFeedback) {
        const upBtn = `<button class="osa-feedback-btn osa-feedback-up${fb === 'up' ? ' selected' : ''}" data-feedback="up" aria-pressed="${fb === 'up'}" title="Helpful">${ICONS.thumbUp}</button>`;
        const downBtn = `<button class="osa-feedback-btn osa-feedback-down${fb === 'down' ? ' selected' : ''}" data-feedback="down" aria-pressed="${fb === 'down'}" title="Not helpful">${ICONS.thumbDown}</button>`;
        if (pendingDown) {
          feedbackRow = `<div class="osa-message-feedback recorded" data-msg-index="${msgIndex}">
            ${upBtn}${downBtn}
            <div class="osa-feedback-comment">
              <textarea class="osa-feedback-comment-input" rows="2" maxlength="5000" placeholder="What went wrong? (optional)">${escapeHtml(msg.feedbackDraft || '')}</textarea>
              <div class="osa-feedback-comment-actions">
                <button type="button" class="osa-feedback-skip">Skip</button>
                <button type="button" class="osa-feedback-send">Send</button>
              </div>
            </div>
          </div>`;
        } else {
          feedbackRow = `<div class="osa-message-feedback${fb ? ' recorded' : ''}" data-msg-index="${msgIndex}">
            ${upBtn}${downBtn}
            <span class="osa-feedback-thanks"${committed ? '' : ' style="display:none;"'}>Thanks!</span>
          </div>`;
        }
      }

      msgEl.innerHTML = `
        <div class="osa-message-header">
          <span class="osa-message-label">${escapeHtml(label)}</span>
          ${handover.tag}
          ${copyBtn}
        </div>
        ${msg.role === 'assistant' ? planCardHtml(msg, msgIndex) : ''}
        ${msg.role === 'assistant' ? executionsHtml(msg.executions, msgIndex, { pending: replyWaitingOnAssistant(msgIndex) }) : ''}
        <div class="osa-message-content">${content}</div>
        ${status && status.where === 'inline' && status.messageIndex === msgIndex ? statusLineHtml(status) : ''}
        ${sourcesRow}
        ${usageRow}
        ${feedbackRow}
      `;
      messagesEl.appendChild(msgEl);
      const entryCard = notebookEntryCard(msgIndex);
      if (entryCard) messagesEl.appendChild(entryCard);
    });

    // Add event listeners for copy buttons
    // Code block copy buttons
    messagesEl.querySelectorAll('.osa-copy-btn[data-copy-target]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const codeId = btn.getAttribute('data-copy-target');
        const pre = messagesEl.querySelector(`pre[data-code-id="${codeId}"]`);
        if (pre) {
          const code = pre.querySelector('code');
          if (code) {
            copyCodeFromButton(btn, code.textContent, code);
          }
        }
      });
    });

    // Message copy buttons (copy markdown source)
    messagesEl.querySelectorAll('.osa-message-copy-btn[data-msg-index]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const msgIndex = parseInt(btn.getAttribute('data-msg-index'), 10);
        if (messages[msgIndex] && messages[msgIndex].content) {
          const messageEl = btn.closest('.osa-message');
          const source = messages[msgIndex].content;
          copyCodeFromButton(btn, source, messageEl && (() => replyFallbackFor(messageEl, source)));
        }
      });
    });

    // Per-response thumbs up/down buttons
    messagesEl.querySelectorAll('.osa-message-feedback .osa-feedback-btn[data-feedback]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const row = btn.closest('.osa-message-feedback');
        const msgIndex = parseInt(row.getAttribute('data-msg-index'), 10);
        const sentiment = btn.getAttribute('data-feedback');
        submitResponseFeedback(container, msgIndex, sentiment);
      });
    });

    // Optional comment box for a pending thumbs-down
    messagesEl.querySelectorAll('.osa-message-feedback .osa-feedback-comment').forEach(box => {
      const row = box.closest('.osa-message-feedback');
      const msgIndex = parseInt(row.getAttribute('data-msg-index'), 10);
      const textarea = box.querySelector('.osa-feedback-comment-input');
      if (textarea) {
        textarea.addEventListener('input', () => {
          if (messages[msgIndex]) messages[msgIndex].feedbackDraft = textarea.value;
        });
        // Focus once, right after the box first appears (not on every re-render).
        if (messages[msgIndex] && messages[msgIndex]._feedbackJustOpened) {
          messages[msgIndex]._feedbackJustOpened = false;
          textarea.focus();
        }
      }
      box.querySelector('.osa-feedback-send')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (textarea && messages[msgIndex]) messages[msgIndex].feedbackDraft = textarea.value;
        commitResponseFeedback(container, msgIndex, { interactive: true });
      });
      box.querySelector('.osa-feedback-skip')?.addEventListener('click', (e) => {
        e.stopPropagation();
        if (messages[msgIndex]) messages[msgIndex].feedbackDraft = '';
        commitResponseFeedback(container, msgIndex, { interactive: true });
      });
    });

    // A run's code (#491): Copy and Download read the code from the run's record, not
    // from the page. Whether the reader opened it is kept by the toggle handler below.
    messagesEl.querySelectorAll('.osa-code-copy[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        if (run && run.code) copyCodeFromButton(btn, run.code);
      });
    });
    messagesEl.querySelectorAll('.osa-code-download[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        if (!run || !run.code) return;
        const msgIndex = parseInt(btn.getAttribute('data-msg-index'), 10);
        const runIndex = parseInt(btn.getAttribute('data-run-index'), 10);
        try {
          saveFile(new Blob([run.code], { type: 'text/x-python' }), `${runFileStem(msgIndex, runIndex)}.py`);
        } catch (err) {
          console.error('[OSA] Could not build the code download:', err);
          showError(container, `Could not download the code: ${(err && err.message) || err}`);
        }
      });
    });
    // A figure's Download (#492): the PNG's bytes from the run's record, named
    // for the run and the figure's number among the ones it shows.
    messagesEl.querySelectorAll('.osa-figure-download[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        const images = run && Array.isArray(run.images) ? run.images : [];
        const imageIndex = parseInt(btn.getAttribute('data-image-index'), 10);
        const image = images[imageIndex];
        if (!isShowableImage(image)) return;
        const msgIndex = parseInt(btn.getAttribute('data-msg-index'), 10);
        const runIndex = parseInt(btn.getAttribute('data-run-index'), 10);
        const figureNumber = images.slice(0, imageIndex + 1).filter(isShowableImage).length;
        try {
          saveFile(new Blob([pngBytes(image.data_base64)], { type: 'image/png' }), figureFileName(msgIndex, runIndex, figureNumber));
        } catch (err) {
          console.error('[OSA] Could not build the figure download:', err);
          showError(container, `Could not download the figure: ${(err && err.message) || err}`);
        }
      });
    });
    // A card's Show code, Output, Full traceback and warnings buttons: flip the panel
    // in place (aria-expanded, hidden, and the label of a button that has one for
    // each state) rather than redrawing the conversation, and keep the choice on the
    // record, so a re-render (a streamed chunk, runtime progress) does not undo it.
    messagesEl.querySelectorAll('.osa-run-card-toggle[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        // The panel is looked for in this card, not the page, so a second widget (or a
        // host element) that happens to share an id cannot answer for it.
        const card = btn.closest('.osa-run-card');
        const panelId = btn.getAttribute('aria-controls') || '';
        const panel = card ? [...card.querySelectorAll('[id]')].find((el) => el.id === panelId) : null;
        if (!run || !panel) return;
        const open = btn.getAttribute('aria-expanded') !== 'true';
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        panel.hidden = !open;
        const label = btn.getAttribute(open ? 'data-label-open' : 'data-label-closed');
        const labelEl = btn.querySelector('.osa-run-card-label');
        if (label && labelEl) labelEl.textContent = label;
        const which = btn.getAttribute('data-panel');
        if (which === 'code') {
          run._codeOpen = open;
        } else if (which) {
          run._panelsOpen = { ...(run._panelsOpen || {}), [which]: open };
        }
      });
    });
    // A failed run's error, as the card shows it: the type, the message and the
    // failing line. The full traceback, when there is one, is its own button.
    messagesEl.querySelectorAll('.osa-run-card-copy-error[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        const error = run && runErrorInfo(run);
        if (!error) return;
        const card = btn.closest('.osa-run-card');
        copyCodeFromButton(btn, error.text, card && (() => errorFallbackFor(card, error.text)));
      });
    });

    // "Edit and run": open the inline editor for a specific run.
    messagesEl.querySelectorAll('.osa-rerun-open[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        if (!run) return;
        run._editing = true;
        run._draft = run.code || '';
        renderMessages(container);
      });
    });

    // Discard the edit and go back to showing the record as it was.
    messagesEl.querySelectorAll('.osa-rerun-cancel[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const run = runAt(btn);
        if (!run) return;
        delete run._editing;
        delete run._draft;
        delete run._localResult;
        renderMessages(container);
      });
    });

    // Remember what the reader is typing across a re-render triggered by
    // something unrelated (runtime progress, a new message), the same way
    // the feedback comment box's draft already does.
    messagesEl.querySelectorAll('.osa-rerun-textarea[data-msg-index]').forEach((textarea) => {
      const run = runAt(textarea);
      if (!run) return;
      textarea.addEventListener('input', () => {
        run._draft = textarea.value;
      });
    });

    messagesEl.querySelectorAll('.osa-rerun-run[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const msgIndex = parseInt(btn.getAttribute('data-msg-index'), 10);
        const runIndex = parseInt(btn.getAttribute('data-run-index'), 10);
        runEditedCode(container, msgIndex, runIndex);
      });
    });

    messagesEl.querySelectorAll('.osa-rerun-stop[data-msg-index]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        e.currentTarget.disabled = true;
        // cancelLocal(), never cancel(): this button is the reader's own run,
        // which can be outstanding at the same time as an assistant call
        // queued behind it, and each Stop must reach only its own run.
        if (browserTools) browserTools.cancelLocal();
      });
    });

    const trailingMoveEl = contextMoveElementAt(messages.length);
    if (trailingMoveEl) messagesEl.appendChild(trailingMoveEl);
    appendWelcomeBack(container, messagesEl);
    syncModeChrome(container);

    if (toolActivity) {
      // In place of the loading dots: nothing is loading, the reply is waiting
      // on the person or on code running in this page.
      const panelEl = document.createElement('div');
      panelEl.innerHTML = toolPanelHtml(toolActivity);
      messagesEl.appendChild(panelEl);
      const decide = (decision) => {
        const activity = toolActivity;
        if (!activity || activity.phase !== 'asking') return;
        const always = panelEl.querySelector('.osa-tool-autorun-input');
        activity.decide(decision, !!(always && always.checked));
      };
      // The gate's Copy (#491) copies the code it is asking about, as rendered.
      const shownPrompt = toolActivity.prompt || {};
      panelEl.querySelector('.osa-code-copy')?.addEventListener('click', (e) => {
        e.stopPropagation();
        copyCodeFromButton(e.currentTarget, shownPrompt.code || '');
      });
      panelEl.querySelector('.osa-tool-run')?.addEventListener('click', () => decide(runtimeApi.GATE_DECISION.RUN));
      panelEl.querySelector('.osa-tool-deny')?.addEventListener('click', () => decide(runtimeApi.GATE_DECISION.DENY));
      panelEl.querySelector('.osa-tool-stop')?.addEventListener('click', (e) => {
        e.currentTarget.disabled = true;
        // cancel(), never cancelLocal(): this button is the assistant's own
        // call, which can be queued behind a reader's run still in progress,
        // and each Stop must reach only its own run.
        if (browserTools) browserTools.cancel();
      });
    } else if (isLoading) {
      const loadingEl = document.createElement('div');
      loadingEl.className = 'osa-loading';
      loadingEl.innerHTML = `
        <div class="osa-loading-status">${statusPartsHtml('osa-loading-label', status.label)}</div>
        <div class="osa-loading-dots">
          <span class="osa-loading-dot"></span>
          <span class="osa-loading-dot"></span>
          <span class="osa-loading-dot"></span>
        </div>
      `;
      messagesEl.appendChild(loadingEl);
    }

    renderPlanChrome(container, messagesEl);
    renderContextNotice(container);
    messagesEl.scrollTop = !follow && awayFromBottom > SCROLL_FOLLOW_SLACK_PX
      ? scrolledFrom
      : messagesEl.scrollHeight;
    syncStatusTicker(container, status !== null);
  }

  // The dataset-page suggestions (#477) for the dataset on screen, in the community's
  // order: each template with its blanks filled from setDataset's facts, skipping one
  // with a blank the page did not fill, and one marked needs_zarr unless the dataset
  // has a Zarr copy.
  const DATASET_BLANK_RE = /\{([^{}]*)\}/g;
  function datasetQuestions(dataset) {
    if (!dataset || !Array.isArray(CONFIG.datasetSuggestedQuestions)) return [];
    const facts = new Map([
      ['dataset_id', dataset.id],
      ['subject', dataset.subject],
      ['task', dataset.task],
    ]);
    const questions = [];
    for (const template of CONFIG.datasetSuggestedQuestions) {
      if (!template || typeof template.text !== 'string') continue;
      if (template.needs_zarr === true && dataset.zarr !== true) continue;
      let filled = true;
      const text = template.text.replace(DATASET_BLANK_RE, (blank, name) => {
        const value = facts.get(name);
        if (typeof value !== 'string') {
          filled = false;
          return blank;
        }
        return value;
      });
      if (filled) questions.push(text);
    }
    return questions;
  }

  // Whether the reader has already sent a message from this dataset's page in this
  // conversation (sendMessage records it on the message), so the compact row is
  // offered once per dataset and not on every page load after.
  function datasetInConversation(id) {
    return messages.some((m) => m.role === 'user' && m.dataset === id);
  }

  // What the suggestions area shows, or null: on the opening screen, up to three
  // questions about the dataset on screen, or the general list when there is no
  // dataset or no template fits; mid-conversation, a compact row of up to two for a
  // dataset the conversation has not been on yet (#477).
  function suggestionsToShow() {
    if (isLoading) return null;
    const aboutDataset = datasetQuestions(currentDataset);
    if (chatIsEmpty()) {
      const questions = aboutDataset.length ? aboutDataset.slice(0, 3) : CONFIG.suggestedQuestions;
      return questions.length ? { questions, label: 'Try asking:', compact: false } : null;
    }
    if (aboutDataset.length && !datasetInConversation(currentDataset.id)) {
      return { questions: aboutDataset.slice(0, 2), label: `About ${currentDataset.id}:`, compact: true };
    }
    return null;
  }

  // Render suggestions
  function renderSuggestions(container) {
    const suggestionsEl = container.querySelector('.osa-suggestions');
    const suggestionsListEl = container.querySelector('.osa-suggestions-list');
    const labelEl = container.querySelector('.osa-suggestions-label');
    const shown = suggestionsToShow();
    if (shown) {
      suggestionsListEl.innerHTML = shown.questions.map(q =>
        `<button class="osa-suggestion">${escapeHtml(q)}</button>`
      ).join('');
      if (labelEl) labelEl.textContent = shown.label;
      suggestionsEl.classList.toggle('osa-suggestions-compact', shown.compact);
      suggestionsEl.style.display = 'block';
    } else {
      suggestionsEl.style.display = 'none';
    }
    fillCenterPills(container, shown);
  }

  // Show error. The banner for a failed request (`persist`) stays until the reader
  // dismisses it or sends again: it is what says why their question went unanswered, and
  // five seconds is too short to read it, let alone to select it or copy its reference.
  // Any other message goes after five seconds, as it always has. The banner's one timer
  // is the last message's: an earlier message's must not hide a later one.
  const ERROR_VISIBLE_MS = 5000;
  const errorTimers = new WeakMap();
  // Whether `error` is the widget's own request limit firing: the idle timer's abort (a
  // `TimeoutError`) or `AbortSignal.timeout`'s of a request that is not streamed, which is
  // one too. A browser that aborts with an `AbortError` instead means the same, since the
  // widget aborts a request only by its own timeout.
  function isRequestTimeout(error) {
    return !!error && (error.name === 'AbortError' || error.name === 'TimeoutError');
  }

  // Whether `error` is the browser saying the request got no response, or the body of one was
  // cut short. A failed `fetch` throws a `TypeError` worded by the browser: "Failed to fetch"
  // (Chrome), "NetworkError when attempting to fetch resource." (Firefox) or "Load failed"
  // (Safari); a body read that ends early says "network error" (Chrome) or "The network
  // connection was lost." (Safari). Other `TypeError`s are the page's own bugs and keep
  // their own text.
  const NETWORK_FAILURE = /\bfetch\b|^load failed$|^network error$|network connection was lost|internet connection appears to be offline/i;
  function isNetworkFailure(error) {
    return !!error && error.name === 'TypeError' && NETWORK_FAILURE.test(String(error.message));
  }

  // How long a streamed request may go without the server sending anything (text,
  // thinking, a tool call starting, running or finishing) before the widget gives it up,
  // counted from the last data. It bounds silence, not the run: a reply that keeps sending
  // data is not cut off by a time limit (the step limit and the cap on browser runs still
  // bound it) (#564, #593). While a server tool is running, which sends nothing until it
  // ends and has a limit of its own (a minute for an MCP tool), the allowance is longer.
  // Both are settable only by a test (window.__OSA_TEST__).
  let requestIdleMs = 60000;
  let requestToolMs = 120000;
  // The idle timer of the request a response answers, so the stream reader can touch it.
  const idleTimers = new WeakMap();

  // An abort signal that fires `ms` (default `requestIdleMs`) after the last `touch(ms)`, or
  // after it was made, with a `TimeoutError` like AbortSignal.timeout's, so it reads as a
  // timeout.
  function createIdleTimeout() {
    const controller = new AbortController();
    let timer = null;
    const touch = (ms = requestIdleMs) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        controller.abort(new DOMException(`No response for ${Math.round(ms / 1000)} s`, 'TimeoutError'));
      }, ms);
    };
    touch();
    return { signal: controller.signal, touch, stop: () => clearTimeout(timer) };
  }

  // The models to suggest, in this order: the same two as SUGGESTED_MODELS in
  // src/core/services/anthropic_models.py (test_widget_drift.py keeps them equal).
  const SUGGESTED_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5'];
  // The model a failed reply's button named for the request being sent, or null. It wins
  // over the saved setting, which wins over the community's default, and is cleared when
  // the request ends.
  let modelOverride = null;

  // A model id without its OpenRouter routing variants (":nitro"), so a saved
  // "anthropic/claude-haiku-5.5:nitro" is read as the Haiku it runs.
  function withoutVariants(model) {
    const id = String(model || '');
    return id.includes('/') ? id.split(':')[0] : id;
  }

  // The model to name when a request fails: the server's suggestion when it sent one the
  // widget can send (offered, not the model that failed, allowed with the reader's key),
  // otherwise the first of SUGGESTED_MODELS that is usable. Null when none is.
  function suggestAnotherModel(fromServer) {
    const failed = canonicalModelId(withoutVariants(modelOverride || userSettings.model || communityDefaultModel));
    const usable = (id) => typeof id === 'string'
      && id !== failed
      && getModelMenuOptions().some((m) => m.value === id)
      && !modelKeyProblem(id, userSettings.apiKey);
    const named = fromServer && canonicalModelId(fromServer.id);
    const id = usable(named) ? named : SUGGESTED_MODELS.find(usable);
    return id ? { id, label: getModelLabel(id) } : null;
  }

  // Beside a failed request's message, a button that sends the question again on the
  // suggested model, once: the reader's saved model setting is not changed. It sends what
  // is in the box when it is clicked (the failed question was put back there, and the
  // reader may have narrowed it, as the step-limit message suggests), else the question.
  function addModelSuggestion(container, suggestion, question) {
    const errorEl = container.querySelector('.osa-error');
    if (!errorEl || !errorEl.classList.contains('osa-error-persistent')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'osa-error-suggest';
    button.textContent = `Try ${suggestion.label}`;
    button.title = `Send the question again with ${suggestion.label}, this once`;
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      const box = container.querySelector('.osa-chat-input input');
      sendMessage(container, (box && box.value.trim()) || question, { model: suggestion.id });
    });
    errorEl.insertBefore(button, errorEl.querySelector('.osa-error-dismiss'));
  }

  function showError(container, message, { persist = false, errorId = null } = {}) {
    const errorEl = container.querySelector('.osa-error');
    clearTimeout(errorTimers.get(errorEl));
    errorTimers.delete(errorEl);
    errorEl.classList.remove('osa-error-persistent');
    if (persist) {
      fillPersistentError(container, errorEl, message, errorId);
    } else {
      errorEl.textContent = message;
      errorTimers.set(errorEl, setTimeout(() => {
        errorEl.style.display = 'none';
      }, ERROR_VISIBLE_MS));
    }
    errorEl.style.display = 'block';
  }

  // A reference the server gave for an error (its `error_id`), as text to show and copy:
  // a bounded string, never markup. Null for anything else.
  function errorReference(value) {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : null;
  }

  // The banner's content for a failed request: the message, the error's reference with a
  // button to copy it when the server gave one, and a dismiss button. Plain text nodes,
  // selectable (.osa-error sets user-select: text, the reference selects whole on one click).
  function fillPersistentError(container, errorEl, message, errorId) {
    errorEl.textContent = '';
    errorEl.classList.add('osa-error-persistent');
    const text = document.createElement('span');
    text.className = 'osa-error-text';
    text.textContent = message;
    errorEl.appendChild(text);

    const reference = errorReference(errorId);
    if (reference) {
      const line = document.createElement('span');
      line.className = 'osa-error-reference';
      line.appendChild(document.createTextNode('Reference: '));
      const id = document.createElement('code');
      id.className = 'osa-error-id';
      id.textContent = reference;
      line.appendChild(id);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'osa-error-copy';
      copy.title = 'Copy the reference';
      copy.setAttribute('aria-label', 'Copy the error reference');
      copy.innerHTML = ICONS.copy;
      copy.addEventListener('click', (event) => {
        event.stopPropagation();
        // The one copy path: a refused copy selects the reference for the keyboard's copy.
        copyCodeFromButton(copy, reference, id);
      });
      line.appendChild(copy);
      errorEl.appendChild(line);
    }

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'osa-error-dismiss';
    dismiss.title = 'Dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss this error');
    dismiss.innerHTML = ICONS.close;
    dismiss.addEventListener('click', (event) => {
      event.stopPropagation();
      dismissPersistentError(container);
    });
    errorEl.appendChild(dismiss);
  }

  // Take away a failed request's banner: the reader dismissed it, or sent again. A
  // five-second message is left to its own timer.
  function dismissPersistentError(container) {
    const errorEl = container.querySelector('.osa-error');
    if (!errorEl || !errorEl.classList.contains('osa-error-persistent')) return;
    errorEl.classList.remove('osa-error-persistent');
    errorEl.textContent = '';
    errorEl.style.display = 'none';
  }

  // Warnings stack, one line each in the order they came. Several can arrive close
  // together (the wait for the rate limit and a reply's own notice; a server before
  // #568 sent the cut-off and long-conversation notices as two events), and a banner
  // that held only the last would take the first away before it could be read. Each line
  // has a timer of its own, so each is up for the full period from when it arrived, and
  // the banner goes with the last line. The same text again is the one line, its period
  // started over.
  const WARNING_VISIBLE_MS = 10000;
  const warningTimers = new WeakMap();
  function showWarning(container, message) {
    const warningEl = container.querySelector('.osa-warning');
    if (!warningEl) return;
    const text = String(message);
    let line = [...warningEl.children].find((el) => el.textContent === text);
    if (line) {
      clearTimeout(warningTimers.get(line));
    } else {
      line = document.createElement('div');
      line.className = 'osa-warning-line';
      line.textContent = text;
      warningEl.appendChild(line);
    }
    warningTimers.set(line, setTimeout(() => {
      line.remove();
      if (!warningEl.firstElementChild) warningEl.style.display = 'none';
    }, WARNING_VISIBLE_MS));
    warningEl.style.display = 'block';
  }

  // Whether a warning (a `warning` event, or an entry of a non-streamed response's
  // `warnings`) says the reply was cut off: at the model's output limit, or because the
  // conversation filled its context window. A warning with a machine-readable `code` is
  // read by it, so its wording can change. One without (a stream's before #568, and a
  // non-streamed response's `warnings`, which are strings) is read by the wording of
  // the server's cut-off messages (src/api/turn_outcome.py), which a test holds this to.
  const CUT_OFF_CODE = 'cut_off';
  const CUT_OFF_PHRASES = ['was cut off because', 'stopped short because'];
  function isCutOffWarning(warning) {
    if (!warning || typeof warning !== 'object') return false;
    if (typeof warning.code === 'string' && warning.code) return warning.code === CUT_OFF_CODE;
    return typeof warning.message === 'string' && CUT_OFF_PHRASES.some((phrase) => warning.message.includes(phrase));
  }

  // One warning about a reply, from wherever it came: the banner, and the reply's own
  // mark when it says the reply was cut off, with the server's words for it (what to do
  // about it differs by cause, and only the server knows the cause). The stream's
  // `warning` events and a non-streamed response's `warnings` both come through here,
  // so the two cannot differ in what they show.
  const CUT_OFF_MESSAGE_LIMIT = 500;
  function noticeWarning(container, reply, warning) {
    const message = warning.message || 'Warning';
    console.warn('[OSA] Warning:', message);
    showWarning(container, message);
    if (reply && isCutOffWarning(warning)) {
      reply.cutOff = true;
      if (typeof warning.message === 'string') reply.cutOffMessage = warning.message.slice(0, CUT_OFF_MESSAGE_LIMIT);
    }
  }

  // The warnings of a non-streamed response, as the objects noticeWarning reads. An
  // entry is a string (what the first server to send them sent) or an object with a
  // `message` and, when the server sends one, a `code`; anything else, or an entry with
  // nothing to say, is not a warning to show. A response without the field has none.
  function warningsOf(data) {
    if (!data || !Array.isArray(data.warnings)) return [];
    return data.warnings
      .map((entry) => (typeof entry === 'string' ? { message: entry } : entry))
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.message === 'string' && entry.message.trim());
  }

  // What a cut-off reply says about itself under its text: the bracketed italic note
  // the other replies that stopped short carry (see the stream handler), in the
  // emphasis this renderer reads (*...*; it shows _..._ as typed). Under text it is short
  // and true whatever the cause. With no text at all there would be nothing on the page
  // but the note, so it is the server's own explanation (what to do differs: ask it to
  // continue, or start a new conversation). It is drawn from the `cutOff` mark rather
  // than written into the text, so the canonical text in the done event cannot replace
  // it, a copy of the reply does not carry it, and a reply that was saved and reloaded
  // still has it. Not while the reply is still being revealed: the text is not all there
  // yet.
  function replyMarkdown(msg, msgIndex) {
    if (msg.cutOff !== true || msgIndex === revealingIndex) return msg.content;
    if (!hasVisibleText(msg.content)) {
      return `*[${msg.cutOffMessage || 'The assistant stopped before it wrote an answer.'}]*`;
    }
    return `${msg.content}\n\n*[Response may be incomplete - the reply was cut off]*`;
  }

  // Parse SSE (Server-Sent Events) format
  // Returns parsed event object or null if line is not a data event
  function parseSSE(line) {
    if (!line || !line.startsWith('data: ')) {
      return null;
    }
    try {
      const jsonStr = line.substring(6); // Remove 'data: ' prefix
      return JSON.parse(jsonStr);
    } catch (error) {
      console.warn('[OSA] Failed to parse SSE line:', line, error);
      return null;
    }
  }

  // Whether `text` has anything a reader would see (#538). A reply whose text so far
  // is only whitespace ("\n\n" is a common first chunk before a reasoning model's tool
  // call) is an empty reply: it stays hidden behind the loading bubble, gets no status
  // line, and is dropped if it ends that way. One test, used wherever a reply's text
  // decides whether it is drawn, so no two places disagree about an empty bubble.
  function hasVisibleText(text) {
    return typeof text === 'string' && /\S/.test(text);
  }

  // What a reply used and cost (#582): the `usage` object the server sends on a `done` or
  // `tool_request` event, which is one run's worth. Input tokens include the cached ones;
  // `estimated_cost` is in US dollars, or null when the model has no price; `partial` is
  // true when a model run reported no tokens, so the figures leave it out and are a lower
  // bound. A reply that spans browser runs shows the sum of its runs.
  const USAGE_COUNTS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'];
  let warnedAboutUsage = false;

  // `usage` cut down to the six fields this widget reads, or undefined when it is not a
  // usage (it lacks whole, non-negative input and output counts). What the server sent and
  // what localStorage held are both untrusted, and nothing else comes through: a count it
  // lacks is zero, a cost that is negative, not finite or absurdly large is no cost.
  // Something that is not a usage, but is not nothing either, is reported on the console
  // once.
  function cleanUsage(usage) {
    const isCount = (n) => Number.isInteger(n) && n >= 0;
    if (!usage || typeof usage !== 'object' || !isCount(usage.input_tokens) || !isCount(usage.output_tokens)) {
      if (usage != null && !warnedAboutUsage) {
        warnedAboutUsage = true;
        console.warn('[OSA] Ignoring a usage object this version cannot read:', usage);
      }
      return undefined;
    }
    const clean = {};
    for (const key of USAGE_COUNTS) clean[key] = isCount(usage[key]) ? usage[key] : 0;
    clean.estimated_cost = typeof usage.estimated_cost === 'number' && usage.estimated_cost >= 0 && usage.estimated_cost < 1e9
      ? usage.estimated_cost
      : null;
    clean.partial = usage.partial === true;
    return clean;
  }

  // The sum of two runs' usage, a new object (undefined when neither is a usage). Counts
  // add; the cost adds to six places, as the server rounds it, and is null when either
  // run's is. A run that reported nothing makes the sum partial: `runsBefore` is how many
  // runs of the reply came before `next`, so a missing first run is noticed too.
  function addUsage(total, next, runsBefore = 0) {
    const have = cleanUsage(total);
    const add = cleanUsage(next);
    if (!add) return have ? { ...have, partial: true } : undefined;
    if (!have) return runsBefore > 0 ? { ...add, partial: true } : add;
    const sum = {};
    for (const key of USAGE_COUNTS) sum[key] = have[key] + add[key];
    const priced = have.estimated_cost !== null && add.estimated_cost !== null;
    sum.estimated_cost = priced ? Math.round((have.estimated_cost + add.estimated_cost) * 1e6) / 1e6 : null;
    sum.partial = have.partial || add.partial;
    return sum;
  }

  // "about $0.0021": four decimals below a cent, three below a dollar, two from a dollar
  // up, "under $0.0001" for less, judged after rounding (a cost that rounds up to a cent is
  // written as one). Rounded half up on whole micro-dollars, then with integer arithmetic,
  // the same sums as `_format_cost` in src/cli/output.py, so a tie that `toFixed` and
  // Python's formatter round differently comes out the same on both.
  function formatCost(dollars) {
    const micro = Math.floor(dollars * 1e6 + 0.5);
    if (micro < 100) return 'under $0.0001';
    let decimals = 4;
    let units = 0;
    for (const [places, below] of [[4, 10000], [3, 1000000], [2, Infinity]]) {
      decimals = places;
      const unit = 10 ** (6 - places);
      units = Math.floor((micro + unit / 2) / unit);
      if (units * unit < below) break;
    }
    const scale = 10 ** decimals;
    return `about $${Math.floor(units / scale)}.${String(units % scale).padStart(decimals, '0')}`;
  }

  // One line for a reply's usage, for example "1,240 in (980 cached), 310 out, about
  // $0.0021", starting "at least" when it is partial. The CLI words it the same way
  // (`format_usage` in src/cli/output.py), and both are tested against every row of
  // tests/fixtures/usage_lines.json. `usage` is what `cleanUsage` returned.
  function formatUsage(usage) {
    const number = (n) => n.toLocaleString('en-US');
    const cache = [];
    if (usage.cache_read_tokens > 0) cache.push(`${number(usage.cache_read_tokens)} cached`);
    if (usage.cache_creation_tokens > 0) cache.push(`${number(usage.cache_creation_tokens)} written to cache`);
    const parts = [
      `${number(usage.input_tokens)} in${cache.length ? ` (${cache.join(', ')})` : ''}`,
      `${number(usage.output_tokens)} out`,
    ];
    if (usage.estimated_cost !== null) parts.push(formatCost(usage.estimated_cost));
    return `${usage.partial ? 'at least ' : ''}${parts.join(', ')}`;
  }

  function usageTitle(usage) {
    if (usage.partial) return 'At least this much: a model run of this reply reported no usage.';
    if (usage.estimated_cost === null) return 'Tokens this reply used.';
    return "An estimate from OSA's price table, not an invoice.";
  }

  // Apply the authoritative completion payload to the active assistant
  // message. Kept separate from the stream loop so the state transition can
  // be tested without depending on a live model or browser network.
  function applyDoneEvent(messageList, messageIndex, event, streamedContent) {
    const message = messageList[messageIndex];
    if (!message) return '';

    if (event.request_id && typeof event.request_id === 'string') {
      message.requestId = event.request_id;
    }
    if (Array.isArray(event.citations)) {
      message.citations = event.citations;
    }
    // The tier the turn ran on, for a community that routes between two models (E8.3).
    const mode = normalizeReplyMode(event.mode);
    if (mode) message.mode = mode;
    // This run's usage joins what earlier runs of the reply used (kept aside by the
    // tool_request branch until now), so the reply shows its total, and only once whole.
    // A run that reported none makes the total partial, not a quiet understatement.
    const usage = addUsage(message._usageSoFar, event.usage, message._usageRuns || 0);
    delete message._usageSoFar;
    delete message._usageRuns;
    if (usage) message.usage = usage;

    const finalContent = typeof event.content === 'string'
      ? event.content
      : streamedContent;
    // A reply that ran code is kept even when it ends with no text: what ran,
    // and any figure it drew, is part of the answer the reader asked for.
    const ranCode = Array.isArray(message.executions) && message.executions.length > 0;
    // So is a reply the model was cut off in, which has a note saying so to show. This
    // server sends that note only for a reply with text or code (one with neither, such
    // as a run that only read an earlier run's output back with get_full_output, is an
    // `error` event, and no `done` follows). Kept as a guard for a server that does not
    // draw that line: dropping such a reply would leave the warning banner, gone in
    // seconds, as the only word of why nothing came back.
    if (hasVisibleText(finalContent) || ranCode || message.cutOff === true) {
      messageList[messageIndex] = {
        ...message,
        content: finalContent,
      };
    } else {
      messageList.splice(messageIndex, 1);
    }
    return finalContent;
  }

  // One reply's text across its runs: what earlier runs wrote, then this one's.
  function composeReply(earlier, text) {
    return earlier && text ? `${earlier}\n\n${text}` : earlier || text;
  }

  // Paced reveal of streamed text (#531, #538). The stream delivers text as the model emits
  // it, and a reasoning model can think for tens of seconds and then emit its whole
  // answer in under a second: the reader sees nothing, then everything at once. So a
  // burst is spread over a short window, and no more: the reveal adds a bounded delay
  // and never makes the reader wait on it. Text that arrives when nothing is pending is
  // drawn at once (its first line or so; the rest follows within a tick), and every
  // character is drawn no later than REVEAL_LAG_MS after it arrived: each chunk carries
  // its own deadline, and each tick shows what those deadlines call for, so a burst is
  // worked off by its deadline and one that lands late in an earlier burst's reveal is
  // spread as well. A backlog under about a line (REVEAL_MIN_CPS a second) is drawn at
  // once, so a model that streams slowly is drawn as it arrives, at most one tick late.
  // Fenced code is the exception: a code block is shown whole as soon as the reveal
  // reaches it, never typed out.
  const REVEAL_LAG_MS = 500;        // no character is drawn later than this after it arrived
  const REVEAL_MIN_CPS = 1000;      // a backlog this small (per second) is drawn at once
  const REVEAL_TICK_MS = 80;        // how often the message is redrawn
  const REVEAL_DRAIN_MAX_MS = 700;  // the most a finished reply waits for the reveal to catch up
  const REVEAL_WORD_REACH = 24;     // a reveal ends on a word boundary within this many characters
  const REVEAL_MARKER_REACH = 6;    // ...and never inside a [n] citation marker this long
  // The message a reveal is drawing, or -1. While it is, its source list holds only the
  // sources whose [n] marker has been shown, so a source does not appear ahead of the
  // sentence that cites it.
  let revealingIndex = -1;

  // Where the fenced code blocks in `text` sit, as [start, end) offsets: a fence is a
  // line that starts with ``` (what markdownToHtml reads as one), and a block that
  // has not closed yet runs to the end of the text.
  function fencedRanges(text) {
    const ranges = [];
    let open = -1;
    let offset = 0;
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset);
      const next = newline === -1 ? text.length : newline + 1;
      if (text.slice(offset, next).trim().startsWith('```')) {
        if (open === -1) {
          open = offset;
        } else {
          ranges.push([open, next]);
          open = -1;
        }
      }
      offset = next;
    }
    if (open !== -1) ranges.push([open, text.length]);
    return ranges;
  }

  // How much of `text` to show next: `budget` more characters than `shown`, ending
  // on a word boundary, and taking a code block whole (whatever of it has arrived)
  // when the reveal reaches it or is already inside it.
  function nextRevealEnd(text, shown, budget) {
    if (shown >= text.length) return text.length;
    let end = Math.min(text.length, shown + Math.max(1, Math.floor(budget)));
    if (end < text.length && !/\s/.test(text[end - 1]) && !/\s/.test(text[end])) {
      const reach = text.slice(end, end + REVEAL_WORD_REACH).search(/\s/);
      if (reach !== -1) end += reach;
    }
    // Not inside a citation marker such as [12], and not between the halves of a
    // surrogate pair, where a cut would show a raw "[1" or a replacement character.
    const open = text.lastIndexOf('[', end - 1);
    if (open !== -1 && /^\[\d*$/.test(text.slice(open, end))) {
      const close = text.indexOf(']', end);
      if (close !== -1 && close - end < REVEAL_MARKER_REACH && /^\d*$/.test(text.slice(end, close))) {
        end = close + 1;
      }
    }
    // A marker still arriving ("see [12" so far) is shown as far as it has got.
    if (open !== -1 && /^\[\d*$/.test(text.slice(open, end)) && text.indexOf(']', end) === -1
        && text.length - open <= REVEAL_MARKER_REACH) {
      end = text.length;
    }
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end += 1;
    for (const [start, stop] of fencedRanges(text)) {
      if (end > start && shown < stop) end = Math.max(end, stop);
    }
    return end;
  }

  // A clock that never goes backward, so a change of the system time cannot make a
  // chunk look younger than it is.
  const revealNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now());

  // The reveal of one stream's text. `getText` reads everything the stream has
  // delivered so far and `show` is handed the part to display. `kick` says there is
  // more to show (it draws the first text at once, and schedules the rest), `drain`
  // resolves once all of it is shown (at most REVEAL_DRAIN_MAX_MS later), `flush` shows
  // all of it now, and `stop` abandons the pending redraw. With `paced` false (a reader
  // who asked for reduced motion, or a page nobody is looking at) each tick shows
  // everything that has arrived: chunks are still gathered into one redraw per tick,
  // because a redraw rebuilds the whole conversation. `paced` may be a function, asked
  // at each tick, since a page can be hidden mid-reply.
  //
  // `show` can throw (a redraw of a detached page, say). It runs from a timer, where
  // a throw would go unseen and leave `drain` waiting for good, so the controller
  // catches it, stops, releases anyone waiting, and hands it back through `check`,
  // which the stream loop calls where the redraw used to run inline.
  function createReveal({
    getText, show, paced = true, now = revealNow, later = setTimeout, unlater = clearTimeout,
  }) {
    let shown = 0;
    let last = 0;
    let timer = null;
    let waiting = [];
    let failure = null;
    // [text length, time] for each kick that grew the text: when the oldest character
    // not yet drawn arrived, which is the deadline the pace is set against.
    let arrivals = [];
    let known = 0;
    const isPaced = () => (typeof paced === 'function' ? paced() : paced);

    const settle = () => {
      const resolvers = waiting;
      waiting = [];
      resolvers.forEach((resolve) => resolve());
    };
    const caughtUp = () => shown >= getText().length;
    const paint = (text) => {
      try {
        show(text);
      } catch (error) {
        failure = error;
        if (timer !== null) unlater(timer);
        timer = null;
        settle();
        return false;
      }
      return true;
    };

    // `forcedElapsed` is set for a draw made the moment text arrives on an idle reveal,
    // which is one tick's worth of pace and not the (unbounded) time since the last one.
    function step(forcedElapsed) {
      timer = null;
      const text = getText();
      const at = now();
      const elapsed = forcedElapsed !== undefined ? forcedElapsed : Math.max(0, at - last);
      last = at;
      if (isPaced()) {
        while (arrivals.length && arrivals[0][0] <= shown) arrivals.shift();
        // Each chunk's own deadline sets a pace; a chunk within a tick of its deadline
        // must be drawn now, whatever the pace, so the bound does not rest on the
        // timer firing exactly on time.
        let pace = REVEAL_MIN_CPS;
        let due = shown;
        for (const [upTo, arrivedAt] of arrivals) {
          const remaining = REVEAL_LAG_MS - Math.max(0, at - arrivedAt);
          if (remaining <= REVEAL_TICK_MS) {
            due = Math.max(due, upTo);
          } else {
            pace = Math.max(pace, ((upTo - shown) * 1000) / remaining);
          }
        }
        const budget = Math.max((pace * elapsed) / 1000, due - shown);
        shown = nextRevealEnd(text, Math.min(shown, text.length), budget);
      } else {
        shown = text.length;
        arrivals = [];
      }
      if (!paint(text.slice(0, shown))) return;
      if (shown < text.length) {
        timer = later(step, REVEAL_TICK_MS);
      } else {
        settle();
      }
    }

    function flush() {
      if (timer !== null) unlater(timer);
      timer = null;
      const text = getText();
      shown = text.length;
      arrivals = [];
      if (paint(text)) settle();
    }

    return {
      kick() {
        if (failure !== null) return;
        const length = getText().length;
        if (length > known) {
          arrivals.push([length, now()]);
          known = length;
        }
        if (timer !== null || caughtUp()) return;
        const idle = now() - last;
        if (shown === 0 || idle >= REVEAL_TICK_MS) {
          // Nothing is pending: draw what has arrived now, not a tick from now.
          step(REVEAL_TICK_MS);
          return;
        }
        timer = later(step, REVEAL_TICK_MS - idle);
      },
      flush,
      drain() {
        if (failure !== null || caughtUp()) return Promise.resolve();
        // An unpaced reveal has nothing to wait for (and on a hidden page its timers
        // are throttled to about one a second): show it all now.
        if (!isPaced()) {
          flush();
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          const guard = later(flush, REVEAL_DRAIN_MAX_MS);
          waiting.push(() => {
            unlater(guard);
            resolve();
          });
        });
      },
      // Rethrow what `show` threw, if it did.
      check() {
        if (failure !== null) throw failure;
      },
      stop() {
        if (timer !== null) unlater(timer);
        timer = null;
        settle();
      },
    };
  }

  // Whether the reader asked their system for less motion, which includes text that
  // types itself out.
  function prefersReducedMotion() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (error) {
      return false;
    }
  }

  // Handle streaming response from API
  // SSE Event formats:
  //   data: {"event": "content", "content": "text chunk"}
  //   data: {"event": "thinking"}
  //   data: {"event": "tool_call", "name": "tool_name"}  (the model began writing a
  //          call; before its tool_start, or its tool_request. Name only.)
  //   data: {"event": "tool_start", "name": "tool_name", "input": {...}}
  //          (ask_community's also has "community_name": "NEMAR", unless its id is unknown)
  //   data: {"event": "tool_end", "name": "tool_name", "output": "result"}
  //   data: {"event": "citation", "marker": 1, "source": "...", "title": "...", "cited_text": "..."}
  //   data: {"event": "warning", "message": "...", "code": "cut_off"}  (optional, before
  //          done; `codes` lists every kind when more than one applies)
  //   data: {"event": "done", "content": "final answer", "citations": [...],
  //          "usage": {...}}  (`usage`: this run's tokens, cache tokens and estimated cost,
  //          or null; the reply shows the sum of its runs, "at least" when one reported none)
  //   data: {"event": "tool_request", "call_id": "...", "tool": "...", "args": {...},
  //          "content": "text so far", "citations": [...], "usage": {...}}  (instead of done)
  //   data: {"event": "error", "message": "error description", "error_id": "...",
  //          "request_id": "...", "retryable": true,
  //          "suggested_model": {"id": "claude-haiku-5-5", "label": "Claude Haiku 5.5"}}
  //          (ends the stream, no done follows; `retryable` only when the server knows;
  //          `suggested_model` only when the message tells the reader to try another model;
  //          the widget offers a button that sends the question again with it, or with
  //          its own pick when it cannot send that one)
  //   (/chat sends {"event": "session", "session_id": "..."} first.)
  //
  // A browser-execution reply is several runs the reader sees as one message.
  // A run that ends on tool_request resolves with {toolRequest, messageIndex};
  // the caller answers it and streams the next run into the same message by
  // passing `continuation` = {messageIndex}. Any other run resolves with null.
  async function handleStreamingResponse(response, container, continuation = null) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulatedContent = '';
    // The request's idle timer, which aborts the read when the stream goes quiet.
    const idle = idleTimers.get(response) || null;
    let receivedDoneEvent = false;
    let receivedFirstContent = false;
    let toolRequest = null;
    // The calls this run's model has announced with tool_call (#538) and that have not
    // started yet, by name; and whether the label on screen is the current batch of
    // calls' own (set as they were announced, and not yet replaced by
    // "Analyzing results..." or by text).
    const announced = new Map();
    let labelFromCalls = false;

    // Create placeholder assistant message (not rendered yet - loading dots stay
    // visible), or continue the one an earlier run of this reply wrote into.
    let messageIndex;
    if (continuation && messages[continuation.messageIndex]) {
      messageIndex = continuation.messageIndex;
    } else {
      messages.push({ role: 'assistant', content: '', citations: [], _responseId: createResponseId() });
      messageIndex = messages.length - 1;
    }
    // What earlier runs of this reply already wrote. This run's text follows it.
    const earlier = continuation ? (messages[messageIndex].content || '') : '';
    const compose = (text) => composeReply(earlier, text);
    // What of the delivered text the reader sees. The loading bubble stays until there
    // is a first word to replace it with.
    const reveal = createReveal({
      getText: () => accumulatedContent,
      // A hidden page is not being read, and its timers are throttled to about one a
      // second: show it everything at each tick rather than pace it.
      paced: () => !prefersReducedMotion() && !document.hidden,
      show: (visible) => {
        // Only text a reader can see replaces the loading bubble (#538).
        if (!hasVisibleText(visible)) return;
        isLoading = false;
        isThinking = false;
        revealingIndex = messageIndex;
        messages[messageIndex].content = compose(visible);
        // A reader typing in one of the messages (a thumbs-down comment) keeps their
        // caret: the text is kept up to date, and the redraw waits for the next tick.
        const typing = document.activeElement;
        if (typing && typing.matches && typing.matches('textarea, input')
            && container.querySelector('.osa-chat-messages').contains(typing)) {
          return;
        }
        renderMessages(container, { follow: false });
      },
    });
    // A reply that becomes hidden (a tab put away, a page being left) is not being read:
    // show the rest now, so it is on the page when the reader comes back. Nothing is saved
    // here. A reply whose done event has already arrived is held only by the wait for the
    // reveal to catch up (settleReveal); showing the rest releases that wait, so the done
    // handler saves it at once instead of after the drain's timer, which a page being left
    // may not live to run. A reply still streaming is saved when its done arrives, and is
    // lost with the page if the page goes first. (One that is already hidden is not paced
    // at all: see `paced` above.)
    const onLeave = (event) => {
      if (event.type === 'visibilitychange' && !document.hidden) return;
      reveal.flush();
    };
    window.addEventListener('pagehide', onLeave);
    document.addEventListener('visibilitychange', onLeave);
    // Finish the reveal, then surface anything the redraw threw, where it used to run inline.
    const settleReveal = async () => {
      await reveal.drain();
      reveal.check();
      revealingIndex = -1;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        // Something happened: the request has another stretch of silence to spend.
        if (idle) idle.touch();

        // Decode chunk and add to buffer
        buffer += decoder.decode(value, { stream: true });

        // Process complete lines (SSE format uses \n\n as delimiter)
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep incomplete line in buffer

        for (const line of lines) {
          const event = parseSSE(line);
          if (!event) continue;

          if (event.event === 'content' && event.content) {
            // Text again: whatever the reply was doing is over. The reveal's next
            // redraw takes the status away with the text, so nothing flickers first.
            // Only whitespace is not text (the reveal does not draw it either), and a
            // model often sends some before its next call: the status stays, and so
            // does the loading bubble's "Thinking...".
            if (hasVisibleText(event.content)) {
              // The loading dots give way to the first word the reveal shows.
              receivedFirstContent = true;
              clearActivity();
              labelFromCalls = false;
              beginWait();
            }

            // Accumulate content; the reveal decides when the reader sees it
            accumulatedContent += event.content;
            reveal.check();
            reveal.kick();
          } else if (event.event === 'thinking') {
            // Carries no reasoning text; only swaps the loading label to
            // "Thinking...". Scoped to before the first content chunk so a
            // thinking event arriving between tool calls mid-answer does not
            // make the label flicker under already-rendered content.
            if (!receivedFirstContent && !isThinking) {
              isThinking = true;
              paintStatus(container);
            }
          } else if (event.event === 'tool_call') {
            // The model has begun writing a call (#538), which for code can take
            // many seconds before anything runs. Only the tool's name is read.
            // The model writes calls only once the tools before them are over, so a
            // tool_start whose tool_end never came does not keep this batch from
            // reading as analyzed.
            toolsRunning = 0;
            announced.set(event.name, (announced.get(event.name) || 0) + 1);
            setActivity(container, classifyToolActivity(event.name, 'writing', CONFIG.communityId), messageIndex);
            labelFromCalls = true;
          } else if (event.event === 'tool_start') {
            // Log tool execution for debugging
            console.log('[OSA] Tool started:', event.name, event.input);
            toolsRunning += 1;
            const calls = announced.get(event.name) || 0;
            if (calls > 0) announced.set(event.name, calls - 1);
            const running = classifyToolActivity(event.name, 'running', CONFIG.communityId, event.community_name);
            // A call that was announced while the label is still its batch's is not
            // labeled again as it starts, unless running reads differently (code, and
            // ask_community, which only now names the assistant it asks):
            // parallel calls would otherwise flip the label back through each of them,
            // and a screen reader would hear every flip. An old server sends no
            // tool_call, so there each tool_start labels as before.
            const saidByCall = calls > 0 && labelFromCalls
              && classifyToolActivity(event.name, 'writing', CONFIG.communityId).label === running.label;
            if (!saidByCall) setActivity(container, running, messageIndex);
          } else if (event.event === 'tool_end') {
            // Log tool completion
            console.log('[OSA] Tool completed:', event.name);
            toolsRunning = Math.max(0, toolsRunning - 1);
            if (toolsRunning === 0) {
              setActivity(container, { kind: 'analyze', label: ACTIVITY_ANALYZING }, messageIndex);
              labelFromCalls = false;
            }
          } else if (event.event === 'citation') {
            // A source was cited for the first time. The backend announces
            // metadata before sending the marker as its own content chunk, so
            // the next render can link it immediately. The final 'done' event
            // replaces that raw stream with canonical sentence placement.
            if (typeof event.marker !== 'undefined' && event.source) {
              messages[messageIndex].citations = messages[messageIndex].citations || [];
              messages[messageIndex].citations.push({
                marker: event.marker,
                source: event.source,
                title: event.title || '',
                cited_text: event.cited_text || '',
              });
            }
          } else if (event.event === 'session') {
            // Capture session ID early (sent at stream start). request_id is
            // intentionally NOT sent here; it arrives on the 'done' event so it
            // only attaches to a reply that completed successfully.
            if (event.session_id && typeof event.session_id === 'string') {
              sessionId = event.session_id;
              serverConfirmedAt = Date.now();
            }
          } else if (event.event === 'handover') {
            // The chat is moving to the analysis model on a new session (E8.3): the card
            // shows the steps. The new session id is adopted from the `session` event
            // that opens the analysis run, as it always was.
            noticeHandover(container, messages[messageIndex], event);
          } else if (event.event === 'warning') {
            // The banner (e.g., conversation getting long), and, for a reply that
            // stopped short, the reply's own mark: the banner goes in seconds.
            noticeWarning(container, messages[messageIndex], event);
          } else if (event.event === 'done') {
            // Finalize message and capture session ID
            receivedDoneEvent = true;
            if (idle) idle.stop();
            clearActivity();
            if (event.session_id && typeof event.session_id === 'string') {
              sessionId = event.session_id;
              serverConfirmedAt = Date.now();
            }
            // Let the reveal finish what the reader is still reading before the
            // backend's canonical text (below) replaces it. A redraw that failed
            // on the way (a page that was torn down, say) is the page's failure,
            // not the reply's: the reply is complete, so its text and request id
            // are applied and saved first, and the failure is raised after them.
            let pageFailure = null;
            try {
              await settleReveal();
            } catch (revealError) {
              pageFailure = revealError;
            }
            // The backend's done.content is canonical and replaces any raw
            // citation boundaries accumulated while streaming.
            const finalContent = applyDoneEvent(
              messages,
              messageIndex,
              {
                ...event,
                content: compose(typeof event.content === 'string' ? event.content : accumulatedContent),
              },
              compose(accumulatedContent),
            );
            accumulatedContent = finalContent;
            try {
              renderMessages(container, { follow: false });
            } catch (renderError) {
              pageFailure = pageFailure || renderError;
            }
            try {
              saveHistory();
            } catch (saveError) {
              console.error('[OSA] Failed to save history:', saveError);
              showError(container, 'Warning: Unable to save conversation');
            }
            updateStatusDisplay(true);
            if (pageFailure) throw pageFailure;
            return null; // Successfully completed
          } else if (event.event === 'tool_request') {
            // The run ended on a call for this browser to answer. No `done`
            // follows: the reply is not finished. content and citations are
            // this run's canonical text, as done would have carried them.
            toolRequest = event;
            clearActivity();
            if (event.session_id && typeof event.session_id === 'string') {
              sessionId = event.session_id;
            }
            await settleReveal();
            const sent = typeof event.content === 'string' ? event.content : accumulatedContent;
            // The canonical text, unless it has nothing to show: then what the stream
            // showed, if anything, since the reply goes on and wiping text the reader
            // has seen would leave an empty bubble. Only whitespace is nothing (#538).
            const streamed = hasVisibleText(accumulatedContent) ? accumulatedContent : '';
            const runText = hasVisibleText(sent) ? sent : streamed;
            messages[messageIndex].content = compose(runText);
            notePlanProposal(messages[messageIndex], event);
            if (Array.isArray(event.citations)) {
              messages[messageIndex].citations = event.citations;
            }
            // Held until `done`: a total shown mid-reply would look final and then change.
            const runsBefore = messages[messageIndex]._usageRuns || 0;
            const usageSoFar = addUsage(messages[messageIndex]._usageSoFar, event.usage, runsBefore);
            if (usageSoFar) messages[messageIndex]._usageSoFar = usageSoFar;
            messages[messageIndex]._usageRuns = runsBefore + 1;
            accumulatedContent = runText;
          } else if (event.event === 'error') {
            // Backend sent an error event
            const errorMsg = event.message || 'An error occurred during response generation';
            console.error('[OSA] Backend error event:', errorMsg);
            reveal.stop();
            clearActivity();

            // Show partial content with error indicator
            const shown = compose(accumulatedContent);
            if (shown) {
              messages[messageIndex].content = shown + `\n\n_[Error: ${errorMsg}]_`;
            } else {
              messages[messageIndex].content = `_[Error: ${errorMsg}]_`;
              // Only the error, no reply: not a turn to carry into a reseeded session.
              messages[messageIndex].failed = true;
            }
            renderMessages(container);
            try {
              saveHistory();
            } catch (saveError) {
              console.error('[OSA] Failed to save history:', saveError);
            }

            // Marked as the server's, so nothing downstream reads a word in its message
            // (timeout, JSON) as a failure of the stream or the page.
            const reported = new Error(`Backend streaming error: ${errorMsg}`);
            reported.serverReported = true;
            // The server's reference for this error, when it sends one (`error_id`).
            reported.errorId = errorReference(event.error_id);
            // The model the server's message names, when it names one (`suggested_model`).
            reported.suggestedModel = event.suggested_model && typeof event.suggested_model === 'object'
              ? event.suggested_model : null;
            throw reported;
          } else if (event.event) {
            // Unknown event type - log for debugging
            console.warn('[OSA] Unknown SSE event type:', event.event, event);
          }
        }

        // A server tool that is running sends nothing until it ends: it gets its longer
        // allowance, counted from this data.
        if (idle) idle.touch(toolsRunning > 0 ? requestToolMs : requestIdleMs);
      }

      if (toolRequest) {
        renderMessages(container, { follow: false });
        return { toolRequest, messageIndex };
      }

      // Stream ended without receiving 'done' event - this is abnormal
      if (!receivedDoneEvent) {
        console.error('[OSA] Stream ended without done event');
        reveal.stop();
        clearActivity();

        const composed = compose(accumulatedContent);
        if (hasVisibleText(composed)) {
          messages[messageIndex].content = composed +
            '\n\n_[Response may be incomplete - connection ended unexpectedly]_';
          renderMessages(container);
          try {
            saveHistory();
          } catch (saveError) {
            console.error('[OSA] Failed to save history:', saveError);
          }
          updateStatusDisplay(false);
          showError(container, 'Connection ended unexpectedly. Response may be incomplete.');
        } else {
          throw new Error('Stream ended without content or completion signal');
        }
      }

    } catch (error) {
      console.error('[OSA] Streaming error:', error);
      reveal.stop();
      clearActivity();

      // The reply's done event was applied and saved (see there), and only the page's
      // own redraw failed after it: the text is complete, so it gets no note saying
      // the stream was cut.
      if (receivedDoneEvent) throw error;

      // Keep partial content if we have any, including what earlier runs of
      // this reply wrote and any code they ran.
      const shown = compose(accumulatedContent);
      const ran = messages[messageIndex] && messages[messageIndex].executions && messages[messageIndex].executions.length;
      if (hasVisibleText(shown) || ran) {
        // An error event from the server was already written into the reply, in the
        // server's words (see there): only a failure of the stream itself is described
        // here, never a server message that happens to contain "timeout".
        if (error.serverReported) throw error;

        const errorType = error.name || 'Error';
        let userMessage = 'Stream interrupted';

        if (isRequestTimeout(error)) {
          userMessage = 'Connection timeout';
        } else if (error.message && error.message.includes('timeout')) {
          userMessage = 'Stream timeout';
        }

        messages[messageIndex].content = (shown ? `${shown}\n\n` : '') + `_[${userMessage}]_`;
        if (!shown) messages[messageIndex].failed = true;
        renderMessages(container);
        try {
          saveHistory();
        } catch (saveError) {
          console.error('[OSA] Failed to save history:', saveError);
        }
      } else {
        // No content received - remove placeholder message
        messages.splice(messageIndex, 1);
      }

      throw error; // Re-throw to be handled by sendMessage
    } finally {
      if (idle) idle.stop();
      reveal.stop();
      revealingIndex = -1;
      window.removeEventListener('pagehide', onLeave);
      document.removeEventListener('visibilitychange', onLeave);
      // Always release the reader to free resources
      if (reader) {
        try {
          reader.releaseLock();
        } catch (releaseError) {
          // Log cleanup failures - they indicate serious issues
          console.error('[OSA] Failed to release stream reader:', {
            errorName: releaseError.name,
            errorMessage: releaseError.message
          });
        }
      }
    }
  }

  // Send message to API. `options.model` runs this one request on another model than the
  // saved setting (the button on a failed reply uses it); the setting is not changed.
  async function sendMessage(container, question, options = {}) {
    // `currentReply` as well as `isLoading`: the latter is false once text shows.
    if (isLoading || currentReply !== null || !question.trim()) return;
    modelOverride = options.model || null;
    // Whether this send continues the plan (the bar's Run step N), consumed here, before
    // anything awaits, so a send that does nothing leaves no trace for the next.
    const planSend = pendingPlanSend;
    pendingPlanSend = null;

    // Commit any open thumbs-down comment box before the conversation moves on.
    flushPendingResponseFeedback(container);

    // The last failed request's banner has been read, or is about to be replaced.
    dismissPersistentError(container);

    // A page context that moved since the chat began starts a new chat (E1.3); before
    // isLoading is set, since a conversation cannot be replaced mid-reply.
    prepareContextForSend();

    isLoading = true;
    isThinking = false;
    currentReply = { stopped: false, pausing: false, forPlan: planSend !== null };
    beginWait();

    // Boot the browser runtime now if this community preloads on first message,
    // so the Python download overlaps this turn instead of waiting for a Run gate.
    // Fires once per session; a runtime that is not built yet catches up in
    // startBrowserTools() once it is (see firstMessageSent there).
    if (!firstMessageSent) {
      firstMessageSent = true;
      preloadRuntimeOnFirstMessage();
    }

    // Track message indices to avoid corruption on error
    const userMessageIndex = messages.length;
    // The conversation before this message, which a server that lost the session is told.
    const conversationBefore = messages.slice();
    // The dataset on screen when it was sent (#477): what datasetInConversation reads.
    const userMessage = { role: 'user', content: question };
    if (currentDataset) userMessage.dataset = currentDataset.id;
    messages.push(userMessage);
    let assistantMessageCreated = false;
    // Whether a failure took the question out of the conversation: then it goes back in
    // the input, to be sent again, rather than being lost with the reply that never came.
    let questionRemoved = false;
    // The model to offer for the failure's banner, when the failure is a model's.
    let suggestion = null;
    // Whether the server answered (its response began): a request that timed out before
    // that is a backend or a network that is down, which another model does not help.
    let serverAnswered = false;

    renderMessages(container);
    renderSuggestions(container);

    const input = container.querySelector('.osa-chat-input input');
    const sendBtn = container.querySelector('.osa-send-btn');
    const resetBtn = container.querySelector('.osa-reset-btn');
    input.value = '';
    input.disabled = true;
    sendBtn.disabled = true;
    resetBtn.disabled = true;
    const newChatBtn = container.querySelector('.osa-center-new-btn');
    if (newChatBtn) newChatBtn.disabled = true;
    emitHostEvent('send', { text: question.trim() });

    try {
      const body = { message: question.trim() };

      // What the page and the reader say about themselves is captured now, as the question
      // is sent: the wait for the runtime below can be long, and a reader who navigates
      // during it still asked about the page they were on.
      const carried = carriedMove();
      const pageContext = getPageContext();

      // Include session ID for conversation continuity
      if (sessionId) {
        body.session_id = sessionId;
      }

      // Until the server has confirmed this session in this page load (or after it has
      // been idle longer than the server keeps one), carry the conversation so far: a
      // server that forgot the session starts it from this, and one that has it ignores it.
      const reseed = reseedFields({
        list: conversationBefore,
        confirmedAt: serverConfirmedAt,
        now: Date.now(),
        ttlMs: SESSION_TTL_MS,
      });
      Object.assign(body, reseed);
      // A request with no turns for a session it names asks to be told if the server lost it.
      Object.assign(body, expectSessionFields({ sessionId, reseed }));

      // Add Turnstile token if available
      if (turnstileToken) {
        body.cf_turnstile_response = turnstileToken;
      }

      // Add model selection if set
      const chosenModel = modelOverride || userSettings.model;
      if (chosenModel) {
        body.model = chosenModel;
      }

      // Enable streaming if configured
      if (CONFIG.streamingEnabled) {
        body.stream = true;
      }

      // "Share usage data" off: said on every request, left out while it is on.
      Object.assign(body, usageRequestFields());

      if (!isValidCommunityId(CONFIG.communityId)) {
        throw new Error('Invalid community configuration. Please reload the page.');
      }

      // The client tools this page can run. Only a streaming reply can carry a
      // tool_request, so they are declared only for one.
      if (CONFIG.streamingEnabled) {
        const declared = await declaredClientTools();
        if (declared.length > 0) {
          body.client_tools = declared;
        }
      }

      // Add page context if enabled. The reader's memory budget goes only with a request
      // that declares tools to run code with, which is known once the runtime has loaded.
      if (body.client_tools) {
        body.page_context = withMemoryBudget(pageContext);
      } else if (pageContext) {
        body.page_context = pageContext;
      }

      // A streamed request is bounded by its silence (60 s after the last data from the
      // server), not by its length; one sent with streaming off has no progress to
      // measure, so it keeps a fixed 2 minutes.
      let idle = CONFIG.streamingEnabled ? createIdleTimeout() : null;

      // BYOK keys ride on the header matching their provider (inferred from the
      // key's own prefix; see inferKeyProvider and chatRequestHeaders).
      const postChat = async () => {
        try {
          return await fetch(`${CONFIG.apiEndpoint}/${CONFIG.communityId}/chat`, {
            method: 'POST',
            headers: chatRequestHeaders(),
            body: JSON.stringify(body),
            signal: idle ? idle.signal : AbortSignal.timeout(120000),
          });
        } catch (fetchError) {
          if (idle) idle.stop();
          throw fetchError;
        }
      };
      let response = await postChat();

      // The server holds no session for the id the request named (it restarted, or let the
      // session go), and refused to start an empty one. Send the request once more with the
      // conversation, as a first request after a page load does. Nothing was run; the
      // worker's limits still count the refused request.
      if (body.expect_session && await refusedAsSessionUnknown(response)) {
        if (idle) idle.stop();
        // Only its clone was read; let go of the original body.
        response.body?.cancel().catch(() => {});
        serverConfirmedAt = null;
        delete body.expect_session;
        Object.assign(body, reseedFields({
          list: conversationBefore,
          confirmedAt: serverConfirmedAt,
          now: Date.now(),
          ttlMs: SESSION_TTL_MS,
        }));
        // The refused request spent its Turnstile token, which the worker verifies once.
        if (body.cf_turnstile_response) {
          delete body.cf_turnstile_response;
          const fresh = await freshTurnstileToken();
          if (!fresh) throw new Error(SESSION_LOST_MESSAGE);
          body.cf_turnstile_response = fresh;
        }
        idle = CONFIG.streamingEnabled ? createIdleTimeout() : null;
        response = await postChat();
        // Told the same again, though nothing asked for it: the question goes back in the
        // input, and the next send carries the conversation.
        if (await refusedAsSessionUnknown(response)) {
          if (idle) idle.stop();
          response.body?.cancel().catch(() => {});
          throw new Error(SESSION_LOST_MESSAGE);
        }
      }

      if (!response.ok) {
        // The error's body is read under the same limit as the request was.
        try {
          throw await responseError(response);
        } finally {
          if (idle) idle.stop();
        }
      }
      serverAnswered = true;
      // The server has the message that says the held step never ran: the note is spent.
      // A send that fails before this keeps it, for the next click on Run step.
      if (planSend && planSend.held && planSend.plan.held === planSend.held) delete planSend.plan.held;
      markContextMoveTold(carried);
      if (idle) idleTimers.set(response, idle);

      // Extract session ID from response header (set by streaming responses)
      const headerSessionId = response.headers.get('X-Session-ID');
      if (headerSessionId) {
        sessionId = headerSessionId;
      }

      // Check if response is streaming (SSE)
      const contentType = response.headers.get('content-type') || '';
      if (CONFIG.streamingEnabled && contentType.includes('text/event-stream')) {
        // Handle streaming response
        assistantMessageCreated = true; // handleStreamingResponse creates assistant message
        const outcome = await handleStreamingResponse(response, container);
        // A reply that runs code in this page is several runs. Each run is a
        // new request with a silence bound of its own, so time does not bound the reply's
        // length (the step limit and the cap on browser runs still do).
        await continueBrowserReply(outcome, {
          answer: (request, index) => answerToolRequest(container, request, index),
          resume: postResume,
          stream: (resumed, index) => handleStreamingResponse(resumed, container, { messageIndex: index }),
          // Stop plan or Pause ended the reply: what it ran is kept, as a finished reply's is.
          stopped: () => {
            try {
              saveHistory();
            } catch (saveError) {
              console.error('[OSA] Failed to save history:', saveError);
            }
          },
        });
      } else {
        // Non-streaming response (either streaming not enabled, or fallback)
        if (CONFIG.streamingEnabled) {
          console.warn('[OSA] Expected streaming response but got content-type:', contentType);
          console.warn('[OSA] Falling back to non-streaming mode');
        }

        // A body that is not a stream has no progress to measure: it has 2 minutes from now.
        if (idle) idle.touch(120000);
        let data;
        try {
          data = await response.json();
        } finally {
          if (idle) idle.stop();
        }
        if (data && typeof data.session_id === 'string') {
          sessionId = data.session_id;
          serverConfirmedAt = Date.now();
        }
        const answer = (data && data.message && typeof data.message.content === 'string') ? data.message.content : null;
        if (!answer) {
          throw new Error('Invalid response from server');
        }
        const assistantMsg = { role: 'assistant', content: answer };
        if (data && typeof data.request_id === 'string') {
          assistantMsg.requestId = data.request_id;
        }
        if (data && Array.isArray(data.citations)) {
          assistantMsg.citations = data.citations;
        }
        const usage = cleanUsage(data && data.usage);
        if (usage) assistantMsg.usage = usage;
        // The warnings the response carries, as a stream's warning events are shown.
        for (const warning of warningsOf(data)) {
          noticeWarning(container, assistantMsg, warning);
        }
        messages.push(assistantMsg);
        try {
          saveHistory();
        } catch (saveError) {
          console.error('[OSA] Failed to save history:', saveError);
          showError(container, 'Warning: Unable to save conversation');
        }
        updateStatusDisplay(true);
      }

    } catch (error) {
      // Categorize error for better user messaging
      let userMessage = 'Failed to get response';

      if (error.serverReported) {
        // The server's own words, as it sent them: checked first, so a word in them
        // (JSON, Stream, fetch) is not taken for a failure of the page's own.
        userMessage = error.message.replace('Backend streaming error: ', '');
      } else if (isRequestTimeout(error)) {
        userMessage = 'Request timed out. Please try again.';
      } else if (isNetworkFailure(error)) {
        userMessage = 'Network error. Please check your connection.';
      } else if (error.message && error.message.includes('JSON')) {
        userMessage = 'Invalid response from server. Please try again.';
      } else if (error.message && error.message.includes('Stream')) {
        userMessage = 'Connection interrupted. Please try again.';
      } else if (error.message) {
        userMessage = error.message;
      }

      console.error('[OSA] Send message error:', error);
      // Until the reader dismisses it or sends again, with the server's reference for
      // the error when it gave one.
      showError(container, userMessage, { persist: true, errorId: error.errorId });
      // A model that could not finish: the server says so by naming another (an error of
      // another kind, a refused request or a limit, names none), and the widget picks one
      // when it gave up on a stream that had begun and went quiet. A network failure, or a
      // timeout before the server answered, is not the model's, so another model is no
      // help.
      if (error.serverReported) {
        if (error.suggestedModel) suggestion = suggestAnotherModel(error.suggestedModel);
      } else if (isRequestTimeout(error) && serverAnswered) {
        suggestion = suggestAnotherModel(null);
      }

      // Clean up messages based on what was created
      // If streaming was attempted, handleStreamingResponse manages its own assistant message
      // We only need to remove the user message if no assistant response exists
      if (assistantMessageCreated) {
        // handleStreamingResponse created an assistant message
        // If it has content (partial or complete), keep both user and assistant messages
        // If it has no content, handleStreamingResponse already removed it, so remove user message too
        const lastMessage = messages[messages.length - 1];
        if (lastMessage && lastMessage.role === 'user' && messages.length === userMessageIndex + 1) {
          // No assistant message remains, remove user message
          messages.splice(userMessageIndex, 1);
          questionRemoved = true;
        }
      } else {
        // No streaming attempted, no assistant message created, remove user message
        if (messages.length > userMessageIndex && messages[userMessageIndex].role === 'user') {
          messages.splice(userMessageIndex, 1);
          questionRemoved = true;
        }
      }

      try {
        saveHistory();
      } catch (saveError) {
        console.error('[OSA] Failed to save history after error:', saveError);
        // saveHistory already showed error to user
      }
      updateStatusDisplay(false);
    } finally {
      modelOverride = null;
      currentReply = null;
      planWait = null;
      isLoading = false;
      isThinking = false;
      clearActivity();
      input.disabled = false;
      sendBtn.disabled = false;
      syncChatActions(container);
      // The box was emptied when the question was sent and nothing has been typed since
      // (it was disabled), so the question goes back as it was written.
      if (questionRemoved && !input.value) input.value = question;
      if (!questionRemoved) noteUnreadReply(container);
      // With the question back in the box, a reader who has seen no reply can send it again
      // on another model. One who has seen part of a reply keeps that conversation as it is.
      if (suggestion && questionRemoved) addModelSuggestion(container, suggestion, question);
      input.focus();
      renderMessages(container);
      renderSuggestions(container);

      // Reset Turnstile for next request
      if (turnstileWidgetId !== null && window.turnstile) {
        window.turnstile.reset(turnstileWidgetId);
        turnstileToken = null;
      }
    }
  }

  // Initialize Turnstile if configured
  function initTurnstile(container) {
    if (!CONFIG.turnstileSiteKey || !window.turnstile) return;

    const turnstileContainer = container.querySelector('.osa-turnstile-container');
    if (!turnstileContainer) {
      console.error('Turnstile container not found');
      return;
    }
    turnstileContainer.style.display = 'flex';

    try {
      turnstileWidgetId = window.turnstile.render(turnstileContainer, {
        sitekey: CONFIG.turnstileSiteKey,
        callback: function(token) {
          turnstileToken = token;
        },
        'error-callback': function(error) {
          console.error('Turnstile error:', error);
          showError(container, 'Security verification failed. Please refresh the page.');
        },
        'expired-callback': function() {
          turnstileToken = null;
          console.warn('Turnstile token expired');
        }
      });
    } catch (e) {
      console.error('Failed to initialize Turnstile:', e);
      showError(container, 'Could not initialize security verification.');
    }
  }

  // Reset chat
  function resetChat(container) {
    if (chatIsEmpty() || isLoading) return;
    // The sheet would go on listing the chat that is about to be discarded.
    closeHistory(container, { restoreFocus: false });
    // Commit any open thumbs-down comment before the history is cleared.
    flushPendingResponseFeedback(container);
    // The active conversation is discarded for good; the others stay.
    if (activeConversation) droppedConversationIds.add(activeConversation.id);
    messages = [{ role: 'assistant', content: CONFIG.initialMessage }];
    sessionId = null; // Clear session to start fresh on next message
    serverConfirmedAt = null;
    beginConversation(null);
    try {
      saveHistory();
    } catch (saveError) {
      console.error('[OSA] Failed to save history on reset:', saveError);
    }
    renderMessages(container);
    renderSuggestions(container);
    // Clear chat is disabled now (the chat is empty); focus that was on it goes to the field.
    const hadFocus = document.activeElement === container.querySelector('.osa-reset-btn');
    syncChatActions(container);
    if (hadFocus) focusChatField(container, true);
  }

  // Toggle chat window
  function toggleChat(container) {
    isOpen = !isOpen;
    // What the host page hears, once the window has settled (the host API).
    const hostEvents = [];
    // Before anything moves focus into the widget.
    if (isOpen) hostReturnFocus = focusedOutside(container);
    const chatWindow = container.querySelector('.osa-chat-window');
    const button = container.querySelector('.osa-chat-button');
    const tooltip = container.querySelector('.osa-chat-tooltip');
    // The capsule's chat circle keeps its icon when open, and its label follows
    // the open tab (renderLauncherIcons); a bubble swaps to a close icon (#470).
    const capsule = container.classList.contains('osa-capsule');

    if (isOpen) {
      chatWindow.classList.add('open');
      container.classList.add('chat-open');
      if (!capsule) {
        button.innerHTML = ICONS.close;
        button.setAttribute('aria-label', 'Close chat');
      }
      // A window opened in center is the dialog from its first frame.
      if (hostMode === 'center') engageCenter(container);
      syncCenterStart(container);
      if (activeTab === 'chat') focusChatField(container, hostMode === 'center');
      else if (hostMode === 'center') focusActiveView(container);
      hostEvents.push(['open', { mode: hostMode }]);
      // Hide tooltip when chat opens
      if (tooltip) tooltip.classList.remove('visible');
      // Surface any notice queued by an init-time failure (see loadUserSettings/loadHistory).
      flushPendingNotice(container);
      retryBrowserToolsOnce();
      preloadRuntime();
    } else {
      // Commit any open thumbs-down comment box on close.
      flushPendingResponseFeedback(container);
      closeHistory(container, { restoreFocus: false });
      closePrivacy(container, { restoreFocus: false });
      chatWindow.classList.remove('open');
      container.classList.remove('chat-open');
      if (!capsule) {
        button.innerHTML = ICONS.chat;
        button.setAttribute('aria-label', 'Open chat');
      }
      // A closed dialog is the corner again; focus goes back to what had it before.
      const wasCenter = hostMode === 'center';
      if (wasCenter) {
        applyHostMode(container, 'corner');
        const back = hostReturnFocus && hostReturnFocus.isConnected ? hostReturnFocus : container.querySelector('.osa-chat-button');
        if (back && typeof back.focus === 'function') back.focus();
        hostEvents.push(['modechange', { mode: 'corner' }]);
      }
      hostReturnFocus = null;
      hostEvents.push(['close', {}]);
    }
    if (capsule) {
      renderLauncherIcons(container);
      positionIndicator(container);
    }
    for (const [name, payload] of hostEvents) emitHostEvent(name, payload);
  }

  // The script element the pop-out copies (#470): this script's own, or, for a copy
  // that has none (run inline by an embedder), the page's widget tag.
  function widgetScriptForPopout() {
    if (WIDGET_SCRIPT && WIDGET_SCRIPT.src) return WIDGET_SCRIPT;
    const scripts = document.querySelectorAll('script[src*="osa-chat-widget"]');
    if (scripts.length > 1) {
      console.warn(`OSA Chat Widget: Found ${scripts.length} matching script tags, using the last one.`);
    }
    return scripts.length ? scripts[scripts.length - 1] : null;
  }

  // A value, as the pop-out's own: serialized here and parsed by the pop-out's own
  // JSON, so the pop-out holds plain data of its own realm rather than this page's
  // objects, which it would otherwise share with a page that can change or go away.
  function toPopupRealm(popup, value) {
    return popup.JSON.parse(JSON.stringify(value));
  }

  // The pop-out's document: no script of its own, inline or otherwise. openPopout
  // adds the widget's script element to it, by address.
  function popoutDocumentHtml() {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(CONFIG.title)}</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      height: 100vh;
      overflow: hidden;
    }
    .osa-popout-failure {
      margin: 0;
      padding: 24px;
      font: 14px/1.5 system-ui, -apple-system, sans-serif;
      color: #1f2937;
    }
  </style>
</head>
<body></body>
</html>`;
  }

  // The pop-out's script did not run: the browser refused it (the page's
  // script-src, or an integrity that does not match) or it never arrived. Said in
  // the pop-out itself, so it does not sit blank, and here for a developer.
  function showPopoutFailure(popup, scriptUrl) {
    console.error(`[OSA] The pop-out could not load the widget from ${scriptUrl}: ` +
      "this page's Content Security Policy (script-src) or the widget tag's integrity refused it, or it did not arrive.");
    try {
      const doc = popup.document;
      if (!doc.body || doc.querySelector('.osa-popout-failure')) return;
      const message = doc.createElement('p');
      message.className = 'osa-popout-failure';
      message.setAttribute('role', 'alert');
      message.textContent = 'The assistant could not load in this window. Close it and use the chat on the page instead.';
      doc.body.appendChild(message);
    } catch (e) {
      console.warn('[OSA] Could not show the pop-out\'s failure message:', e);
    }
  }

  // The header's expand button (#756), as CONFIG.expand says: the pop-out button, Expand
  // (to the center-stage dialog), or neither. A pop-out window has neither: it is the
  // expanded view already. In the dialog the stylesheet hides both, and Move to corner
  // stands where Expand was.
  function syncExpandButton(container) {
    const mode = CONFIG.fullscreen ? 'none' : CONFIG.expand;
    const popout = container.querySelector('.osa-popout-btn');
    const expand = container.querySelector('.osa-expand-btn');
    if (popout) popout.hidden = mode !== 'popout';
    if (expand) expand.hidden = mode !== 'center';
  }

  // Expand (#756): the corner window becomes the center-stage dialog with the same
  // conversation, the way setMode('center') makes it, modechange included; Move to
  // corner brings it back. The dialog's open motion plays from the class it gains.
  function expandToCenter(container) {
    if (CONFIG.fullscreen || CONFIG.expand !== 'center') return;
    // On the notebook tab nothing laid over it goes into the dialog, as setTab has it:
    // the dialog's Tab trap is scoped to the topmost overlay and would keep the reader
    // out of the notebook. On the chat tab an open panel is the reader's and stays.
    if (activeTab === 'notebook') {
      closeSettings(container);
      closeFeedback(container);
      closePrivacy(container, { restoreFocus: false });
    }
    if (!applyHostMode(container, 'center')) return;
    if (isOpen) focusActiveView(container);
    emitHostEvent('modechange', { mode: hostMode });
  }

  // Open chat in a new popup window. The pop-out is an about:blank window of this
  // page's own origin, and so inherits this page's Content Security Policy: it
  // runs no inline script, which a host page without script-src 'unsafe-inline'
  // would refuse (#470). Its document is written without one, its presets are set
  // on its window from here, and the widget arrives as a script element with this
  // script's own address, integrity and crossorigin, which the host page's policy
  // already allows, since it loaded this script.
  function openPopout() {
    // Only the pop-out button opens it, and only while the community's expand is 'popout'.
    if (CONFIG.expand !== 'popout') return;
    const panel = document.querySelector('.osa-chat-widget');
    if (panel) closeHistory(panel, { restoreFocus: false });
    // Reuse existing popup if still open
    if (chatPopup && !chatPopup.closed) {
      chatPopup.focus();
      return;
    }

    const source = widgetScriptForPopout();
    if (!source) {
      console.warn('OSA Chat Widget: Could not find widget script tag for pop-out.');
      alert('Could not find widget script URL. Pop-out is not available.');
      return;
    }
    const scriptUrl = source.src;

    // The pop-out is fullscreen, and is told where the script lives, as a copy with
    // no address of its own would need to be.
    const popupConfig = { ...CONFIG, fullscreen: true, widgetScriptUrl: scriptUrl };
    // The pop-out fetches the community config again, which would replace a
    // scheme the host page chose with the community's own; this marks it as the
    // host's, so the pop-out keeps it (#469).
    const hostColorScheme = _userSetKeys.has('colorScheme') ? CONFIG.colorScheme : null;

    // Serialized before any window opens, so a config that cannot be is refused
    // without leaving an empty one behind.
    let configJson;
    let datasetJson;
    try {
      configJson = JSON.stringify(popupConfig);
      datasetJson = JSON.stringify(currentDataset);
    } catch (e) {
      console.error('Failed to serialize widget config:', e);
      alert('Failed to prepare widget configuration for pop-out.');
      return;
    }

    // Calculate responsive popup size
    const width = Math.min(500, Math.floor(window.screen.availWidth * 0.9));
    const height = Math.min(700, Math.floor(window.screen.availHeight * 0.9));
    const left = Math.floor((window.screen.availWidth - width) / 2);
    const top = Math.floor((window.screen.availHeight - height) / 2);
    const features = `width=${width},height=${height},left=${left},top=${top},menubar=no,toolbar=no,location=no,status=no,resizable=yes`;

    const popup = window.open('', '_blank', features);
    if (!popup) {
      alert('Please allow popups to open the chat in a new window.');
      return;
    }
    try {
      const doc = popup.document;
      doc.write(popoutDocumentHtml());
      doc.close();
      // The presets the pop-out's init() reads, set before its script can run:
      // the config, the host's color scheme, the dataset on screen (#477), and
      // the tab the reader was on (#470), which the pop-out opens on.
      popup.__OSA_CHAT_CONFIG__ = popup.JSON.parse(configJson);
      popup.__OSA_HOST_COLOR_SCHEME__ = hostColorScheme;
      popup.__OSA_DATASET__ = popup.JSON.parse(datasetJson);
      popup.__OSA_TAB__ = activeTab;
      const script = doc.createElement('script');
      // The host page's own pin, when it has one: SRI, and the CORS mode a
      // cross-origin script needs for the browser to check it.
      for (const name of ['integrity', 'crossorigin']) {
        if (source.hasAttribute(name)) script.setAttribute(name, source.getAttribute(name));
      }
      script.addEventListener('error', () => showPopoutFailure(popup, scriptUrl));
      script.src = scriptUrl;
      doc.body.appendChild(script);
      chatPopup = popup;

      // Clean up reference when popup closes
      const checkClosed = setInterval(() => {
        if (popup.closed) {
          clearInterval(checkClosed);
          chatPopup = null;
        }
      }, 1000);
    } catch (e) {
      console.error('Failed to write popup content:', e);
      popup.close();
      alert('Failed to initialize the pop-out window. Please try again.');
    }
  }

  // Initialize widget
  function init() {
    // Check for pre-configured settings (used by pop-out windows)
    if (window.__OSA_CHAT_CONFIG__) {
      const preset = { ...window.__OSA_CHAT_CONFIG__ };
      // The notebook's address is framed and messaged (#470), so it is held to
      // setConfig's rule here too.
      if ('notebookUrl' in preset) {
        const normalized = normalizeNotebookUrl(preset.notebookUrl);
        if (normalized) {
          preset.notebookUrl = normalized;
        } else {
          console.warn('[OSA] Invalid notebookUrl, ignoring:', preset.notebookUrl);
          delete preset.notebookUrl;
        }
      }
      Object.assign(CONFIG, preset);
    }
    // A pop-out whose opener's host page chose the scheme (see openPopout).
    if (isValidColorScheme(window.__OSA_HOST_COLOR_SCHEME__)) {
      CONFIG.colorScheme = window.__OSA_HOST_COLOR_SCHEME__;
      _userSetKeys.add('colorScheme');
    }
    // A pop-out is told the dataset its opener had on screen (openPopout, #477);
    // null there means none. Validated exactly as a host page's setDataset is.
    if (window.__OSA_DATASET__ !== undefined) applySetDataset(window.__OSA_DATASET__);

    // The community's look from the last load, before anything is drawn (#475).
    // With none, on a first visit, the launcher waits for the config, briefly,
    // rather than showing the built-in defaults and then changing.
    const remembered = isValidCommunityId(CONFIG.communityId) ? readRememberedWidget() : null;
    if (remembered) {
      displayDefaults = Object.fromEntries(DISPLAY_KEYS.map((key) => [key, CONFIG[key]]));
      applyWidgetDisplay(remembered);
    }
    launcherWaiting = !remembered && !CONFIG.fullscreen && isValidCommunityId(CONFIG.communityId);
    // Scheduled before anything is built, so no exception on the way can leave the
    // launcher hidden for good.
    if (launcherWaiting) setTimeout(revealLauncher, LAUNCHER_WAIT_MS);

    loadPageContextPreference();
    loadShareUsagePreference();
    loadUserSettings();
    const historyNeedsSave = loadHistory();
    startFreshChatOnReturn();
    injectStyles();
    const container = createWidget();
    renderCenterStart(container);
    // Everything else the remembered config sets (the logo, the title, the
    // greeting), still before the first frame.
    if (remembered) applyWidgetConfig();

    if (historyNeedsSave) {
      try {
        saveHistory();
      } catch (saveError) {
        console.error('[OSA] Failed to persist migrated chat history:', saveError);
        queuePendingNotice('Saved chat history was repaired but could not be persisted.');
      }
    }

    // Fetch community default model (async, non-blocking). Kept as a promise
    // so the first message can wait briefly for the client tools it declares.
    communityConfigReady = fetchCommunityConfig();

    renderMessages(container);
    renderSuggestions(container);
    evaluateContextSwitch();
    watchPageMoves();
    // The figures of a restored chat, once the runtime that reads them is ready.
    hydrateFigures();

    // Query required DOM elements with null checks
    const chatButton = container.querySelector('.osa-chat-button');
    const closeBtn = container.querySelector('.osa-close-btn');
    const resetBtn = container.querySelector('.osa-reset-btn');
    const popoutBtn = container.querySelector('.osa-popout-btn');
    const expandBtn = container.querySelector('.osa-expand-btn');
    const settingsBtn = container.querySelector('.osa-settings-btn-open');
    const input = container.querySelector('.osa-chat-input input');
    const sendBtn = container.querySelector('.osa-send-btn');
    const suggestionsList = container.querySelector('.osa-suggestions-list');

    // Settings modal elements
    const settingsOverlay = container.querySelector('.osa-settings-overlay');
    const settingsCloseBtn = container.querySelector('.osa-settings-close-btn');
    const settingsCancelBtn = container.querySelector('.osa-settings-btn-cancel');
    const settingsSaveBtn = container.querySelector('.osa-settings-btn-save');
    const modelSelect = container.querySelector('#osa-settings-model');

    // Verify all required elements exist
    if (!chatButton || !closeBtn || !resetBtn || !input || !sendBtn || !suggestionsList) {
      console.error('OSA Chat Widget: Required DOM elements not found. Widget may not function correctly.');
    }

    // The conversation's actions, Clear chat and the dialog's New chat
    syncChatActions(container);

    // Event listeners with null checks
    chatButton?.addEventListener('click', () => handleChatButtonClick(container));
    closeBtn?.addEventListener('click', () => toggleChat(container));
    resetBtn?.addEventListener('click', () => resetChat(container));
    bindHistoryPanel(container);
    bindCenterStage(container);
    popoutBtn?.addEventListener('click', () => openPopout());
    expandBtn?.addEventListener('click', () => expandToCenter(container));
    container.querySelector('.osa-center-new-btn')?.addEventListener('click', () => startDialogConversation(container));
    syncExpandButton(container);
    settingsBtn?.addEventListener('click', () => openSettings(container));

    if (sendBtn && input) {
      sendBtn.addEventListener('click', () => sendMessage(container, input.value));
      input.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') sendMessage(container, input.value);
      });
    }

    suggestionsList?.addEventListener('click', (e) => {
      if (e.target.classList.contains('osa-suggestion')) {
        sendMessage(container, e.target.textContent);
      }
    });

    // Privacy choices: the footer button and its dialog (#706).
    bindPrivacyChoices(container);

    // Settings modal event listeners
    settingsCloseBtn?.addEventListener('click', () => closeSettings(container));
    settingsCancelBtn?.addEventListener('click', () => closeSettings(container));
    settingsSaveBtn?.addEventListener('click', () => saveSettings(container));

    // Browser memory (E5.1): the marked choice and the usage bar follow the radios.
    container.querySelector('.osa-memory-field')?.addEventListener('change', () => syncMemoryField(container));

    // Workspace panel (#433), inside Settings.
    const workspaceDownloadBtn = container.querySelector('.osa-workspace-download-btn');
    const workspaceDeleteBtn = container.querySelector('.osa-workspace-delete-btn');
    workspaceDownloadBtn?.addEventListener('click', () => downloadWorkspace(container));
    workspaceDeleteBtn?.addEventListener('click', () => handleWorkspaceDeleteClick(container));

    // Close settings modal when clicking outside
    settingsOverlay?.addEventListener('click', (e) => {
      if (e.target === settingsOverlay) {
        closeSettings(container);
      }
    });

    // Feedback link + modal event listeners
    const feedbackLink = container.querySelector('.osa-feedback-link');
    const feedbackOverlay = container.querySelector('.osa-feedback-overlay');
    const feedbackCloseBtn = container.querySelector('.osa-feedback-close-btn');
    const feedbackCancelBtn = container.querySelector('.osa-feedback-cancel-btn');
    const feedbackSendBtn = container.querySelector('.osa-feedback-send-btn');

    feedbackLink?.addEventListener('click', () => openFeedback(container));
    feedbackCloseBtn?.addEventListener('click', () => closeFeedback(container));
    feedbackCancelBtn?.addEventListener('click', () => closeFeedback(container));
    feedbackSendBtn?.addEventListener('click', () => submitGeneralFeedback(container));
    feedbackOverlay?.addEventListener('click', (e) => {
      if (e.target === feedbackOverlay) {
        closeFeedback(container);
      }
    });

    // Show/hide the custom model and API key fields based on selection
    modelSelect?.addEventListener('change', () => syncCustomFields(container));
    container.querySelector('#osa-settings-api-key')?.addEventListener('input', () => syncCustomFields(container));
    watchApiKeyFocus(container);

    // Check backend status
    checkBackendStatus();

    // Show tooltip after a short delay (only if not fullscreen mode)
    if (!CONFIG.fullscreen) {
      const tooltip = container.querySelector('.osa-chat-tooltip');
      if (tooltip) {
        // 1.5 seconds after the launcher is on screen: at once, or once a first
        // visit's wait ends (#475), so the tooltip never shows before its button.
        whenLauncherShown(() => setTimeout(() => {
          tooltip.classList.add('visible');
          // Auto-hide tooltip after 8 seconds
          setTimeout(() => {
            tooltip.classList.remove('visible');
          }, 8000);
        }, 1500));
      }
    }

    // Initialize Turnstile if the script is loaded
    if (window.turnstile) {
      initTurnstile(container);
    } else {
      window.addEventListener('load', () => {
        if (window.turnstile) initTurnstile(container);
      });
    }

    // In fullscreen mode, open the chat immediately
    if (CONFIG.fullscreen) {
      isOpen = true;
      const chatWindow = container.querySelector('.osa-chat-window');
      chatWindow?.classList.add('open');
      // A pop-out opens on the tab its opener was on (#470). setTab is a no-op for
      // a bubble community's pop-out, and takes a notebook the dataset cannot open
      // back to chat.
      if (window.__OSA_TAB__ === 'notebook') showTabAtOnce(container, 'notebook');
      // Surface any notice queued by an init-time failure (see loadUserSettings/loadHistory).
      flushPendingNotice(container);
      setTimeout(() => {
        if (activeTab === 'chat') input?.focus();
      }, 100);
    }
    // The host page's calls made before this point (open, ask, ...), in order.
    flushHostCalls();
  }

  // Validate communityId contains only safe characters (alphanumeric, hyphens, underscores)
  function isValidCommunityId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id);
  }

  // BEGIN host-api (E6.1, #701). The host page's way into the widget (open, close, ask,
  // seed, setMode, on) and the center-stage dialog those calls drive. A page calls it the
  // moment the script is there, so it is plain code in this file, not the runtime bundle.
  //
  // Center is the same .osa-chat-window with an osa-center class, never a second
  // instance, so docking keeps the conversation: nothing here redraws the thread. The
  // mode lives in memory only: it starts at 'corner', and a dialog that is closed is
  // 'corner' again, so the launcher always opens the panel it always has.
  const HOST_EVENTS = ['open', 'close', 'modechange', 'send'];
  const HOST_MODES = ['corner', 'center'];
  const hostListeners = new Map(HOST_EVENTS.map((name) => [name, []]));
  let hostMode = 'corner';
  // Calls made before init() built the widget, replayed in order once it has.
  let hostQueue = [];
  let hostLive = false;
  // A page that calls before init() and never calls init() (or whose init stops early)
  // would otherwise see nothing happen, and hear nothing. The queue is bounded, and one
  // warning says what is waiting if init() has not built the widget after a while.
  const HOST_QUEUE_MAX = 50;
  const HOST_INIT_WARN_MS = 5000;
  let hostInitTimer = null;
  // What had focus when the window opened, for Close to give it back.
  let hostReturnFocus = null;
  // The page's own nodes made inert while the dialog is open, and the page's scroll
  // before it was locked, to give back; and the dialog's Escape and Tab handler.
  let centerInerted = [];
  let centerScrollLock = null;
  let centerKeyHandler = null;
  // The cosmetic classes of a dock (osa-dock-in on the window, closing on the scrim) are
  // taken off by these timers, after the 120 ms the CSS gives the effect. Nothing waits for
  // an animation to end: the state (inert, scroll lock, focus, events) has already changed.
  const CENTER_FADE_CLEANUP_MS = 150;
  let dockMotionTimer = null;
  let scrimFadeTimer = null;

  function hostWarn(call, message, value) {
    if (value === undefined) console.warn(`[OSA] ${call}: ${message}`);
    else console.warn(`[OSA] ${call}: ${message}`, value);
  }

  // A handler gets its own copy of plain data, and nothing it does (a throw, a rejected
  // promise) reaches the widget or another handler.
  function emitHostEvent(name, payload) {
    for (const entry of [...hostListeners.get(name)]) {
      try {
        const result = entry.handler({ ...payload });
        if (result && typeof result.catch === 'function') {
          result.catch((error) => console.error(`[OSA] A "${name}" handler failed:`, error));
        }
      } catch (error) {
        console.error(`[OSA] A "${name}" handler threw:`, error);
      }
    }
  }

  // Returns the way to stop listening. A bad call returns one too, that does nothing, so
  // a host that keeps the result and calls it later does not throw.
  function hostOn(event, handler) {
    const nothing = () => {};
    if (!hostListeners.has(event)) {
      hostWarn('on', `unknown event, ignoring (one of ${HOST_EVENTS.join(', ')}):`, event);
      return nothing;
    }
    if (typeof handler !== 'function') {
      hostWarn('on', 'the handler must be a function, ignoring:', handler);
      return nothing;
    }
    const entry = { handler };
    hostListeners.get(event).push(entry);
    return function off() {
      const list = hostListeners.get(event);
      const at = list.indexOf(entry);
      if (at !== -1) list.splice(at, 1);
    };
  }

  function runHostCall(call) {
    try {
      call();
    } catch (error) {
      console.error('[OSA] A call to the widget failed:', error);
    }
  }

  // A call is checked when it is made, and then run now, or queued until init() has
  // built the widget.
  function hostDo(call) {
    if (hostLive) {
      runHostCall(call);
      return;
    }
    if (hostQueue.length >= HOST_QUEUE_MAX) {
      hostWarn('call', `init() has not built the widget and ${HOST_QUEUE_MAX} calls are already waiting, ignoring this one`);
      return;
    }
    hostQueue.push(call);
    if (hostInitTimer === null) {
      hostInitTimer = setTimeout(() => {
        hostInitTimer = null;
        if (!hostLive) hostWarn('call', `${hostQueue.length} call(s) are waiting; OSAChatWidget.init() has not been called or did not finish building the widget, and none runs until it has`);
      }, HOST_INIT_WARN_MS);
    }
  }

  function flushHostCalls() {
    hostLive = true;
    if (hostInitTimer !== null) clearTimeout(hostInitTimer);
    const calls = hostQueue;
    hostQueue = [];
    calls.forEach(runHostCall);
  }

  // open() and ask() take {mode}: undefined when none is named, null when what is named
  // is not a mode (the call is then refused), else the mode.
  function modeOption(call, options) {
    if (options === undefined || options === null) return undefined;
    if (typeof options !== 'object' || Array.isArray(options)) {
      hostWarn(call, 'options must be an object such as {mode}, ignoring the call:', options);
      return null;
    }
    if (options.mode === undefined) return undefined;
    if (!HOST_MODES.includes(options.mode)) {
      hostWarn(call, `mode must be one of ${HOST_MODES.join(', ')}, ignoring the call:`, options.mode);
      return null;
    }
    return options.mode;
  }

  function widgetContainer() {
    return document.querySelector('.osa-chat-widget');
  }

  // The element that has focus, unless it is the page itself or part of the widget.
  function focusedOutside(container) {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return null;
    return container.contains(active) ? null : active;
  }

  // Focus goes to the field the reader types in: the start screen's while it shows. When
  // that is not possible (a reply is loading), `park` puts it on the window itself, so
  // it is never left on a control that is gone.
  function focusChatField(container, park = false) {
    const win = container.querySelector('.osa-chat-window');
    const target = win && win.classList.contains('osa-center-empty')
      ? container.querySelector('.osa-center-input')
      : container.querySelector('.osa-chat-input input');
    if (target && !target.disabled) target.focus();
    else if (park && win) win.focus();
  }

  // Open the window, in `mode` when one is given, on the chat and with nothing laid over
  // it. A window that is open stays open and keeps what it shows.
  function openChatWindow(container, mode) {
    if (activeTab !== 'chat') setTab(container, 'chat');
    closeHistory(container, { restoreFocus: false });
    closeSettings(container);
    closeFeedback(container);
    closePrivacy(container, { restoreFocus: false });
    const changed = mode !== undefined && applyHostMode(container, mode);
    if (!isOpen) toggleChat(container);
    else focusChatField(container, true);
    if (changed) emitHostEvent('modechange', { mode: hostMode });
  }

  function hostOpen(mode) {
    const container = widgetContainer();
    if (!container) return;
    if (CONFIG.fullscreen) {
      hostWarn('open', 'the pop-out window is always open, ignoring the call');
      return;
    }
    openChatWindow(container, mode);
  }

  function hostClose() {
    const container = widgetContainer();
    if (!container) return;
    if (CONFIG.fullscreen) {
      hostWarn('close', 'the pop-out window is always open, ignoring the call');
      return;
    }
    if (!isOpen) return;
    toggleChat(container);
  }

  // The question goes the way a typed one does, through sendMessage, so History, the
  // context reset and the runtime preload all apply. A reply still loading refuses it.
  function hostAsk(text, mode) {
    const container = widgetContainer();
    if (!container) return;
    if (isLoading || currentReply !== null) {
      hostWarn('ask', 'a reply is still loading, ignoring the question');
      return;
    }
    if (!CONFIG.fullscreen) openChatWindow(container, mode);
    // sendMessage empties the chat's input, as it does for a typed question. What the
    // reader had typed and not sent is theirs, not the page's, so it goes back (and into
    // the start screen's field, which is the same text) once the question is away.
    const input = container.querySelector('.osa-chat-input input');
    const draft = input ? input.value : '';
    const sending = sendMessage(container, text);
    if (input && draft && input.value === '') {
      input.value = draft;
      const field = container.querySelector('.osa-center-input');
      if (field) field.value = draft;
      // Tell whatever mirrors the field (the start screen's sync, the send button).
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    }
    sending.catch((error) => console.error('[OSA] ask failed:', error));
  }

  // --- seed (#730) ---
  // seed(text, {mode}?) puts `text` at the head of the chat as the assistant's own
  // opening reply, for a host page that has something to say before the reader asks
  // (a summary of the dataset on screen, the way the page got here). Nothing is sent:
  // no request, no 'send' event, no Turnstile token, no usage. The first message the
  // reader then sends carries the text as the one earlier turn (selectReseedTurns keeps
  // a `seeded` message), so the model has seen what the reader has.
  function hostSeed(text, mode) {
    const container = widgetContainer();
    if (!container) return;
    if (CONFIG.fullscreen) {
      hostWarn('seed', 'the pop-out window shows the chat of the page that opened it, ignoring the call');
      return;
    }
    if (isLoading) {
      hostWarn('seed', 'a reply is still loading, ignoring the text');
      return;
    }
    // A chat the reader has written in is theirs: it stays in History and the seeded
    // reply opens a new one, as a change of page context does. A chat with nothing of
    // theirs in it is reused, without a session (one the server held would not be told
    // the seeded text, since a request carries the conversation only to a new session).
    if (messages.some((m) => m.role === 'user')) {
      if (startConversation({ context: pageContext() }) === null) return;
    } else {
      flushFeedbackBeforeSwap();
      sessionId = null;
      serverConfirmedAt = null;
      // The seeded reply is about the page the host is on now, whatever the chat was
      // opened under.
      if (activeConversation) activeConversation.context = pageContext();
    }
    messages = [{ role: 'assistant', content: text.trim(), seeded: true }];
    welcomeBack = null;
    saveHistoryQuietly('seeding a conversation');
    renderMessages(container);
    renderSuggestions(container);
    syncChatActions(container);
    syncCenterStart(container);
    evaluateContextSwitch();
    openChatWindow(container, mode);
  }

  function hostSetMode(mode) {
    const container = widgetContainer();
    // The pop-out is a window of its own, with no corner to dock to.
    if (!container) return;
    if (CONFIG.fullscreen) {
      hostWarn('setMode', 'the pop-out window has no corner to dock to, ignoring the call');
      return;
    }
    if (!applyHostMode(container, mode)) return;
    if (isOpen) focusActiveView(container);
    emitHostEvent('modechange', { mode: hostMode });
  }

  // Take `mode`; whether it changed. Events are the caller's to send, once its own
  // work is done.
  function applyHostMode(container, mode) {
    if (mode === hostMode) return false;
    const docking = hostMode === 'center' && mode === 'corner' && isOpen;
    hostMode = mode;
    const win = container.querySelector('.osa-chat-window');
    const center = mode === 'center';
    win.classList.toggle('osa-center', center);
    playDockMotion(win, docking);
    if (center) {
      win.setAttribute('role', 'dialog');
      win.setAttribute('aria-modal', 'true');
    } else {
      win.removeAttribute('role');
      win.removeAttribute('aria-modal');
      win.removeAttribute('aria-label');
    }
    if (center && isOpen) engageCenter(container);
    else releaseCenter(container);
    syncCenterHeader(container);
    syncCenterStart(container);
    syncPlanRail(container);
    syncCenterNotebook(container);
    syncCenterTabs(container);
    return true;
  }

  // The corner window fades in from a hair smaller after a dock; nothing else about the
  // dock waits for it. Taken off by a timer, never by an animation event.
  function playDockMotion(win, docking) {
    if (dockMotionTimer !== null) clearTimeout(dockMotionTimer);
    dockMotionTimer = null;
    win.classList.remove('osa-dock-in');
    if (!docking) return;
    win.classList.add('osa-dock-in');
    dockMotionTimer = setTimeout(() => {
      dockMotionTimer = null;
      win.classList.remove('osa-dock-in');
    }, CENTER_FADE_CLEANUP_MS);
  }

  // The scrim of a dialog that docked fades out under `closing`; opening it again takes
  // the class off at once.
  function fadeScrimOut(scrim) {
    if (scrimFadeTimer !== null) clearTimeout(scrimFadeTimer);
    scrim.classList.add('closing');
    scrimFadeTimer = setTimeout(() => {
      scrimFadeTimer = null;
      scrim.classList.remove('closing');
    }, CENTER_FADE_CLEANUP_MS);
  }

  // Modal for as long as the dialog is open: the page behind it is inert and does not
  // scroll, and Tab and Escape are the dialog's (handleCenterKey).
  function engageCenter(container) {
    if (centerKeyHandler) return;
    const scrim = container.querySelector('.osa-center-scrim');
    if (scrim) {
      if (scrimFadeTimer !== null) clearTimeout(scrimFadeTimer);
      scrimFadeTimer = null;
      scrim.classList.remove('closing');
      scrim.classList.add('open');
    }
    const hold = (node) => {
      if (node.hasAttribute('inert')) return;
      node.setAttribute('inert', '');
      centerInerted.push(node);
    };
    for (const node of [...document.body.children]) {
      if (node !== container && !node.contains(container)) hold(node);
    }
    // The launcher and its tooltip are the widget's own, and as far behind the dialog.
    for (const node of [...container.children]) {
      if (!node.classList.contains('osa-chat-window') && !node.classList.contains('osa-center-scrim')) hold(node);
    }
    centerScrollLock = { root: document.documentElement.style.overflow, body: document.body.style.overflow };
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
    centerKeyHandler = (event) => handleCenterKey(container, event);
    document.addEventListener('keydown', centerKeyHandler);
    // Last, so a step above that threw leaves the launcher drawn, not hidden behind a
    // dialog that is not modal. The launcher is inert above and, with it, taken out of
    // sight (see the CSS).
    container.classList.add('osa-center-engaged');
  }

  function releaseCenter(container) {
    container.classList.remove('osa-center-engaged');
    const scrim = container.querySelector('.osa-center-scrim');
    if (scrim) {
      const wasShown = scrim.classList.contains('open');
      scrim.classList.remove('open');
      // Only a dialog that docks, with the window staying, has a scrim worth fading.
      if (wasShown && isOpen) fadeScrimOut(scrim);
    }
    centerInerted.forEach((node) => node.removeAttribute('inert'));
    centerInerted = [];
    if (centerScrollLock) {
      document.documentElement.style.overflow = centerScrollLock.root;
      document.body.style.overflow = centerScrollLock.body;
      centerScrollLock = null;
    }
    if (centerKeyHandler) {
      document.removeEventListener('keydown', centerKeyHandler);
      centerKeyHandler = null;
    }
  }

  // Escape and "Move to corner" put the same conversation in the corner: the thread, the
  // session and what was typed are not touched.
  function dockCenter(container) {
    if (hostMode !== 'center') return;
    if (applyHostMode(container, 'corner')) emitHostEvent('modechange', { mode: 'corner' });
    focusActiveView(container);
  }

  // Where focus goes when the window opens in the dialog, or changes mode, on the tab that
  // is showing: the chat's field; on the notebook tab, the dialog's selected tab (the
  // notebook's frame is not taken over by a key that only changed the mode); and in the
  // corner on that tab, the window itself, so it is never left on a control that is gone.
  function focusActiveView(container) {
    // What is laid over the view takes the focus first, the way the Tab trap is scoped:
    // the topmost settings panel, else the History sheet. A field behind one is inert,
    // so focusing it would leave focus on nothing (#756: Expand with History open).
    const win = container.querySelector('.osa-chat-window');
    const overlays = win ? [...win.querySelectorAll('.osa-settings-overlay.open')] : [];
    const layer = overlays.length ? overlays[overlays.length - 1] : (historyOpen ? historySheet(container) : null);
    if (layer) {
      const first = focusablesIn(layer)[0];
      if (first) first.focus();
      else if (win) win.focus();
      return;
    }
    if (activeTab === 'chat') {
      focusChatField(container, true);
      return;
    }
    const tab = hostMode === 'center' ? container.querySelector('.osa-center-tab[aria-selected="true"]') : null;
    const target = tab && !tab.closest('[hidden]') ? tab : container.querySelector('.osa-chat-window');
    if (target) target.focus();
  }

  // A tab switch can take away the control that had focus: the chat's field goes inert
  // with its view, and the header's History, Settings and Continue in notebook buttons
  // are hidden on the notebook tab. In the dialog, where the page behind is inert, focus
  // that falls to the body is on nothing at all, so it goes to the selected tab.
  function rescueCenterFocus(container) {
    if (hostMode !== 'center' || !isOpen) return;
    const active = document.activeElement;
    // The window itself counts as nowhere: syncCenterStart parks focus there when the
    // start screen's field leaves with its view.
    const nowhere = !active || active === document.body || active === document.documentElement ||
      active === container.querySelector('.osa-chat-window');
    const win = container.querySelector('.osa-chat-window');
    const gone = !nowhere && container.contains(active) && (
      !!active.closest('[inert]') || !isShown(active, win, new Map()) ||
      (activeTab === 'notebook' && active.matches('.osa-history-btn, .osa-settings-btn-open, .osa-reset-btn, .osa-center-notebook-btn')));
    if (nowhere || gone) focusActiveView(container);
  }

  // The dialog's Chat and Notebook tabs (#738), in its header, from the start and for as
  // long as the notebook can be opened (#743): the reader does not have to wait for a
  // reply to run code. A dialog with no notebook (no dataset, as under a Discover search's
  // "Ask a follow-up") keeps the header it always had, and the corner never shows them
  // (its tabs are the launcher's circles). They are the same two views the corner shows:
  // the tab only chooses which is up, so the notebook's frame and its Python session are
  // untouched by a switch.
  function syncCenterTabs(container) {
    const win = container.querySelector('.osa-chat-window');
    const tabs = container.querySelector('.osa-center-tabs');
    if (!win || !tabs) return;
    const show = hostMode === 'center' && container.classList.contains('osa-capsule') &&
      isNotebookAvailable();
    // Read before the row is hidden: a browser blurs a focused control that goes away, and
    // by the time the check below runs the focus is on the body.
    const hadFocus = tabs.contains(document.activeElement);
    tabs.hidden = !show;
    win.classList.toggle('osa-center-tabbed', show);
    for (const name of ['chat', 'notebook']) {
      const tab = tabs.querySelector(`.osa-center-tab-${name}`);
      const view = container.querySelector(`.osa-view-${name}`);
      const on = activeTab === name;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      if (view) {
        view.id = `osa-center-panel-${name}`;
        tab.setAttribute('aria-controls', view.id);
        // A tab panel only where there are tabs: the corner's views are plain regions.
        if (show) {
          view.setAttribute('role', 'tabpanel');
          view.setAttribute('aria-labelledby', tab.id);
        } else {
          view.removeAttribute('role');
          view.removeAttribute('aria-labelledby');
        }
      } else {
        tab.removeAttribute('aria-controls');
      }
    }
    // Tab can carry focus out of the notebook's frame only in the dialog, and only
    // there is the guard that catches it a stop; in the corner it would be a stray one.
    const chatTab = tabs.querySelector('.osa-center-tab-chat');
    chatTab.classList.toggle('osa-tab-unread', chatUnread);
    chatTab.querySelector('.osa-center-tab-unread').textContent = chatUnread ? ' (new reply)' : '';
    const guard = container.querySelector('.osa-nb-guard');
    if (guard) guard.tabIndex = hostMode === 'center' ? 0 : -1;
    // A tab row that goes away (the page left a dataset with a notebook) must not take
    // the focus with it, into an inert page.
    if (!show && isOpen && hadFocus) focusActiveView(container);
  }

  // A reply that ends while the reader is on another tab (the Notebook tab, with the chat
  // view inert): the chat's own live regions are inside that view, so a screen reader hears
  // nothing from them, and nothing on the page says the reply came. The tab announcer is in
  // the header, outside the views, and says it; the dialog's Chat tab gets a dot and "new
  // reply" in its name until the chat is opened.
  let chatUnread = false;
  function noteUnreadReply(container) {
    if (!isOpen || !container.classList.contains('osa-capsule') || activeTab === 'chat') return;
    chatUnread = true;
    const announcer = container.querySelector('.osa-tab-announcer');
    if (announcer) {
      const text = 'The assistant has replied. Open the Chat tab to read it.';
      // A second reply says the same words: a live region only speaks a change.
      announcer.textContent = '';
      setTimeout(() => { if (chatUnread) announcer.textContent = text; }, 0);
    }
    syncCenterTabs(container);
  }

  function clearUnreadReply(container) {
    if (!chatUnread) return;
    chatUnread = false;
    const announcer = container.querySelector('.osa-tab-announcer');
    if (announcer) announcer.textContent = '';
    syncCenterTabs(container);
  }

  function bindCenterTabs(container) {
    const tabs = container.querySelector('.osa-center-tabs');
    if (!tabs) return;
    const pick = (name, focus) => {
      if (name === 'notebook' && !isNotebookAvailable()) return;
      if (activeTab !== name) setTab(container, name);
      if (focus) tabs.querySelector(`.osa-center-tab-${name}`).focus();
    };
    for (const name of ['chat', 'notebook']) {
      tabs.querySelector(`.osa-center-tab-${name}`).addEventListener('click', () => pick(name, false));
    }
    // Arrow keys move between the tabs and open the one they land on, Home and End go
    // to the first and the last; the unselected tab is out of the Tab order, as in the
    // pattern for tabs, so Tab goes past the pair in one press.
    tabs.addEventListener('keydown', (event) => {
      const names = { ArrowLeft: 'chat', ArrowRight: 'notebook', Home: 'chat', End: 'notebook' };
      const name = names[event.key];
      if (!name || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      pick(name, true);
    });
  }

  // Focus Tab carries out of the notebook's frame lands on the guard that follows it in
  // the notebook's view. The frame is another origin, so its keys never reach the
  // dialog's own handler and the page behind the dialog is inert: without the guard the
  // next stop is the browser's own controls. The guard hands focus to the dialog's first
  // stop, the selected tab, which puts Close and the tabs within reach. (Shift+Tab out of
  // the frame needs no help: the stop before the frame is the dialog's own.)
  function guardNotebookFrame(view) {
    const guard = view.querySelector('.osa-nb-guard');
    if (!guard) return;
    guard.addEventListener('focus', () => {
      if (hostMode !== 'center') return;
      const container = view.closest('.osa-chat-widget');
      const win = container && container.querySelector('.osa-chat-window');
      if (!win) return;
      const stops = focusablesIn(win);
      (stops[0] || win).focus();
    });
  }

  // An iframe is a stop like any control; once focus is inside one, its keys stay in
  // the frame and never reach the dialog's handler, so the notebook's frame is the one
  // place Tab can leave: the guard after it (see guardNotebookFrame) takes the focus
  // Tab carries out of the frame and gives it back to the dialog.
  const FOCUSABLE_SELECTOR = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, [contenteditable]:not([contenteditable="false"]), [tabindex]';

  // Whether `node` can be seen: neither it nor an ancestor up to `scope` is hidden or not
  // displayed. `seen` remembers the answer for each node during one pass.
  function isShown(node, scope, seen) {
    if (!node || node === scope.parentElement) return true;
    if (seen.has(node)) return seen.get(node);
    let shown = !node.hidden;
    if (shown) {
      try {
        const style = window.getComputedStyle(node);
        shown = style.display !== 'none' && style.visibility !== 'hidden';
      } catch (e) {
        shown = true;
      }
    }
    shown = shown && isShown(node.parentElement, scope, seen);
    seen.set(node, shown);
    return shown;
  }

  function focusablesIn(scope) {
    const seen = new Map();
    return [...scope.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => {
      if (el.disabled || el.hasAttribute('data-osa-guard') || el.closest('[inert]')) return false;
      const tabindex = el.getAttribute('tabindex');
      if (tabindex !== null && Number(tabindex) < 0) return false;
      return isShown(el, scope, seen);
    });
  }

  // Tab and Shift+Tab wrap inside the dialog, or inside what is laid over it (a settings
  // panel, the History sheet). The page behind is inert, so the wrap is what keeps focus
  // from leaving for the browser's own controls.
  function trapTab(container, event) {
    const win = container.querySelector('.osa-chat-window');
    const overlays = [...win.querySelectorAll('.osa-settings-overlay.open')];
    const scope = overlays.length ? overlays[overlays.length - 1] : (historyOpen ? historySheet(container) : win);
    if (!scope) return;
    const list = focusablesIn(scope);
    const active = document.activeElement;
    if (list.length === 0) {
      event.preventDefault();
      win.focus();
      return;
    }
    const at = list.indexOf(active);
    if (at === -1 && active && scope.contains(active) && active !== scope) return;
    if (event.shiftKey) {
      if (at <= 0) {
        event.preventDefault();
        list[list.length - 1].focus();
      }
    } else if (at === -1 || at === list.length - 1) {
      event.preventDefault();
      list[0].focus();
    }
  }

  // Escape closes what is on top first: the History sheet, then a settings or feedback
  // panel, and only then docks. (The sheet's own handler, which sees the key first when
  // focus is inside the widget, stops it reaching this one.)
  function handleCenterKey(container, event) {
    if (event.defaultPrevented) return;
    if (event.key === 'Tab') {
      trapTab(container, event);
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (historyOpen) {
      closeHistory(container);
      return;
    }
    const overlays = [...container.querySelectorAll('.osa-settings-overlay.open')];
    if (overlays.length) {
      const top = overlays[overlays.length - 1];
      if (top.classList.contains('osa-privacy-overlay')) closePrivacy(container);
      else if (top.classList.contains('osa-feedback-overlay')) closeFeedback(container);
      else closeSettings(container);
      return;
    }
    dockCenter(container);
  }

  // --- The center-stage dialog's header and start screen (boards C2 and C3) ---

  // Every string the community sends is drawn as text, and held to the limits the server
  // holds it to, so a config that is wrong (an older deploy, a page's own setConfig) is
  // refused here too.
  const CENTER_START_MAX_CARDS = 3;
  function boundedText(value, max) {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text && text.length <= max ? text : null;
  }

  function validCenterStart(raw) {
    const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const cards = Array.isArray(source.capabilities) ? source.capabilities : [];
    const capabilities = cards.slice(0, CENTER_START_MAX_CARDS)
      .map((card) => (card && typeof card === 'object'
        ? { title: boundedText(card.title, 40), text: boundedText(card.text, 160) }
        : null))
      .filter((card) => card && card.title && card.text);
    return { capabilities, note: boundedText(source.note, 300) };
  }

  // The docs link: an https address with a host and no credentials, or nothing. It goes
  // into an anchor on someone else's page, so nothing else gets that far.
  function validAnalysisDocs(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = boundedText(raw.title, 80);
    const address = boundedText(raw.url, 500);
    if (!title || !address) return null;
    try {
      const url = new URL(address);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return null;
      return { title, url: url.href };
    } catch (e) {
      return null;
    }
  }

  function docsAnchor(className, docs, text) {
    const link = document.createElement('a');
    link.className = className;
    link.href = docs.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = text;
    const hint = document.createElement('span');
    hint.className = 'osa-sr-only';
    hint.textContent = ' (opens in a new tab)';
    link.appendChild(hint);
    return link;
  }

  // The dialog's name for a screen reader, and the line under the AI Mode pill.
  function syncCenterHeader(container) {
    const win = container.querySelector('.osa-chat-window');
    const context = container.querySelector('.osa-center-context');
    if (!win || !context) return;
    context.textContent = '';
    if (currentDataset) {
      const id = document.createElement('code');
      id.textContent = currentDataset.id;
      context.appendChild(id);
      if (currentDataset.title) context.appendChild(document.createTextNode(` · ${currentDataset.title}`));
    } else {
      context.textContent = CONFIG.title;
    }
    if (hostMode === 'center') {
      win.setAttribute('aria-label', currentDataset ? `AI Mode for ${currentDataset.id}` : 'AI Mode');
    }
  }

  // The start screen's words that depend on the community and the dataset: the heading,
  // the field, the cards, the footer, and the docs link in Settings. Drawn from CONFIG
  // as it is now, so it is called again when the config or the dataset changes.
  function renderCenterStart(container) {
    const start = container.querySelector('.osa-center-start');
    if (!start) return;
    start.querySelector('.osa-center-heading').textContent = currentDataset
      ? 'What would you like to know about this dataset?'
      : 'What would you like to know?';
    start.querySelector('.osa-sr-only').textContent = currentDataset ? `Ask about ${currentDataset.id}` : 'Ask a question';
    start.querySelector('.osa-center-input').placeholder = CONFIG.placeholder;

    const copy = validCenterStart(CONFIG.centerStart);
    const docs = validAnalysisDocs(CONFIG.analysisDocs);
    const cards = start.querySelector('.osa-center-cards');
    cards.textContent = '';
    for (const card of copy.capabilities) {
      const el = document.createElement('div');
      el.className = 'osa-center-card';
      const title = document.createElement('div');
      title.className = 'osa-center-card-title';
      title.textContent = card.title;
      const text = document.createElement('div');
      text.className = 'osa-center-card-text';
      text.textContent = card.text;
      el.append(title, text);
      cards.appendChild(el);
    }

    const footer = start.querySelector('.osa-center-footer');
    footer.textContent = '';
    if (copy.note) {
      const note = document.createElement('span');
      note.className = 'osa-center-note';
      note.textContent = copy.note;
      footer.appendChild(note);
    }
    if (docs) footer.appendChild(docsAnchor('osa-center-docs-link', docs, 'How it works'));
    footer.hidden = !copy.note && !docs;
    const win = container.querySelector('.osa-chat-window');
    if (win) win.classList.toggle('osa-center-has-note', !!copy.note);

    // A community with no docs page has no link in Settings either.
    container.querySelectorAll('.osa-docs-field').forEach((row) => row.remove());
    const body = container.querySelector('.osa-settings-body');
    if (docs && body) {
      const row = document.createElement('div');
      row.className = 'osa-settings-field osa-docs-field';
      const label = document.createElement('span');
      label.className = 'osa-settings-label';
      label.textContent = 'Learn more';
      row.append(label, docsAnchor('osa-docs-link', docs, docs.title));
      body.appendChild(row);
    }
    syncCenterHeader(container);
  }

  // The suggestion pills: what the chat's own suggestions show on an empty conversation.
  function fillCenterPills(container, shown) {
    const list = container.querySelector('.osa-center-pills');
    if (!list) return;
    list.textContent = '';
    if (!shown || shown.compact) return;
    for (const question of shown.questions) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'osa-center-suggestion';
      pill.textContent = question;
      list.appendChild(pill);
    }
  }

  // The start screen is for an empty conversation in the dialog; any message, and the
  // thread takes its place. The field it holds is the chat's own input, kept equal.
  function syncCenterStart(container) {
    const win = container.querySelector('.osa-chat-window');
    const start = win && win.querySelector('.osa-center-start');
    if (!start) return;
    const show = hostMode === 'center' && activeTab === 'chat' && chatIsEmpty() && !isLoading;
    const wasShown = !start.hidden;
    if (show === wasShown) return;
    start.hidden = !show;
    win.classList.toggle('osa-center-empty', show);
    if (show) {
      start.querySelector('.osa-center-input').value = container.querySelector('.osa-chat-input input').value;
    } else if (start.contains(document.activeElement)) {
      // The field that had focus is gone: the window holds it until the reply is done.
      win.focus();
    }
  }

  function bindCenterStage(container) {
    container.querySelector('.osa-center-dock-btn')?.addEventListener('click', () => dockCenter(container));
    bindCenterTabs(container);
    bindPlanRail(container);
    const field = container.querySelector('.osa-center-input');
    const main = container.querySelector('.osa-chat-input input');
    field?.addEventListener('input', () => { main.value = field.value; });
    container.querySelector('.osa-center-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      if (isLoading || !field.value.trim()) return;
      sendMessage(container, field.value).catch((error) => console.error('[OSA] send failed:', error));
      field.value = main.value;
    });
    container.querySelector('.osa-center-pills')?.addEventListener('click', (event) => {
      const pill = event.target && typeof event.target.closest === 'function' ? event.target.closest('.osa-center-suggestion') : null;
      if (pill) sendMessage(container, pill.textContent).catch((error) => console.error('[OSA] send failed:', error));
    });
  }
  // END host-api

  // BEGIN privacy-choices (#706). The footer's "Privacy choices" button and the small
  // dialog it opens: "Use this page for answers" (what the footer's checkbox was, under
  // the same storage key, so a reader's earlier choice carries over) and "Share usage
  // data" (new, on by default), and a link to the privacy page.
  //
  // The dialog is one more .osa-settings-overlay (so the center dialog's Tab trap already
  // scopes to it, and Escape closes it first, see handleCenterKey) with its own keydown,
  // because Settings and Feedback have no trap in the corner and this one is a modal there
  // as well: Tab and Shift+Tab wrap inside it, and Escape closes only it.
  const DEFAULT_PRIVACY_URL = 'https://docs.osc.earth/osa/privacy/';
  const PRIVACY_URL_MAX = 500;
  // Runtime state of "Share usage data". True until the reader says otherwise.
  let shareUsageEnabled = true;
  // Storage keys whose last save failed, so the in-memory choice outranks what is stored.
  const unsavedChoices = new Set();

  // nemar.org's opt-out symbol (PrivacyChoicesIcon.astro), copied as it is: the 30:14
  // proportions and the fixed #fff and #06f are what make it recognizable, so it is
  // never themed. Decorative: the text beside it names the control.
  const PRIVACY_ICON_HTML = '<svg class="osa-privacy-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 14" width="30" height="14" aria-hidden="true" focusable="false">'
    + '<path fill="#fff" fill-rule="evenodd" clip-rule="evenodd" d="M7.4 12.8h6.8l3.1-11.6H7.4C4.2 1.2 1.6 3.8 1.6 7s2.6 5.8 5.8 5.8z"></path>'
    + '<path fill="#06f" fill-rule="evenodd" clip-rule="evenodd" d="M22.6 0H7.4C3.5 0 .4 3.1.4 7s3.1 7 7 7h15.2c3.9 0 7-3.1 7-7s-3.1-7-7-7zM1.6 7c0-3.2 2.6-5.8 5.8-5.8h9.9l-3.1 11.6H7.4C4.2 12.8 1.6 10.2 1.6 7z"></path>'
    + '<path fill="#fff" d="M24.6 4c.2.2.2.6 0 .8L22.5 7l2.2 2.2c.2.2.2.6 0 .8-.2.2-.6.2-.8 0l-2.2-2.2L19.5 10c-.2.2-.6.2-.8 0-.2-.2-.2-.6 0-.8L20.8 7l-2.2-2.2c-.2-.2-.2-.6 0-.8.2-.2.6-.2.8 0l2.2 2.2L23.8 4c.2-.2.6-.2.8 0z"></path>'
    + '<path fill="#06f" d="M12.7 4.1c.2.2.3.6.1.8L8.6 9.8c-.1.1-.2.2-.3.2-.2.1-.5.1-.7-.1L5.4 7.7c-.2-.2-.2-.6 0-.8.2-.2.6-.2.8 0L8 8.6l3.8-4.5c.2-.2.6-.2.9 0z"></path>'
    + '</svg>';

  function privacyChoicesButtonHtml() {
    return `<button type="button" class="osa-privacy-btn" aria-haspopup="dialog">${PRIVACY_ICON_HTML}<span>Privacy choices</span></button>`;
  }

  function privacyOverlayHtml() {
    return `
        <div class="osa-settings-overlay osa-privacy-overlay" tabindex="-1">
        <div class="osa-settings-modal osa-privacy-modal" role="dialog" aria-modal="true" aria-labelledby="osa-privacy-title">
          <div class="osa-settings-header">
            <h3 class="osa-settings-title" id="osa-privacy-title">Privacy choices</h3>
            <button type="button" class="osa-settings-close-btn osa-privacy-close-btn" aria-label="Close privacy choices">
              ${ICONS.close}
            </button>
          </div>
          <div class="osa-settings-body osa-privacy-body">
            <div class="osa-privacy-field osa-privacy-page-field">
              <div class="osa-privacy-row">
                <input type="checkbox" id="osa-privacy-page" aria-describedby="osa-privacy-page-hint" />
                <label for="osa-privacy-page">Use this page for answers</label>
              </div>
              <span class="osa-settings-hint" id="osa-privacy-page-hint">
                Sends this page's address and title, so answers can be about what you are viewing. The dataset a page names is still sent.
              </span>
            </div>
            <div class="osa-privacy-field osa-privacy-usage-field">
              <div class="osa-privacy-row">
                <input type="checkbox" id="osa-privacy-usage" aria-describedby="osa-privacy-usage-hint" />
                <label for="osa-privacy-usage">Share usage data</label>
              </div>
              <span class="osa-settings-hint" id="osa-privacy-usage-hint">
                Lets the maintainers group your requests into conversations and see which tools ran. Off, the usage log keeps only counts and costs, and your conversation is not traced. Feedback you send is still received, but is not attached to a trace.
              </span>
            </div>
            <p class="osa-settings-hint osa-privacy-save-note" role="status"></p>
            <div class="osa-privacy-links"></div>
          </div>
        </div>
      </div>`;
  }

  // The privacy page's address: an https URL with a host and no credentials, or the
  // platform's own page. It goes into an anchor on someone else's page, so whatever the
  // community config (or a page's setConfig) sent is checked here too.
  function validPrivacyUrl(raw) {
    if (typeof raw !== 'string') return DEFAULT_PRIVACY_URL;
    const address = raw.trim();
    if (!address || address.length > PRIVACY_URL_MAX || /\s/.test(address)) return DEFAULT_PRIVACY_URL;
    try {
      const url = new URL(address);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return DEFAULT_PRIVACY_URL;
      return url.href;
    } catch (e) {
      return DEFAULT_PRIVACY_URL;
    }
  }

  function loadShareUsagePreference() {
    shareUsageEnabled = CONFIG.shareUsageDefaultEnabled;
    syncPrivacyChoices();
  }

  // Save the choice; false when the browser would not keep it.
  function saveShareUsagePreference() {
    try {
      localStorage.setItem(CONFIG.shareUsageStorageKey, shareUsageEnabled.toString());
      unsavedChoices.delete(CONFIG.shareUsageStorageKey);
      return true;
    } catch (e) {
      console.warn('Could not save usage sharing preference:', e);
      unsavedChoices.add(CONFIG.shareUsageStorageKey);
      return false;
    }
  }

  // The stored value of a boolean choice, or null when there is none or storage will not
  // answer (the choice already in memory then stands).
  function storedChoice(key) {
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? null : saved === 'true';
    } catch (e) {
      return null;
    }
  }

  // Take the saved choices as the truth, so a choice made in another tab, a pop-out or a
  // notebook tab applies to this widget too, and not only after it reloads. Called when a
  // request or feedback is built and when the dialog opens; it returns nothing and changes
  // only what storage actually holds.
  function syncPrivacyChoices() {
    // A choice whose last save failed is this page's own, newer than anything stored.
    const usage = unsavedChoices.has(CONFIG.shareUsageStorageKey) ? null : storedChoice(CONFIG.shareUsageStorageKey);
    if (usage !== null) shareUsageEnabled = usage;
    if (CONFIG.allowPageContext && !unsavedChoices.has(CONFIG.pageContextStorageKey)) {
      const page = storedChoice(CONFIG.pageContextStorageKey);
      if (page !== null) pageContextEnabled = page;
    }
  }

  // What a request says about the choice: nothing while usage is shared (the default, and
  // what an older server expects), `share_usage: false` once it is not.
  function usageRequestFields() {
    syncPrivacyChoices();
    return shareUsageEnabled ? {} : { share_usage: false };
  }

  // Say so in the dialog while any choice could not be saved: it holds until the page
  // reloads and then goes back to the default, which for usage sharing is sharing. The note
  // follows every unsaved choice, not the last save, so one choice saving cleanly does not
  // hide another that did not.
  function showPrivacySaveNote(container) {
    const note = privacyOverlay(container)?.querySelector('.osa-privacy-save-note');
    if (!note) return;
    note.textContent = unsavedChoices.size === 0
      ? ''
      : 'Your choice could not be saved in this browser. It applies until you reload this page, then goes back to the default.';
  }

  function privacyOverlay(container) {
    return container.querySelector('.osa-privacy-overlay');
  }

  function openPrivacy(container) {
    // Not from a closed window, and not twice.
    if (!isOpen) return;
    const overlay = privacyOverlay(container);
    if (!overlay || overlay.classList.contains('open')) return;
    syncPrivacyChoices();
    const pageBox = overlay.querySelector('#osa-privacy-page');
    const usageBox = overlay.querySelector('#osa-privacy-usage');
    showPrivacySaveNote(container);
    pageBox.checked = CONFIG.allowPageContext && pageContextEnabled;
    usageBox.checked = shareUsageEnabled;
    // A community that turns page context off has no choice to make about it.
    overlay.querySelector('.osa-privacy-page-field').hidden = !CONFIG.allowPageContext;
    const links = overlay.querySelector('.osa-privacy-links');
    links.textContent = '';
    links.appendChild(docsAnchor('osa-privacy-link', { url: validPrivacyUrl(CONFIG.privacyUrl) }, 'Privacy policy'));
    overlay.classList.add('open');
    (CONFIG.allowPageContext ? pageBox : usageBox).focus();
  }

  // Close the dialog; focus goes back to the button that opened it, unless the caller is
  // closing the whole window (`restoreFocus` false).
  function closePrivacy(container, { restoreFocus = true } = {}) {
    const overlay = privacyOverlay(container);
    if (!overlay || !overlay.classList.contains('open')) return;
    overlay.classList.remove('open');
    if (!restoreFocus) return;
    const button = container.querySelector('.osa-privacy-btn');
    if (button) button.focus();
  }

  // Tab and Shift+Tab stay inside the dialog, and Escape closes it and nothing else: the
  // key stops here, so neither the center dialog's handler nor a host page's sees it.
  function privacyKeydown(container, event) {
    const overlay = privacyOverlay(container);
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePrivacy(container);
      return;
    }
    if (event.key !== 'Tab') return;
    const list = focusablesIn(overlay);
    if (list.length === 0) {
      event.preventDefault();
      overlay.focus();
      return;
    }
    const at = list.indexOf(document.activeElement);
    if (event.shiftKey && at <= 0) {
      event.preventDefault();
      list[list.length - 1].focus();
    } else if (!event.shiftKey && (at === -1 || at === list.length - 1)) {
      event.preventDefault();
      list[0].focus();
    }
  }

  function bindPrivacyChoices(container) {
    const overlay = privacyOverlay(container);
    if (!overlay) return;
    container.querySelector('.osa-privacy-btn')?.addEventListener('click', () => openPrivacy(container));
    overlay.querySelector('.osa-privacy-close-btn')?.addEventListener('click', () => closePrivacy(container));
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) closePrivacy(container);
    });
    overlay.addEventListener('keydown', (event) => privacyKeydown(container, event));
    overlay.querySelector('#osa-privacy-page')?.addEventListener('change', (event) => {
      pageContextEnabled = event.target.checked;
      savePageContextPreference();
      showPrivacySaveNote(container);
    });
    overlay.querySelector('#osa-privacy-usage')?.addEventListener('change', (event) => {
      shareUsageEnabled = event.target.checked;
      saveShareUsagePreference();
      showPrivacySaveNote(container);
    });
  }
  // END privacy-choices

  // BEGIN plan-rail (E6.1, #701; board C3). What the center-stage dialog adds beside the
  // conversation: the plan rail, and "Continue in notebook" in its header. Both read the
  // conversation the thread already shows, so docking redraws nothing: the rail is
  // inserted before the thread and removed again, and the thread's own nodes are never
  // moved. The rows come from OSARuntime.planRail (frontend/osa-plan-rail.js), which
  // reads the plan the way the progress strip does. The run mode is shown, not offered:
  // it goes to the model once, in the plan's decision, and there is no way to change it
  // afterwards.
  const PLAN_RAIL_ICONS = Object.freeze({
    done: RUN_ICONS.ok,
    failed: RUN_ICONS.failed,
    stopped: RUN_ICONS.stopped,
    current: '<span class="osa-plan-rail-dot osa-plan-rail-dot-current"></span>',
    pending: '<span class="osa-plan-rail-dot"></span>',
  });

  // What each rail on screen was last drawn from, so an unchanged rail is left alone.
  const planRailDrawn = new WeakMap();

  // What the rail shows now, or null: only in the center dialog, only with the runtime
  // that carries the rail's logic, and only for a plan worth following.
  function planRailModel() {
    if (hostMode !== 'center' || !runtimeApi || !runtimeApi.plan || !runtimeApi.planRail) return null;
    try {
      return runtimeApi.planRail.planRailOf(messages, { active: planReplyActive() });
    } catch (error) {
      console.error('[OSA] Could not read the plan for the rail:', error);
      return null;
    }
  }

  function planRailHtml(model, memoryLabel) {
    const rows = model.rows.map((row) => {
      const icon = `<span class="osa-plan-rail-icon" aria-hidden="true">${PLAN_RAIL_ICONS[row.state] || PLAN_RAIL_ICONS.pending}</span>`;
      const content = `${icon}<span class="osa-sr-only">${escapeHtml(row.label)}: </span><span class="osa-plan-rail-title">${escapeHtml(row.title)}</span>`;
      // A step that has run has a card to go to; the others are only said.
      const body = row.hasCard
        ? `<button type="button" class="osa-plan-rail-step" data-plan-rail-step="${escapeHtml(String(row.n))}">${content}</button>`
        : `<span class="osa-plan-rail-step">${content}</span>`;
      return `<li class="osa-plan-rail-row osa-plan-rail-${escapeHtml(row.state)}"${row.state === 'current' ? ' aria-current="step"' : ''}>${body}</li>`;
    }).join('');
    const memory = memoryLabel
      ? `<div class="osa-plan-rail-memory">Memory budget ${escapeHtml(memoryLabel)} <span aria-hidden="true">·</span> <button type="button" class="osa-plan-rail-change" aria-label="Change memory budget">change</button></div>`
      : '';
    return `<p class="osa-plan-rail-heading">${escapeHtml(model.heading)}</p>
        <ol class="osa-plan-rail-list" role="list">${rows}</ol>
        <div class="osa-plan-rail-foot">
          <div class="osa-plan-rail-mode"><span class="osa-sr-only">Run mode: </span>${escapeHtml(model.modeLabel)}</div>
          ${memory}
        </div>`;
  }

  // Draw the rail for the conversation on screen, or take it away. Cheap when nothing it
  // shows has changed, and a control in it that has focus keeps it across a redraw.
  function syncPlanRail(container) {
    const win = container.querySelector('.osa-chat-window');
    const thread = win && win.querySelector('.osa-chat-messages');
    if (!thread || !thread.parentElement) return;
    const model = planRailModel();
    let rail = win.querySelector('.osa-plan-rail');
    if (!model) {
      if (rail) rail.remove();
      win.classList.remove('osa-center-has-rail');
      return;
    }
    win.classList.add('osa-center-has-rail');
    // The budget is named only where Settings has the field to change it.
    const memoryLabel = browserTools ? memorySizeLabel(normalizeMemoryBudget(userSettings.memoryBudgetMb)) : '';
    const key = JSON.stringify([model, memoryLabel]);
    if (!rail) {
      rail = document.createElement('aside');
      rail.className = 'osa-plan-rail';
      rail.setAttribute('aria-label', 'Plan');
      // Focus goes here when the strip it stands for is hidden: see renderPlanChrome.
      rail.setAttribute('tabindex', '-1');
    }
    // Beside the thread, before it: the header, the rail, the thread, the input.
    if (rail.nextElementSibling !== thread) thread.parentElement.insertBefore(rail, thread);
    if (planRailDrawn.get(rail) === key) return;
    const active = document.activeElement;
    const kept = active && rail.contains(active) && active.getAttribute
      ? (active.getAttribute('data-plan-rail-step') || (active.classList.contains('osa-plan-rail-change') ? 'change' : null))
      : null;
    rail.innerHTML = planRailHtml(model, memoryLabel);
    planRailDrawn.set(rail, key);
    if (kept !== null) {
      const again = kept === 'change'
        ? rail.querySelector('.osa-plan-rail-change')
        : [...rail.querySelectorAll('[data-plan-rail-step]')].find((button) => button.getAttribute('data-plan-rail-step') === kept);
      if (again) again.focus();
    }
  }

  // A row with a run card takes the reader to that card, which is focused so a screen
  // reader says what it is. A step that was tried twice has two; the newest is the one
  // that stands. Nothing here touches the address: a link to "#s3" would.
  function goToPlanStep(container, step) {
    const thread = container.querySelector('.osa-chat-messages');
    if (!thread) return;
    const runCards = [...thread.querySelectorAll('.osa-run-card[data-plan-step]')];
    const cards = runCards.filter((el) => el.getAttribute('data-plan-step') === String(step));
    // A row drawn as a button always has an effect: when its card is not in the thread
    // (a run mirrored into an open local editor has none), the newest card, or the thread.
    const card = cards.length ? cards[cards.length - 1] : (runCards.length ? runCards[runCards.length - 1] : thread);
    if (!card.hasAttribute('tabindex')) card.setAttribute('tabindex', '-1');
    if (typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    card.focus({ preventScroll: true });
  }

  // "change": Settings, with the focus on the memory choices.
  function openPlanRailMemory(container) {
    openSettings(container);
    const choice = container.querySelector('.osa-memory-radio:checked') || container.querySelector('.osa-memory-radio');
    if (choice) choice.focus();
  }

  function bindPlanRail(container) {
    const win = container.querySelector('.osa-chat-window');
    if (!win) return;
    // The rail is made and thrown away as the dialog is docked and raised, so the
    // listeners are on the window, which stays.
    win.addEventListener('click', (event) => {
      const target = event.target && typeof event.target.closest === 'function' ? event.target.closest('.osa-plan-rail button') : null;
      if (!target) return;
      if (target.classList.contains('osa-plan-rail-change')) openPlanRailMemory(container);
      else if (target.hasAttribute('data-plan-rail-step')) goToPlanStep(container, target.getAttribute('data-plan-rail-step'));
    });
    // The run mode on a draft plan's card changes what the rail says until it is decided.
    win.addEventListener('change', (event) => {
      if (event.target && event.target.getAttribute && event.target.getAttribute('data-plan-field') === 'mode') syncPlanRail(container);
    });
    container.querySelector('.osa-center-notebook-btn')?.addEventListener('click', () => continueFromCenterHeader(container));
  }

  // The header's Continue in notebook: in the dialog only, and only when the reply card
  // would offer it too: a notebook for this dataset's page, nothing in the way, and a run
  // that succeeded in the chat. Disabled while an import (or a reply) is in progress.
  function centerNotebookOffer() {
    if (hostMode !== 'center') return null;
    const conversation = activeConversationRecord();
    const datasetId = conversationDatasetId(conversation);
    if (!datasetId || !hasSuccessfulRun(conversation)) return null;
    const state = notebookContinueState(datasetId);
    if (!state.offered || state.reason) return null;
    return { id: conversation.id, busy: notebookEntry.importing.has(conversation.id) };
  }

  function syncCenterNotebook(container) {
    const button = container.querySelector('.osa-center-notebook-btn');
    if (!button) return;
    const offer = centerNotebookOffer();
    button.hidden = !offer;
    button.disabled = !!offer && (offer.busy || isLoading);
    if (offer && offer.busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  }

  // The same path as the card's button: the chat's code is built again (a run may have
  // been added), and runNotebookImport sends it. The import opens the notebook tab, in the
  // dialog (#738): the dialog stays modal, with the Chat and Notebook tabs in its header.
  function continueFromCenterHeader(container) {
    const offer = centerNotebookOffer();
    if (!offer || offer.busy || isLoading) return;
    const conversation = activeConversationRecord();
    const built = buildConversationCode(conversation);
    if (built.error) {
      showError(container, built.error);
      return;
    }
    runNotebookImport(offer.id, built).then((result) => {
      // A failure leaves focus nowhere (the button was disabled while it waited); the
      // card under the reply says why, and the button is there to try again.
      const failed = !result || !(result.ok || result.path);
      const active = document.activeElement;
      const live = document.querySelector('.osa-chat-widget .osa-center-notebook-btn');
      if (failed && live && !live.hidden && !live.disabled && (!active || active === document.body)) live.focus();
    });
  }
  // END plan-rail

  // Expose configuration for customization
  window.OSAChatWidget = {
    setConfig: function(options) {
      const opts = { ...options };
      // Validate communityId if provided
      if (opts.communityId && !isValidCommunityId(opts.communityId)) {
        console.error('[OSA] Invalid communityId:', opts.communityId);
        return;
      }
      // The notebook site's base URL (#436): validated and normalized here so an
      // invalid value is dropped on its own, rather than aborting the whole call
      // the way an invalid communityId does.
      if ('notebookUrl' in opts) {
        const normalized = normalizeNotebookUrl(opts.notebookUrl);
        if (normalized) {
          opts.notebookUrl = normalized;
        } else {
          console.warn('[OSA] Invalid notebookUrl, ignoring:', opts.notebookUrl);
          delete opts.notebookUrl;
        }
      }
      if ('colorScheme' in opts && !isValidColorScheme(opts.colorScheme)) {
        warnInvalidColorScheme('colorScheme', opts.colorScheme, COLOR_SCHEMES);
        delete opts.colorScheme;
      }
      // As for the launcher keys below: undefined is not a value (a wrapper passing along a
      // setting it does not have), and null puts the setting back to its default, over the
      // community's. Any other value outside the three modes is refused here, so the
      // community's own value still applies.
      if ('expand' in opts) {
        if (opts.expand === undefined) {
          delete opts.expand;
        } else if (opts.expand === null) {
          opts.expand = 'popout';
        } else if (!EXPAND_MODES.includes(opts.expand)) {
          warnInvalidExpand('expand', opts.expand);
          delete opts.expand;
        }
      }
      // A launcher setting a page gets wrong is refused here, so the community's own value
      // still applies: a key the page sets outranks the community's, and a wrong one would
      // otherwise lock it out. undefined is not a value (a wrapper passing along a setting
      // it does not have); null is one, and puts the setting back to its default.
      for (const [, key] of LAUNCHER_GEOMETRY_KEYS) {
        if (!(key in opts)) continue;
        const value = opts[key];
        const rule = LAUNCHER_SETTING_RULES[key];
        if (value === undefined) {
          delete opts[key];
        } else if (value !== null && !rule.ok(value)) {
          warnInvalidLauncherValue(key, value, rule.expected, 'setConfig');
          delete opts[key];
        }
      }
      // Track which keys the embedder explicitly set (before auto-derivation)
      for (const key of Object.keys(opts)) {
        _userSetKeys.add(key);
      }
      // Auto-derive storageKey from communityId if communityId changed but storageKey wasn't explicitly set
      if (opts.communityId && !opts.storageKey) {
        opts.storageKey = `osa-chat-history-${opts.communityId}`;
      }
      Object.assign(CONFIG, opts);
      if ('colorScheme' in opts) applyColorSchemeEverywhere();
      if ('expand' in opts) {
        // A pop-out window the reader opened is closed when the host moves expand off 'popout':
        // the window and the center-stage dialog would otherwise show one conversation. An
        // unsent draft typed into the window goes with it.
        if (CONFIG.expand !== 'popout' && chatPopup && !chatPopup.closed) chatPopup.close();
        const container = document.querySelector('.osa-chat-widget');
        if (container) syncExpandButton(container);
      }
      // A page that moves or resizes the launcher after init() sees it at once.
      if (LAUNCHER_GEOMETRY_KEYS.some(([, key]) => key in opts)) {
        const container = document.querySelector('.osa-chat-widget');
        if (container) applyLauncherGeometry(container);
      }
    },
    // The reader's light or dark choice on the host page (#469): 'light', 'dark', or
    // 'auto' (follow the device). Outranks the community's color_scheme, may be
    // called before or after init(), and reaches an open pop-out too.
    setColorScheme: function(value) {
      if (!isValidColorScheme(value)) {
        warnInvalidColorScheme('colorScheme', value, COLOR_SCHEMES);
        return;
      }
      _userSetKeys.add('colorScheme');
      CONFIG.colorScheme = value;
      applyColorSchemeEverywhere();
    },
    getConfig: function() {
      return { ...CONFIG };
    },
    // The dataset on screen (#436): null (no dataset, or not known yet) or
    // {id, zarr, subject, task} (#477). May be called before init(); see applySetDataset.
    setDataset: function(value) {
      applySetDataset(value);
    },
    // Whether this page can run the assistant's code, and if not, why:
    // {state: 'off' | 'loading' | 'ready' | 'unavailable', reason, detail?, runtime}.
    // `state` is the bundle/controller WIRING, not Pyodide itself: `runtime` is
    // Pyodide's own boot state ('idle' | 'booting' | 'ready' | 'failed' |
    // 'terminated', from PyodideRuntime.state / RUNTIME_STATE in osa-runtime.js),
    // null until `state` is 'ready' (no PyodideRuntime instance exists before
    // then). A community configured with preload_on: 'first_message' or
    // 'widget_open' can show `runtime: 'booting'` well before any Run gate; a
    // 'first_run' community stays 'idle' until the model actually asks to run
    // code. For an embedder checking their page's policy, and for support.
    getBrowserRuntimeStatus: function() {
      return browserRuntimeStatus();
    },
    // The host page's controls (E6.1, #701). A call made before init() is kept and runs,
    // in order, once the widget is built; a bad one warns and does nothing.
    // open({mode}?): show the window, as 'corner' (the default) or 'center' (the dialog).
    open: function(options) {
      const mode = modeOption('open', options);
      if (mode === null) return;
      hostDo(() => hostOpen(mode));
    },
    close: function() {
      hostDo(hostClose);
    },
    // ask(text, {mode}?): open the window and send `text` as if it were typed. Refused,
    // with a warning, for empty text or while a reply is loading.
    ask: function(text, options) {
      if (typeof text !== 'string' || !text.trim()) {
        hostWarn('ask', 'the question must be a non-empty string, ignoring:', text);
        return;
      }
      const mode = modeOption('ask', options);
      if (mode === null) return;
      hostDo(() => hostAsk(text, mode));
    },
    // seed(text, {mode}?): open the window with `text` (Markdown, at most
    // RESEED_TURN_MAX_CHARS characters) as the assistant's first message. Sends nothing.
    // Refused, with a warning, for empty text or while a reply is loading.
    seed: function(text, options) {
      if (typeof text !== 'string' || !text.trim()) {
        hostWarn('seed', 'the text must be a non-empty string, ignoring:', text);
        return;
      }
      // The stored and sent text is the trimmed one, so that is what the limit counts.
      const trimmedLength = text.trim().length;
      if (trimmedLength > RESEED_TURN_MAX_CHARS) {
        hostWarn('seed', `the text must be at most ${RESEED_TURN_MAX_CHARS} characters, ignoring a text of`, trimmedLength);
        return;
      }
      const mode = modeOption('seed', options);
      if (mode === null) return;
      hostDo(() => hostSeed(text, mode));
    },
    // setMode('corner' | 'center'): dock or undock the window. No effect in a pop-out.
    setMode: function(mode) {
      if (!HOST_MODES.includes(mode)) {
        hostWarn('setMode', `mode must be one of ${HOST_MODES.join(', ')}, ignoring:`, mode);
        return;
      }
      hostDo(() => hostSetMode(mode));
    },
    // on(event, handler): 'open' {mode}, 'close' {}, 'modechange' {mode}, 'send' {text}.
    // Returns a function that stops listening.
    on: hostOn,
    // Manually initialize the widget (use with data-no-auto-init on the script tag)
    init: function() {
      if (!initialized) {
        initialized = true;
        init();
      }
    }
  };

  // Keep the state reducer testable without exposing it in normal embeds.
  if (window.__OSA_TEST__) {
    window.OSAChatWidget.__center = { focusables: focusablesIn };
    window.OSAChatWidget.__firstPaint = {
      setWait(ms) {
        LAUNCHER_WAIT_MS = ms;
      },
      waiting: () => launcherWaiting,
    };
    window.OSAChatWidget.__applyDoneEvent = applyDoneEvent;
    window.OSAChatWidget.__usage = {
      format: (usage) => { const clean = cleanUsage(usage); return clean ? formatUsage(clean) : null; },
      add: addUsage,
      clean: cleanUsage,
    };
    // The settings in memory, as the next request would read them (a copy).
    window.OSAChatWidget.__settings = { get: () => ({ ...userSettings }) };
    // How long a streamed request may be silent, for a test that cannot wait a minute.
    window.OSAChatWidget.__idle = {
      set: (ms, toolMs = ms * 2) => { requestIdleMs = ms; requestToolMs = toolMs; },
    };
    // How long a resend waits for a fresh Turnstile token, for a test that cannot wait 10 s.
    window.OSAChatWidget.__turnstileWait = { set: (ms) => { turnstileRefreshWaitMs = ms; } };
    window.OSAChatWidget.__reveal = {
      fencedRanges,
      nextRevealEnd,
      createReveal,
      REVEAL_LAG_MS,
      REVEAL_MIN_CPS,
      REVEAL_TICK_MS,
      REVEAL_DRAIN_MAX_MS,
    };
    window.OSAChatWidget.__migrateLegacyCitationMarkers = migrateLegacyCitationMarkers;
    window.OSAChatWidget.__isSameResponseMessage = isSameResponseMessage;
    window.OSAChatWidget.__notebook = {
      // The notebook tab's own state (#470), read-only, and its two timeouts.
      state: () => ({
        ...notebookEmbed, frame: undefined, loadTimer: undefined, readyTimer: undefined,
        outbox: [...notebookEmbed.outbox], requests: notebookEmbed.requests.size
      }),
      // What the notebook card and the History item call, through runNotebookImport
      // (E4.3); exposed so the import's own suite can drive it directly.
      importNotebookToTab,
      setTimeouts: (afterLoadMs, totalMs) => {
        NOTEBOOK_AFTER_LOAD_MS = afterLoadMs;
        NOTEBOOK_TOTAL_MS = totalMs;
      },
      // How long a request waits for its answer: most of them, and Run all.
      setRequestTimeouts: (requestMs, runAllMs) => {
        NOTEBOOK_REQUEST_MS = requestMs;
        NOTEBOOK_RUN_ALL_MS = runAllMs;
      },
    };
    window.OSAChatWidget.__browser = {
      MAX_BROWSER_RUNS_PER_REPLY,
      EXECUTION_FIELD_LIMITS,
      EXECUTION_LABELS,
      answerToolRequest,
      composeReply,
      continueBrowserReply,
      declaredClientToolsWithin,
      executionRecord,
      executionsHtml,
      fillPersistentError,
      injectStyles,
      handleStreamingResponse,
      loadRuntimeBundle,
      normalizePersistedExecutions,
      postResume,
      runtimeBundleUrl,
      toolPanelHtml,
      declaredClientTools,
      withPlanTool,
      PLAN_STORAGE_LIMITS,
      PLAN_STATUS_LABELS,
      formatStepElapsed,
      normalizePersistedPlan,
      planCardHtml,
      setUpBrowserTools,
      getBrowserTools: () => browserTools,
      getBrowserRuntime: () => browserRuntime,
      // A test builds its own ClientToolController/PyodideRuntime pair over
      // the real test worker (test-workers/executing.js, the same one
      // test-controller.js drives directly) and swaps it in here, so a
      // click on Run or Stop exercises the real controller without booting
      // real Pyodide. setUpBrowserTools()'s own pair (real Pyodide, never
      // booted by these tests) is still what sets runtimeApi.
      setBrowserTools: (tools) => { browserTools = tools; },
      setBrowserRuntime: (runtime) => { browserRuntime = runtime; },
      getConfig: () => CONFIG,
      getToolActivity: () => toolActivity,
      setToolActivity: (activity) => { toolActivity = activity; },
      onRuntimeProgress,
      onRuntimeStateChange,
      runningActivity,
      getMessages: () => messages,
      setMessages: (list) => { messages = list; },
      setLoading: (value) => { isLoading = value; },
      // The reply being paced onto the screen, as the stream sets it (-1 for none).
      setRevealingIndex: (index) => { revealingIndex = index; },
      // The Settings workspace panel (#433): workspaceStore is normally
      // set only by setUpBrowserTools once a runtime bundle loads, which
      // needs IndexedDB behind it to mean anything; a test sets it directly
      // to exercise the panel's own logic against a REAL WorkspaceStore
      // (genuinely unavailable under happy-dom, exactly as it is genuinely
      // unavailable under Bun -- see test-controller.js's own comment on
      // this) without booting a runtime at all.
      setWorkspaceStore: (store) => { workspaceStore = store; },
      formatWorkspaceBytes,
      refreshWorkspacePanel,
      downloadWorkspace,
      handleWorkspaceDeleteClick,
      closeSettings,
      // The editable re-run panel.
      localExecutionRecord,
      runEditedCode,
      runFileStem,
      setSaveFileRevokeMs: (ms) => { SAVE_FILE_REVOKE_MS = ms; },
      figureFileName,
      canRunLocalCode,
      localRunBlockedReason,
      renderMessages,
      saveHistory,
      loadHistory,
      hydrateFigures,
      // The conversation store (#654): the four functions E1.3 and E1.4 build on,
      // the pure store functions the format tests drive, and the active
      // conversation's identity.
      startConversation,
      listConversations,
      activateConversation,
      deleteConversation,
      clearAllConversations,
      getActiveConversation: () => (activeConversation ? { ...activeConversation } : null),
      conversationStore: {
        MAX_CONVERSATIONS,
        CONVERSATION_TITLE_LIMIT,
        newConversationId,
        conversationTitle,
        readConversationStore,
        mergeActiveConversation,
        trimConversations,
        evictOldestInactive,
      },
      // The History panel (E1.4): the pure helpers, and what is on screen.
      history: {
        conversationSummary,
        groupByDay,
        open: (container) => openHistory(container),
        close: (container) => closeHistory(container),
        isOpen: () => historyOpen,
        sync: (container) => syncHistoryAvailability(container),
      },
      getSessionId: () => sessionId,
      // Whether the server has confirmed the session in this page load (E1.6).
      getServerConfirmedAt: () => serverConfirmedAt,
      setServerConfirmedAt: (value) => { serverConfirmedAt = value; },
      setSessionId: (value) => { sessionId = value; },
      // The context switch (E1.3): the pure helpers.
      contextForPage,
      sameContext,
      pageContext,
      getPageContext,
    };
    // What a pending reply is doing (#538): the labels, and the clock the elapsed
    // time is read from, which a test turns by hand.
    window.OSAChatWidget.__activity = {
      classifyToolActivity,
      setClock: (clock) => {
        stopStatusTicker();
        statusClock = clock;
      },
      ticking: () => statusTicker !== null,
      state: () => ({
        activity: activity && { ...activity },
        toolsRunning,
        isLoading,
        isThinking,
      }),
    };
  }

  // Auto-init unless the script tag has data-no-auto-init attribute
  let initialized = false;
  const currentScript = document.currentScript;
  const noAutoInit = currentScript && currentScript.hasAttribute('data-no-auto-init');

  if (!noAutoInit) {
    function scheduleInit() {
      setTimeout(function() {
        if (!initialized) {
          initialized = true;
          init();
        }
      }, 0);
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', scheduleInit);
    } else {
      scheduleInit();
    }
  }
})();
