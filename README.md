# Disguise CMS

A content management and scheduling tool for [disguise](https://www.disguise.one) media servers. Built as an Electron desktop app with a local Express web server, so it can be operated either from the tray app or from any browser on the same network.

> **Disclaimer:** This is an unofficial internal tool and is not affiliated with, endorsed by, or supported by disguise. It uses the disguise HTTP/Python API which is subject to change between disguise software versions. Use at your own risk in production environments. Always test on a non-live system first.

---

## Features

- **Home Dashboard** — live clock, FPS readout via the disguise live-update WebSocket, upcoming 24-hour schedule at a glance, NAS file stats, and director connection status
- **Content Management** — browse your NAS storage, upload files, navigate subfolders, and push content to the disguise machine via Robocopy with real-time progress
- **HAP Codec Detection** — automatically identifies video files that disguise cannot play and offers one-click conversion to HAP `.mov` using a bundled FFmpeg (downloaded on first run)
- **Layers Tab** — list all disguise tracks, assign media files to layers, rename tracks, duplicate templates, and play a track directly from the UI
- **Bin Detection** — tracks in the disguise recycle bin are highlighted in red so you can spot stale content at a glance
- **Scheduler** — Google Calendar-style week view; drag tracks onto the calendar, set repeat (once / daily / weekly), and the daemon fires the correct disguise transport commands automatically
- **Electron Tray App** — runs in the system tray, minimises to tray on close, includes a native folder picker for NAS path setup
- **Windows Service** — optional background service mode so the server starts with Windows without a logged-in user

---

## Requirements

| Requirement | Version |
|---|---|
| Node.js | 18 or later |
| npm | 9 or later |
| disguise software | r27 or later (Python API required) |
| OS | Windows 10 / 11 (Robocopy is built-in) |

---

## Installation

### From source

```bash
# Clone the repo
git clone https://github.com/your-username/disguise-cms.git
cd disguise-cms

# Install dependencies
npm install
```

### Run as a web server only

```bash
npm start
# Server starts on http://localhost:3500
```

### Run as the Electron desktop app

```bash
npm run app
```

### Build a distributable installer (Windows)

```bash
npm run dist
# Produces dist/Disguise CMS Setup x.x.x.exe
```

---

## Configuration

Open the app and click **⚙ Admin** in the top-right corner (or navigate to `/admin.html`).

| Setting | Description |
|---|---|
| **NAS Path** | UNC or local path to your media storage — e.g. `\\NAS\Media` |
| **Director IP** | IP address of the disguise director machine |
| **Director Port** | HTTP port of the disguise API (default `80`) |
| **Server Port** | Port the CMS web server listens on (default `3500`) |

Settings are saved to `config.json` in the app's user-data directory and persist between restarts.

---

## Usage

### Pushing content

1. Browse to a folder in the **NAS** panel on the left
2. Select one or more files (or use **Push All**)
3. Set a target path on the disguise machine (e.g. `\\d3machine\d3 Projects\my-project\objects\VideoFile`)
4. Click **⇄ Push Selected** or **⇄ Push All**

Robocopy handles the transfer; progress and logs are shown in real time.

### Converting video to HAP

Files that disguise cannot play are highlighted with a pink border. Click a file to open the conversion dialog — the tool will re-encode it to HAP `.mov` and save it to a `converted/` subfolder alongside your originals.

FFmpeg is downloaded automatically on first launch (BtbN GPL build with HAP support, ~120 MB, stored in the app's user-data folder).

### Playing tracks

Open the **Layers** tab, select a track from the sidebar, and click **▶ Play**. The server sends a Python command to the disguise director to jump to frame 0 of that track and begin playback.

### Scheduling

1. Open the **Scheduler** tab
2. Drag a track chip from the right panel onto the calendar at the desired time
3. Click the event to set it to **Once**, **Daily**, or **Weekly**
4. The CMS daemon checks the schedule every 5 seconds and fires the transport command automatically

### Windows Service

To run the CMS as a background Windows service (starts on boot, no user login required):

```bash
npm run install-service
# To remove:
npm run uninstall-service
```

---

## Project Structure

```
disguise-cms/
├── electron/
│   ├── main.js          # Electron main process — window, tray, IPC
│   └── preload.js       # Electron context bridge
├── app-window/
│   └── index.html       # Electron control window (start server, pick NAS path)
├── public/
│   ├── index.html       # Main web UI (Home, CMS, Layers, Scheduler tabs)
│   ├── admin.html       # Admin / settings panel
│   └── style.css        # Shared styles
├── server.js            # Express server — all API endpoints, scheduler daemon
├── install-service.js   # Windows service installer (node-windows)
├── uninstall-service.js # Windows service uninstaller
└── package.json
```

---

## API Overview

The Express server exposes a REST API used by the frontend:

| Endpoint | Method | Description |
|---|---|---|
| `/api/home` | GET | Dashboard data: schedule, NAS stats, director info |
| `/api/files` | GET | List NAS files and folders |
| `/api/codec-status` | GET | HAP compatibility check for current folder |
| `/api/push` | POST | Start a Robocopy transfer |
| `/api/director/python` | POST | Execute a Python script on the disguise director |
| `/api/director/play-track` | POST | Play a named track in disguise |
| `/api/schedule` | GET / POST | List or save scheduled events |
| `/api/schedule/:id` | DELETE | Remove a scheduled event |
| `/api/server-info` | GET | Local IPs and port |

A WebSocket server (`ws://localhost:3500`) broadcasts transfer progress, upload events, and scheduler triggers to all connected clients.

---

## License

MIT — see [LICENSE](LICENSE) for details.

> This project uses the disguise Python and HTTP APIs. Refer to the [disguise developer documentation](https://developer.disguise.one) for API reference and terms of use. The disguise name and trademarks belong to disguise technologies ltd.
