import { loadState, saveState, makeExport, validateExport } from "./storage.js";
import { normalizeManifest, resolveManifestUrl } from "./manifest.js";
import { renderMarkdown } from "./markdown.js";
import { decryptEnvelope, decryptResource } from "./crypto.js";

let state = loadState();
let loadedStories = [];
let recommendations = new Map();
let loadedSources = new Map();
let pendingKeyAction = null;
let pendingSourceRemovalUrl = null;
let htmlStorySession = 0;
let htmlStoryCleanup = null;
let htmlReaderReturn = null;

const el = (id) => document.getElementById(id);

async function fetchText(url, range = false) {
  const options = range ? { headers: { Range: "bytes=0-20479" } } : {};
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`Could not load ${url} (${response.status})`);
  return response.text();
}

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not load source (${response.status})`);
  return response.json();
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

function escapeHtml(value) {
  const node = document.createElement("div");
  node.textContent = String(value == null ? "" : value);
  return node.innerHTML;
}

function keyScope(url) {
  return `story:${url}`;
}

function sourceKeyScope(url) {
  return `source:${url}`;
}

function findKey(scope) {
  const item = state.keys.find((keyItem) => keyItem.scope === scope);
  return item ? item.value : "";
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
  state.keys = state.keys.filter((item) => item.scope !== scope);
  state.keys.push({ scope, value: password, createdAt: new Date().toISOString(), format: "opennews-aes-gcm-v1" });
  saveState(state);
  pendingKeyAction = null;
  el("key-dialog").close();
  await action(password);
});

async function loadManifestSource(source) {
  if (source.blocked || !source.enabled) return { stories: [], source: { title: source.title, recommendedSources: [] }, errors: [] };
  let manifestUrl = source.url;
  let text;
  if (source.inlineJson) {
    text = source.inlineJson;
  } else {
    const response = await fetch(manifestUrl);
    if (!response.ok) throw new Error(`Could not load source (${response.status})`);
    text = await response.text();
  }
  const parseManifest = (contents) => {
    try {
      return JSON.parse(contents);
    } catch (error) {
      throw new Error("The source contains invalid JSON.");
    }
  };
  let manifest = parseManifest(text);
  if (manifest && manifest.format === "opennews-aes-gcm-v1") {
    text = await tryDecryptText(text, { link: manifestUrl, key: "" }, source.url);
    manifest = parseManifest(text);
  }
  const baseUrl = source.inlineJson ? window.location.href : manifestUrl;
  const normalized = normalizeManifest(manifest, baseUrl);
  return { ...normalized, inlineJson: Boolean(source.inlineJson) };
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
      const result = await decryptEnvelope(story.key, envelope);
      const scope = story.sourceKey && story.key === story.sourceKey ? sourceKeyScope(sourceUrl) : keyScope(story.link);
      state.keys = state.keys.filter((item) => item.scope !== scope);
      state.keys.push({ scope, value: story.key, createdAt: new Date().toISOString(), format: "opennews-aes-gcm-v1" });
      saveState(state);
      return result;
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
      const bytes = await decryptResource(story.key, envelope);
      const scope = story.sourceKey && story.key === story.sourceKey ? sourceKeyScope(sourceUrl) : keyScope(story.link);
      state.keys = state.keys.filter((item) => item.scope !== scope);
      state.keys.push({ scope, value: story.key, createdAt: new Date().toISOString(), format: "opennews-aes-gcm-v1" });
      saveState(state);
      return bytes;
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

async function loadPreview(story, sourceUrl) {
  const htmlStory = isHtmlStory(story);
  if (story.preview && (story.thumbnail || htmlStory)) return story.preview;
  try {
    let text = await fetchText(story.link, !story.encrypted);
    if (story.encrypted) text = await tryDecryptText(text, story, sourceUrl);
    if (!story.preview) {
      if (htmlStory) {
        story.preview = htmlTextPreview(text) || "Open to read this story.";
      } else {
        const plain = text.replace(/[#>*_`[\]()!-]/g, " ").replace(/\s+/g, " ").trim();
        story.preview = plain.slice(0, 180) + (plain.length > 180 ? "..." : "");
      }
    }
  } catch (error) {
    if (error.message === "KEY_REQUIRED") story.preview = "Encrypted story - decryption key required.";
  }
  return story.preview || "Open to read this story.";
}

async function loadEncryptedThumbnail(story, sourceUrl) {
  const encryptedUrl = story.encryptedThumbnailUrl || (story.thumbnail && /\.encrypted(?:$|\?)/i.test(story.thumbnail) ? story.thumbnail : "");
  if (!encryptedUrl) return false;
  if (story.thumbnailDecrypted) return true;
  story.encryptedThumbnailUrl = encryptedUrl;
  const response = await fetch(encryptedUrl);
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
    story.thumbnail = "";
    return false;
  }
}

async function refreshFeed() {
  const startedAt = performance.now();
  setStatus("feed-status", "Loading sources...");
  loadedStories = [];
  recommendations = new Map();
  loadedSources = new Map();
  const enabled = state.sources.filter((source) => source.enabled !== false && !source.blocked);
  const sourceErrors = [];

  for (const source of enabled) {
    try {
      const result = await loadManifestSource(source);
      loadedSources.set(source.url, result.source);
      if (result.source.title) {
        source.title = result.source.title;
        saveState(state);
      }
      if (result.source.key) {
        const scope = sourceKeyScope(source.url);
        if (!findKey(scope)) {
          state.keys.push({ scope, value: result.source.key, createdAt: new Date().toISOString(), format: "opennews-aes-gcm-v1" });
          saveState(state);
        }
      }
      for (const recommendation of result.source.recommendedSources) {
        recommendations.set(recommendation, recommendation);
      }
      const thumbnailErrors = [];
      await Promise.all(result.stories.map(async (story) => {
        await loadPreview(story, source.url);
        try {
          await loadEncryptedThumbnail(story, source.url);
        } catch (error) {
          story.thumbnail = "";
          thumbnailErrors.push(`${story.title}: ${error.message}`);
        }
      }));
      sourceErrors.push(...thumbnailErrors.map((error) => `${result.source.title || source.title}: ${error}`));
      for (const story of result.stories) {
        const usesSourceLogo = !story.thumbnail && Boolean(result.source.logo);
        const articleUrl = story.sourceUrl || story.link;
        loadedStories.push({
          ...story,
          articleUrl,
          thumbnail: story.thumbnail || result.source.logo,
          thumbnailFromSource: usesSourceLogo,
          sourceUrl: source.url,
          sourceTitle: result.source.title || source.title || new URL(source.url).hostname,
          sourceLogo: result.source.logo
        });
      }
    } catch (error) {
      if (error.message === "KEY_REQUIRED") {
        await openKeyDialog(`Enter the decryption key for ${source.title || source.url}.`, sourceKeyScope(source.url), () => refreshFeed());
        return;
      }
      sourceErrors.push(`${source.title || source.url}: ${error.message}`);
    }
  }
  saveState(state);
  renderSourceFilter();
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
}

function renderSourceFilter() {
  const select = el("source-filter");
  const current = state.prefs.sourceFilter || "";
  const options = [...new Map(loadedStories.map((story) => [story.sourceUrl, story.sourceTitle])).entries()];
  select.innerHTML = `<option value="">All sources</option>${options.map(([url, title]) =>
    `<option value="${escapeHtml(url)}">${escapeHtml(title)}</option>`
  ).join("")}`;
  select.value = options.some(([url]) => url === current) ? current : "";
  if (!options.some(([url]) => url === current)) state.prefs.sourceFilter = "";
}

function renderFeed() {
  let stories = [...loadedStories];
  if (state.prefs.sourceFilter) stories = stories.filter((story) => story.sourceUrl === state.prefs.sourceFilter);
  renderStoryCards(filterAndSortStories(stories), el("feed-grid"));
}

function filterAndSortStories(stories) {
  if (state.prefs.dateStart) {
    const start = new Date(`${state.prefs.dateStart}T00:00:00`).getTime();
    stories = stories.filter((story) => story.date && Date.parse(story.date) >= start);
  }
  if (state.prefs.dateEnd) {
    const end = new Date(`${state.prefs.dateEnd}T23:59:59`).getTime();
    stories = stories.filter((story) => story.date && Date.parse(story.date) <= end);
  }
  stories.sort((a, b) => {
    if (!a.date && !b.date) return a.title.localeCompare(b.title);
    if (!a.date) return 1;
    if (!b.date) return -1;
    const result = Date.parse(b.date) - Date.parse(a.date);
    return state.prefs.sort === "oldest" ? -result : result;
  });
  return stories;
}

function renderStoryCards(stories, grid) {
  if (!stories.length) {
    grid.innerHTML = `<div class="panel"><h2>No stories to show</h2><p>Add a source or adjust the filters.</p></div>`;
    return;
  }
  grid.innerHTML = stories.map((story) => `
    <article class="story-card${story.thumbnail ? " has-thumbnail" : ""}">
      ${story.thumbnail ? `<img class="story-card-image${story.thumbnailFromSource ? " source-logo-thumbnail" : ""}" src="${escapeHtml(story.thumbnail)}" alt="" loading="lazy">` : ""}
      <div class="story-card-body">
        <div class="story-meta">
          <a class="story-source-link" href="#source=${encodeURIComponent(story.sourceUrl)}">${escapeHtml(story.sourceTitle)}</a>
          <time datetime="${escapeHtml(story.date || "")}">${story.date ? escapeHtml(new Date(story.date).toLocaleDateString()) : "Undated"}</time>
          <button class="link-button story-manage-source" type="button" data-manage-source="${escapeHtml(story.sourceUrl)}">Manage source</button>
        </div>
        <h2><button class="story-link" type="button" data-story="${escapeHtml(story.link)}">${escapeHtml(story.title)}</button></h2>
        <p class="story-preview">${escapeHtml(story.preview)}</p>
      </div>
    </article>
  `).join("");
}

function storyHeading(story, author) {
  const thumbnail = story.thumbnail
    ? `<img class="story-hero" src="${escapeHtml(story.thumbnail)}" alt="${escapeHtml(`${story.title} thumbnail`)}">`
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
      }
    }
  };
  await load();
}

async function openStory(link, options = {}) {
  const story = loadedStories.find((item) => item.link === link);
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

  const load = async (password) => {
    try {
      let text = await fetchText(story.link);
      if (story.encrypted) text = await tryDecryptText(text, story, story.sourceUrl);
      const author = story.author || story.sourceAuthor || "";
      const bodyWithoutDuplicateTitle = text.replace(/^\s*#\s+[^\n]+\s*\n/, "");
      await loadEncryptedThumbnail(story, story.sourceUrl);
      const storyContent = await renderStoryContent(bodyWithoutDuplicateTitle, story);
      renderFeed();
      renderStoryCards(
        filterAndSortStories(loadedStories.filter((item) => item.sourceUrl === story.sourceUrl)),
        el("source-feed-grid")
      );
      reader.innerHTML = `${storyHeading(story, author)}${storyContent}`;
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
    showView("feed");
    return;
  }
  const title = source?.title || configuredSource.title || new URL(sourceUrl).hostname;
  el("source-page-title").textContent = title;
  el("source-page-description").textContent = source?.description || "";
  const removeButton = el("source-page-remove");
  removeButton.dataset.removeSource = sourceUrl;
  removeButton.hidden = !configuredSource;
  const logo = el("source-page-logo");
  if (source?.logo) {
    logo.src = source.logo;
    logo.alt = `${title} logo`;
    logo.hidden = false;
  } else {
    logo.removeAttribute("src");
    logo.alt = "";
    logo.hidden = true;
  }
  const stories = loadedStories.filter((story) => story.sourceUrl === sourceUrl);
  renderStoryCards(filterAndSortStories(stories), el("source-feed-grid"));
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
  await refreshFeed();
  setStatus("source-status", "Source added.");
}

function renderSources() {
  const list = el("source-list");
  if (!state.sources.length) {
    list.innerHTML = `<div class="panel"><p>No sources configured yet.</p></div>`;
    return;
  }
  list.innerHTML = state.sources.map((source) => `
    <div class="source-row">
      <div>
        <strong>${escapeHtml(source.title)}</strong>
        <small>${escapeHtml(source.url)}</small>
      </div>
      <button class="link-button" type="button" data-toggle-source="${escapeHtml(source.url)}">${source.enabled === false ? "Enable" : "Disable"}</button>
      <button class="link-button" type="button" data-remove-source="${escapeHtml(source.url)}">Remove</button>
    </div>
  `).join("");

  if (recommendations.size) {
    const content = [...recommendations.keys()].filter((url) => !state.sources.some((source) => source.url === url)).map((url) =>
      `<button class="recommendation" type="button" data-add-recommendation="${escapeHtml(url)}">Add ${escapeHtml(new URL(url).hostname)}</button>`
    ).join("");
    if (content) list.insertAdjacentHTML("beforeend", `<div class="panel"><h2>Recommended sources</h2><div class="recommendations">${content}</div></div>`);
  }
}

function requestSourceRemoval(url) {
  const source = state.sources.find((item) => item.url === url);
  if (!source) return;
  pendingSourceRemovalUrl = url;
  el("remove-source-message").textContent =
    `Remove ${source.title || source.url} from your sources? Its stories and saved encryption key will be removed from this browser.`;
  el("remove-source-dialog").showModal();
}

async function removeSource(url) {
  const source = state.sources.find((item) => item.url === url);
  if (!source) throw new Error("This source is no longer configured.");
  state.sources = state.sources.filter((item) => item.url !== url);
  state.keys = state.keys.filter((item) => item.scope !== sourceKeyScope(url));
  if (state.prefs.sourceFilter === url) state.prefs.sourceFilter = "";
  saveState(state);
  pendingSourceRemovalUrl = null;
  el("remove-source-dialog").close();
  window.location.hash = "";
  showView("feed");
  await refreshFeed();
}

function bindEvents() {
  window.addEventListener("hashchange", handleRoute);
  el("sources-menu-button").addEventListener("click", () => {
    const menu = el("sources-menu");
    const isOpen = !menu.hidden;
    menu.hidden = isOpen;
    el("sources-menu-button").setAttribute("aria-expanded", String(!isOpen));
    el("options-menu").hidden = true;
    el("options-button").setAttribute("aria-expanded", "false");
  });
  el("options-button").addEventListener("click", () => {
    const menu = el("options-menu");
    const isOpen = !menu.hidden;
    menu.hidden = isOpen;
    el("options-button").setAttribute("aria-expanded", String(!isOpen));
    el("sources-menu").hidden = true;
    el("sources-menu-button").setAttribute("aria-expanded", "false");
  });
  const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
  colorScheme.addEventListener("change", () => {
    if (state.prefs.theme === "system") applyAppearance();
  });
  document.querySelectorAll("[data-open-popup]").forEach((button) => button.addEventListener("click", () => {
    el("sources-menu").hidden = true;
    el("sources-menu-button").setAttribute("aria-expanded", "false");
    el("options-menu").hidden = true;
    el("options-button").setAttribute("aria-expanded", "false");
    el(button.dataset.openPopup).showModal();
  }));
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".source-menu")) {
      el("sources-menu").hidden = true;
      el("sources-menu-button").setAttribute("aria-expanded", "false");
    }
    if (!event.target.closest(".options-menu")) {
      el("options-menu").hidden = true;
      el("options-button").setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    el("sources-menu").hidden = true;
    el("sources-menu-button").setAttribute("aria-expanded", "false");
    el("options-menu").hidden = true;
    el("options-button").setAttribute("aria-expanded", "false");
  });
  document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => el(button.dataset.closeDialog).close()));
  el("remove-source-dialog").addEventListener("close", () => {
    pendingSourceRemovalUrl = null;
  });
  el("remove-source-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!pendingSourceRemovalUrl) return;
    try {
      await removeSource(pendingSourceRemovalUrl);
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
    state.prefs = { ...state.prefs, sort: "newest", dateMode: "latest", sourceFilter: "", dateStart: "", dateEnd: "" };
    el("source-filter").value = "";
    el("sort-filter").value = "latest";
    saveState(state);
    renderFeed();
  });
  el("source-filter").addEventListener("change", (event) => { state.prefs.sourceFilter = event.target.value; saveState(state); renderFeed(); });
  el("sort-filter").addEventListener("change", (event) => {
    const mode = event.target.value;
    if (mode === "latest" || mode === "oldest") {
      state.prefs.dateMode = mode;
      state.prefs.dateStart = "";
      state.prefs.dateEnd = "";
      state.prefs.sort = mode === "oldest" ? "oldest" : "newest";
      saveState(state);
      renderFeed();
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
    renderFeed();
  });

  const handleStoryGridClick = (event) => {
    const manageButton = event.target.closest("[data-manage-source]");
    if (manageButton) {
      const sourceUrl = manageButton.dataset.manageSource;
      const route = `#source=${encodeURIComponent(sourceUrl)}`;
      if (window.location.hash === route) openSourcePage(sourceUrl);
      else window.location.hash = route;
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

  el("source-list").addEventListener("click", async (event) => {
    const toggle = event.target.closest("[data-toggle-source]");
    const remove = event.target.closest("[data-remove-source]");
    const recommendation = event.target.closest("[data-add-recommendation]");
    if (toggle) {
      const source = state.sources.find((item) => item.url === toggle.dataset.toggleSource);
      if (source) source.enabled = source.enabled === false;
      saveState(state);
      await refreshFeed();
    }
    if (remove) {
      requestSourceRemoval(remove.dataset.removeSource);
    }
    if (recommendation) {
      try {
        await addSourceUrl(recommendation.dataset.addRecommendation);
      } catch (error) {
        setStatus("source-status", error.message, true);
      }
    }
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
      saveState(state);
      applyAppearance();
      setStatus("import-status", "Import completed.");
      await refreshFeed();
    } catch (error) {
      setStatus("import-status", error.message, true);
    }
  });
}

function hydratePreferences() {
  el("source-filter").value = state.prefs.sourceFilter || "";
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
  bindEvents();
  hydratePreferences();
  applyAppearance();
  await loadVersion();
  if (!state.sources.length) {
    setStatus("feed-status", "No sources configured.");
  }
  await refreshFeed();
  await handleRoute();
}

initialize();
