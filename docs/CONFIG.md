# Configuration

Three places shape Jarvis:

1. `~/jarvis-web/.env`: who you are, keys, hardware names. Restart after changes: `systemctl --user restart jarvis-web`.
2. The HUD settings panel (gear icon): voice, humor, quiet hours, claps, wake word, camera behaviour. Saved in `~/jarvis-web/.settings.json`.
3. The workspace files in `~/.openclaw/workspace`: personality, rules, goals, memory. Plain Markdown; Jarvis reads them every turn or on demand.

## `.env`

One `KEY=value` per line, comments on their own lines. Environment variables with the same name win over the file.

| Key | Default | What it does |
|---|---|---|
| `OWNER_NAME` | `the owner` | What Jarvis calls you, in prompts, greetings and texts |
| `HOME_CITY` | empty | Weather and the morning brief |
| `TIMEZONE` | the laptop's | Calendar events and reminders (IANA name, like `America/Toronto`) |
| `VOCAB` | empty | Comma separated names and words for the speech to text hints |
| `PAY_DAYS` | `15,30` | Days of the month for payday reminders (30 means the last day in February); weekends move to the Friday before |
| `COACH_TONE` | hard, dark and funny | How the gym and cleaning coach roasts you |
| `JW_PUBLIC_URL` | `http://127.0.0.1:8787` | Your Tailscale serve URL; used for phone links, push notifications and the calendar sign in |
| `PRESENCE_IP` | empty | Your phone's Tailscale IP; home while it answers, away when it stops |
| `OPENROUTER_API_KEY` | | Required. See [API-KEYS.md](API-KEYS.md) |
| `TAPO_HOST`, `TAPO_USER`, `TAPO_PASS`, `TAPO_CLOUD_PASS` | | Room camera |
| `SPEAKER_NAME`, `EARBUDS_NAME` | `speaker`, `earbuds` | What you call them; also the Bluetooth names Jarvis connects to |
| `SPEAKER_SINK`, `EARBUDS_SINK`, `LAPTOP_SINK` | empty | PipeWire sink names from `pactl list short sinks` for music routing |
| `TWILIO_FROM` | empty | Your Twilio number |
| `JW_SMS_URL` | funnel port 10000 | Public URL of the incoming text webhook |
| `JW_PORT` | `8787` | App port. Environment variable only (set it in the systemd unit); `kiosk.sh` and `jarvis-mcp.js` assume 8787 |
| `JW_GATEWAY` | `http://127.0.0.1:18789` | OpenClaw gateway address. Environment variable only |

## Settings you change by voice or in the HUD

Stored in `.settings.json`. A few worth knowing:

| Setting | Meaning |
|---|---|
| `quietStart`, `quietEnd` | Quiet hours (default 23 to 7): no spontaneous speech, quiet earcons |
| `clap`, `clapSingle` | Clap to wake (on by default), single or double |
| `heyJarvis` | Spoken wake word (needs openWakeWord, see SETUP.md) |
| `voice` | The Gemini voice (default Charon) |
| `humor` | 0 to 100 |
| `location` | Weather city (starts as `HOME_CITY`) |
| `newsChannels` | YouTube channel URLs for "what's new" |
| `morningChannels` | `[[key, handle], ...]` for the morning video gists, for example `[["news1", "SomeChannel"]]` |
| `autoAway`, `awayAfterMin` | Away mode from your phone's presence |
| `faceTrack` | Camera follows your face (do not use with the camera's own auto track) |
| `protocols` | `false` turns every protocol off |
| `protoAsk` | `false` makes Radio Silence, Player One and Popcorn engage without asking first |
| `protoAlways` | `{ "player": true }` and so on: the protocols you answered "yes, always" to |
| `companyMode` | `false` turns the Boardroom Protocol off |
| `recall` | `false` turns automatic memory recall off |
| `recallMin` | How close a memory must be to ride along (default 0.42; lower recalls more) |
| `spokenCap` | How many characters he says before "Want more?" (default 280) |

## Models

The model ids are constants near the top of `server.js` and in a few feature sections (search for `_MODEL`). Brain: `deepseek/deepseek-flash` through OpenClaw. If a provider retires a model, change the id there and restart.

## Personality

- `IDENTITY.md` is loaded into every turn: keep it under about 9,000 characters or replies slow down.
- `SOUL.md` is Jarvis's own; he rewrites its "Open threads" and "Lately" sections every night. The reflection restores the previous version if the result is too long, has dashes, or loses a section.
- `USER.md` and `MEMORY.md` are folded from daily notes at night. Editing them during the day breaks the prompt cache, so Jarvis writes to `memory/YYYY-MM-DD.md` instead.
- `AGENTS.md` keeps the 15 best lessons from corrections.

## Changing the code

`server.js` is one large file. Patch it in place and keep a backup:

```bash
cd ~/jarvis-web && cp server.js server.js.bak && nano server.js
node --check server.js && systemctl --user restart jarvis-web && journalctl --user -u jarvis-web -f
```

After adding or renaming a tool, run `./scripts/doctor.sh` (name clash check plus a real brain turn).
