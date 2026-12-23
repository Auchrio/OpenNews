function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeLink(value, baseUrl) {
  try {
    const url = new URL(value.trim(), baseUrl);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:") return url.toString();
  } catch (error) {
    return "";
  }
  return "";
}

function inline(value, baseUrl) {
  let output = escapeHtml(value);
  output = output.replace(/`([^`]+)`/g, "<code>$1</code>");
  output = output.replace(/!\[([^\]]*)\]\(([^)\s]+)([^)]*)\)/g, (_, alt, rawUrl, options) => {
    let url = rawUrl;
    let size = "";
    const pipeSize = url.match(/^(.*)\|((?:\d{1,4})(?:x\d{1,4})?|x\d{1,4})$/);
    if (pipeSize) {
      url = pipeSize[1];
      size = pipeSize[2];
    }
    const pandocSize = options.match(/(?:^|\s)=((?:\d{1,4})(?:x\d{1,4})?|x\d{1,4})(?:\s|$)/);
    if (pandocSize) size = pandocSize[1];
    return renderImage(url, alt, size, baseUrl);
  });
  output = output.replace(/!\[\[([^\]]+)\]\]/g, (_, target) => {
    const pipe = target.lastIndexOf("|");
    const url = pipe < 0 ? target : target.slice(0, pipe);
    const size = pipe < 0 ? "" : target.slice(pipe + 1);
    return renderImage(url, "", size, baseUrl);
  });
  output = output.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const safeUrl = safeLink(url, baseUrl);
    return safeUrl ? `<a href="${escapeHtml(safeUrl)}" rel="noopener noreferrer" target="_blank">${label}</a>` : escapeHtml(label);
  });
  output = output.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  output = output.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  return output;
}

function renderImage(url, alt, size, baseUrl) {
  const safeUrl = safeLink(url, baseUrl);
  if (!safeUrl) return "";
  const dimension = size.match(/^(?:(\d{1,4}))?(?:x(\d{1,4}))?$/);
  const width = dimension && dimension[1] ? Number(dimension[1]) : 0;
  const height = dimension && dimension[2] ? Number(dimension[2]) : 0;
  const hasValidSize = (width > 0 || height > 0) && width <= 4096 && height <= 4096;
  const dimensions = hasValidSize
    ? `${width ? ` width="${width}"` : ""}${height ? ` height="${height}"` : ""}`
    : "";
  return `<img class="markdown-image" src="${escapeHtml(safeUrl)}" alt="${escapeHtml(alt)}" loading="lazy"${dimensions}>`;
}

export function renderMarkdown(markdown, baseUrl) {
  if (typeof markdown !== "string") throw new Error("The story does not contain readable Markdown.");
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const output = [];
  let paragraph = [];
  let listType = null;
  let code = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      output.push(`<p>${inline(paragraph.join(" "), baseUrl)}</p>`);
      paragraph = [];
    }
  };
  const closeList = () => {
    if (listType) {
      output.push(`</${listType}>`);
      listType = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith("```")) {
      flushParagraph();
      closeList();
      if (code === null) code = [];
      else {
        output.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = heading[1].length;
      output.push(`<h${level}>${inline(heading[2], baseUrl)}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      flushParagraph();
      closeList();
      output.push("<hr>");
      continue;
    }
    if (line.startsWith("> ")) {
      flushParagraph();
      closeList();
      output.push(`<blockquote>${inline(line.slice(2), baseUrl)}</blockquote>`);
      continue;
    }
    const unordered = line.match(/^[-*]\s+(.+)$/);
    const ordered = line.match(/^(\d+)\.\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const nextType = unordered ? "ul" : "ol";
      if (listType !== nextType) {
        closeList();
        listType = nextType;
        output.push(`<${listType}>`);
      }
      output.push(`<li>${inline(unordered ? unordered[1] : ordered[2], baseUrl)}</li>`);
      continue;
    }
    closeList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  closeList();
  if (code !== null) output.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
  return output.join("\n");
}
