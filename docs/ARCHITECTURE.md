# Architecture

Jarvis is two long running processes on one laptop, plus a few small helpers.

| Process | What it is | Listens on |
|---|---|---|
| `openclaw-gateway` (user service) | OpenClaw, the agent: memory, sessions, skills, web search, the tool loop. Brain model: DeepSeek Flash. | 127.0.0.1:18789 |
| `jarvis-web` (user service) | This repo's Node server: mic, ears, voice, the HUD, the phone app, 68 laptop tools, schedules, camera, money, coach. | 127.0.0.1:8787 (app), 127.0.0.1:8790 (call and text webhooks) |
| `hudchart` (user service) | A static file server for chart files the agent writes. | 127.0.0.1:8899 |
| HUD kiosk | Chromium full screen on the laptop's own display, started at login by `kiosk.sh`. | |
| Timers | Nightly reflection (3:40), memory guard (every 15 min, 4:45 nightly). | |

Outside the laptop:
- **Tailscale serve** maps `https://<laptop>.<tailnet>.ts.net:8443` to 127.0.0.1:8787 for your phone. Tailnet only.
- **Tailscale funnel** (optional) maps port 10000 to 127.0.0.1:8790 so Twilio and ElevenLabs can reach the text and call webhooks. Each request needs a secret.
- **DeepSeek API** for the brain, **OpenRouter** for speech, voice, vision and the fast lane.

```mermaid
flowchart TB
  subgraph Laptop
    direction TB
    A["PipeWire mic\n(echo cancelled)"] --> W["wake.js\nclaps or 'Hey Jarvis'"]
    A --> E["ears.js\nvoice activity, who is talking, sound tags"]
    W --> T
    E --> T
    T["Turn pipeline\n(server.js)"] --> Q["Instant routes\n(close it, louder, full screen)"]
    T --> F["Fast lane\ndecision model, about 0.3 s"]
    T --> G["OpenClaw gateway\nDeepSeek Flash + tools"]
    G -- "client tools in the stream" --> T
    G -- "MCP: jarvis-mcp.js" --> I["/internal/tool"]
    T --> S["Speech out\nGemini TTS or local Piper"]
    T --> H["HUD over WebSocket"]
    C["camera.js\nTapo RTSP + pytapo"] --> T
    D["device.js\nlaptop, Wi-Fi, Bluetooth"] --> T
  end
  P["Phone app\n(PWA over Tailscale)"] <--> T
```

## One voice turn, start to finish

1. **Wake.** A double clap (default) or "Hey Jarvis" opens the mic. `clap.js` checks the clap's shape so speech and bangs do not count.
2. **Hear.** Audio goes to Microsoft MAI Transcribe 2 on OpenRouter (local Whisper base.en if the cloud fails). Your `VOCAB` words are passed as hints.
3. **Route.** `server.js` tries, in order:
   - instant routes (window and screen commands, music level, "make it a line chart"): no model at all;
   - the **fast lane**: a decision model picks one of about 15 common intents (volume, music route, timer, camera turn, time, dashboard...) and only acts above 0.8 confidence;
   - quick briefings (weather, morning) with data fetched in parallel;
   - everything else goes to the **brain**.
4. **Remember.** The message is embedded and the three most relevant memories (past conversations, day stories, notes, people, promises) above a threshold are added to it, in about 0.2 s. Today's conversation is skipped because it is already in view.
5. **Think.** Jarvis calls OpenClaw's OpenAI compatible `/v1/chat/completions` endpoint, streaming, with its laptop tools attached as client tools. The thinking level is picked per turn (off for small talk, high for real questions, max for "think hard").
6. **Act.** Tool calls come back in the stream; Jarvis runs them (show something, move the camera, set a reminder) and returns the results to the model.
7. **Speak.** Sentences are spoken as they arrive, so the first words play before the reply is finished. Captions show on the HUD. You can clap to cut it off.
8. **Save.** OpenClaw writes the conversation to its session; the agent writes notes to `memory/YYYY-MM-DD.md`; the nightly reflection folds them into `USER.md` and `MEMORY.md`.

Phone turns are the same, minus the mic: the app sends text or audio over a WebSocket and gets text and audio back.

## Protocols

A small layer on top of everything else decides how Jarvis should behave right now. Strictest wins when several apply.

| Protocol | Engages when | Behaviour |
|---|---|---|
| Radio Silence | the camera sees a phone at your ear, the ears hear a call, or "radio silence" | Hears and keeps call notes in memory, never speaks, no sounds, reminders only to the phone; "Jarvis, note that" is done silently. Afterwards: your commitments become promises and one follow-up line. Call notes are wiped. |
| Boardroom | two other voices in 3 minutes, the ears hear people talking to each other, or the camera sees others | Every line is checked against what people were just saying to each other; only lines clearly for Jarvis get an answer; a guest cannot cut him off. |
| Player One | the camera sees gaming | Name or clap only, one line answers. |
| Popcorn | a video plays or the ears hear TV or music | Name or clap only, nothing unprompted. |
| Autopilot | phone earphones mode | Short spoken answers; anything visual is offered at home. |

Radio Silence, Player One and Popcorn ask first (HUD card, chat and push for a call; one spoken line for a game or a film). "Yes, always" makes one automatic. The HUD shows the active protocol at the top.

## The two ways tools reach the brain

- **Jarvis app turns** (voice, HUD, phone app): the tools are sent as client tools with each request and executed by `server.js`.
- **Every other OpenClaw surface** (its dashboard, the CLI, side sessions): `jarvis-mcp.js` is registered as an MCP server. It forwards each call to `/internal/tool` on 127.0.0.1:8787 with a secret header, so there is one implementation.

Tool names must never match one of OpenClaw's built in tools. A clash makes the gateway refuse every brain turn while the fast lane keeps working, which hides the problem. `scripts/doctor.sh` checks for clashes.

## Files and state

**Code** (`~/jarvis-web`, from this repo)

| File | Job |
|---|---|
| `server.js` | Everything central: HTTP and WebSocket server, turn pipeline, tools, schedules, camera logic, money, coach |
| `hud.html` | The laptop HUD (orb, captions, screens, windows, live charts, settings) |
| `app.html` | The phone app (installable PWA) |
| `mind.html` | Jarvis's own page: mood, agenda, timeline |
| `wake.js`, `clap.js` | Mic capture with PipeWire, clap detection, optional keyword spotter |
| `ears.js` | Voice activity, speaker check (is it you?), sound tagging |
| `speech.js` | Local Whisper and Piper through sherpa-onnx |
| `camera.js` | Tapo stream, snapshots, motion, ONVIF |
| `device.js` | Battery, CPU, Wi-Fi devices, Bluetooth, brightness, media keys |
| `live.js` | Live windows (a real Chromium you can watch) |
| `sheets.js` | Spreadsheets on screen (ExcelJS and HyperFormula) |
| `jarvis-mcp.js` | MCP bridge for OpenClaw |
| `chart.py` | Chart pictures for the chat and phone |
| `tools/` | Money import and rebuild, payday line, Tapo control |
| `sfx/` | The earcons (wake, listen end, timers), with a night set |

**State** (created at runtime, never in git, mode 600): `.env`, `.token`, `.internal`, `.settings.json`, `.history.json`, `.reminders.json`, `.coach.json`, `.entity.json`, `.vapid.json`, `.push-subs.json`, `.google-token.json` and a few more dot files next to `server.js`.

**Jarvis's mind** (`~/.openclaw/workspace`, from `workspace-template/`)

| File | Job |
|---|---|
| `IDENTITY.md` | Name, voice, voice mode rules, quick rules. Loaded every turn: keep it short. |
| `SOUL.md` | Who he is becoming. He edits it himself every night. |
| `USER.md`, `MEMORY.md` | Durable preferences and facts, kept by the nightly reflection |
| `AGENTS.md` | Workspace rules and lessons learned |
| `HOWTO.md` | How every feature works; read on demand |
| `GOALS.md`, `finance/`, `fitness/` | Your goals, money files, gym log |
| `PEOPLE.md`, `PROMISES.md`, `routines.md`, `AGENDA.md`, `GROWTH.md` | People, promises, learned routines, his own to do list, your curriculum |
| `memory/`, `days/`, `reviews/`, `videos/`, `recordings/`, `inbox/` | Daily notes, day stories, Sunday reviews, video summaries, recordings, shared files |

## Things that happen on their own

| When | What |
|---|---|
| Every few seconds | Audio routing heals (music to the speaker, voice to the earbuds) |
| Every 3 min while home | A local person count on the camera |
| When the camera sees a change | A 10 second clip goes to the eyes model; Jarvis decides whether to say anything |
| Arrival | A greeting that knows your day |
| 4:40 am | Reads the newest videos from your news channels for the morning brief |
| Morning | The wake up brief: weather, calendar, gym, money left this week, video gists |
| 45 min before a gym session | A push; after it, a check and maybe a roast |
| 8 pm | Statement nudge if your bank upload is old; review of what you watched |
| Paydays, 9 am | Who to pay back and what is left |
| Sunday evening | The spoken weekly review |
| 3:15 am | The story of the day |
| 3:40 am | Nightly reflection: SOUL.md, USER.md, MEMORY.md, lessons |
| 4:45 am | Gateway refresh (memory guard) |
| Quiet hours | No spontaneous speech, quieter earcons; reminders still speak |
| Idle and nobody seen | Rest mode: a dark still screen to keep the laptop cool |

## Security model

- Nothing binds to 0.0.0.0. The gateway and Jarvis are loopback only.
- The phone is authenticated by a token link or a one time pairing code, turned into an HttpOnly cookie.
- `/internal/*` routes need the secret in `.internal` and are only reachable from the laptop itself.
- The webhooks on 8790 check Twilio's request signature (texts) or a shared key (the call agent's brain).
- Texts and calls to anyone but you are held until you approve the exact words.
- The agent runs as your Linux user. Treat it like giving someone your laptop: keep keys rotatable, and keep `tools.elevated` off in OpenClaw.
