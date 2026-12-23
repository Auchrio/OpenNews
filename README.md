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
- Should be cheap to host, and easy to replicate by third party's to promote proxy's of the service and block takedown attempts.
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
The markdown files for the news-stories should contain a short (optional) header, which links to a thumbnail (if not included the story will display on the feed with no thumbnail), and a short preview for the feeds news card (if this isn't included the first X characters of the story will be used instead, where X is the maximum space available in the card) (preview text will also be cutoff on the card if provided text is too long)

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

An example of the header of a markdown file is below

```md
---
thumbnail: https://example.org/news-story-1.png
preview: "This story is a very important test of the news feed, so if that interests you please read"
---

# Very important news story
Very important body text.
```

### Sanity check

Apon research the closest service like the one described, would be an RSS feed, however I believe that RSS feeds are not openly accessible enough to those who are not tech-literate, and are dwarfed by larger mainstream news sites.
