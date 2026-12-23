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

async function loadPreview(story, sourceUrl) {
  if (story.preview && story.thumbnail) return story.preview;
  try {
    let text = await fetchText(story.link, !story.encrypted);
    if (story.encrypted) text = await tryDecryptText(text, story, sourceUrl);
    if (!story.preview) {
      const plain = text.replace(/[#>*_`[\]()!-]/g, " ").replace(/\s+/g, " ").trim();
      story.preview = plain.slice(0, 180) + (plain.length > 180 ? "..." : "");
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
        loadedStories.push({
          ...story,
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
    <article class="story-card">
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

async function openStory(link) {
  const story = loadedStories.find((item) => item.link === link);
  if (!story) return;
  const route = `#story=${encodeURIComponent(link)}`;
  if (window.location.hash !== route) {
    window.location.hash = route;
    return;
  }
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
  const storyMatch = window.location.hash.match(/^#story=(.+)$/);
  const sourceMatch = window.location.hash.match(/^#source=(.+)$/);
  if (storyMatch) {
    try {
      await openStory(decodeURIComponent(storyMatch[1]));
    } catch (error) {
      showView("feed");
    }
    return;
  }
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
