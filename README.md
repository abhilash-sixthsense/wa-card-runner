# WhatsApp New Year Image Sender (`wa-ny`)

A simple, plain-JavaScript automation script built on [`whatsapp-web.js`](https://github.com/pedroslopez/whatsapp-web.js) to send a predefined image and caption to your WhatsApp contacts and active groups—with dry-run testing, saved sessions, randomized delays, and crash-safe resume/failover.

> **Heads-up:** Unofficial WhatsApp automation violates WhatsApp's Terms of Service and can result in temporary or permanent account restrictions regardless of delays. Use at your own risk.

---

## Features

- **Plain JavaScript:** No TypeScript or build step required.
- **Independent session storage:** Uses `LocalAuth` under `./wwebjs_session/`—you do **not** need to log out of WhatsApp Web in your browser.
- **Dry-run safety mode:** Lists all discovered contacts and active groups, writes `targets.json` and `state.json`, and sends **only** to `TEST_CONTACT` from `.env`.
- **Exited & read-only group filtering:** Skips groups you've left, read-only chats, and announcement-only groups.
- **Continuity across runs:** Tracks per-target status (`pending`, `sent`, `failed`, `skipped`), attempts, and timestamps in `state.json` using atomic temp-file writes.
- **Run lock & retry/backoff:** Uses `.send.lock` (with PID/age check) to prevent overlapping runs and retries transient failures with exponential backoff while quarantining permanent errors.
- **Session failover:** Supports falling back across configured `CLIENT_IDS` (`ny-primary`, `ny-backup`) if authentication fails or disconnects.

---

## Project Structure

```text
wa-ny/
├── .env                  # Runtime configuration (not committed)
├── happy-new-year.jpg    # Image to send
├── send.js               # Main script
├── package.json
├── wwebjs_session/       # Generated LocalAuth session folders
├── targets.json          # Snapshot of discovered contacts & groups
├── state.json            # Persistent per-target delivery ledger
└── .send.lock            # Temporary lock file during execution
```

---

## 1. Installation

```bash
mkdir wa-ny && cd wa-ny
npm init -y
npm install whatsapp-web.js@1.34.8 qrcode-terminal dotenv
```

Place your image (e.g., `happy-new-year.jpg`) and `send.js` in the same folder.

---

## 2. Configuration (`.env`)

Create a `.env` file in the project root:

```ini
DRY_RUN=true
TEST_CONTACT=919876543210
IMAGE_FILE=happy-new-year.jpg
CAPTION=Happy New Year!
```

| Variable | Description |
| :--- | :--- |
| `DRY_RUN` | When `true`, prints all discovered contacts/groups and sends **only** to `TEST_CONTACT`. Set to `false` to send to the full queue. |
| `TEST_CONTACT` | Recipient for dry-run verification. Digits only with country code (no `+`, spaces, or dashes). |
| `IMAGE_FILE` | Filename of the image in the project root. |
| `CAPTION` | Caption sent alongside the image. |

---

## 3. Usage

### Step 1: Dry Run & QR Login
With `DRY_RUN=true`:

```bash
node send.js
```

1. Scan the QR code printed in your terminal via **WhatsApp → Linked Devices → Link a Device**.
2. Inspect the console output and generated `targets.json` to verify your contacts and active groups.
3. Confirm `TEST_CONTACT` received the image (test sends are **not** marked as `sent` in `state.json`).

### Step 2: Full Run
Set `DRY_RUN=false` in `.env`, then run:

```bash
node send.js
```

Because `LocalAuth` saves your session under `wwebjs_session/`, subsequent runs will reuse the session automatically without re-scanning.

---

## Continuity, Retries & Resetting

- **Resuming after a stop or crash:** Just run `node send.js` again. Any target marked `sent` or `skipped` in `state.json` will not be messaged again.
- **Stale lock file:** If the process was killed hard and won't start, the script reclaims dead PID locks automatically—or you can manually delete `.send.lock`.
- **Retrying exhausted failures:** Targets that hit `MAX_ATTEMPTS` stay marked `failed` in `state.json`. To retry them, set their `status` back to `"pending"` and `attempts` to `0`.
- **Resetting a session:** If a session becomes corrupted, delete the corresponding subfolder under `wwebjs_session/` (e.g., `wwebjs_session/session-ny-primary/`) and scan the QR code again.

---

## Recommended `.gitignore`

Treat your session folder and contact dumps as sensitive credentials/data:

```gitignore
node_modules/
.env
wwebjs_session/
targets.json
state.json
.send.lock
*.tmp
```


# In case of errors in rerun delete the *wwebjs_session* folder and run agin