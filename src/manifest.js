const storyDateFormatter = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });

export function resolveUrl(baseUrl, value) {
  if (!value || typeof value !== "string") return null;
  try {
    const resolved = new URL(value.trim(), baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.toString();
  } catch (error) {
    return null;
  }
}

export function safeManifestUrl(value) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch (error) {
    return null;
  }
}

export function resolveManifestUrl(value) {
  const safeUrl = safeManifestUrl(value);
  if (!safeUrl) return null;
  const url = new URL(safeUrl);
  url.hash = "";
  if (!/\.json(?:\.encrypted)?$/i.test(url.pathname)) {
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    url.pathname += "manifest.json";
  }
  return url.toString();
}

function normalizeArchives(value, manifestUrl) {
  if (!Array.isArray(value)) return [];
  const archives = [];
  for (const item of value) {
    const raw = typeof item === "string" ? item : item && typeof item.url === "string" ? item.url : item && typeof item.link === "string" ? item.link : "";
    if (!raw) continue;
    const url = resolveUrl(manifestUrl, raw);
    if (url && !archives.includes(url)) archives.push(url);
  }
  return archives;
}

export function normalizeManifest(manifest, manifestUrl) {
  const entries = [];
  let sourceInfo = { title: "", description: "", author: "", logo: "", recommendedSources: [] };
  let archives = [];

  if (manifest && typeof manifest === "object" && Array.isArray(manifest.stories)) {
    sourceInfo = normalizeSourceInfo(manifest.source || manifest, manifestUrl);
    archives = normalizeArchives(manifest.archives, manifestUrl);
    for (let index = 0; index < manifest.stories.length; index++) {
      const entry = normalizeStory(manifest.stories[index], manifestUrl, index, sourceInfo.key, sourceInfo.author);
      if (entry) entries.push(entry);
    }
  } else if (manifest && typeof manifest === "object") {
    if (manifest.source && typeof manifest.source === "object") sourceInfo = normalizeSourceInfo(manifest.source, manifestUrl);
    for (const [key, value] of Object.entries(manifest)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      if (key === "source" || key === "stories" || key === "archives") continue;
      const entry = normalizeStory({ id: key, ...value }, manifestUrl, entries.length, sourceInfo.key, sourceInfo.author);
      if (entry) entries.push(entry);
    }
  }

  return { source: sourceInfo, stories: entries, archives };
}

function normalizeSourceInfo(value, manifestUrl) {
  const recommendations = value.recommendedSources || value.recommended_additional_sources || value.recommendedAdditionalSources || [];
  return {
    title: typeof value.title === "string" ? value.title : "",
    description: typeof value.description === "string" ? value.description : "",
    author: typeof value.author === "string" ? value.author : "",
    logo: resolveUrl(manifestUrl, typeof value.logo === "string" ? value.logo : typeof value.avatar === "string" ? value.avatar : ""),
    key: typeof value.key === "string" ? value.key : "",
    recommendedSources: (Array.isArray(recommendations) ? recommendations : [recommendations])
      .map((item) => typeof item === "string" ? resolveUrl(manifestUrl, item) : item && typeof item.url === "string" ? resolveUrl(manifestUrl, item.url) : null)
      .filter(Boolean)
  };
}

function detectHtmlStory(value, link) {
  const hints = [value.type, value.format]
    .filter((hint) => typeof hint === "string")
    .map((hint) => hint.trim().toLowerCase());
  if (hints.includes("html") || hints.includes("text/html")) return true;
  try {
    const pathname = new URL(link).pathname.replace(/\.encrypted$/i, "");
    return /\.html?$/i.test(pathname);
  } catch (error) {
    return false;
  }
}

function normalizeStory(value, manifestUrl, index, sourceKey = "", sourceAuthor = "") {
  if (!value || typeof value !== "object") return null;
  const linkValue = value.link || value.url || value.markdown || value.story;
  const link = resolveUrl(manifestUrl, typeof linkValue === "string" ? linkValue : "");
  if (!link) return null;
  const isHtml = detectHtmlStory(value, link);
  const title = typeof value.title === "string" && value.title.trim()
    ? value.title.trim()
    : link.split("/").filter(Boolean).pop()?.replace(/\.[^.]+$/, "") || `Untitled story ${index + 1}`;
  const thumbnail = resolveUrl(manifestUrl, typeof value.thumbnail === "string" ? value.thumbnail : "");
  const dateValue = value.publishedAt || value.date || value.published || null;
  const date = dateValue && !Number.isNaN(Date.parse(dateValue)) ? new Date(dateValue).toISOString() : null;
  const time = date ? Date.parse(date) : null;
  const dateLabel = date ? storyDateFormatter.format(new Date(date)) : "";
  const articleUrl = resolveUrl(link, typeof value.sourceUrl === "string" ? value.sourceUrl : "") || link;
  return {
    id: typeof value.id === "string" ? value.id : `${link}:${index}`,
    title,
    link,
    thumbnail,
    preview: typeof value.preview === "string" ? value.preview : "",
    format: isHtml ? "html" : "markdown",
    isHtml,
    ...(isHtml ? { sourceUrl: articleUrl } : {}),
    date,
    time,
    dateLabel,
    author: typeof value.author === "string" ? value.author : "",
    sourceAuthor,
    key: typeof value.key === "string" ? value.key : sourceKey,
    sourceKey,
    encrypted: value.encrypted === true || /\.encrypted(?:$|\?)/i.test(link),
    raw: value
  };
}
