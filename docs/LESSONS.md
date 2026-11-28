# Lessons and use cases

What one real install of Jarvis is used for day to day, and what about two weeks of building and living with it taught, so you can skip the mistakes.

- **Part 1, use cases:** what you say or do, what Jarvis does, and the pieces behind it. Only things that were built and used.
- **Part 2, lessons:** by area. What happened, what changed, and the rule to keep.

Numbers are from this setup (one laptop, November 2026): rough guides, not benchmarks. Other docs are not repeated here: the turn pipeline is in [ARCHITECTURE.md](ARCHITECTURE.md), fixes for specific errors in [TROUBLESHOOTING.md](TROUBLESHOOTING.md), settings in [CONFIG.md](CONFIG.md), the build order in [PLAN.md](PLAN.md).

## Contents

**Part 1: Use cases.**
[Morning brief](#1-the-morning-brief) ·
[Leaving](#2-leaving-the-house) ·
[Coming home](#3-coming-home) ·
[Video](#4-watching-a-video) ·
[Excel files](#5-talking-through-an-excel-file) ·
[Charts](#6-charts-and-live-dashboards) ·
[Money](#7-a-money-check-after-dropping-in-a-bank-csv) ·
[Gym coach](#8-the-gym-coach) ·
[The room](#9-checking-the-room) ·
[Phone and driving](#10-on-the-phone-on-the-go-and-driving) ·
[Late night](#11-late-at-night) ·
[Background research](#12-research-in-the-background) ·
[Dictation](#13-dictating-a-long-prompt)

**Part 2: Lessons.**
[Voice and latency](#voice-and-latency) ·
[Wake, claps and the mic](#wake-claps-and-the-mic) ·
[Speech to text](#speech-to-text) ·
[Voice output](#voice-output) ·
[The brain and prompt caching](#the-brain-prompts-and-prompt-caching) ·
[Tools and OpenClaw](#tools-and-openclaw) ·
[HUD and charts](#the-hud-and-live-charts) ·
[Phone app](#the-phone-app) ·
[Camera](#camera-and-vision) ·
[Being proactive](#being-proactive) ·
[Memory](#memory-and-the-nightly-reflection) ·
[Money](#money) ·
[Coach](#the-coach-and-roasts) ·
[Safety](#safety-and-privacy) ·
[Operating it](#operating-it) ·
[Models and cost](#model-choice-and-cost) ·
[Heat](#heat-and-power)

---

# Part 1: Use cases

### 1. The morning brief
- **You:** walk into the camera's view in the morning, or say "brief me".
- **Jarvis:** about 30 seconds: weather and what to wear, today's calendar, gym today and the streak, money left this week, and a two sentence gist of the newest video from each news channel you follow. "Play it" puts the newest short on screen.
- **Pieces:** the first camera sighting between 5 am and noon; weather and headlines fetched by the server in parallel (no model round); a 4:40 job that reads new uploads ahead of time; calendar, ledger and coach state.

### 2. Leaving the house
- **You:** "I'm heading out" or "leaving in 10".
- **Jarvis:** the time as digits, the temperature and what to wear, the first fixed item. Away mode arms: anyone the camera sees becomes a snapshot plus one line on your phone, at most every 3 minutes. The screen rests and the mic is off while your phone is away.
- **Pieces:** `away_mode`, presence from your phone on home Wi-Fi, Web Push, rest mode, camera person events.

### 3. Coming home
- **You:** walk in.
- **Jarvis:** away mode ends when the phone is back, and "when I get home, remind me..." fires about 45 s later. The greeting knows your day (a gym session, an open promise, the next event) and mentions one or two things, never a list.
- **Pieces:** presence, `reminder_set` with `when_home`, `PROMISES.md`, calendar and coach state.

### 4. Watching a video
- **You:** "play the newest from that channel", "something chill", "the second one", "skip 30 seconds", "full screen", "music on the speaker".
- **Jarvis:** finds the upload through the channel's RSS feed (about 0.4 s) and plays it in the HUD; vague asks get numbered cards. Seeking and full screen are instant. The video ducks while you talk. Music can go to a Bluetooth speaker while his voice stays in your earbuds.
- **Pieces:** `youtube_find`, instant seek routes, `music_audio` with self-healing audio routes, the fast lane.

### 5. Talking through an Excel file
- **You:** attach an `.xlsx` or `.csv`, then "biggest category?", "add a tax column", "scroll down", "what's this cell?".
- **Jarvis:** a live grid on screen that frames what he reads, points at cells he mentions, flashes changes and recalculates live, then a saved copy. The original is never overwritten.
- **Pieces:** `sheets.js` (ExcelJS plus HyperFormula), the `sheet_*` tools, and the HUD reporting the rows in view each turn. Keep sensitive work files out: they go to a cloud model.

### 6. Charts and live dashboards
- **You:** "chart the last five days of temperature", "make it a line", "show the laptop dashboard".
- **Jarvis:** a chart that grows in and morphs in place, one spoken takeaway, a picture for the chat. Dashboards keep updating: money against budget, laptop CPU, GPU and temperature, gym per week.
- **Pieces:** `make_chart`, the HUD's live chart, `chart.py`, `live_dashboard`.

### 7. A money check after dropping in a bank CSV
- **You:** share a bank export into the chat, then "how am I doing this month?".
- **Jarvis:** imports it at once, keeps the raw file, rebuilds the ledger, confirms in one line. Answers: the number, one takeaway, a chart for three or more numbers. "Eating out budget 300" edits the budget. Nudges come when the last upload is old, plus a line each payday. Never investment advice.
- **Pieces:** `tools/fin_import.py`, `finance/statements/`, `tools/finance_rebuild.sh`. One bank's format is built in; others need a parser.

### 8. The gym coach
- **You:** goals in `GOALS.md`, calendar connected. Then "I went to the gym", "I'm sick today", "stop roasting me".
- **Jarvis:** books sessions around your calendar plus a weekly cleaning slot, pushes 45 minutes before, and roasts you in your chosen tone if your phone never left home. A real reason gets kindness. Sunday evening brings a spoken review.
- **Pieces:** `coach`, Google Calendar, presence, `COACH_TONE`, the camera sweep.

### 9. Checking the room
- **You:** "what's on the camera?", "look left", "look around the room".
- **Jarvis:** describes a fresh snapshot (about 10 s), pans, or sweeps in five looks (about 75 s) with a mess score. Live view in the phone app. Never claims to recognise a face.
- **Pieces:** `camera.js` (RTSP, ONVIF), `tools/tapo_ctl.py`, the camera tools, the eyes model.

### 10. On the phone, on the go and driving
- **You:** open the installed app over Tailscale; type, hold to talk, or use earphones mode in the car.
- **Jarvis:** the same memory and tools. In earphones mode replies play on the phone, it re-listens after each answer, talking over him stops him, and the laptop goes silent. Speech to someone else (a drive-thru, a cashier) is dropped, with a "That was for you" undo. Alerts arrive as pushes. A Siri Shortcut calling the server's ask endpoint was also used while driving: short spoken replies only.
- **Pieces:** `app.html` (PWA), `sw.js`, earphones mode, the ears gate, `/api/ask`.

### 11. Late at night
- **You:** "go to sleep", or nothing.
- **Jarvis:** silent at once, no "are you sure"; a double clap wakes him, and it survives restarts. Quiet hours: no spontaneous speech, quieter night sounds, reminders still speak. After 150 idle minutes he sleeps by himself. Overnight he writes the day's story and runs the reflection.
- **Pieces:** `silent_mode`, quiet hours, rest mode, `lab/reflect.sh`, `lab/mem-guard.sh`.

### 12. Research in the background
- **You:** "compare these two and make me a PDF".
- **Jarvis:** hands it to a background helper (own session, same tools, up to three at once), says so briefly and keeps talking. The report returns in the chat and as a push, with files as download cards.
- **Pieces:** `start_helper`, `helper_status`, `make_file`.

### 13. Dictating a long prompt
- **You:** "I have a prompt", then talk in pieces: "new line", "scratch that", "read it back", "attach a screenshot", "send it".
- **Jarvis:** types each chunk into a big window with the mic held open, sends it to a coding agent on another computer, shows its progress (sent, working, replied) and reads the reply out.
- **Pieces:** the dictation window in `server.js` and a folder bridge the other computer polls; Jarvis never connects out.

---

# Part 2: Lessons learned

## Voice and latency

- **Speak while the reply is still being written.** The first version waited for the whole reply: about 12 s to sound. Now the reply streams from OpenClaw's OpenAI compatible endpoint, the first clause is voiced alone and the rest in parallel, played in order: about 4.9 s to first sound in a simulated test. **Rule:** the first audible word is the metric; log it every turn.
- **Every model round costs seconds.** The morning brief took about 41 s while the agent fetched data, about 3.6 s with the server fetching in parallel. A video search through the agent's browser took 38 s, a dedicated tool 8.9 s. **Rule:** one tool per common job, and remove tools a turn should not use.
- **Real use is slower than the bench.** Bench conversations: median 2 to 3 s. Real evenings: about 6 to 7 s from end of speech to first word, p90 over 20 s. The logs showed high thinking on nearly every turn, up to 2.5 s waiting for a camera look, a 37.5 s compaction turn, and growing per turn notes. **Rule:** measure real use and read the p90.
- **Canned fillers are worse than silence.** "Mm, one moment" felt fake, so canned instant acknowledgements are off by default; a later audit flagged the generic holding line after 9 s too. **Rule:** speak only when it carries information.

## Wake, claps and the mic

- **Test the wake word on your own mic.** A small keyword spotter caught 2 of about 77 real "Hey Jarvis"; openWakeWord about 36 of 60. The laptop mics passed little above 1 kHz. The owner chose claps; the name became optional. **Rule:** record yourself on the real mic in the real room.
- **Claps: signal shape first, a sound model second.** The detector wants a sudden bright jump (at least 14 dB in 30 to 50 ms) that fades fast, twice, 120 to 750 ms apart: 8 of 8 doubles in testing. Then typing caused 102 of 170 clap wakes in one stretch. Now a small local sound tagger rejects a candidate when a noise label beats the clap score; a replay of 205 logged events kept 17 of 17 claps and dropped 109 typing events. **Rule:** log candidates and near misses, and replay them after every change.
- **Tune "Jarvis talking" separately.** While he spoke, only 3 of 13 real claps were caught. Loosening the thresholds let his own voice and music fake doubles: 11 self-interrupts in a few minutes. Rules are now stricter while he talks, and the tagger must agree. **Rule:** never loosen one state without replaying the other.
- **One mic per job.** WebRTC echo cancel on a USB desk mic suppressed real speech (separate clocks), so the USB mic runs direct and echo cancel stays on the laptop mic. It also smeared claps (2 of 8 caught against 8 of 8), so claps come from the main mic; its transient suppression and auto gain were suspected but not changed. Keep hardware gain low, and disable any speaker on a USB mic.
- **Interrupts must work in every state.** The mic paused while Jarvis thought, so claps went unheard. Now a double clap cancels the current laptop turn, and while he is only thinking your voice can too. Over speakers, cutting in still needs a clap or the name.
- **An always-open mic hears everything.** The owner wanted no wake word while Jarvis is awake. A cheap "is this for Jarvis?" check passed 17 of 17 test phrases, but only with thinking disabled (otherwise the tiny reply was all reasoning and came back empty). Then in about 34 real hours, 156 brain calls answered "NOTHING" to TV, videos, game voice chat and guests; the voiceprint took a video for the owner for 20 minutes, and other people's talk went to the cloud. Fixes: with a video playing, only the name or a clap; a fast audio model, run alongside speech to text, drops TV, music, games, calls and noise; NOTHING is never spoken or saved. **Rule:** a voiceprint is a hint, not proof. Drop noise early, but when unsure, fail open to the owner.

## Speech to text

- **Run a bake-off on your own audio.** On the owner's speech: Whisper large v3 turbo 34 to 38% word errors, gpt-4o-mini-transcribe with a vocabulary prompt about 6%, gpt-4o-transcribe 3 to 6%, ElevenLabs Scribe 0 to 3% (left off: it used credits shared with phone calls). Later Microsoft MAI Transcribe 2 took 0.5 s against 1.0 s on six real clips and became the default, with fallbacks down to local Whisper.
- **The transcription prompt can come back as the transcript.** On silence the model echoed a mixed-language hint, and because the hint contained "Jarvis" the open mic answered it. Echoes of the hint are now dropped (262 in about a day and a half). **Rule:** never put the wake name in a transcription prompt.
- **Test voice checks in every language you speak.** The voiceprint scored the owner's second language as another person, so its follow-up threshold was lowered. The brain is told to understand both and reply in English.
- **People pause most at the start.** End of speech is now 2 s of quiet while under about 1.8 s has been said, then 1.4 s. Filler-only utterances are held up to 40 s and joined to the next words. Phone earphones mode cut turns at 0.9 s pauses, so it waits 1.5 s.

## Voice output

- **Send the voice model only the words.** Gemini TTS through OpenRouter read style prompts aloud, but performed inline tags like `[warmly]` without saying them; the HUD hides the tags. A guard retries once when the audio is far too long for the text.
- **Keep a local voice.** Piper through sherpa-onnx covers cloud errors (the cloud voice cost about $0.001 a reply). Trap: sherpa-onnx adds start and end tokens itself; adding them again garbled speech.
- **Filter before the speaker.** A "NOTHING" reply streamed out before the filter ran, so Jarvis said "Nothing" to the TV. The speaker now drops a NOTHING chunk, the caption holds it back, and it is never saved.
- **Duck the video, never mute it.** At 25% while listening, the video held the capture open 33 s and passed the voiceprint. Now: 10% listening, 40% thinking, 20% speaking. **Rule:** whatever plays in the room is mic input.
- **Text rules in code too.** The server strips dashes from everything shown, and times are said as digits ("5:45").

## The brain, prompts and prompt caching

- **Prompt cache drops were the hidden latency.** Logs showed 33 cache drops in 48 hours, each re-reading about 180k tokens. Causes: the tool list changing between requests, OpenClaw's skill workshop editing skills, daytime edits to loaded workspace files, and an OpenClaw quirk rewriting tool call ids. Fixes: identical tools on every main session request, skill workshop and dreaming off, daytime memory to daily notes, context capped at 160k. At list prices then, a miss cost about 50 times a hit. **Rule:** keep the prefix byte-stable; put changing notes just before the newest user turn ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#replies-got-slow)).
- **Measure thinking on real turns.** A short private test showed no difference between thinking off and high; an audit of real turns found high on nearly everything. It is now per turn: low or off for small talk, high for real questions, max for "think hard". Through OpenClaw, only "off" truly disables DeepSeek Flash's thinking.
- **Keep the always-loaded file small.** `IDENTITY.md` went from 16 KB to 3.2 KB, with per-feature instructions moved to `HOWTO.md` (read on demand); the injected bootstrap fell from 34.4 KB to 21.7 KB ([CONFIG.md](CONFIG.md#personality)).
- **Examples for the personality, sources for opinions.** The voice is a fast, funny explainer modelled on a favourite creator's transcripts, with a composed butler underneath. Opinions come only from notes on videos the owner shared, naming the source; with none, Jarvis asks for a link.

## Tools and OpenClaw

- **A tool name clash took the brain down for 8 hours.** A new tool named `dashboard` matched an OpenClaw built-in, and the gateway refused every brain turn overnight. The fast lane still worked, which hid it. It became `live_dashboard`. **Rule:** after adding or renaming a tool, check names and run one real brain turn; `scripts/doctor.sh` does both.
- **OpenClaw ignores images inside tool results.** Camera pictures go as a follow-up user message.
- **No gateway restart for a new tool.** App turns send their tools with each request, so restarting Jarvis is enough (a gateway restart meant about 26 s offline). Other OpenClaw surfaces cache the MCP tool list and do need one: batch those.
- **Review what the agent saves about itself.** After one slow fix through its own browser, OpenClaw saved a skill recommending the browser for videos. The skill was rewritten and a dedicated tool added; the autonomous skill workshop was later turned off.
- **Reuse session ids for side jobs.** Each new id left a helper process pair (about 50 MB) and the gateway grew all day; one restart took memory from 9.7 GB to 5.5 GB ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#memory-keeps-growing)). Test turns get their own session, off the shared history, and bench turns can never send, speak or show anything.

## The HUD and live charts

- **Plain commands skip the model.** "Full screen", "side by side", "close it", "skip 30 seconds" and "make it a line" run before any model, feel instant, and work when the brain is down.
- **Never let the agent run its own web servers.** Interactive charts kept showing "site can't be reached" because the agent started throwaway servers that died. Jarvis's own HTML files now open live in a sandbox, full screen.
- **Charts need care.** The first renderer drew nothing for negative values. Version 2 labels values, draws negatives red below zero, turns long labels into sorted horizontal bars, and shows the chart itself (one model round less).
- **A live browser without an open port.** Live web windows are Jarvis's own headless Chromium over a private pipe, with numbered badges ("click 7"). Bot checks are never solved or dodged; searches use a server side results list instead. Run headless Chromium with `--password-store=basic`, or a keyring prompt appears on the real screen.

## The phone app

- **iOS has quirks with installed web apps.** `min-height: 100vh` fixed a strip under the tab bar. iOS dropped a `SameSite=Strict` cookie, so it is `Lax`. The installed app has its own cookie jar, so it signs in with a one-time code. Web apps cannot join the share sheet (a Shortcut posts shared files instead), web push ignores action buttons, and iOS re-asks for the mic whenever a page restarts it, so the app keeps one stream per session.
- **Function beats concept.** A concept-led "mind" interface was judged worse to use and rolled back. The current app is one screen with the orb, a live caption and bottom sheets.
- **Polish where the use is.** In the first two weeks about two thirds of real turns were spoken at the laptop and about 30% came through the phone Shortcut; earphones mode was barely used at first.

## Camera and vision

- **Don't trust the camera's person detection.** It saw a person in about 2% of checks while someone was home. So the phone decides when listening stops; the camera only rests the screen.
- **ONVIF event feeds drop when idle.** Night-time long polls died with "socket hang up". Short pulls and a fresh connection per call took errors to 0.
- **Protect the camera from yourself.** After a failed login Jarvis waits 35 minutes, so a wrong password never locks it. Auto follow is paused during sweeps.
- **Cap the eyes.** Watching sends 10 s clips at 1 frame a second: at most one a minute and 500 a day, about $0.00013 each, off at night and while away. Turns reuse a room look up to 5 minutes old.
- **Honest eyes.** Describe what is visible, never name a face, reply NOTHING when nobody is in view. Pictures leave the laptop only when Jarvis looks or watches, within the caps above.

## Being proactive

- **When to speak unprompted.** The owner wanted Jarvis to start conversations when the camera saw him. Motion or a person triggers a picture and a small engage or skip decision: skip on a call, with company, asleep or out of view. Lines are at least 6 minutes apart, doubling after each unanswered one up to 30, never within 90 s of your last words, and queued lines expire after 10 minutes.
- **What the engagement data showed.** On the first evening the camera check ran 15 times in about 40 minutes of a game, mostly ending in NOTHING, until the owner asked it to stop interrupting. Now gaming means skip, an ignored line means 30 quiet minutes, and "don't interrupt" means 2 hours; afterwards no lines were spoken during games. What landed was content he had asked for, like the news brief. The reflection reads back nightly how many unprompted moments got a response. **Rule:** back off on silence, not only on "stop", and follow the activity, not the clock.
- **Keep internal talk internal.** Jarvis's own background time looped on patch notes and leaked them into chat three times. **Rule:** cap how often background time revisits one topic, and keep system talk out of conversation unless asked (proposed; not yet in the shipped workspace files).
- **Not built:** a probability-of-acceptance gate with a daily budget of unprompted remarks (research suggested 1 to 3 a day), spoken hunches, a numeric mood model.

## Memory and the nightly reflection

- **Daily notes by day, fold in at night.** Daytime edits to `USER.md` and `MEMORY.md` broke the cache, so Jarvis writes `PREF:`, `FACT:` and `LESSON:` lines to `memory/YYYY-MM-DD.md`, and the 3:40 reflection folds them in.
- **One memory writer.** OpenClaw's dreaming rewrote `MEMORY.md` forty minutes before the reflection. It is off.
- **Guard self-edits.** `SOUL.md` is restored if the reflection makes it too long, adds dashes or drops a section, and the workspace is committed to git nightly, so every self-edit can be reverted.
- **Search needs embeddings.** Without an embeddings provider, memory search was keyword only; a local embedding model fixed it.
- **Your own save triggers.** OpenClaw's memory hook never fired for app turns, so "New chat" and 45 quiet minutes send a hidden memory check.
- **Data never writes memory or grants power.** Camera, web, news and other people's speech never become facts about the owner or approvals.

## Money

- **The raw CSVs are the source of truth.** Every export stays unedited in `finance/statements/`; everything else is rebuilt from them. When a number looks odd, read the raw lines.
- **Don't double count.** Card payments and transfers between your own accounts are not spending.
- **Make it easy, then nudge.** Import the moment a file is dropped. Nudge only when the last upload is a few days old, and let state files make each payday line fire once.
- **Track and explain, never advise.** No buy, sell or hold.

## The coach and roasts

- **Tone rules in code.** You pick the tone (`COACH_TONE`); the rules are fixed. Aim only at choices, habits, excuses and your future self. Never family, ethnicity, religion, looks you did not raise, money from home, or anything you cannot change; no death, self harm or violence. A real reason (sick, injured, emergency, grief) gets no roast, only one warm line. Recent roasts are passed in so they never repeat, and "stop roasting me" pauses them.
- **A cheap, fair signal.** "Skipped" means the phone never left home, and every skip roast asks you to say so if you went. The mess check uses the camera at most once a day.

## Safety and privacy

- **Nothing on the open internet.** Loopback ports, Tailscale serve for the phone (never funnel), and only the webhook port funnelled, with signature checks ([ARCHITECTURE.md](ARCHITECTURE.md#security-model)).
- **A prompt is not a permission.** The agent runs as your user with OpenClaw's full tool profile; "ask first" in a prompt is not a wall. `tools.elevated` is off. A stricter tool profile and one authorize gate in code were researched but **not built**.
- **Hold anything outward.** Texts and calls to anyone but the owner wait for approval of the exact words, and a relayed "yes" never counts for risky actions. Siren and camera reboot need clear confirmation; passwords and card numbers are never typed.
- **Mind other people's words.** Open mic misses are never shown or logged with their words, yet guests, TV and a phone call still reached the cloud until the media gate existed. With guests over, consider name or clap only.
- **Stars are not trust.** Malicious ClawHub skills were widely reported and download counts can be faked. Pin versions, read the source, and never pipe `curl` into `bash`.

## Operating it

- **One change, one test.** Batches that passed headless tests failed on the real phone and laptop. What worked: one test with numbered steps, the logs for that exact window plus the owner's feedback, fix that one thing, retest ([PLAN.md](PLAN.md#rules-that-saved-a-lot-of-pain)).
- **Make deploys fail safe.** A syntax check in an `&&` chain that `set -e` ignores let a broken file take Jarvis down for 7 minutes. The deploy script now stops on a failed check, keeps `.prev` copies and rolls back if the service does not come up. A `//` comment pasted mid-line swallowed code and leaked 55 recording processes: use `/* */` inside lines.
- **Batch restarts and wait for a gap.** One day had 62 restarts, and each woke Jarvis from sleep because the rest state lived only in memory; it is now saved. Deploys wait for a quiet gap; gateway restarts happen by day, once per batch, after a config backup.
- **Quiet hours apply to the builder.** At night: no sound, screen changes, camera moves or mic tests. A night deploy must come back resting.
- **Back up, then health check.** Keep `.prev` files, snapshots and the nightly workspace git. Run `./scripts/doctor.sh` after changes, and watch the journal for `turn ok` and `prompt-cache` lines.
- **One operator at a time.** Two coding sessions on another computer answered the same request and restarted Jarvis twice; a single owner lock now decides who acts. Never `pkill -f` a broad pattern: it once killed the mic processes.

## Model choice and cost

- **Choose by testing, not by newness or popularity.** The speech to text pick came from a bake-off on real clips: the most accurate option stayed off for cost, and the newest model was adopted only after it won on real clips. **Rule:** test the cheap, the new and the well known option on your own data; keep the winner plus a fallback.
- **One brain, more effort when needed.** The brain is always DeepSeek Flash; harder questions get more thinking, not a bigger model. A turn cost roughly $0.0003 to $0.005, since the 16k to 21k token system prompt was mostly cached.
- **A small model at the front desk.** The fast lane sends short commands to a decision model (about 0.3 s) that picks one of about 15 intents and acts only above 0.8 confidence; everything else goes to the brain. Front desk decisions were estimated at $1 to $2 a month. It never decides outward actions, money or deletes. **Rule:** a router may skip noise, but when unsure, failing or timing out it falls back to the brain and never swallows the owner.
- **Models get renamed and retired.** DeepSeek's two older chat ids were already retired when this was built. Keep ids as constants with a fallback per job.
- **Cloud brain, local ears.** A 4 GB laptop GPU fits only small models and costs heat, so the brain is in the cloud while voice activity, voiceprint, sound tagging and wake detection run on the CPU. Speech to text moved to the cloud for accuracy, with local Whisper as fallback.

## Heat and power

- **High refresh panels and endless CSS animations run hot.** On a 144 Hz panel, four small decorative pulses kept the HUD redrawing at 144 fps: Chromium 131% plus Xorg 30%, about 78 C. Still pulses and capped orb frame rates gave about 52% plus 11% and 65 C. Over three polish rounds the phone app's idle CPU went from 30% to 0%. **Rule:** cap frame rates in whole steps of the refresh rate and profile every UI change.
- **Rest when nobody is there.** Rest mode is a dark, still screen at about 1% CPU; touch, a clap, a task or camera movement wakes it ([TROUBLESHOOTING.md](TROUBLESHOOTING.md#the-laptop-runs-hot)).
- **Ask before cooling down.** At 78 C for 3 minutes with the owner around, Jarvis offers to rest, at most every 90 minutes.
- **Schedule heavy one-off jobs.** The first memory reindex took 558 s at full CPU and peaked at 93 C: run such jobs while idle. Keep the laptop plugged in; a battery alert fires at 20%.

## Day two: lessons from one more day of logs

- **Fewer frames is not cheaper on an adaptive sync panel.** To save heat, the orb was changed to wake about 10 times a second instead of on every refresh. On a 144 Hz Adaptive Sync screen the panel followed the frame rate down and the whole desktop felt like a few hertz. Reverted. **Rule:** on a variable refresh panel, make each frame cheaper; never produce fewer frames.
- **A fallback can become the main path.** Most camera looks over four days (598 of 837) were the expensive photo look through the brain, because it ran whenever the clip eyes were cooling down. Now a look under 90 s is reused, and a throttled look reuses one under 5 minutes. 70% of looks had repeated the previous label anyway; the check-in now backs off from 2.5 to 10 minutes while nothing changes.
- **"Call" from one frame is mostly wrong.** Six of eight camera "call" labels were the owner talking to Jarvis at the camera. Call now means a phone at the ear or a video call, and is ignored right after a conversation with Jarvis. Protocols built on it ask before engaging.
- **One voice is not company.** A single "other voice" (music) engaged the Boardroom Protocol. It now needs two in three minutes.
- **Background thoughts can loop.** The mind spent 15 of 95 thoughts counting how many times it had promised to read a code patch it could never apply. Topics that 4 of the last 6 thoughts share are now named stale and set aside, and code work is declared not his.
- **Hard limits beat polite prompts for length.** Spoken replies are capped in code at about 280 characters at a sentence end, with "Want more?" and the rest kept for the next "yes".
- **Recall needs to be automatic.** Notes search ran once in four days. Recalling the top memories on every turn (about 0.2 s) answered a follow-up about yesterday's numbers with no tools at all.
- **One purpose built tool beats a browsing agent.** A chart about grocers took 3 to 6 rounds of fetching pages, guessing URLs and finding the chart tool. One market_data call returns the same numbers in under 0.3 s and can draw the chart itself.
