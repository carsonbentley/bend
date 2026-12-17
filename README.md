# Bend

A personal, sidebar-first web browser built on Electron, inspired by the "browser as a workspace" idea: vertical tabs, Spaces, pinned tabs, auto-archiving, Split View and a Command Bar.

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
npm install
npm start
```

No developer account or code signing is needed to run it on your own machine.

## Features

- **Sidebar with vertical tabs** on a dark theme tinted by each space's color. New tabs stack at the top.
- **Favorites.** A grid of icons at the top of the sidebar, shared by every space. Drag a tab onto the grid, or right-click it and choose "Add to Favorites".
- **Spaces.** Each space has its own color, tabs and its own profile, so logins and cookies stay separate (for example, Personal and Work). Switch with the dots at the bottom of the sidebar, ⌘1–9, Ctrl+Tab, or a two-finger swipe sideways over the sidebar.
- **Pinned tabs and folders.** Drag tabs above the divider to pin them. Folders hold pinned tabs; drag a tab onto a folder, or right-click → Move to Folder. Double-click a folder to rename it.
- **Auto-archive.** Unpinned tabs you haven't looked at for 12 hours move to the archive (the button at the bottom left). "Clear" next to the divider archives all of today's tabs at once.
- **Hidden sidebar.** ⌘S hides the sidebar; move the pointer to the left edge of the window and it slides back out over the page.
- **Split View.** Show two tabs side by side: right-click a tab and choose "Open in Split View", or press ⌘⇧=.
- **Command Bar** (⌘T). Type a URL or search, jump to any open tab or favorite, search history, or run commands such as "New Space" or "Change Space Color".
- **Mini windows.** Links opened from other apps, and "Open Link in Mini Window", open in a small window with just an address and an "Open in <space>" button that moves the page into your sidebar. ⌘⌥N opens an empty one.
- Permission prompts (camera, microphone, location, notifications) ask before a site gets access.

## Auto-grouping

Today's tabs group themselves into named folders by topic, all the time, like Arc's Tidy Tabs but without asking and without the cloud.

- Each tab's title, site, description and first heading are turned into a vector by a small on-device model ([gte-small](https://huggingface.co/Xenova/gte-small), about 34 MB), running in a background process with [transformers.js](https://huggingface.co/docs/transformers.js).
- Tabs are grouped by cosine similarity with average-linkage clustering, and groups keep their names as tabs come and go.
- Groups are named on-device: the site name when a group is one site, otherwise the phrase from the tabs that best matches the group's meaning.
- No API keys and no network calls. The first `npm start` downloads the model once from Hugging Face into Bend's data folder.
- Drag a tab out of a group to keep it loose; right-click a group to rename it, ungroup it, or turn auto-grouping off. It's also in File → Group Tabs Automatically.

`npm run eval:grouping` scores the grouping against 72 hand-labeled tabs in `eval/tabs.json` (pairwise precision 0.99, recall 0.79 with the shipped settings). The **Tab grouping eval** GitHub Action runs it on every change to the grouper.

## Importing from Arc

File → **Import from Arc…** (or "Import from Arc" in the command bar) copies your Arc setup into Bend. Run it before Arc shuts down on December 22, 2026.

- Bend reads Arc's files on your Mac directly: `~/Library/Application Support/Arc/StorableSidebar.json` for spaces, pinned tabs, folders, open tabs and favorites, and `User Data/Default/History` for the last 5,000 pages you visited. Arc can stay open.
- If Arc's folder is gone or unreadable, Bend asks for the file from Arc → Settings → Advanced → Export Data. That file has spaces, favorites and folders but no titles or history.
- Spaces are matched by name and tabs by URL, so running it twice doesn't duplicate anything.
- Passwords aren't imported, because Bend doesn't store passwords. Export them from `arc://password-manager/settings` and import the CSV into Apple Passwords or your password manager.

## Extensions

File → **Add Extensions…** (or "Add Extensions" in the command bar) opens the Chrome Web Store. Click **Add to Chrome** on any extension and Bend installs it. Installed extensions show as buttons at the right of the URL field: click one to open its popup, right-click to remove it.

- Extensions are installed once and loaded into every space. Each space keeps its own extension storage, so you sign in to an extension once per space.
- Extensions update themselves from the Web Store.
- Built on [electron-chrome-extensions](https://github.com/samuelmaddock/electron-extensions) and electron-chrome-web-store (MIT). Most popup, content-script and tab APIs work. Some Chrome APIs are missing, so a few extensions won't work fully.
- **Passwords:** use the 1Password or Bitwarden extension. Apple's iCloud Passwords extension can't work in Bend: since macOS 15.4 Apple's password helper only talks to browsers that are code-signed and on Apple's own allowlist, and adding a browser to that list takes a macOS update.
- **Desktop app links** (native messaging): extensions can talk to their desktop apps, like Bitwarden's "unlock with biometrics". At startup Bend copies the app manifests that Chrome, Arc, Brave, Edge, Chromium or Vivaldi already have into `~/Library/Application Support/Bend/NativeMessagingHosts`, so turn on browser integration in the desktop app for one of those browsers and restart Bend. You can also drop a manifest into that folder yourself.
- 1Password's app link needs Bend to be signed with an Apple Developer ID and notarized; 1Password refuses unsigned browsers. Until then the 1Password extension works on its own (sign in to it directly).
- Extension background workers only get these APIs with Chromium's sandbox on, which is the default. Don't start Bend with `--no-sandbox`.

## Keyboard shortcuts

⌘ on macOS, Ctrl on Windows and Linux.

| Shortcut | Action |
|---|---|
| ⌘T | Command Bar / new tab |
| ⌘L | Edit the current tab's address |
| ⌘W | Close tab (it goes to the archive) |
| ⌘⇧T | Reopen last closed tab |
| ⌘D | Pin or unpin tab |
| ⌘⇧K | Archive today's tabs |
| ⌘⌥N | New mini window |
| Ctrl+Tab / Ctrl+⇧Tab | Next / previous space |
| ⌘S | Show or hide the sidebar |
| ⌘⇧= / ⌘⇧- | Split View with the last tab / close Split View |
| ⌘1–9 | Switch space |
| ⌘[ / ⌘] | Back / forward |
| ⌘R | Reload |
| ⌘⇧C | Copy the current URL |
| ⌥⌘I (Ctrl+Shift+I) | Developer tools for the page |

## How it's built

- `src/main.js`: the main process. One window, one `WebContentsView` per open tab, and a UI view for the sidebar. The UI view is stretched over the whole window while the Command Bar is open.
- `src/store.js`: spaces, tabs, archive, history and settings, saved as JSON in the app's user-data folder.
- `src/preload.js`: the small, allow-listed bridge between the sidebar and the main process.
- `src/ui/`: the sidebar and Command Bar, in plain HTML, CSS and JavaScript with no build step.

Each space uses its own persistent session (`persist:space-<id>`). Tabs are loaded lazily, so pinned tabs cost nothing until you open them.

## Not built yet

- Built-in password manager and autofill, sync across devices
- Find in page, downloads panel, Peek previews, Boosts (custom CSS/JS per site)
- Registering Bend as the default browser in the packaged app (needed for links from other apps to reach the mini window)
- Packaged installers (`electron-builder`) and auto-updates

## Keeping it secure

Electron ships Chromium. Upgrade the `electron` dependency every few weeks to get Chromium security fixes:

```bash
npm install electron@latest
```
