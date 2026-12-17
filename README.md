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

- Chrome extensions, password manager and autofill, sync across devices
- Find in page, downloads panel, Peek previews, Boosts (custom CSS/JS per site)
- Auto-updates (they need code signing)
- Packaged installers (`electron-builder`) and auto-updates

## Keeping it secure

Electron ships Chromium. Upgrade the `electron` dependency every few weeks to get Chromium security fixes:

```bash
npm install electron@latest
```

## Building the Mac app

```bash
npm run dist:mac
```

This writes unsigned `.dmg` files for Apple Silicon (`arm64`) and Intel (`x64`) to `dist/`.

GitHub Actions (`.github/workflows/build.yml`) does the same on a Mac runner:

- Every push to `main` and every pull request builds the `.dmg`. Download it from the run's **Artifacts** section.
- Pushing a version tag publishes a GitHub Release with the `.dmg` attached:

  ```bash
  npm version patch   # bumps package.json and creates a tag like v0.1.1
  git push --follow-tags
  ```

### Opening an unsigned build

The app isn't signed or notarized, so macOS will say it "is damaged" or "can't be opened" the first time. After dragging Bend into Applications, run this once:

```bash
xattr -cr /Applications/Bend.app
```

Then open it normally. Builds you make yourself with `npm run dist:mac` don't need this.

### Using Bend as your default browser

The packaged app registers itself for `http` and `https` links. To send links from other apps to Bend's mini window, open System Settings → Desktop & Dock → Default web browser and pick Bend.
