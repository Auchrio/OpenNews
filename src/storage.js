const STATE_KEY = "opennews.state.v1";

const defaultPreferences = () => ({
  sort: "newest",
  sourceFilter: "",
  search: "",
  dateStart: "",
  dateEnd: "",
  theme: "system",
  font: "system"
});

const defaultState = () => ({
  version: 1,
  sources: [],
  keys: [],
  prefs: defaultPreferences(),
  blockedSourceUrls: [],
  acceptedRecommendations: []
});

function normalizePreferences(prefs) {
  const normalized = { ...defaultPreferences(), ...(prefs || {}) };
  if (!prefs || !["system", "light", "dark"].includes(prefs.theme)) {
    normalized.theme = prefs && prefs.darkMode === true ? "dark" : "system";
  }
  delete normalized.darkMode;
  return normalized;
}

export function loadState() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STATE_KEY));
    if (!parsed || typeof parsed !== "object") return defaultState();
    return {
      ...defaultState(),
      ...parsed,
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      prefs: normalizePreferences(parsed.prefs),
      blockedSourceUrls: Array.isArray(parsed.blockedSourceUrls) ? parsed.blockedSourceUrls : [],
      acceptedRecommendations: Array.isArray(parsed.acceptedRecommendations) ? parsed.acceptedRecommendations : []
    };
  } catch (error) {
    return defaultState();
  }
}

export function saveState(state) {
  localStorage.setItem(STATE_KEY, JSON.stringify(state));
}

export function validateExport(value) {
  if (!value || typeof value !== "object" || value.format !== "opennews-export" || value.version !== 1) {
    throw new Error("This is not a supported OpenNews export.");
  }
  const state = value.state;
  if (!state || typeof state !== "object") throw new Error("The export does not contain valid state.");
  if (!Array.isArray(state.sources) || !Array.isArray(state.keys)) throw new Error("The export state is malformed.");
  return {
    version: 1,
    sources: state.sources.filter((source) => source && typeof source.url === "string").map((source) => ({
      url: source.url,
      title: typeof source.title === "string" ? source.title : source.url,
      enabled: source.enabled !== false,
      blocked: source.blocked === true,
      createdAt: typeof source.createdAt === "string" ? source.createdAt : new Date().toISOString()
    })),
    keys: state.keys.filter((key) => key && typeof key.scope === "string" && typeof key.value === "string"),
    prefs: normalizePreferences(state.prefs),
    blockedSourceUrls: Array.isArray(state.blockedSourceUrls) ? state.blockedSourceUrls : [],
    acceptedRecommendations: Array.isArray(state.acceptedRecommendations) ? state.acceptedRecommendations : []
  };
}

export function makeExport(state) {
  return {
    format: "opennews-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    state
  };
}
