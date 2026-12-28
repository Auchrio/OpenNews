import { loadState, saveState, makeExport, validateExport } from "./storage.js";
import { normalizeManifest, resolveManifestUrl } from "./manifest.js";
import { renderMarkdown } from "./markdown.js";
import { decryptEnvelope, decryptResource } from "./crypto.js";
import { getCachedManifest, setCachedManifest, getCachedPreview, setCachedPreview, prunePreviewCache } from "./cache.js";
import { createTaskPool } from "./tasks.js";

const PAGE_SIZE = 60;
const HYDRATION_CONCURRENCY = 4;
const MARKDOWN_PREVIEW_RANGE = 2048;
const HTML_PREVIEW_RANGE = 16384;

let state = loadState();
let loadedStories = [];
let storyIndex = new Map();
let loadedSources = new Map();
let sourceEntries = new Map();
let pendingKeyAction = null;
let pendingSourceRemovalUrls = [];
let pendingRecommendationSourceUrl = "";
let htmlStorySession = 0;
let htmlStoryCleanup = null;
let htmlReaderReturn = null;
let keyIndex = new Map();
let refreshGeneration = 0;
let refreshAbort = null;
let previewPool = createTaskPool(HYDRATION_CONCURRENCY);
let cardObserver = null;
let loadMoreObserver = null;
let activeSourcePageUrl = "";
let archiveLoadPromise = null;
let archivesLoadingAll = false;
const gridStates = new Map();

const el = (id) => document.getElementById(id);

const IMAGE_PLACEHOLDER_URL = new URL("../assets/placeholder-image.svg", import.meta.url).href;
const LOGO_PLACEHOLDER_URL = new URL("../assets/placeholder-logo.svg", import.meta.url).href;

function imagePlaceholderFor(image) {
  return image.classList.contains("source-logo-thumbnail") || image.classList.contains("source-profile-logo")
    ? LOGO_PLACEHOLDER_URL
    : IMAGE_PLACEHOLDER_URL;
}

function applyImageFallback(image) {
  const fallback = imagePlaceholderFor(image);
  image.classList.remove("image-loading");
  image.classList.add("image-error");
  if (image.src !== fallback) image.src = fallback;
}

function trackImage(image) {
  if (!image || image.dataset.imageTracked === "1") return;
  image.dataset.imageTracked = "1";
  image.addEventListener("load", () => {
    if (image.classList.contains("image-error")) return;
    image.classList.remove("image-loading");
  });
  image.addEventListener("error", () => {
    if (image.src === imagePlaceholderFor(image)) return;
    applyImageFallback(image);
  });
  if (!image.getAttribute("src") || !image.complete) return;
  if (image.naturalWidth > 0) image.classList.remove("image-loading");
  else applyImageFallback(image);
}

function trackImages(root) {
  root.querySelectorAll("img").forEach((image) => {
    image.classList.add("image-loading");
    trackImage(image);
  });
}

function rebuildKeyIndex() {
  keyIndex = new Map();
  for (const item of state.keys) {
    if (item && typeof item.scope === "string" && typeof item.value === "string") keyIndex.set(item.scope, item.value);
  }
}

function findKey(scope) {
  return keyIndex.get(scope) || "";
}

function rememberKey(scope, value, { save = true } = {}) {
  if (!scope || typeof value !== "string" || !value) return;
  if (keyIndex.get(scope) === value) return;
  keyIndex.set(scope, value);
  state.keys = state.keys.filter((item) => item.scope !== scope);
  state.keys.push({ scope, value, createdAt: new Date().toISOString(), format: "opennews-aes-gcm-v1" });
  if (save) saveState(state);
}

async function readResponseText(response, limitBytes) {
  if (!response.body || typeof response.body.getReader !== "function") return response.text();
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let completed = false;
  try {
    while (total < limitBytes) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || !value.length) continue;
      const remaining = limitBytes - total;
      const chunk = value.length > remaining ? value.subarray(0, remaining) : value;
      chunks.push(chunk);
      total += chunk.length;
      if (total >= limitBytes) break;
    }
  } finally {
    if (!completed) reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(combined);
}

async function fetchText(url, { rangeBytes = 0, signal } = {}) {
  const options = { signal };
  if (rangeBytes > 0) options.headers = { Range: `bytes=0-${rangeBytes - 1}` };
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Could not load ${url} (${response.status})`);
  if (rangeBytes <= 0) return response.text();
  return readResponseText(response, rangeBytes);
}

function setStatus(id, message, isError = false) {
  const node = el(id);
  node.textContent = message;
  node.classList.toggle("error", isError);
}

function formatLoadTime(milliseconds) {
  if (milliseconds < 1000) return `${Math.max(1, Math.round(milliseconds))} ms`;
  return `${(milliseconds / 1000).toFixed(2)} s`;
}

function applyAppearance() {
  const theme = ["system", "light", "dark"].includes(state.prefs.theme) ? state.prefs.theme : "system";
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const darkMode = theme === "dark" || (theme === "system" && prefersDark);
  const font = ["system", "sans", "serif", "mono"].includes(state.prefs.font) ? state.prefs.font : "system";
  document.body.dataset.theme = darkMode ? "dark" : "light";
  document.body.dataset.font = font;
  el("dark-mode-toggle").checked = darkMode;
  el("font-selection").value = font;
}

async function loadVersion() {
  try {
    const response = await fetch(new URL("../version.json", import.meta.url));
    if (!response.ok) throw new Error(`Version metadata request failed (${response.status}).`);
    const metadata = await response.json();
    if (typeof metadata.version !== "string" || !metadata.version.trim()) {
      throw new Error("Version metadata must include a version string.");
    }
    const repository = new URL(metadata.repository);
    if (repository.protocol !== "https:" || repository.hostname !== "github.com") {
      throw new Error("Version metadata must link to an HTTPS GitHub repository.");
    }
    el("app-version").textContent = `v${metadata.version.trim()}`;
    el("version-link").href = repository.toString();
    el("version-link").setAttribute("aria-label", `OpenNews version ${metadata.version.trim()} repository`);
    el("version-link").hidden = false;
  } catch (error) {
    el("version-status").textContent = "Version unavailable";
  }
}

function showView(name) {
  document.querySelectorAll(".view").forEach((view) => view.classList.remove("is-active"));
  const view = el(`${name}-view`);
  if (view) view.classList.add("is-active");
  window.scrollTo({ top: 0, behavior: "smooth" });
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]);
}

function keyScope(url) {
  return `story:${url}`;
}

function sourceKeyScope(url) {
  return `source:${url}`;
}

async function openKeyDialog(description, scope, action) {
  el("key-description").textContent = description;
  el("key-input").value = "";
  pendingKeyAction = { scope, action };
  el("key-dialog").showModal();
  el("key-input").focus();
}

el("key-form").addEventListener("submit", async (event) => {
  const submitter = event.submitter;
  if (!submitter || submitter.value !== "unlock") {
    pendingKeyAction = null;
    return;
  }
  event.preventDefault();
  const password = el("key-input").value;
  if (!pendingKeyAction) return;
  const { scope, action } = pendingKeyAction;
  rememberKey(scope, password);
  pendingKeyAction = null;
  el("key-dialog").close();
  await action(password);
});

function parseManifestJson(contents) {
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error("The source contains invalid JSON.");
  }
}

async function parseManifestText(source, text) {
  const manifestUrl = source.url;
  let manifest = parseManifestJson(text);
  if (manifest && manifest.format === "opennews-aes-gcm-v1") {
    const decrypted = await tryDecryptText(text, { link: manifestUrl, key: "" }, manifestUrl);
    manifest = parseManifestJson(decrypted);
  }
  const baseUrl = source.inlineJson ? window.location.href : manifestUrl;
  const normalized = normalizeManifest(manifest, baseUrl);
  return { ...normalized, inlineJson: Boolean(source.inlineJson) };
}

async function parseArchiveText(source, archiveUrl, text) {
  let value = parseManifestJson(text);
  if (value && value.format === "opennews-aes-gcm-v1") {
    const decrypted = await tryDecryptText(text, { link: archiveUrl, key: "" }, source.url);
    value = parseManifestJson(decrypted);
  }
  const manifest = Array.isArray(value) ? { stories: value } : value;
  return normalizeManifest(manifest, archiveUrl).stories;
}

async function loadArchiveSource(source, archiveUrl, signal) {
  const cached = await getCachedManifest(archiveUrl);
  if (cached) {
    try {
      return await parseArchiveText(source, archiveUrl, cached.text);
    } catch (error) {
      if (error.message === "KEY_REQUIRED") throw error;
    }
  }
  const response = await fetch(archiveUrl, { signal });
  if (!response.ok) throw new Error(`Could not load archive (${response.status})`);
  const text = await response.text();
  const stories = await parseArchiveText(source, archiveUrl, text);
  setCachedManifest(archiveUrl, {
    text,
    etag: response.headers.get("ETag") || "",
    lastModified: response.headers.get("Last-Modified") || "",
    fetchedAt: Date.now()
  }).catch(() => {});
  return stories;
}

async function loadSourceWithCache(source, generation, signal) {
  if (source.inlineJson) {
    const result = await parseManifestText(source, source.inlineJson);
    if (generation !== refreshGeneration) return;
    applySourceEntry(source, result);
    return;
  }
  const manifestUrl = source.url;
  let cached = null;
  try {
    cached = await getCachedManifest(manifestUrl);
  } catch (error) {
    cached = null;
  }
  let cachedResult = null;
  if (cached) {
    try {
      cachedResult = await parseManifestText(source, cached.text);
    } catch (error) {
      if (error.message === "KEY_REQUIRED") throw error;
      cachedResult = null;
    }
  }
  if (cachedResult) {
    if (generation !== refreshGeneration) return;
    applySourceEntry(source, cachedResult, { fromCache: true });
  }
  const headers = {};
  if (cachedResult && cached && cached.etag) headers["If-None-Match"] = cached.etag;
  if (cachedResult && cached && cached.lastModified) headers["If-Modified-Since"] = cached.lastModified;
  let response;
  try {
    response = await fetch(manifestUrl, { headers, signal });
  } catch (error) {
    if (signal.aborted) return;
    if (cachedResult) return;
    throw error;
  }
  if (response.status === 304) {
    if (cachedResult) return;
    throw new Error("Could not load source (304)");
  }
  if (!response.ok) {
    if (cachedResult) return;
    throw new Error(`Could not load source (${response.status})`);
  }
  const text = await response.text();
  if (generation !== refreshGeneration) return;
  const etag = response.headers.get("ETag") || "";
  const lastModified = response.headers.get("Last-Modified") || "";
  if (cachedResult && cached && cached.text === text) {
    setCachedManifest(manifestUrl, { text, etag, lastModified, fetchedAt: Date.now() }).catch(() => {});
    return;
  }
  const result = await parseManifestText(source, text);
  if (generation !== refreshGeneration) return;
  setCachedManifest(manifestUrl, { text, etag, lastModified, fetchedAt: Date.now() }).catch(() => {});
  applySourceEntry(source, result);
}

async function tryDecryptText(text, story, sourceUrl) {
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new Error("The story is marked as encrypted but uses an unsupported payload.");
  }
  const scopes = [keyScope(story.link), sourceKeyScope(sourceUrl)];
  for (const scope of scopes) {
    const stored = findKey(scope);
    if (!stored) continue;
    try {
      return await decryptEnvelope(stored, envelope);
    } catch (error) {
      // Try the next key scope.
    }
  }
  if (story.key) {
    try {
      return await decryptEnvelope(story.key, envelope);
    } catch (error) {
      // The manifest key is incorrect; prompt the user.
    }
  }
  throw new Error("KEY_REQUIRED");
}

async function decryptStoryResource(envelope, story, sourceUrl) {
  const scopes = [keyScope(story.link), sourceKeyScope(sourceUrl)];
  for (const scope of scopes) {
    const password = findKey(scope);
    if (!password) continue;
    try {
      return await decryptResource(password, envelope);
    } catch (error) {
      // Try the next key scope.
    }
  }
  if (story.key) {
    try {
      return await decryptResource(story.key, envelope);
    } catch (error) {
      // The manifest key is incorrect; request a key from the user.
    }
  }
  throw new Error("KEY_REQUIRED");
}

function resourceMediaType(envelope, url) {
  if (typeof envelope.mediaType === "string" && envelope.mediaType.startsWith("image/")) return envelope.mediaType;
  const path = new URL(url).pathname.replace(/\.encrypted$/i, "").toLowerCase();
  const extension = path.slice(path.lastIndexOf(".") + 1);
  return ({
    avif: "image/avif",
    gif: "image/gif",
    jpeg: "image/jpeg",
    jpg: "image/jpeg",
    png: "image/png",
    svg: "image/svg+xml",
    webp: "image/webp"
  })[extension] || "application/octet-stream";
}

function isHtmlStory(story) {
  return story.isHtml === true || story.format === "html";
}

function htmlTextPreview(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, noscript, template").forEach((node) => node.remove());
  const plain = (doc.body ? doc.body.textContent : "").replace(/\s+/g, " ").trim();
  return plain.slice(0, 180) + (plain.length > 180 ? "..." : "");
}

function markdownTextPreview(text) {
  const plain = String(text || "").replace(/[#>*_`[\]()!-]/g, " ").replace(/\s+/g, " ").trim();
  return plain.slice(0, 180) + (plain.length > 180 ? "..." : "");
}

function encryptedStoryHasKey(story, sourceUrl) {
  return Boolean(story.key || findKey(keyScope(story.link)) || findKey(sourceKeyScope(sourceUrl)));
}

async function fetchDerivedPreview(story, signal) {
  if (story.preview) return story.preview;
  const htmlStory = isHtmlStory(story);
  const sourceUrl = story.sourceUrl || "";
  if (!story.encrypted) {
    const cached = await getCachedPreview(story.link);
    if (cached) {
      story.preview = cached;
      story.previewDerived = true;
      return cached;
    }
  }
  if (story.encrypted) {
    if (!encryptedStoryHasKey(story, sourceUrl)) {
      story.preview = "Encrypted story - decryption key required.";
      return story.preview;
    }
    const text = await fetchText(story.link, { signal });
    const decrypted = await tryDecryptText(text, story, sourceUrl);
    story.preview = htmlStory ? htmlTextPreview(decrypted) || "Open to read this story." : markdownTextPreview(decrypted) || "Open to read this story.";
    story.previewDerived = true;
    return story.preview;
  }
  const rangeBytes = htmlStory ? HTML_PREVIEW_RANGE : MARKDOWN_PREVIEW_RANGE;
  const text = await fetchText(story.link, { rangeBytes, signal });
  story.preview = htmlStory ? htmlTextPreview(text) || "Open to read this story." : markdownTextPreview(text) || "Open to read this story.";
  story.previewDerived = true;
  setCachedPreview(story.link, story.preview).catch(() => {});
  return story.preview;
}

async function loadEncryptedThumbnail(story, sourceUrl, signal) {
  const encryptedUrl = story.encryptedThumbnailUrl || (story.thumbnail && /\.encrypted(?:$|\?)/i.test(story.thumbnail) ? story.thumbnail : "");
  if (!encryptedUrl) return false;
  if (story.thumbnailDecrypted) return true;
  if (!encryptedStoryHasKey(story, sourceUrl)) return false;
  story.encryptedThumbnailUrl = encryptedUrl;
  const response = await fetch(encryptedUrl, { signal });
  if (!response.ok) throw new Error(`Could not load encrypted thumbnail (${response.status})`);
  const envelope = await response.json();
  try {
    const bytes = await decryptStoryResource(envelope, story, sourceUrl);
    story.thumbnail = URL.createObjectURL(new Blob([bytes], { type: resourceMediaType(envelope, encryptedUrl) }));
    story.thumbnailFromSource = false;
    story.thumbnailDecrypted = true;
    return true;
  } catch (error) {
    if (error.message !== "KEY_REQUIRED") throw error;
    return false;
  }
}

function sourceTitleFor(source, sourceInfo) {
  if (sourceInfo.title) return sourceInfo.title;
  if (source.title) return source.title;
  try {
    return new URL(source.url).hostname || "Source";
  } catch (error) {
    return "Source";
  }
}

function wrapStory(story, source, sourceInfo) {
  const encryptedThumbUrl = story.thumbnail && /\.encrypted(?:$|\?)/i.test(story.thumbnail) ? story.thumbnail : "";
  const thumbnailUrl = encryptedThumbUrl ? "" : story.thumbnail || "";
  const logo = sourceInfo.logo || "";
  return {
    ...story,
    sourceAuthor: story.sourceAuthor || sourceInfo.author || "",
    sourceKey: sourceInfo.key || story.sourceKey || "",
    ...(encryptedThumbUrl ? { encryptedThumbnailUrl: encryptedThumbUrl } : {}),
    articleUrl: story.sourceUrl || story.link,
    thumbnail: thumbnailUrl || logo,
    thumbnailFromSource: !thumbnailUrl && Boolean(logo),
    sourceUrl: source.url,
    sourceTitle: sourceTitleFor(source, sourceInfo),
    sourceLogo: logo
  };
}

function carryOverHydration(story, previous) {
  if (!previous) return;
  if (!story.preview && previous.previewDerived && previous.preview) {
    story.preview = previous.preview;
    story.previewDerived = true;
  }
  if (story.encryptedThumbnailUrl && previous.thumbnailDecrypted && previous.encryptedThumbnailUrl === story.encryptedThumbnailUrl) {
    story.thumbnail = previous.thumbnail;
    story.thumbnailFromSource = false;
    story.thumbnailDecrypted = true;
  }
}

function buildWrappedStories(entry, source, previousByLink = new Map(), { reuseExisting = false } = {}) {
  const seen = new Set();
  const wrapped = [];
  const rawStories = [...entry.baseStories, ...entry.archiveStories];
  for (const rawStory of rawStories) {
    if (!rawStory || !rawStory.link || seen.has(rawStory.link)) continue;
    seen.add(rawStory.link);
    const existing = previousByLink.get(rawStory.link);
    if (reuseExisting && existing) {
      wrapped.push(existing);
      continue;
    }
    const story = wrapStory(rawStory, source, entry.source);
    carryOverHydration(story, existing);
    wrapped.push(story);
  }
  return wrapped;
}

function rebuildLoadedStories() {
  loadedStories = [];
  for (const source of state.sources) {
    const entry = sourceEntries.get(source.url);
    if (!entry) continue;
    for (const story of entry.stories) loadedStories.push(story);
  }
  storyIndex = new Map();
  for (const story of loadedStories) {
    if (!storyIndex.has(story.link)) storyIndex.set(story.link, story);
  }
}

function applySourceEntry(source, result) {
  const previous = sourceEntries.get(source.url) || null;
  const previousByLink = new Map((previous ? previous.stories : []).map((story) => [story.link, story]));
  const archives = result.archives || [];
  const archivesUnchanged = Boolean(previous) && previous.archives.join("\n") === archives.join("\n");
  const entry = {
    source: result.source,
    inlineJson: Boolean(result.inlineJson),
    baseStories: result.stories,
    archiveStories: archivesUnchanged ? previous.archiveStories : [],
    archives,
    archiveIndex: archivesUnchanged ? previous.archiveIndex : 0,
    archiveErrors: archivesUnchanged ? previous.archiveErrors : [],
    stories: []
  };
  entry.stories = buildWrappedStories(entry, source, previousByLink);
  sourceEntries.set(source.url, entry);
  loadedSources.set(source.url, result.source);
  let stateChanged = false;
  if (result.source.title && source.title !== result.source.title) {
    source.title = result.source.title;
    stateChanged = true;
  }
  if (result.source.key) {
    const scope = sourceKeyScope(source.url);
    if (!findKey(scope)) {
      rememberKey(scope, result.source.key, { save: false });
      stateChanged = true;
    }
  }
  if (stateChanged) saveState(state);
  rebuildLoadedStories();
  renderSourceFilter();
  renderFeed();
  renderSources();
}

function getPendingArchiveGroups(scopeSourceUrl = "") {
  const groups = [];
  for (const source of state.sources) {
    if (scopeSourceUrl && source.url !== scopeSourceUrl) continue;
    if (source.enabled === false || source.blocked) continue;
    const entry = sourceEntries.get(source.url);
    if (!entry) continue;
    if (entry.archiveIndex < entry.archives.length) {
      groups.push({ source, entry, archiveUrl: entry.archives[entry.archiveIndex], archiveIndex: entry.archiveIndex });
    }
  }
  return groups;
}

function hasMoreArchives(scopeSourceUrl = "") {
  return getPendingArchiveGroups(scopeSourceUrl).length > 0;
}

function countPendingArchives(scopeSourceUrl = "") {
  let count = 0;
  for (const source of state.sources) {
    if (scopeSourceUrl && source.url !== scopeSourceUrl) continue;
    if (source.enabled === false || source.blocked) continue;
    const entry = sourceEntries.get(source.url);
    if (!entry) continue;
    count += Math.max(0, entry.archives.length - entry.archiveIndex);
  }
  return count;
}

async function loadNextArchives(scopeSourceUrl = "") {
  if (archiveLoadPromise) return archiveLoadPromise;
  const generation = refreshGeneration;
  archiveLoadPromise = (async () => {
    const groups = getPendingArchiveGroups(scopeSourceUrl);
    const outcome = { loadedAny: false, errors: [] };
    if (!groups.length) return outcome;
    await Promise.all(groups.map(async ({ source, entry, archiveUrl, archiveIndex }) => {
      if (generation !== refreshGeneration) return;
      if (sourceEntries.get(source.url) !== entry || entry.archiveIndex !== archiveIndex) return;
      entry.archiveIndex += 1;
      try {
        const stories = await loadArchiveSource(source, archiveUrl, refreshAbort ? refreshAbort.signal : undefined);
        if (generation !== refreshGeneration) return;
        if (sourceEntries.get(source.url) !== entry) return;
        entry.archiveStories = entry.archiveStories.concat(stories);
        const previousByLink = new Map(entry.stories.map((story) => [story.link, story]));
        entry.stories = buildWrappedStories(entry, source, previousByLink, { reuseExisting: true });
        outcome.loadedAny = true;
      } catch (error) {
        if (error.name === "AbortError" || generation !== refreshGeneration) return;
        entry.archiveErrors.push(`${archiveUrl}: ${error.message}`);
        outcome.errors.push(`${source.title || source.url}: could not load archived stories (${error.message})`);
        if (error.message === "KEY_REQUIRED" && !pendingKeyAction) {
          await openKeyDialog(`Enter the decryption key for archived stories from ${source.title || source.url}.`, sourceKeyScope(source.url), () => refreshFeed());
        }
      }
    }));
    if (generation !== refreshGeneration) return outcome;
    if (outcome.loadedAny) rebuildLoadedStories();
    return outcome;
  })().finally(() => {
    archiveLoadPromise = null;
  });
  return archiveLoadPromise;
}

function refreshViewsAfterStoriesChange({ feedLimit, sourceLimit } = {}) {
  renderSourceFilter();
  renderFeed(feedLimit != null ? { limit: feedLimit } : undefined);
  if (activeSourcePageUrl && document.querySelector("#source-view.is-active")) {
    renderSourcePageGrid(sourceLimit != null ? { limit: sourceLimit } : undefined);
  }
  renderSources();
}

async function loadAllArchives() {
  if (archivesLoadingAll) return;
  archivesLoadingAll = true;
  const generation = refreshGeneration;
  try {
    while (generation === refreshGeneration && hasMoreArchives()) {
      const pendingBefore = countPendingArchives("");
      const outcome = await loadNextArchives("");
      if (generation !== refreshGeneration) break;
      if (outcome.loadedAny) refreshViewsAfterStoriesChange();
      if (countPendingArchives("") >= pendingBefore) break;
    }
  } finally {
    archivesLoadingAll = false;
  }
}

async function refreshFeed() {
  const generation = ++refreshGeneration;
  if (refreshAbort) refreshAbort.abort();
  const controller = new AbortController();
  refreshAbort = controller;
  const signal = controller.signal;
  previewPool.clear();
  previewPool = createTaskPool(HYDRATION_CONCURRENCY);

  const startedAt = performance.now();
  setStatus("feed-status", "Loading sources...");
  loadedStories = [];
  storyIndex = new Map();
  loadedSources = new Map();
  sourceEntries = new Map();
  gridStates.delete("feed-grid");
  gridStates.delete("source-feed-grid");
  const enabled = state.sources.filter((source) => source.enabled !== false && !source.blocked);
  const sourceErrors = [];
  let done = 0;
  let keyDialogOpened = false;

  const tasks = enabled.map(async (source) => {
    try {
      await loadSourceWithCache(source, generation, signal);
    } catch (error) {
      if (generation !== refreshGeneration) return;
      if (error.name === "AbortError") return;
      if (error.message === "KEY_REQUIRED") {
        if (!keyDialogOpened) {
          keyDialogOpened = true;
          await openKeyDialog(`Enter the decryption key for ${source.title || source.url}.`, sourceKeyScope(source.url), () => refreshFeed());
        }
      } else {
        sourceErrors.push(`${source.title || source.url}: ${error.message}`);
      }
    } finally {
      done += 1;
      if (generation === refreshGeneration && done < enabled.length) {
        setStatus("feed-status", `Loading sources... (${done}/${enabled.length})`);
      }
    }
  });
  await Promise.allSettled(tasks);
  if (generation !== refreshGeneration) return;
  saveState(state);
  renderSourceFilter({ final: true });
  renderFeed();
  renderSources();
  const loadTime = formatLoadTime(performance.now() - startedAt);
  setStatus(
    "feed-status",
    sourceErrors.length
      ? `${loadedStories.length} story/stories loaded in ${loadTime}. ${sourceErrors.join(" ")}`
      : `${loadedStories.length} story/stories loaded in ${loadTime}.`,
    sourceErrors.length > 0
  );
  promptPendingRecommendations();
}

function renderSourceFilter({ final = false } = {}) {
  const select = el("source-filter");
  const current = state.prefs.sourceFilter || "";
  const options = [...new Map(loadedStories.map((story) => [story.sourceUrl, story.sourceTitle])).entries()];
  select.innerHTML = `<option value="">All sources</option>${options.map(([url, title]) =>
    `<option value="${escapeHtml(url)}">${escapeHtml(title)}</option>`
  ).join("")}`;
  const exists = options.some(([url]) => url === current);
  select.value = exists ? current : "";
  if (final && !exists) state.prefs.sourceFilter = "";
}

function renderFeed({ reset = false, limit } = {}) {
  let stories = [...loadedStories];
  if (state.prefs.sourceFilter) stories = stories.filter((story) => story.sourceUrl === state.prefs.sourceFilter);
  const query = (state.prefs.search || "").trim();
  if (query) stories = stories.filter((story) => storyMatchesSearch(story, query));
  const grid = el("feed-grid");
  const current = gridStates.get(grid.id);
  const effectiveLimit = reset ? PAGE_SIZE : (limit != null && limit > 0 ? limit : (current && current.limit > 0 ? current.limit : PAGE_SIZE));
  renderStoryGrid(grid, filterAndSortStories(stories), { limit: effectiveLimit, scope: "" });
}

function renderSourcePageGrid({ limit } = {}) {
  if (!activeSourcePageUrl) return;
  const grid = el("source-feed-grid");
  const current = gridStates.get(grid.id);
  const effectiveLimit = limit != null && limit > 0 ? limit : (current && current.limit > 0 ? current.limit : PAGE_SIZE);
  const stories = loadedStories.filter((story) => story.sourceUrl === activeSourcePageUrl);
  renderStoryGrid(grid, filterAndSortStories(stories), { limit: effectiveLimit, scope: activeSourcePageUrl });
}

function storyMatchesSearch(story, query) {
  const haystack = `${story.title || ""} ${story.preview || ""} ${story.sourceTitle || ""} ${story.author || ""} ${story.sourceAuthor || ""}`.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
}

function filterAndSortStories(stories) {
  let filtered = stories;
  if (state.prefs.dateStart) {
    const start = new Date(`${state.prefs.dateStart}T00:00:00`).getTime();
    filtered = filtered.filter((story) => story.time != null && story.time >= start);
  }
  if (state.prefs.dateEnd) {
    const end = new Date(`${state.prefs.dateEnd}T23:59:59`).getTime();
    filtered = filtered.filter((story) => story.time != null && story.time <= end);
  }
  return [...filtered].sort((a, b) => {
    const aHas = a.time != null;
    const bHas = b.time != null;
    if (!aHas && !bHas) return a.title.localeCompare(b.title);
    if (!aHas) return 1;
    if (!bHas) return -1;
    const result = b.time - a.time;
    return state.prefs.sort === "oldest" ? -result : result;
  });
}

function storyCardHtml(story) {
  const dateLabel = story.date ? (story.dateLabel || new Date(story.date).toLocaleDateString()) : "Undated";
  return `
    <article class="story-card${story.thumbnail ? " has-thumbnail" : ""}" data-story-card="${escapeHtml(story.link)}">
      ${story.thumbnail ? `<img class="story-card-image image-loading${story.thumbnailFromSource ? " source-logo-thumbnail" : ""}" src="${escapeHtml(story.thumbnail)}" alt="" loading="lazy" decoding="async">` : ""}
      <div class="story-card-body">
        <div class="story-meta">
          <a class="story-source-link" href="#source=${encodeURIComponent(story.sourceUrl)}">${escapeHtml(story.sourceTitle)}</a>
          <time datetime="${escapeHtml(story.date || "")}">${escapeHtml(dateLabel)}</time>
        </div>
        <h2><button class="story-link" type="button" data-story="${escapeHtml(story.link)}">${escapeHtml(story.title)}</button></h2>
        <p class="story-preview">${escapeHtml(story.preview || "")}</p>
      </div>
    </article>
  `;
}

function loadMoreButtonHtml(gridId, moreLocal, remaining) {
  const label = moreLocal ? `Load more stories (${remaining} more)` : "Load older stories";
  return `<div class="feed-load-more"><button class="link-button" type="button" data-load-more="${escapeHtml(gridId)}">${label}</button></div>`;
}

function unobserveGrid(grid) {
  grid.querySelectorAll("[data-observed]").forEach((node) => {
    if (cardObserver) cardObserver.unobserve(node);
    if (loadMoreObserver) loadMoreObserver.unobserve(node);
    delete node.dataset.observed;
  });
}

function observeGrid(grid) {
  grid.querySelectorAll(".story-card[data-story-card]").forEach((card) => {
    if (card.dataset.observed === "1") return;
    card.dataset.observed = "1";
    if (cardObserver) cardObserver.observe(card);
    else hydrateCard(card);
  });
  grid.querySelectorAll("[data-load-more]").forEach((button) => {
    if (button.dataset.observed === "1") return;
    button.dataset.observed = "1";
    if (loadMoreObserver) loadMoreObserver.observe(button);
  });
}

function renderStoryGrid(grid, stories, { limit = PAGE_SIZE, scope = "" } = {}) {
  unobserveGrid(grid);
  if (!stories.length) {
    if (hasMoreArchives(scope)) {
      gridStates.set(grid.id, { stories: [], limit: 0, scope, loading: false });
      grid.innerHTML = loadMoreButtonHtml(grid.id, false, 0);
      observeGrid(grid);
      return;
    }
    gridStates.delete(grid.id);
    grid.innerHTML = `<div class="panel"><h2>No stories to show</h2><p>Add a source or adjust the filters.</p></div>`;
    return;
  }
  const target = limit > 0 ? limit : PAGE_SIZE;
  const shown = Math.max(1, Math.min(target, stories.length));
  const moreLocal = shown < stories.length;
  const moreArchives = !moreLocal && hasMoreArchives(scope);
  const loadMore = (moreLocal || moreArchives) ? loadMoreButtonHtml(grid.id, moreLocal, stories.length - shown) : "";
  gridStates.set(grid.id, { stories, limit: shown, scope, loading: false });
  grid.innerHTML = stories.slice(0, shown).map(storyCardHtml).join("") + loadMore;
  trackImages(grid);
  observeGrid(grid);
}

async function hydrateCard(card) {
  const story = storyIndex.get(card.dataset.storyCard);
  if (!story || story.hydrating) return;
  if (story.preview && !story.encryptedThumbnailUrl) return;
  if (story.hydrated) return;
  story.hydrating = true;
  const signal = refreshAbort ? refreshAbort.signal : undefined;
  try {
    if (!story.preview) {
      try {
        await previewPool.run((taskSignal) => fetchDerivedPreview(story, taskSignal), signal);
      } catch (error) {
        if (error.name === "AbortError") return;
        story.preview = error.message === "KEY_REQUIRED"
          ? "Encrypted story - decryption key required."
          : "Open to read this story.";
      }
      updateStoryCard(story);
    }
    if (story.encryptedThumbnailUrl && !story.thumbnailDecrypted) {
      try {
        await previewPool.run((taskSignal) => loadEncryptedThumbnail(story, story.sourceUrl, taskSignal), signal);
      } catch (error) {
        if (error.name === "AbortError") return;
      }
      if (story.thumbnailDecrypted) updateStoryCard(story);
    }
    story.hydrated = true;
  } finally {
    story.hydrating = false;
  }
}

function updateStoryCard(story) {
  const cards = document.querySelectorAll(".story-card[data-story-card]");
  for (const card of cards) {
    if (card.dataset.storyCard !== story.link) continue;
    const preview = card.querySelector(".story-preview");
    if (preview && story.preview && preview.textContent !== story.preview) preview.textContent = story.preview;
    let image = card.querySelector(".story-card-image");
    if (story.thumbnail) {
      if (!image) {
        image = document.createElement("img");
        image.className = "story-card-image image-loading";
        image.alt = "";
        image.loading = "lazy";
        image.decoding = "async";
        card.classList.add("has-thumbnail");
        card.prepend(image);
        trackImage(image);
      }
      image.classList.toggle("source-logo-thumbnail", Boolean(story.thumbnailFromSource));
      if (image.getAttribute("src") !== story.thumbnail) {
        image.classList.remove("image-error");
        image.classList.add("image-loading");
        image.src = story.thumbnail;
      }
    } else if (image) {
      image.remove();
      card.classList.remove("has-thumbnail");
    }
  }
}

async function loadMoreStories(gridId) {
  const grid = el(gridId);
  const gridState = gridStates.get(gridId);
  if (!grid || !gridState) return;
  if (gridState.stories.length > gridState.limit) {
    const nextLimit = gridState.limit + PAGE_SIZE;
    if (gridId === "feed-grid") renderFeed({ limit: nextLimit });
    else renderSourcePageGrid({ limit: nextLimit });
    return;
  }
  if (gridState.loading) return;
  const scope = gridState.scope || "";
  if (!hasMoreArchives(scope)) return;
  gridState.loading = true;
  const button = grid.querySelector("[data-load-more]");
  if (button) {
    button.disabled = true;
    button.textContent = "Loading archived stories...";
  }
  const generation = refreshGeneration;
  const outcome = await loadNextArchives(scope);
  if (generation !== refreshGeneration) return;
  const nextLimit = gridState.limit + (outcome.loadedAny ? PAGE_SIZE : 0);
  refreshViewsAfterStoriesChange({
    feedLimit: gridId === "feed-grid" ? nextLimit : undefined,
    sourceLimit: gridId === "source-feed-grid" ? nextLimit : undefined
  });
  if (outcome.errors.length) setStatus("feed-status", outcome.errors.join(" "), true);
}

function storyHeading(story, author) {
  const thumbnail = story.thumbnail
    ? `<img class="story-hero image-loading" src="${escapeHtml(story.thumbnail)}" alt="${escapeHtml(`${story.title} thumbnail`)}">`
    : "";
  const sourcePage = `#source=${encodeURIComponent(story.sourceUrl)}`;
  return `${thumbnail}<h1 id="reader-title">${escapeHtml(story.title)}</h1><p class="story-byline"><span>By ${escapeHtml(author || "Author not specified")}</span><span aria-hidden="true">·</span><a href="${sourcePage}">${escapeHtml(story.sourceTitle)} source</a></p>`;
}

async function renderStoryContent(markdown, story) {
  const content = document.createElement("div");
  content.innerHTML = renderMarkdown(markdown, story.link);
  for (const image of content.querySelectorAll("img")) {
    const imageUrl = image.src;
    if (!/\.encrypted$/i.test(new URL(imageUrl).pathname)) continue;
    const response = await fetch(imageUrl);
    if (!response.ok) throw new Error(`Could not load encrypted story image (${response.status})`);
    const envelope = await response.json();
    const bytes = await decryptStoryResource(envelope, story, story.sourceUrl);
    image.src = URL.createObjectURL(new Blob([bytes], { type: resourceMediaType(envelope, imageUrl) }));
  }
  return content.innerHTML;
}

const URL_ATTRIBUTES = new Set([
  "href", "src", "xlink:href", "action", "formaction", "poster", "data",
  "background", "cite", "longdesc", "manifest", "srcset", "ping"
]);

function isJavascriptUrl(value) {
  const normalized = String(value || "").replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return normalized.startsWith("javascript:") || normalized.startsWith("vbscript:");
}

function parseSrcset(value) {
  const input = String(value || "");
  const items = [];
  let index = 0;
  const isSpace = (char) => /\s/.test(char);
  while (index < input.length) {
    while (index < input.length && (isSpace(input[index]) || input[index] === ",")) index++;
    if (index >= input.length) break;
    const urlStart = index;
    if (input.slice(index, index + 5).toLowerCase() === "data:") {
      index += 5;
      while (index < input.length && !isSpace(input[index]) && input[index] !== ",") index++;
      if (input[index] === ",") index++;
      while (index < input.length && !isSpace(input[index]) && input[index] !== ",") index++;
    } else {
      while (index < input.length && !isSpace(input[index]) && input[index] !== ",") index++;
    }
    const url = input.slice(urlStart, index);
    while (index < input.length && isSpace(input[index])) index++;
    const descriptorStart = index;
    while (index < input.length && input[index] !== ",") index++;
    const descriptor = input.slice(descriptorStart, index).trim();
    if (url) items.push({ url, descriptor });
  }
  return items;
}

function srcsetUrls(value) {
  return parseSrcset(value).map((item) => item.url);
}

function attributeHasJavascriptUrl(name, value) {
  if (!URL_ATTRIBUTES.has(name)) return false;
  if (name === "srcset") return srcsetUrls(value).some((url) => isJavascriptUrl(url));
  if (name === "ping") return String(value).split(/\s+/).some((url) => isJavascriptUrl(url));
  return isJavascriptUrl(value);
}

function isRelativeUrl(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return false;
  return !/^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

function cssNeedsBase(css) {
  for (const match of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
    if (isRelativeUrl(match[2])) return true;
  }
  for (const match of css.matchAll(/@import\s+(['"])([^'"]+)\1/gi)) {
    if (isRelativeUrl(match[2])) return true;
  }
  return false;
}

function documentNeedsBase(doc) {
  for (const element of doc.querySelectorAll("*")) {
    for (const attribute of element.attributes) {
      const name = attribute.name.toLowerCase();
      if (name === "src" || name === "poster" || name === "data" || name === "background" || name === "action" || name === "formaction") {
        if (isRelativeUrl(attribute.value)) return true;
      } else if (name === "href") {
        if (isRelativeUrl(attribute.value)) return true;
      } else if (name === "srcset") {
        if (srcsetUrls(attribute.value).some((url) => isRelativeUrl(url))) return true;
      } else if (name === "style" && cssNeedsBase(attribute.value)) {
        return true;
      }
    }
    if (element.tagName === "STYLE" && cssNeedsBase(element.textContent || "")) return true;
  }
  return false;
}

function stripActiveMarkup(doc) {
  doc.querySelectorAll("script").forEach((node) => node.remove());
  for (const element of doc.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on") || attributeHasJavascriptUrl(name, attribute.value)) {
        element.removeAttribute(attribute.name);
      }
    }
  }
}

function sanitizeHtmlDocument(html, storyUrl) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  stripActiveMarkup(doc);
  if (!doc.querySelector("base") && documentNeedsBase(doc)) {
    const base = doc.createElement("base");
    base.setAttribute("href", storyUrl);
    let head = doc.head;
    if (!head) {
      head = doc.createElement("head");
      doc.documentElement.prepend(head);
    }
    head.prepend(base);
  }
  return doc;
}

function serializeHtmlDocument(doc) {
  const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>` : "";
  return `${doctype}${doctype ? "\n" : ""}${doc.documentElement.outerHTML}`;
}

const READER_REMOVE_SELECTOR = [
  "script", "style", "link", "meta", "base", "title", "noscript", "template",
  "iframe", "object", "embed", "form", "button", "input", "select", "textarea",
  "nav", "header", "footer", "aside", "dialog", "[hidden]", "[aria-hidden=\"true\"]",
  "[role=\"navigation\"]", "[role=\"banner\"]", "[role=\"contentinfo\"]",
  "[role=\"complementary\"]", ".sf-hidden"
].join(",");

const READER_ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "data:", "blob:"]);

const HTML_READER_STYLES = `
:host { display: block; max-width: 100%; overflow-wrap: anywhere; }
* { box-sizing: border-box; }
img, video, svg, canvas { max-width: 100%; height: auto; }
figure { margin: 1.5em 0; }
figcaption { margin-top: .5em; color: var(--muted, #666); font-size: .9em; }
p, li { line-height: 1.75; }
a { color: var(--accent, #2a7ae2); }
h1, h2, h3, h4, h5, h6 { color: var(--ink, inherit); line-height: 1.25; margin: 1.4em 0 .5em; }
blockquote { margin-left: 0; padding-left: 16px; border-left: 4px solid var(--line, #e8e8e8); color: var(--muted, #666); }
pre { overflow-x: auto; padding: 12px; border-radius: 8px; background: var(--accent-soft, #f7f7f7); }
code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
table { display: block; max-width: 100%; overflow-x: auto; border-collapse: collapse; }
th, td { padding: 6px 10px; border: 1px solid var(--line, #e8e8e8); }
hr { border: 0; border-top: 1px solid var(--line, #e8e8e8); }
`;

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function resolveReaderUrl(value, baseUrl) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  try {
    const resolved = new URL(trimmed, baseUrl);
    return READER_ALLOWED_URL_PROTOCOLS.has(resolved.protocol) ? resolved.toString() : "";
  } catch (error) {
    return "";
  }
}

function rewriteSrcset(value, baseUrl) {
  return parseSrcset(value)
    .map(({ url, descriptor }) => {
      const resolved = resolveReaderUrl(url, baseUrl);
      if (!resolved) return "";
      return descriptor ? `${resolved} ${descriptor}` : resolved;
    })
    .filter(Boolean)
    .join(", ");
}

function cleanupReaderContent(root, story, baseUrl) {
  root.querySelectorAll(READER_REMOVE_SELECTOR).forEach((node) => node.remove());
  const titleKey = normalizeText(story.title);
  for (const heading of root.querySelectorAll("h1")) {
    const text = normalizeText(heading.textContent);
    if (!text || text === titleKey || text.includes(titleKey) || titleKey.includes(text)) heading.remove();
  }
  for (const picture of root.querySelectorAll("picture")) {
    const img = picture.querySelector("img");
    if (!img || img.getAttribute("src") || img.getAttribute("srcset")) continue;
    const source = picture.querySelector("source[srcset]");
    const candidate = source ? parseSrcset(source.getAttribute("srcset"))[0]?.url : "";
    if (candidate) img.setAttribute("src", candidate);
  }
  for (const img of root.querySelectorAll("img")) {
    let src = img.getAttribute("src");
    if (!src) {
      const lazy = img.getAttribute("data-src") || img.getAttribute("data-lazy-src") || img.getAttribute("data-original");
      const srcset = img.getAttribute("srcset");
      src = lazy || (srcset ? parseSrcset(srcset)[0]?.url : "") || "";
    }
    const resolved = resolveReaderUrl(src, baseUrl);
    if (!resolved) {
      img.remove();
      continue;
    }
    img.setAttribute("src", resolved);
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.setAttribute("loading", "lazy");
    img.setAttribute("decoding", "async");
  }
  for (const source of root.querySelectorAll("source")) {
    const srcset = source.getAttribute("srcset");
    const rewritten = srcset ? rewriteSrcset(srcset, baseUrl) : "";
    if (rewritten) source.setAttribute("srcset", rewritten);
    else source.remove();
    source.removeAttribute("sizes");
  }
  for (const element of root.querySelectorAll("[src], [poster]")) {
    for (const attr of ["src", "poster"]) {
      if (!element.hasAttribute(attr)) continue;
      if (element.tagName === "IMG" && attr === "src") continue;
      const resolved = resolveReaderUrl(element.getAttribute(attr), baseUrl);
      if (resolved) element.setAttribute(attr, resolved);
      else element.removeAttribute(attr);
    }
  }
  for (const link of root.querySelectorAll("a[href]")) {
    const resolved = resolveReaderUrl(link.getAttribute("href"), baseUrl);
    if (!resolved) {
      link.removeAttribute("href");
      continue;
    }
    link.setAttribute("href", resolved);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
  }
  for (const element of root.querySelectorAll("*")) {
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase();
      if (
        name === "class" || name === "id" || name === "style" ||
        name.startsWith("data-") || name.startsWith("aria-") ||
        name === "role" || name === "tabindex" || name === "contenteditable" ||
        name === "draggable" || name === "autoplay"
      ) {
        element.removeAttribute(attribute.name);
      }
    }
  }
  return root;
}

function extractReaderContent(doc, story) {
  const candidates = [];
  const articleBody = doc.querySelector('section[name="articleBody"], [data-testid="article-body"], [data-testid*="article-body"]');
  if (articleBody) candidates.push(articleBody);
  const articles = [...doc.querySelectorAll("article")].sort((a, b) => (b.textContent || "").length - (a.textContent || "").length);
  candidates.push(...articles);
  const main = doc.querySelector("main");
  if (main) candidates.push(main);
  candidates.push(doc.body);
  const container = candidates.find((node) => node && (node.textContent || "").trim().length > 0) || doc.body;
  if (!container) return "";
  const clone = container.cloneNode(true);
  cleanupReaderContent(clone, story, story.link);
  return clone.innerHTML.trim();
}

function renderHtmlReaderView(story, doc, returnView) {
  const reader = el("story-reader");
  const author = story.author || story.sourceAuthor || "";
  const content = extractReaderContent(doc, story);
  htmlReaderReturn = { returnView, sourceUrl: story.sourceUrl };
  showView("reader");
  reader.innerHTML = storyHeading(story, author);
  trackImages(reader);
  if (!content) {
    const sourceUrl = escapeHtml(story.articleUrl || story.sourceUrl || story.link);
    reader.insertAdjacentHTML("beforeend", `<p class="error">Could not extract readable content from this story.</p><p><a href="${sourceUrl}" target="_blank" rel="noopener noreferrer">View source</a></p>`);
    return;
  }
  const host = document.createElement("div");
  host.className = "story-reader-html";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = HTML_READER_STYLES;
  const body = document.createElement("div");
  body.innerHTML = content;
  shadow.append(style, body);
  reader.append(host);
}

function setHtmlStoryInert(inert) {
  for (const node of document.querySelectorAll(".topbar, .skip-link, #main")) {
    node.inert = inert;
  }
}

function teardownHtmlStory() {
  htmlStorySession += 1;
  if (htmlStoryCleanup) {
    const cleanup = htmlStoryCleanup;
    htmlStoryCleanup = null;
    cleanup();
  }
  const container = el("html-reader-container");
  if (container) container.replaceChildren();
  document.body.classList.remove("html-story-open");
  setHtmlStoryInert(false);
}

function closeHtmlStoryAndReturn(story, returnView) {
  teardownHtmlStory();
  if (returnView === "source-view" && story.sourceUrl) {
    const route = `#source=${encodeURIComponent(story.sourceUrl)}`;
    if (window.location.hash === route) openSourcePage(story.sourceUrl);
    else window.location.hash = route;
    return;
  }
  if (window.location.hash) window.location.hash = "";
  showView("feed");
}

function mountHtmlStory(story, blobUrl, session, reader, returnView, storyDoc) {
  const template = el("html-reader-template");
  const fragment = template.content.cloneNode(true);
  const frame = fragment.querySelector(".html-story-frame");
  const bean = fragment.querySelector(".html-story-bean");
  const backButton = fragment.querySelector(".html-story-bean-back");
  const readerButton = fragment.querySelector(".html-story-bean-reader");
  const sourceLink = fragment.querySelector(".html-story-bean-source");
  const sourceUrl = story.articleUrl || story.sourceUrl || story.link;
  frame.title = story.title || "Story";
  frame.setAttribute("sandbox", "allow-same-origin allow-popups allow-popups-to-escape-sandbox");
  sourceLink.href = sourceUrl;
  sourceLink.target = "_blank";
  sourceLink.rel = "noopener noreferrer";
  el("html-reader-container").replaceChildren(fragment);

  const cleanups = [];
  const listen = (target, type, handler, options) => {
    target.addEventListener(type, handler, options);
    cleanups.push(() => target.removeEventListener(type, handler, options));
  };
  let pointerY = null;
  let beanInteractive = false;
  let closed = false;

  const updateBean = () => {
    if (closed) return;
    const view = frame.contentWindow;
    const doc = frame.contentDocument;
    let scrollY = 0;
    if (view) scrollY = view.scrollY || view.pageYOffset || 0;
    if (!scrollY && doc) scrollY = doc.documentElement?.scrollTop || doc.body?.scrollTop || 0;
    const visible = beanInteractive || scrollY < 24 || (pointerY !== null && pointerY < 48);
    bean.classList.toggle("is-hidden", !visible);
  };

  const attachFrameListeners = () => {
    const view = frame.contentWindow;
    const doc = frame.contentDocument;
    if (!view || !doc) return;
    listen(view, "scroll", updateBean, { passive: true });
    listen(doc, "pointermove", (event) => {
      pointerY = event.clientY;
      updateBean();
    }, { passive: true });
    const clearPointer = () => {
      pointerY = null;
      updateBean();
    };
    listen(doc, "pointerleave", clearPointer);
    listen(doc.documentElement, "pointerleave", clearPointer);
    listen(doc.documentElement, "pointerenter", (event) => {
      pointerY = event.clientY;
      updateBean();
    });
  };

  listen(bean, "pointerenter", () => {
    beanInteractive = true;
    updateBean();
  });
  listen(bean, "pointerleave", () => {
    beanInteractive = false;
    updateBean();
  });
  listen(bean, "focusin", () => {
    beanInteractive = true;
    updateBean();
  });
  listen(bean, "focusout", (event) => {
    if (bean.contains(event.relatedTarget)) return;
    beanInteractive = false;
    updateBean();
  });
  listen(frame, "pointerleave", () => {
    pointerY = null;
    updateBean();
  });
  listen(backButton, "click", () => {
    if (closed) return;
    closed = true;
    closeHtmlStoryAndReturn(story, returnView);
  });
  listen(readerButton, "click", () => {
    if (closed || session !== htmlStorySession) return;
    closed = true;
    const readerRoute = `#story=${encodeURIComponent(story.link)}&reader=1`;
    if (window.location.hash !== readerRoute) history.replaceState(null, "", readerRoute);
    teardownHtmlStory();
    renderHtmlReaderView(story, storyDoc, returnView);
  });
  listen(frame, "load", () => {
    if (closed || session !== htmlStorySession) return;
    attachFrameListeners();
    reader.replaceChildren();
    document.body.classList.add("html-story-open");
    setHtmlStoryInert(true);
    updateBean();
  });

  htmlStoryCleanup = () => {
    cleanups.forEach((cleanup) => cleanup());
    URL.revokeObjectURL(blobUrl);
  };
  frame.src = blobUrl;
}

async function openHtmlStory(story, readerMode = false) {
  const activeView = document.querySelector(".view.is-active");
  const returnView = activeView ? activeView.id : "feed-view";
  teardownHtmlStory();
  const session = htmlStorySession;
  showView("reader");
  const reader = el("story-reader");
  const author = story.author || story.sourceAuthor || "";
  const sourceUrl = story.articleUrl || story.sourceUrl || story.link;
  reader.innerHTML = `${storyHeading(story, author)}<p role="status">Loading story...</p>`;
  trackImages(reader);

  const load = async () => {
    try {
      let text = await fetchText(story.link);
      if (story.encrypted) text = await tryDecryptText(text, story, story.sourceUrl);
      if (session !== htmlStorySession) return;
      const storyDoc = sanitizeHtmlDocument(text, story.link);
      if (readerMode) {
        renderHtmlReaderView(story, storyDoc, returnView);
        return;
      }
      const html = serializeHtmlDocument(storyDoc);
      const blobUrl = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      if (session !== htmlStorySession) {
        URL.revokeObjectURL(blobUrl);
        return;
      }
      mountHtmlStory(story, blobUrl, session, reader, returnView, storyDoc);
    } catch (error) {
      if (session !== htmlStorySession) return;
      if (error.message === "KEY_REQUIRED") {
        await openKeyDialog(`Enter the key for ${story.title}.`, keyScope(story.link), load);
      } else {
        const fallbackUrl = escapeHtml(sourceUrl);
        reader.innerHTML = `${storyHeading(story, author)}<p class="error">${escapeHtml(error.message)}</p><p><a href="${fallbackUrl}" target="_blank" rel="noopener noreferrer">View source</a></p>`;
        trackImages(reader);
      }
    }
  };
  await load();
}

async function openStory(link, options = {}) {
  const story = storyIndex.get(link) || loadedStories.find((item) => item.link === link);
  if (!story) {
    teardownHtmlStory();
    return;
  }
  const readerMode = Boolean(options.reader);
  const route = `#story=${encodeURIComponent(link)}${readerMode ? "&reader=1" : ""}`;
  if (window.location.hash !== route) {
    window.location.hash = route;
    return;
  }
  if (isHtmlStory(story)) {
    await openHtmlStory(story, readerMode);
    return;
  }
  teardownHtmlStory();
  htmlReaderReturn = null;
  showView("reader");
  const reader = el("story-reader");
  reader.innerHTML = `${storyHeading(story, story.author || story.sourceAuthor)}<p role="status">Loading story...</p>`;
  trackImages(reader);

  const load = async (password) => {
    try {
      let text = await fetchText(story.link);
      if (story.encrypted) text = await tryDecryptText(text, story, story.sourceUrl);
      const author = story.author || story.sourceAuthor || "";
      const bodyWithoutDuplicateTitle = text.replace(/^\s*#\s+[^\n]+\s*\n/, "");
      await loadEncryptedThumbnail(story, story.sourceUrl);
      updateStoryCard(story);
      const storyContent = await renderStoryContent(bodyWithoutDuplicateTitle, story);
      reader.innerHTML = `${storyHeading(story, author)}${storyContent}`;
      trackImages(reader);
    } catch (error) {
      if (error.message === "KEY_REQUIRED") {
        await openKeyDialog(`Enter the key for ${story.title}.`, keyScope(story.link), load);
      } else {
        reader.innerHTML = `<p class="error">${escapeHtml(error.message)}</p>`;
      }
    }
  };
  await load();
}

function openSourcePage(sourceUrl) {
  const source = loadedSources.get(sourceUrl);
  const configuredSource = state.sources.find((item) => item.url === sourceUrl);
  if (!source && !configuredSource) {
    activeSourcePageUrl = "";
    showView("feed");
    return;
  }
  const title = source?.title || configuredSource.title || sourceTitleFor({ url: sourceUrl }, {});
  el("source-page-title").textContent = title;
  el("source-page-description").textContent = source?.description || "";
  const removeButton = el("source-page-remove");
  removeButton.dataset.removeSource = sourceUrl;
  removeButton.hidden = !configuredSource;
  const logo = el("source-page-logo");
  if (source?.logo) {
    if (logo.getAttribute("src") !== source.logo) {
      logo.classList.remove("image-error");
      logo.classList.add("image-loading");
      logo.src = source.logo;
    }
    logo.alt = `${title} logo`;
    logo.hidden = false;
    trackImage(logo);
  } else {
    logo.classList.remove("image-loading", "image-error");
    logo.removeAttribute("src");
    logo.alt = "";
    logo.hidden = true;
  }
  activeSourcePageUrl = sourceUrl;
  renderSourcePageGrid({ limit: PAGE_SIZE });
  showView("source");
}

async function handleRoute() {
  const storyMatch = window.location.hash.match(/^#story=([^&]+)(?:&(.+))?$/);
  const sourceMatch = window.location.hash.match(/^#source=(.+)$/);
  htmlReaderReturn = null;
  if (storyMatch) {
    const readerMode = new URLSearchParams(storyMatch[2] || "").get("reader") === "1";
    try {
      await openStory(decodeURIComponent(storyMatch[1]), { reader: readerMode });
    } catch (error) {
      teardownHtmlStory();
      showView("feed");
    }
    return;
  }
  teardownHtmlStory();
  if (sourceMatch) {
    try {
      openSourcePage(decodeURIComponent(sourceMatch[1]));
    } catch (error) {
      showView("feed");
    }
    return;
  }
  if (!storyMatch && !sourceMatch) {
    showView("feed");
  }
}

function sourceHostname(url) {
  try {
    return new URL(url).hostname;
  } catch (error) {
    return url;
  }
}

function recommendedSourcesFor(sourceUrl) {
  const entry = sourceEntries.get(sourceUrl);
  const raw = entry && entry.source && Array.isArray(entry.source.recommendedSources) ? entry.source.recommendedSources : [];
  const seen = new Set();
  const urls = [];
  for (const recommendation of raw) {
    const url = resolveManifestUrl(recommendation);
    if (!url || url === sourceUrl || seen.has(url)) continue;
    if (state.blockedSourceUrls.includes(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function openRecommendedSourcesDialog(sourceUrl, sourceTitle, recommendations) {
  const configured = new Set(state.sources.map((source) => source.url));
  el("recommended-sources-description").textContent =
    `${sourceTitle || "This source"} recommends these sources. Choose which ones to add.`;
  el("recommended-sources-list").innerHTML = recommendations.map((url) => {
    const alreadyAdded = configured.has(url);
    return `
      <label class="recommended-source">
        <input type="checkbox" name="recommended-source" value="${escapeHtml(url)}" ${alreadyAdded ? "checked disabled" : "checked"}>
        <span class="recommended-source-body">
          <strong>${escapeHtml(sourceHostname(url))}</strong>
          <small>${escapeHtml(url)}</small>
        </span>
        ${alreadyAdded ? `<span class="recommended-source-added">✓ already added</span>` : ""}
      </label>
    `;
  }).join("");
  el("recommended-sources-dialog").dataset.sourceUrl = sourceUrl;
  el("recommended-sources-dialog").showModal();
}

function promptPendingRecommendations() {
  const sourceUrl = pendingRecommendationSourceUrl;
  if (!sourceUrl) return;
  const source = state.sources.find((item) => item.url === sourceUrl);
  if (!source) {
    pendingRecommendationSourceUrl = "";
    return;
  }
  if (!sourceEntries.has(sourceUrl)) return;
  pendingRecommendationSourceUrl = "";
  const recommendations = recommendedSourcesFor(sourceUrl);
  if (recommendations.some((recommendation) => !state.sources.some((item) => item.url === recommendation))) {
    openRecommendedSourcesDialog(sourceUrl, source.title, recommendations);
  }
}

function addRecommendedSources(urls, parentSourceUrl = "") {
  const parentKey = parentSourceUrl ? findKey(sourceKeyScope(parentSourceUrl)) : "";
  let added = 0;
  for (const url of urls) {
    if (!url || state.sources.some((source) => source.url === url)) continue;
    if (state.blockedSourceUrls.includes(url)) continue;
    state.sources.push({
      url,
      title: sourceHostname(url),
      enabled: true,
      blocked: false,
      createdAt: new Date().toISOString()
    });
    if (parentKey && !findKey(sourceKeyScope(url))) {
      rememberKey(sourceKeyScope(url), parentKey, { save: false });
    }
    added += 1;
  }
  if (added) saveState(state);
  return added;
}

async function addSourceUrl(input) {
  const trimmed = input.trim();
  const inline = trimmed.startsWith("{");
  let url;
  if (!inline) {
    url = resolveManifestUrl(trimmed);
    if (!url) throw new Error("Enter an http(s) manifest URL or valid JSON.");
  } else {
    JSON.parse(trimmed);
    url = `inline:${Date.now()}`;
  }
  if (state.sources.some((source) => source.url === url)) throw new Error("This source is already added.");
  if (state.blockedSourceUrls.includes(url)) throw new Error("This source is locally blocked.");
  const source = {
    url,
    title: inline ? "Pasted source" : new URL(url).hostname,
    enabled: true,
    blocked: false,
    createdAt: new Date().toISOString(),
    ...(inline ? { inlineJson: trimmed } : {})
  };
  state.sources.push(source);
  saveState(state);
  pendingRecommendationSourceUrl = url;
  await refreshFeed();
  setStatus("source-status", "Source added.");
}

const TRASH_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h4v2H4V5h4l1-2zm-3 6h12l-1 12H7L6 9zm4 2v8h1v-8h-1zm4 0v8h1v-8h-1z"/></svg>`;

function renderSources() {
  const list = el("source-list");
  if (!state.sources.length) {
    list.innerHTML = `<div class="panel"><p>No sources configured yet.</p></div>`;
  } else {
    list.innerHTML = state.sources.map((source) => {
      const enabled = source.enabled !== false;
      return `
        <div class="source-row${enabled ? "" : " is-disabled"}">
          <input class="source-toggle" type="checkbox" data-toggle-source="${escapeHtml(source.url)}" ${enabled ? "checked" : ""} aria-label="${enabled ? "Disable" : "Enable"} ${escapeHtml(source.title || source.url)}">
          <div class="source-row-info">
            <strong>${escapeHtml(source.title)}</strong>
            <small>${escapeHtml(source.url)}</small>
          </div>
          <button class="icon-button danger" type="button" data-remove-source="${escapeHtml(source.url)}" title="Remove source" aria-label="Remove ${escapeHtml(source.title || source.url)}">${TRASH_ICON}</button>
        </div>
      `;
    }).join("");
  }
  const enabledCount = state.sources.filter((source) => source.enabled !== false).length;
  const toggleAll = el("sources-toggle-all");
  toggleAll.disabled = !state.sources.length;
  toggleAll.checked = state.sources.length > 0 && enabledCount === state.sources.length;
  toggleAll.indeterminate = enabledCount > 0 && enabledCount < state.sources.length;
  el("sources-remove-disabled").disabled = !state.sources.some((source) => source.enabled === false);
}

function requestSourceRemoval(url) {
  requestSourcesRemoval([url]);
}

function requestSourcesRemoval(urls) {
  const targets = (Array.isArray(urls) ? urls : [urls]).filter((url) => state.sources.some((item) => item.url === url));
  if (!targets.length) return;
  pendingSourceRemovalUrls = targets;
  if (targets.length === 1) {
    const source = state.sources.find((item) => item.url === targets[0]);
    el("remove-source-message").textContent =
      `Remove ${source.title || source.url} from your sources? Its stories and saved encryption key will be removed from this browser.`;
  } else {
    el("remove-source-message").textContent =
      `Remove ${targets.length} sources from your sources? Their stories and saved encryption keys will be removed from this browser.`;
  }
  el("remove-source-dialog").showModal();
}

async function removeSources(urls) {
  const targets = new Set(urls);
  if (!targets.size) throw new Error("This source is no longer configured.");
  const scopes = new Set([...targets].map((url) => sourceKeyScope(url)));
  state.sources = state.sources.filter((item) => !targets.has(item.url));
  state.keys = state.keys.filter((item) => !scopes.has(item.scope));
  rebuildKeyIndex();
  if (targets.has(state.prefs.sourceFilter)) state.prefs.sourceFilter = "";
  if (targets.has(activeSourcePageUrl)) activeSourcePageUrl = "";
  saveState(state);
  pendingSourceRemovalUrls = [];
  el("remove-source-dialog").close();
  window.location.hash = "";
  showView("feed");
  await refreshFeed();
}

function bindEvents() {
  window.addEventListener("hashchange", handleRoute);
  el("sources-menu-button").addEventListener("click", () => {
    el("options-menu").hidden = true;
    el("options-button").setAttribute("aria-expanded", "false");
    el("sources-dialog").showModal();
  });
  el("options-button").addEventListener("click", () => {
    const menu = el("options-menu");
    const isOpen = !menu.hidden;
    menu.hidden = isOpen;
    el("options-button").setAttribute("aria-expanded", String(!isOpen));
  });
  const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
  colorScheme.addEventListener("change", () => {
    if (state.prefs.theme === "system") applyAppearance();
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".options-menu")) {
      el("options-menu").hidden = true;
      el("options-button").setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    el("options-menu").hidden = true;
    el("options-button").setAttribute("aria-expanded", "false");
  });
  document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => el(button.dataset.closeDialog).close()));
  el("remove-source-dialog").addEventListener("close", () => {
    pendingSourceRemovalUrls = [];
  });
  el("remove-source-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!pendingSourceRemovalUrls.length) return;
    try {
      await removeSources(pendingSourceRemovalUrls);
    } catch (error) {
      setStatus("feed-status", `Could not remove source: ${error.message}`, true);
    }
  });
  el("source-page-remove").addEventListener("click", (event) => {
    requestSourceRemoval(event.currentTarget.dataset.removeSource);
  });
  el("dark-mode-toggle").addEventListener("change", (event) => {
    state.prefs.theme = event.target.checked ? "dark" : "light";
    saveState(state);
    applyAppearance();
  });
  el("font-selection").addEventListener("change", (event) => {
    state.prefs.font = event.target.value;
    saveState(state);
    applyAppearance();
  });
  el("reader-back").addEventListener("click", () => {
    const returnTarget = htmlReaderReturn;
    htmlReaderReturn = null;
    if (returnTarget && returnTarget.returnView === "source-view" && returnTarget.sourceUrl) {
      const route = `#source=${encodeURIComponent(returnTarget.sourceUrl)}`;
      if (window.location.hash === route) openSourcePage(returnTarget.sourceUrl);
      else window.location.hash = route;
      return;
    }
    window.location.hash = "";
    showView("feed");
  });
  el("source-back").addEventListener("click", () => {
    window.location.hash = "";
    showView("feed");
  });
  el("clear-filters").addEventListener("click", () => {
    state.prefs = { ...state.prefs, sort: "newest", dateMode: "latest", sourceFilter: "", search: "", dateStart: "", dateEnd: "" };
    el("source-filter").value = "";
    el("search-filter").value = "";
    el("sort-filter").value = "latest";
    saveState(state);
    renderFeed({ reset: true });
  });
  el("source-filter").addEventListener("change", (event) => { state.prefs.sourceFilter = event.target.value; saveState(state); renderFeed({ reset: true }); });
  el("search-filter").addEventListener("input", (event) => {
    state.prefs.search = event.target.value;
    saveState(state);
    renderFeed({ reset: true });
  });
  el("sort-filter").addEventListener("change", (event) => {
    const mode = event.target.value;
    if (mode === "latest" || mode === "oldest") {
      state.prefs.dateMode = mode;
      state.prefs.dateStart = "";
      state.prefs.dateEnd = "";
      state.prefs.sort = mode === "oldest" ? "oldest" : "newest";
      saveState(state);
      renderFeed({ reset: true });
      return;
    }
    el("date-start").value = state.prefs.dateStart || "";
    el("date-end").value = state.prefs.dateEnd || "";
    setStatus("date-range-status", "");
    el("date-range-dialog").showModal();
  });
  el("date-range-dialog").addEventListener("close", () => {
    el("sort-filter").value = state.prefs.dateMode || "latest";
  });
  el("date-range-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const start = el("date-start").value;
    const end = el("date-end").value;
    if (!start && !end) {
      setStatus("date-range-status", "Choose at least one date.", true);
      return;
    }
    if (start && end && start > end) {
      setStatus("date-range-status", "The start date must be on or before the end date.", true);
      return;
    }
    state.prefs.dateMode = "custom";
    state.prefs.dateStart = start;
    state.prefs.dateEnd = end;
    saveState(state);
    el("sort-filter").value = "custom";
    el("date-range-dialog").close();
    renderFeed({ reset: true });
    if (hasMoreArchives("")) loadAllArchives();
  });

  const handleStoryGridClick = (event) => {
    const loadMoreButton = event.target.closest("[data-load-more]");
    if (loadMoreButton) {
      loadMoreStories(loadMoreButton.dataset.loadMore);
      return;
    }
    const button = event.target.closest("[data-story]");
    if (button) openStory(button.dataset.story);
  };
  el("feed-grid").addEventListener("click", handleStoryGridClick);
  el("source-feed-grid").addEventListener("click", handleStoryGridClick);

  el("source-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await addSourceUrl(el("source-input").value);
      el("source-input").value = "";
    } catch (error) {
      setStatus("source-status", error.message, true);
    }
  });

  el("recommended-sources-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const selected = [...el("recommended-sources-list").querySelectorAll('input[name="recommended-source"]:checked:not(:disabled)')]
      .map((input) => input.value);
    const parentSourceUrl = el("recommended-sources-dialog").dataset.sourceUrl || "";
    el("recommended-sources-dialog").close();
    if (!selected.length) return;
    setStatus("source-status", "Adding recommended sources...");
    const added = addRecommendedSources(selected, parentSourceUrl);
    if (!added) {
      setStatus("source-status", "Those sources are already added.");
      return;
    }
    await refreshFeed();
    setStatus("source-status", `Added ${added} recommended source${added === 1 ? "" : "s"}.`);
  });

  el("sources-toggle-all").addEventListener("change", async (event) => {
    const enabled = event.target.checked;
    for (const source of state.sources) source.enabled = enabled;
    saveState(state);
    await refreshFeed();
  });
  el("sources-remove-disabled").addEventListener("click", () => {
    requestSourcesRemoval(state.sources.filter((source) => source.enabled === false).map((source) => source.url));
  });
  el("source-list").addEventListener("change", async (event) => {
    const toggle = event.target.closest("input[data-toggle-source]");
    if (!toggle) return;
    const source = state.sources.find((item) => item.url === toggle.dataset.toggleSource);
    if (!source) return;
    source.enabled = toggle.checked;
    saveState(state);
    await refreshFeed();
  });
  el("source-list").addEventListener("click", (event) => {
    const remove = event.target.closest("[data-remove-source]");
    if (remove) requestSourceRemoval(remove.dataset.removeSource);
  });

  el("export-button").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(makeExport(state), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `opennews-export-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  el("import-file").addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      const imported = validateExport(JSON.parse(await file.text()));
      if (el("import-mode").value === "replace") state = imported;
      else {
        const sourceUrls = new Set(state.sources.map((source) => source.url));
        state.sources.push(...imported.sources.filter((source) => !sourceUrls.has(source.url)));
        const keyScopes = new Set(state.keys.map((key) => key.scope));
        state.keys.push(...imported.keys.filter((key) => !keyScopes.has(key.scope)));
        state.prefs = { ...state.prefs, ...imported.prefs };
      }
      rebuildKeyIndex();
      saveState(state);
      applyAppearance();
      setStatus("import-status", "Import completed.");
      await refreshFeed();
    } catch (error) {
      setStatus("import-status", error.message, true);
    }
  });
}

function setupObservers() {
  if (typeof IntersectionObserver !== "function") return;
  cardObserver = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      hydrateCard(entry.target);
    }
  }, { rootMargin: "300px 0px" });
  loadMoreObserver = new IntersectionObserver((entries, observer) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      loadMoreStories(entry.target.dataset.loadMore);
    }
  }, { rootMargin: "300px 0px" });
}

function hydratePreferences() {
  el("source-filter").value = state.prefs.sourceFilter || "";
  el("search-filter").value = state.prefs.search || "";
  el("date-start").value = state.prefs.dateStart || "";
  el("date-end").value = state.prefs.dateEnd || "";
  const dateMode = state.prefs.dateStart || state.prefs.dateEnd
    ? "custom"
    : state.prefs.sort === "oldest" ? "oldest" : "latest";
  state.prefs.dateMode = dateMode;
  state.prefs.sort = dateMode === "oldest" ? "oldest" : "newest";
  el("sort-filter").value = dateMode;
}

async function initialize() {
  rebuildKeyIndex();
  setupObservers();
  bindEvents();
  hydratePreferences();
  applyAppearance();
  await loadVersion();
  prunePreviewCache().catch(() => {});
  if (!state.sources.length) {
    setStatus("feed-status", "No sources configured.");
  }
  await refreshFeed();
  await handleRoute();
}

initialize();
