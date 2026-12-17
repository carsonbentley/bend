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

- **Sidebar with vertical tabs.** New tabs stack at the top. Drag tabs to reorder them, or drag them into the top section to pin them.
- **Spaces.** Each space has its own color, tabs and its own profile, so logins and cookies stay separate (for example, Personal and Work). Switch with the dots at the bottom of the sidebar or ⌘/Ctrl+1–9. Double-click the space name to rename it, right-click it for more.
- **Pinned tabs** stay until you unpin them.
- **Auto-archive.** Unpinned tabs you haven't looked at for 12 hours move to the archive (the 🗄 button). Change the window from the Command Bar ("Archive Unpinned Tabs After …"). Closed tabs go to the archive too.
- **Split View.** Show two tabs side by side: right-click a tab and choose "Open in Split View", or press ⌘/Ctrl+Shift+=.
- **Command Bar** (⌘/Ctrl+T). Type a URL or search, jump to any open tab in any space, search history, or run commands such as "New Space" or "Change Space Color".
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
- Find in page, downloads panel, mini windows for links opened from other apps
- Folders inside the sidebar, Boosts (custom CSS/JS per site)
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
