# Image Archiver

A SillyTavern extension that keeps the images in your chats working after the original host deletes them.

Many character cards embed images from file hosts such as catbox.moe, imgchest, imagedelivery.net or charhub. Those links often stop working, and the chat is left showing broken images. Image Archiver downloads every embedded image to your own SillyTavern folder and points the chat at the local copy, so you keep an archived version on your device.

This WILL overwrite the link on your chats, so if you don't want to lose them you must back them up.

## Features

- **Automatic:** archives the images whenever you open a chat, and after new or edited messages. It waits until a reply has finished streaming.
- **Finds images in any common form:**
  - Markdown embeds: `![](https://...)`
  - HTML tags: `<img src="...">`, `<video poster="...">`, `<source src="...">`
  - CSS backgrounds: `url(https://...)`
  - Optionally, plain links ending in `.png`, `.jpg`, `.gif`, `.webp`, `.bmp`, `.mp4` or `.webm`
- **Rewrites everything that's shown:** the message, all of its swipes, and any display text.
- **Works on more than the open chat:**
  - Every saved chat of the current character
  - The character card's first message, alternate greetings and creator notes, so new chats start with local images
- **Doesn't download the same image twice:** each file gets a name based on its address, and the extension remembers what it has already saved.
- **Checks what it saves:** a file is only kept if its content really is an image or video. Dead links and ordinary web pages are left untouched.
- **No setup needed:** SillyTavern's own server does the downloading, so the browser's cross-site blocking (CORS) doesn't get in the way. You don't need the CORS proxy, server plugins or any change to `config.yaml`.

## Installation

1. In SillyTavern, open **Extensions** (the stacked-blocks icon).
2. Click **Install Extension**.
3. Paste this repository's URL and click **Save**.
4. Reload the page if the extension doesn't appear right away.

To install manually, copy this folder into `data/<your-user>/extensions/` (for example `data/default-user/extensions/image-archiver`) and reload SillyTavern.

## Usage

Open **Extensions → Image Archiver**.

| Setting | Default | What it does |
| --- | --- | --- |
| Archive automatically when a chat is opened | On | Archives the open chat every time it loads. |
| Archive images in new / edited messages | On | Archives images that appear in new or edited messages. |
| Also rewrite the character card's greetings & creator notes automatically | Off | Changes the card file itself when a chat is opened. |
| Include bare links ending in .png/.jpg/.gif/… | On | Also archives plain image links that aren't embeds. |

**Buttons:**

- **This chat:** archives the open chat now. Links that failed earlier are retried.
- **All chats of character:** goes through every saved chat of the current character, including ones you haven't opened.
- **Character card:** rewrites the first message, alternate greetings and creator notes of the current card.

**Slash command:**

```
/archive-images                 archive the current chat
/archive-images scope=all       archive every chat of the current character
/archive-images scope=card      archive the character card's greetings and creator notes
```

The command returns the number of images archived.

## Where the files go

Images are saved to:

```
data/<your-user>/user/images/<character name>/
```

For example, `https://files.catbox.moe/05a4rd.png` becomes:

```
![](/user/images/Image%20Tests/05a4rd_042ed31c82.png)
```

Back up this folder together with your chats. The chats now point at these files.

## Limitations

- An image that already returns 404 can't be recovered. The extension can only protect images that still work when it runs, which is why it runs every time you open a chat.
- AVIF and HEIC images are left as remote links, because SillyTavern's image upload doesn't accept those formats.
- In group chats, only the open chat is archived. **All chats of character** and **Character card** only work in single-character chats.
- Changes are written to your chat and card files. Back them up first if you want to keep the original links.

## License

MIT
