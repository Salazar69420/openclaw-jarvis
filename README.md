# Jarvis on OpenClaw

A personal AI that lives on your own laptop. You talk to it out loud at home (clap twice, then talk), it answers with a voice, shows things on the laptop screen, looks through a room camera, runs your calendar, coaches your gym habit, tracks your money, and follows you to your phone as a private app.

The brain is [OpenClaw](https://docs.openclaw.ai) (open source agent gateway) running DeepSeek Flash. Everything else in this repo is the body: voice, ears, eyes, screen, phone app and about 70 laptop tools.

This is one person's real daily setup, built over a few weeks with AI pair programming, made shareable. It works and it is used every day, but it is not a polished framework: `jarvis-web/server.js` is one big file that grew patch by patch. Read [Status](#status) before you start.

## What it does

- **Voice at home.** Double clap or tap, talk, and Jarvis answers out loud while the reply is still being written. Echo cancelled mic, so you can cut him off mid sentence. Hindi and English mixes are understood; replies are in English.
- **Laptop screen (HUD).** A full screen kiosk that shows videos, web pages, notes, live charts that draw themselves, live dashboards (money, laptop, gym), spreadsheets you can talk through, and up to six windows at once.
- **Phone app.** The same Jarvis as an installable web app over Tailscale: chat, voice, files, push notifications, the live room camera. Nothing is open to the internet.
- **Eyes.** A Tapo pan and tilt camera (optional): "who's at the door", away mode alerts, a daily room sweep with a mess score, auto follow.
- **Laptop control.** Volume, brightness, Bluetooth, Wi-Fi devices, screen reading, keyboard and mouse, a real browser it drives step by step while you watch.
- **Life stuff.** Reminders and timers, Google Calendar, a morning brief (weather, calendar, gym, money left, the newest videos from your news channels), promises it holds you to, a Sunday review, a day story every night.
- **Money (optional).** Drop a bank CSV in the chat: categorised ledger, budget against actual, payday payback reminders, statement nudges. Never investment advice.
- **Coach (optional).** Books gym sessions around your calendar and roasts you (your chosen tone) when you skip.
- **Texts and calls (optional).** Twilio texting and an ElevenLabs phone agent.
- **Fast lane.** Common commands (volume, music route, timers, camera turns, "close it") skip the big model through a small decision model, in about 0.3 s.
- **Protocols.** Jarvis reads the room and behaves accordingly: Radio Silence (you are on a call: he hears and keeps notes, never speaks, then offers one follow-up with what you committed to), Boardroom (friends over: he speaks only when spoken to), Player One (gaming), Popcorn (watching something), Autopilot (out with earphones). He notices the situation and asks first: "Sir, shall I activate the Player One protocol? Seems like you are deep into a game."
- **Memory that comes back.** Every conversation is kept by day, and before each answer the few most relevant memories ride along automatically, ranked by meaning, exact words and recency.
- **Market data in one call.** Stocks, ETFs and company financials (revenue, free cash flow, capex, holdings) in under a second, with the chart drawn in the same call.
- **Short answers.** About two sentences out loud, then "Want more?". "Explain" or "go deep" lifts the limit.

## How it fits together

```mermaid
flowchart LR
  subgraph Laptop["Your laptop (Kali Linux)"]
    MIC["Mic + echo cancel\n(PipeWire)"] --> JW
    JW["jarvis-web\nNode server :8787\nears, voice, HUD, phone app, tools"] <--> GW["OpenClaw gateway\n:18789 loopback"]
    GW -- "MCP: jarvis tools" --> JW
    JW --> HUD["HUD kiosk\n(Chromium full screen)"]
    JW --> SPK["Speakers / Bluetooth"]
    CAM["Tapo camera"] <--> JW
  end
  GW -- "brain" --> DS["DeepSeek API\n(DeepSeek Flash)"]
  JW -- "speech to text, voice,\neyes, fast lane" --> OR["OpenRouter"]
  PHONE["Your phone\n(Tailscale)"] <-- "HTTPS :8443\n(tailscale serve)" --> JW
```

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Quick start

You need a 64 bit laptop or mini PC with a mic, speakers and a screen, about two hours, a DeepSeek key and an OpenRouter key.

```bash
# on a fresh Kali Linux install, as your normal user
sudo apt install -y git
git clone https://github.com/Salazar69420/openclaw-jarvis.git ~/openclaw-jarvis
cd ~/openclaw-jarvis
./scripts/install.sh               # system packages, Node, Jarvis, speech models, services
./scripts/setup-openclaw.sh        # the brain (asks for your DeepSeek key, hidden)
./scripts/set-key.sh OPENROUTER_API_KEY
nano ~/jarvis-web/.env             # your name, city, Tailscale URL
sudo tailscale up
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
systemctl --user restart jarvis-web
./scripts/doctor.sh
./scripts/phone-link.sh            # scan with your phone
```

The full walkthrough, from installing Kali to talking to Jarvis, is [docs/SETUP.md](docs/SETUP.md).

## Docs

| Doc | What is in it |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | The build plan: phases, what "done" looks like for each, how long it takes |
| [docs/SETUP.md](docs/SETUP.md) | Step by step: Kali install, Jarvis install, the brain, phone, optional modules |
| [docs/API-KEYS.md](docs/API-KEYS.md) | Every key and account, required or optional, where to get it, where it goes |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, ports, the turn pipeline, files and background jobs |
| [docs/CONFIG.md](docs/CONFIG.md) | Every setting in `.env` and the workspace files that shape Jarvis |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Things that broke for real and how they were fixed |
| [docs/LESSONS.md](docs/LESSONS.md) | Real use cases, and everything two weeks of building and living with it taught |

## Repo layout

```
jarvis-web/          the server, HUD, phone app and tools (installed to ~/jarvis-web)
workspace-template/  Jarvis's personality, how-to and memory files (copied to ~/.openclaw/workspace)
scripts/             install, brain setup, keys, health check, phone link
lab/                 nightly reflection and memory guard (installed to ~/jarvis-lab)
systemd/             user services (jarvis-web, hudchart)
desktop/             HUD autostart entry
pipewire/            echo cancelled mic config
```

## Privacy and safety

- Every Jarvis port listens on 127.0.0.1 only. The phone reaches it through Tailscale (your private network), never the open internet. The optional Twilio webhook is the only funnel, on its own port.
- Keys live in `~/jarvis-web/.env` and `~/.openclaw/.env`, mode 600. The scripts read them with hidden input and never print them.
- The agent runs as your user and has real access to your laptop. OpenClaw's own docs are clear that this is powerful. Use keys you can rotate and set spend limits.
- Jarvis asks before sending, buying, posting or deleting anything you did not ask for, and never types passwords or card numbers.

## Status

- Tested on: Kali Linux 2026.3 (XFCE), Node 24.22, OpenClaw 2026.11.3, one laptop with an NVIDIA GPU, a Tapo C210 and an iPhone.
- Not yet tested: `scripts/install.sh` and `scripts/setup-openclaw.sh` on a fresh machine from zero. They were written from the working setup and checked for syntax. If a step fails, the manual commands are in docs/SETUP.md. Issues and fixes are welcome.
- Model names (DeepSeek Flash, Microsoft MAI Transcribe 2, Xiaomi MiMo, Microsoft Decision) are the ones in use in November 2026. Providers rename and retire models; if one stops working, change the model id at the top of `server.js`.

## License

MIT. See [LICENSE](LICENSE). OpenClaw, sherpa-onnx, Piper voices and the other projects used here have their own licenses.
