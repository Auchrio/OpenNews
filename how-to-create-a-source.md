# How to Create an OpenNews Source

An OpenNews source is a set of static files hosted at an HTTP(S) URL. The source consists of a JSON manifest, Markdown story files, and any referenced images or other assets.

## 1. Arrange the files

For example:

```text
local-news/
  manifest.json
  logo.png
  stories/
    town-hall.md
  images/
    town-hall.jpg
    meeting-room.jpg
```

The manifest can be named `manifest.json` and placed at the source directory root. Story and image paths in it can be relative to that manifest.

## 2. Write the manifest

Use a JSON object with a `source` object and a `stories` array:

```json
{
  "source": {
    "title": "Local News",
    "description": "Reporting from the local community",
    "author": "Local News staff",
    "logo": "./logo.png"
  },
  "stories": [
    {
      "id": "town-hall-schedule",
      "title": "Town hall publishes its spring schedule",
      "author": "Alex Reporter",
      "link": "./stories/town-hall.md",
      "thumbnail": "./images/town-hall.jpg",
      "preview": "The town shared its schedule for the spring.",
      "publishedAt": "2026-12-23T09:00:00Z"
    }
  ]
}
```

### Source fields

- `title` (recommended): source name.
- `description` (optional): short source description.
- `author` (optional): default story author.
- `logo` or `avatar` (optional): source image; used as a story thumbnail when no story thumbnail is set.
- `recommendedSources` (optional): array of other manifest URLs. When this source is added in the web app, OpenNews prompts the user to choose which recommended sources to add.
- `key` (optional): key for encrypted source content. A key placed in a public manifest is visible to anyone who can fetch it; do not put a private key here.

### Story fields

- `title` and `link` (recommended): story title and URL to its Markdown or HTML content.
- `id` (optional): stable identifier unique within the source.
- `format` or `type` (optional): set to `"html"` to mark a story as HTML. Links ending in `.html`, `.htm`, or `.html.encrypted` are also detected as HTML stories.
- `sourceUrl` (optional, HTML stories): original article URL used by the reader's **View source** action. Falls back to `link` when omitted.
- `author` (optional): overrides the source author.
- `publishedAt` (optional): ISO 8601 date/time; `date` and `published` are also accepted.
- `preview` (optional, strongly recommended for large sources): short feed summary. If omitted, a preview is derived from the Markdown text or stripped from the HTML text by fetching the start of the story file. Sources with many historical stories should include a preview for every story so the feed does not need to request story files to render cards.
- `thumbnail` (optional): image shown with the story. If omitted, the source logo is used when available.
- `key` (optional): key for an encrypted story. A key placed in a public manifest is not private.
- `encrypted` (optional): set to `true` when the story content is an encrypted envelope. Links ending in `.encrypted` are also recognized.

All relative story and thumbnail URLs are resolved from the manifest URL. A story thumbnail in the manifest takes precedence over the source logo. Story author takes precedence over the source author.

### Large sources and archives

A source can list recent stories in the main manifest and split older stories into archive files:

```json
{
  "source": { "title": "Local News" },
  "stories": [
    { "id": "latest", "title": "Latest story", "link": "./stories/latest.md", "preview": "Summary." }
  ],
  "archives": [
    "./archive/2025.json",
    "./archive/2024.json"
  ]
}
```

Archive entries may also be objects with a `url` field. Each archive file is either a JSON array of story objects or an object with a `stories` array (the same story fields as the main manifest). Relative story links inside an archive are resolved from that archive file's URL, so links usually start with `../stories/...` when archives live in an `archive/` directory.

Archives are not fetched when the source first loads. OpenNews loads the next archive chunk when the reader reaches the end of the currently loaded stories (or when a custom date-range filter needs older content). Put recent stories first and older archive chunks in order from newest to oldest. Preview caching works best when archive entries include `preview` and `publishedAt`. Archive data is cached in the browser's IndexedDB after the first successful fetch, and archive files may be encrypted with the source key in the same way as the manifest.

### HTML stories

HTML stories are self-contained `.html` or `.htm` documents (optionally encrypted with an `.encrypted` suffix). OpenNews renders them full-screen in a sandboxed frame without the OpenNews masthead. Active content—including `<script>` elements, `on*` attributes, and `javascript:` URLs—is stripped before rendering. Use `preview` and `thumbnail` in the manifest for the feed, and set `sourceUrl` when the original article is hosted elsewhere. The floating story controls offer **Back**, **Reader view** (which extracts the readable article content into the standard OpenNews reader layout), and **View source**.


## 3. Write story files

Story files are plain UTF-8 Markdown. Put metadata in the manifest; the Markdown file contains the story:

```markdown
# Town hall publishes its spring schedule

The town shared its schedule for the spring.

![The meeting room](../images/meeting-room.jpg)
```

Markdown images support both Pandoc's size suffix and Obsidian's embed form:

```markdown
![Meeting room](../images/meeting-room.jpg =640x360)

![[../images/meeting-room.jpg|640x360]]

![[../images/meeting-room.jpg|640]]
```

Dimensions are in pixels: `640x360` sets width and height, while `640` sets width only. Each dimension must be between 1 and 4096. Images remain responsive to the story column width.

### Supported Markdown

The story renderer supports these Markdown forms:

- Paragraphs: consecutive nonblank lines are joined into one paragraph; separate paragraphs with a blank line.
- Headings: `#` through `######`, followed by a space and the heading text.
- Emphasis: `**bold**` and `*italic*`.
- Inline code: surround text with single backticks, like `` `code` ``.
- Links: `[link text](https://example.org/page)`; relative URLs resolve from the story file. HTTP, HTTPS, and `mailto:` links are allowed.
- Images: `![description](../images/photo.jpg)`; relative URLs resolve from the story file. Image dimensions can be set with the Pandoc suffix `![description](photo.jpg =640x360)` or Obsidian embed `![[photo.jpg|640x360]]`. Width-only and height-only forms are supported, and each dimension must be 1–4096 pixels.
- Unordered lists: start each item with `- ` or `* `.
- Ordered lists: start each item with a number and period, such as `1. `.
- Blockquotes: start a line with `> `.
- Horizontal rules: use at least three hyphens (`---`), asterisks (`***`), or underscores (`___`) on a line.
- Fenced code blocks: wrap code in lines starting with three backticks. A language label after the opening backticks is accepted but does not enable syntax highlighting.

## 4. Publish and check the files

1. Publish the manifest, stories, and assets at stable HTTP(S) URLs.
2. Ensure each URL uses the correct content and file path, including letter case.
3. If the reader is served from a different origin, configure CORS to permit browser `GET` requests for the manifest, stories, and assets.
4. Open the manifest URL directly and validate that it is valid JSON.
5. Check every relative link in the manifest and Markdown against the location of its referring file.

## 5. Encrypt source content

Encryption is optional. OpenNews-compatible content uses:

- AES-256-GCM for authenticated encryption.
- PBKDF2 with HMAC-SHA-256 and 250,000 iterations to derive the AES key from a passphrase.
- A new random 16-byte salt and 12-byte IV for every encrypted item.
- Standard Base64 encoding for the salt, IV, and ciphertext.
- The Web Crypto API's AES-GCM ciphertext, which includes its authentication tag.

The JSON envelope for encrypted text is:

```json
{
  "format": "opennews-aes-gcm-v1",
  "algorithm": "AES-GCM",
  "kdf": "PBKDF2",
  "iterations": 250000,
  "salt": "base64-encoded-16-byte-salt",
  "iv": "base64-encoded-12-byte-iv",
  "ciphertext": "base64-encoded-ciphertext-and-authentication-tag"
}
```

Binary image envelopes use the same fields and add a `mediaType` field, such as `"image/png"` or `"image/jpeg"`. Do not reuse a salt/IV pair. A wrong passphrase or modified ciphertext fails authentication and does not produce readable content.

### Encrypting a complete source

Serialize the complete manifest as JSON, encrypt that text, and publish the resulting JSON envelope at the manifest URL (for example, `manifest.json`). The manifest URL remains public, but its source title, story metadata, links, and other contents are encrypted. The reader needs the passphrase to decrypt the manifest, then read the story list and fetch the story files.

Use a passphrase supplied separately to readers. Do not put that passphrase in `source.key` in a publicly readable manifest: that field is plaintext and defeats the privacy the encryption is meant to provide. A key placed inside an encrypted manifest is protected by the manifest encryption, but everyone who unlocks that manifest can read it.

Choose a long, randomly generated passphrase and distribute it over a separate trusted channel.

### Encrypting individual stories

Encrypt the full UTF-8 Markdown text and publish the envelope as a JSON file, commonly ending in `.encrypted`. In the manifest, set `encrypted` to `true` or use a story link ending in `.encrypted`.

When only the story file is encrypted, its title, preview, author, publication date, thumbnail URL, and story URL remain visible in the plaintext manifest. Encrypt the whole manifest as well if that metadata should be private. A story `key` field in a plaintext manifest is visible to anyone who can fetch the manifest; omit it and distribute the passphrase separately when it must remain private.

### Encrypting thumbnails and body images

Encrypt image bytes—not a text rendering of the image—and publish the resulting envelope as JSON, commonly at a URL ending in `.encrypted`.

- For a thumbnail, set the manifest `thumbnail` to the encrypted envelope URL.
- For a body image, use the encrypted envelope URL in the Markdown image link.
- Include the original image MIME type in `mediaType`, for example `image/png`, `image/jpeg`, `image/gif`, `image/webp`, or `image/svg+xml`.
- Use the story's passphrase for its story, thumbnail, and body images. A source passphrase can also decrypt those assets.

The encrypted bytes are not directly viewable as an image. The reader downloads the envelope, decrypts the bytes in the browser, and displays the result from a temporary in-memory object URL.

### Portable Web Crypto helpers

The following self-contained JavaScript uses Web Crypto and built-in text/binary encoding APIs to read or write the envelope format above. Run it in a secure JavaScript context (HTTPS or localhost). `encryptText` accepts manifest JSON text or Markdown text; `encryptResource` accepts a `Uint8Array` of file bytes and the file's MIME type. The decrypt helpers return UTF-8 text or raw bytes, respectively.

```js
const ENVELOPE_FORMAT = "opennews-aes-gcm-v1";
const KDF_ITERATIONS = 250000;

function toBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function deriveEncryptionKey(passphrase, salt) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: KDF_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptBytes(passphrase, bytes, mediaType) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveEncryptionKey(passphrase, salt);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
  return {
    format: ENVELOPE_FORMAT,
    algorithm: "AES-GCM",
    kdf: "PBKDF2",
    iterations: KDF_ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(encrypted)),
    ...(mediaType ? { mediaType } : {})
  };
}

async function encryptText(passphrase, text) {
  return encryptBytes(passphrase, new TextEncoder().encode(text));
}

async function encryptResource(passphrase, bytes, mediaType) {
  return encryptBytes(passphrase, bytes, mediaType);
}

async function decryptBytes(passphrase, envelope) {
  if (
    !envelope ||
    envelope.format !== ENVELOPE_FORMAT ||
    envelope.algorithm !== "AES-GCM" ||
    envelope.kdf !== "PBKDF2" ||
    envelope.iterations !== KDF_ITERATIONS
  ) {
    throw new Error("Unsupported encrypted-content envelope.");
  }
  const salt = fromBase64(envelope.salt);
  const iv = fromBase64(envelope.iv);
  if (salt.length !== 16 || iv.length !== 12) {
    throw new Error("Invalid salt or IV length.");
  }
  const key = await deriveEncryptionKey(passphrase, salt);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    key,
    fromBase64(envelope.ciphertext)
  );
  return new Uint8Array(plaintext);
}

async function decryptText(passphrase, envelope) {
  return new TextDecoder().decode(await decryptBytes(passphrase, envelope));
}

async function decryptResource(passphrase, envelope) {
  return decryptBytes(passphrase, envelope);
}
```

Example usage. This assumes `manifest`, `markdownText`, `imageBytes`, `imageMediaType`, and the separately distributed passphrases have already been supplied by the publisher:

```js
const sourceEnvelope = await encryptText(sourcePassphrase, JSON.stringify(manifest));
const storyEnvelope = await encryptText(storyPassphrase, markdownText);
const thumbnailEnvelope = await encryptResource(storyPassphrase, imageBytes, imageMediaType);

const sourceFileContents = JSON.stringify(sourceEnvelope, null, 2);
const storyFileContents = JSON.stringify(storyEnvelope, null, 2);
const thumbnailFileContents = JSON.stringify(thumbnailEnvelope, null, 2);

const restoredManifest = JSON.parse(await decryptText(sourcePassphrase, sourceEnvelope));
const restoredStory = await decryptText(storyPassphrase, storyEnvelope);
const restoredImageBytes = await decryptResource(storyPassphrase, thumbnailEnvelope);
```

Save each `*FileContents` string as the JSON file at the corresponding URL referenced by the source. Keep passphrases out of these files and out of source-control history.

### Key handling and privacy limits

- The reader derives keys and decrypts source manifests, stories, and images in the browser. The app's fetch requests retrieve encrypted files and do not include a passphrase.
- User-entered keys are stored in that browser's local storage and may be included in a state export. Protect exports and any local backups.
- A key included in a plaintext manifest is not secret. Anyone who can download that manifest can read it.
- The hosting server still sees requested URLs, request timing, client network information, and encrypted file sizes. Encrypt the complete manifest to conceal story titles and paths contained in it.
- This protects content only when the reader application itself is trusted and unmodified. A compromised page serving the JavaScript could capture passphrases before encryption or decryption.

