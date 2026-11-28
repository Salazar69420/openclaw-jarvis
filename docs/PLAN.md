# The build plan

A plan for building your own Jarvis from nothing, in the order that worked. Each phase ends with a check, so you always know whether to move on. Do the phases in order: each one rests on the one before.

Rough total: one evening for phases 0 to 4 (a working voice assistant on your laptop and phone), then one module at a time whenever you like.

## Phase 0: decide and gather (30 minutes, before you touch the laptop)

**Decide**
- Which machine. A laptop you can leave plugged in at home is best. x86_64, 16 GB RAM if you can.
- Where it lives. Somewhere central, near where you talk, and not facing your bed if you add a camera.
- Which modules you want later: camera, calendar, money, coach, Bluetooth audio, texts and calls. You can skip all of them for now.

**Gather**
- A USB stick (8 GB or more).
- Accounts: DeepSeek, OpenRouter, Tailscale. Add 5 to 10 dollars of credit to the first two and set spend limits. ([API-KEYS.md](API-KEYS.md))
- The Tailscale app on your phone.

**Check:** you can log in to all three accounts and you know where your two keys are. Do not paste them anywhere yet.

## Phase 1: the machine (45 to 60 minutes)

Goal: a clean Kali Linux desktop that stays on.

1. Install Kali from the installer image ([SETUP.md section 2](SETUP.md#2-install-kali-linux)).
2. Update it, set your timezone.
3. Autologin, never sleep, fixed IP on your router ([SETUP.md section 3](SETUP.md#3-set-the-laptop-up-as-an-always-on-home-device)).

**Check:** reboot it. It comes back to the desktop by itself, and the screen does not turn off for 10 minutes.

## Phase 2: Jarvis's body (20 to 30 minutes, mostly downloads)

Goal: the code, the speech models and the services installed.

1. `git clone` this repo, run `./scripts/install.sh`.

**Check:** the script ends with "Done with the base install". `ls ~/jarvis-web/models` shows four folders. `systemctl --user list-unit-files | grep jarvis` lists the services and timers.

## Phase 3: the brain (15 minutes)

Goal: OpenClaw running locally with DeepSeek Flash, and Jarvis's tools plugged in.

1. `./scripts/setup-openclaw.sh` (paste your DeepSeek key when asked; it stays hidden).
2. `./scripts/set-key.sh OPENROUTER_API_KEY`.
3. Edit `~/jarvis-web/.env`: `OWNER_NAME`, `HOME_CITY`.
4. `systemctl --user restart jarvis-web`.

**Check:** `setup-openclaw.sh` printed `OCREADY`. `./scripts/doctor.sh` shows no FAIL except `JW_PUBLIC_URL` (that is the next phase).

## Phase 4: talk to it (20 minutes)

Goal: a voice conversation on the laptop, then on the phone.

1. Make the echo cancelled mic the default input (`wpctl set-default`).
2. Start the HUD (`~/jarvis-web/hud.sh start` or log out and in).
3. Clap twice, ask "what's the weather". Then "set a timer for one minute". Then "show me a chart of the last 5 days of temperature".
4. Tailscale: `sudo tailscale up`, turn on MagicDNS and HTTPS, `sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787`, put the URL in `JW_PUBLIC_URL`, restart Jarvis.
5. `./scripts/phone-link.sh`, scan, add to the home screen, allow notifications.

**Check:** `./scripts/doctor.sh` says "All good". You can talk over Jarvis and he stops. The timer reaches your phone as a notification.

## Phase 5: make it yours (an hour, spread over a few days)

Goal: Jarvis knows who you are and talks the way you like.

1. Fill in `USER.md`, `GOALS.md` and `PEOPLE.md` in `~/.openclaw/workspace`.
2. Tune `IDENTITY.md`: the voice section and examples set his personality more than anything else. Keep it short.
3. Use it for a few days. When he gets something wrong, correct him out loud: he writes a `LESSON:` line and the nightly reflection turns the best ones into rules in `AGENTS.md`.
4. Say "remember that..." for facts and preferences. Check `memory/` the next day to see what he kept.
5. Add your often used names to `VOCAB` in `.env` if speech to text keeps misspelling them.

**Check:** after three nights, `SOUL.md` has his own "Lately" lines and `USER.md` has your preferences in it.

## Phase 6: modules, one at a time (15 to 30 minutes each)

Add one, use it for a day, then add the next. Each has its own section in [SETUP.md](SETUP.md#9-optional-modules).

| Module | Needs | Check |
|---|---|---|
| Room camera | Tapo C200/C210, camera account, Tapo password | "What's on the camera?" gets a real description; "look left" moves it |
| Google Calendar | Google Cloud OAuth client | "What's on my calendar tomorrow?" lists real events |
| Bluetooth audio | A speaker or earbuds | "Music on the speaker" moves a playing video to it |
| Money | Bank CSV exports (CIBC built in) | Drop a CSV in the chat; "how am I doing this month?" answers with numbers |
| Coach | Calendar, `GOALS.md` | Gym sessions appear in your calendar; "I went to the gym" credits you |
| Texts | Twilio number, Tailscale funnel on 10000 | "Text me the weather" arrives on your phone |
| Calls | ElevenLabs agent with your Twilio number | "Call me" rings your phone and Jarvis talks |
| "Hey Jarvis" | openWakeWord venv | Saying it opens the mic |
| Your voice | The ears running | Jarvis tells you from a guest or the TV |

## Phase 7: keep it healthy (5 minutes a week)

- `./scripts/doctor.sh` once a week, and after any change.
- Check your DeepSeek and OpenRouter usage pages; adjust limits.
- `git pull && ./scripts/install.sh` for updates (your files are never overwritten).
- Back up `~/.openclaw/` and the dot files in `~/jarvis-web/` ([SETUP.md section 10](SETUP.md#10-updating-backups-uninstalling)).
- The workspace is a git repo (the nightly reflection commits it), so `git log` in `~/.openclaw/workspace` shows every change Jarvis made to himself, and you can revert any of it.

## Rules that saved a lot of pain

1. **One change, one test.** Change one thing, test that one thing with a real turn, read the logs, then move on.
2. **After adding a tool, run a real brain turn.** A tool name clash silently breaks every conversation.
3. **Never expose the gateway.** Loopback only; the phone goes through Tailscale serve, not funnel.
4. **Keys only through hidden input.** Never in chat, command lines, screenshots or commits.
5. **Let the reflection edit memory files.** Daytime edits to `USER.md` or `MEMORY.md` slow every reply.
6. **Quiet at night.** If it sits in your bedroom, keep quiet hours on and test at night with sound off.
7. **Ask before risky actions.** The agent asks before sending, buying, posting or deleting what you did not ask for. Keep it that way.
