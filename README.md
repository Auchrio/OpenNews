# OpenNews

### Mission Statement

A free and open source news platform which promotes freedom of expression and information accessibility, without external censorship or moderation.

### Core Principles

- Should be simple to use, with only the bare minimum of features needed to create a coherent news feed.
- Should be free of analytics or data storage, providing a pseudo-private news outlet.
- Should be open to anyone who wants to post a news-story, utilizing self hosting of data to combat abuse (using the platform to store data, using the platform to serve ad's to the user)
- Should be easy for users to find new news-sources to consume.
- Should integrate existing mainstream media, without paywalls or other access blocking.
- User accounts should be 100% optional, and utilize zero-knowledge server side storage, or 100% client sided storage.
- Should be cheap to host, and easy to replicate by third party's to promote proxy's of the service and block takedown attempts. (the frontend should be accessible via plain html, without the need for any backend processing)
- Should be completely not-for-profit, and contain no attempts to receive payments, voluntary or otherwise from users.

### Functionality

- Ability to edit the different sources included in the field.
- Ability to view all historic story's available on any single source, or user defined group of sources.
- Ability to find new sources easily\* (this is difficult due to the nature of the service) this could be done through sources on the platform linking to other sources (self-propagation), where sources could exist with the sole-purpose of listing sources (address-tables).
- Ability to sort the feed by date range, or by newest first.
- Should contain options for server-oblivious encryption of sources, and the source material itself, with the key to unlock the source being provided by the user (server never sees)

### Sources cont.

Sources for the site should be loadable from any trivial server available on the wider internet, or via sources on the local network, synergised via a JSON file hosted on the root address of said server, which points to the specific markdown files which host the individual news stories.

\
Story metadata belongs in the JSON manifest. Each story can specify its author, thumbnail, and feed preview there. If a preview is omitted, OpenNews derives one from the Markdown story text; if a thumbnail is omitted, the source logo is used when available. For large multi-year sources, include a `preview` for each story and split older stories into archive chunks with the optional `archives` field so the app can load history in the background without fetching every story file.

<br />

The source in its entirety should also have the option to be encrypted, at which point the user should be required to enter the decryption key in order to get the individual sources, which can also then be encrypted, with decryption keys being provided in the JSON itself, or again needed by the user, story title cannot be encrypted unless the entire source is encrypted.

Thumbnails can also be encrypted and should be decrypted with the same key as for the story, same for any other attached images in the story.

When grabbing the previews and thumbnails for the feed, a HTTP range request should be used to ensure that unnecessary bandwidth is used. 

An example of a JSON source listing is shown below:

```json
{
    "<id>": {
        "title": "This is a test news story"
        "link": "https://example.org/news-story-1.md"
    }
    "<id>": {
        "title": "This is a test encrypted news story"
        "key": "8b7dc72dedf26af939d908dacc136a19"
        "link": "https://example.org/news-story-2.md.encrypted"
    }
    "<id>": {
        "title": "This is a test encrypted news story where the key is not provided"
        "link": "https://example.org/news-story-3.md.encrypted"
    }
}
```

### Sanity check

Apon research the closest service like the one described, would be an RSS feed, however I believe that RSS feeds are not openly accessible enough to those who are not tech-literate, and are dwarfed by larger mainstream news sites.

## Running OpenNews

OpenNews is a static application. Serve the repository with any static web server:

```sh
python -m http.server 4173
```

Open `http://127.0.0.1:4173/`, then use **Sources** to manage sources, add a manifest URL or paste a JSON manifest, and export or import your source list. A source URL can point directly to a JSON file or to a directory; directory URLs default to `manifest.json`. Use the **Search** box to filter stories by title, preview, source, or author.
The header version and repository link are loaded from `version.json`.
Use **Options** to toggle dark mode or change the reading font; these preferences are stored locally in the browser.

## Manifest format

Both of these forms are accepted:

```json
{
  "source": {
    "title": "Example News",
    "author": "Example News staff",
    "logo": "./logo.png",
    "key": "optional-source-key",
    "recommendedSources": ["https://another.example/manifest.json"]
  },
  "stories": [
    {
      "id": "story-1",
      "title": "Example story",
      "author": "Example author",
      "link": "./story-1.md",
      "thumbnail": "./thumbnail.png",
      "preview": "A short feed preview",
      "publishedAt": "2026-12-23T10:30:00Z"
    }
  ]
}
```

The optional `author` field may be set on the source or on each story. A story-level author takes precedence over the source-level author. The optional source-level `logo` (or `avatar`) appears on the source feed page and is used as the story thumbnail when no story thumbnail is provided. Relative Markdown image links resolve against the story URL. The source attribution on each story opens that source's feed within OpenNews. When a source is added in the web app, its `recommendedSources` are offered in a dialog so readers can choose which related sources to add.

Stories whose `link` ends in `.html` or `.htm` (including `.html.encrypted`) are rendered as full-screen HTML stories. A manifest can also mark a story explicitly with `"format": "html"` or `"type": "html"`. HTML stories use `preview` and `thumbnail` from the manifest, and an optional `sourceUrl` points to the original article for the **View source** action (falling back to `link`). The floating story controls provide **Back**, **Reader view**, and **View source**; Reader view extracts the readable article content from the HTML story and displays it in the standard OpenNews reader layout. Story scripts and inline event handlers are stripped before display, and the HTML story runs in a script-disabled sandboxed frame.

See [usage.md](./usage.md) for a complete publishing guide, including encrypted manifests, stories, thumbnails, and body images.
For source structure and publishing requirements without reader-UI instructions, see [how-to-create-a-source.md](./how-to-create-a-source.md).

```json
{
  "story-1": {
    "title": "Example story",
    "link": "./story-1.md"
  }
}
```

### Large and historical sources

The feed loads quickly even when a source contains years of stories:

- Cards render in pages of 60, and more stories load automatically (or with the **Load more** button) as the reader scrolls.
- Previews and encrypted thumbnails are fetched only for cards near the viewport, using a small concurrency pool so opening a story is not stuck behind background requests.
- Manifests and derived previews are cached in the browser's IndexedDB. Cached manifests are shown immediately and revalidated with conditional requests; previews expire after 7 days. Encrypted story or thumbnail plaintext is not persisted to the cache.
- Sources can split older stories into archive files referenced by `archives`:

```json
{
  "source": { "title": "Example News" },
  "stories": [],
  "archives": ["./archive/2025.json", "./archive/2024.json"]
}
```

Archive chunks load only when the reader loads older stories or applies a date-range filter. See [how-to-create-a-source.md](./how-to-create-a-source.md#large-sources-and-archives) for the archive file format.

## Encryption

Encrypted stories use versioned JSON envelopes with AES-256-GCM and PBKDF2-SHA256 key derivation:

```json
{
  "format": "opennews-aes-gcm-v1",
  "algorithm": "AES-GCM",
  "kdf": "PBKDF2",
  "iterations": 250000,
  "salt": "base64-salt",
  "iv": "base64-12-byte-iv",
  "ciphertext": "base64-ciphertext"
}
```

Keys supplied in a manifest or entered by the user are stored locally and included in exported state. Keys placed in a publicly readable manifest are not secret; use an encrypted manifest and a key entered by the reader for private sources.
