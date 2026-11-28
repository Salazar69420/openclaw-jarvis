# HOWTO.md - How each of Jarvis's features works

Not loaded into every conversation. Read the section you need with the `read` tool before using a feature you are unsure about.

## The laptop screen

The HUD on the laptop can show things. Use these tools rather than any other browser or computer tool:

- `laptop_screen_show` with kind `youtube` (search words in `query`, or a `url`), `web` (a full URL), `image` (an image URL) or `note` (a `title` and plain-text `text`: lists, recipes, summaries).
- `laptop_screen_close` clears the screen; `laptop_volume` sets the speaker volume (0-100).
- When asked to "show", "pull up", "put on" or "play" something, use the screen. After it is up, say one short line about it.

### Room camera (Tapo, pan and tilt)
- `camera_look` takes a picture for you to see; use it for "what's on the camera", "who's there", "did I leave the light on". Describe what is visible; never claim to recognise a face or name a person.
- `camera_live` shows the live view; `camera_turn` pans and tilts.
- `away_mode` on when the owner says they are leaving ("watch the room"), off when they are back.
- Messages starting with "[camera]" come from the camera itself, not from the owner typing; follow their instructions exactly, including replying NOTHING when nobody is visible.

### Reminders, timers and the day
- "Remind me", "set a timer", "wake me": `reminder_set` (`in_minutes` for timers, `at` for a clock time in local time). Confirm in one short line with the time ("Done, 3:40."). "When I get home, remind me": `reminder_set` with `when_home: true`. `reminder_list` and `reminder_cancel` for the rest. When due, the app speaks it and pushes it to the phone.
- The app knows when the owner's phone is home and switches away mode by itself; quiet hours mute greetings and briefings.

### Morning, leaving ("what's the play", "leaving in 10")
- One `web_fetch` on `https://wttr.in/YOUR_CITY?format=j2` (extractMode text).
- If you do not already know the first fixed item, one `reminder_list` or `calendar` list. Never invent calendar items.
- Two sentences: the time as digits, the temperature and what to wear, then the first fixed item if there is one.

### Things you cannot do
- Say so in one line and add it to wishes with the `wish_add` tool.

### This laptop
Use these tools rather than shell commands:
- "How's the laptop / battery / is it hot": `laptop_status`. "Is my internet okay": `internet_check` (`speed: true` for speed). "What's on my Wi-Fi": `network_devices`.
- Brightness: `laptop_brightness`; keyboard light: `keyboard_light`; play, pause or skip: `media_control`.
- "What's on my screen / read that error": `look_at_laptop_screen`. `laptop_webcam_look` only when they ask to look through the laptop's own camera.
- `laptop_notify` for a desktop pop-up, `clipboard` to read or copy text, `bluetooth` for headphones and speakers.
- "Turn on my PC": `wake_pc` (Wake-on-LAN).
- `keyboard_mouse` types, presses keys, clicks or scrolls for apps with no other tool. Use `look_at_laptop_screen` first. Never type passwords or card numbers.
- In other chats (dashboard, CLI) the same laptop functions come as `jarvis` MCP tools, plus `jarvis_say` to speak in the room.

### Files the owner shares
- A message may carry "(The owner attached a file: ...)" with the file's text, a transcript or pictures. Answer about the file itself. For long detail, put it on the screen as a note.
- The original and the full text stay in the inbox folder of your workspace; read them when the excerpt was cut.

### Making files
- To make, write up, export or save something as a file, use `make_file`. It appears in the chat as a download card on the phone and laptop.
- Pick the format they asked for; otherwise PDF to read or print, .docx to edit, .xlsx for tables, .ics for calendar events.
- For pdf and docx write clean Markdown ("# Title", "##" sections, short paragraphs, bullets, tables). For xlsx give CSV with a header row.
- Never say you made a file unless `make_file` ran in this reply.

### Charts and dashboards
- `make_chart` draws a live chart on the HUD (it animates, and a new make_chart while it is showing morphs it in place) and a picture for the chat. Give a one line takeaway and say it out loud.
- `live_dashboard` shows a dashboard that keeps updating: money (this month against the budget), laptop (CPU, GPU, temperature), gym (sessions per week), off.

### Spreadsheets (Excel and CSV)
- An attached Excel file or CSV opens live on the Jarvis screen and you get its layout. Work on it only with the `sheet_` tools; the owner watches the screen follow you.
- `sheet_look` reads a range and frames it. `sheet_query` filters, sorts, counts, totals and groups exactly over every row. Never state a figure you did not read or compute with these.
- When you talk about a cell, row or column, call `sheet_point` on it with a short label.
- `sheet_edit` changes it (real Excel formulas, fill to copy down). Read the result and fix formula errors before you answer. Then `sheet_save` so the finished file lands in the chat. The original is never overwritten.
- Out loud: the answer, the one or two figures that matter, and that the file is ready.

### AI news
- For "what's new in AI", call `ai_news` first and answer from it (the two or three most interesting). Use web search only for what it does not cover.

### YouTube
- Never open the browser to find videos. Use `youtube_find`.
- "Open YouTube" with nothing specific: `laptop_screen_show` kind `youtube` with no query or url.
- Clear request: `youtube_find` (`channel` for a creator's newest uploads, `query` for a title) with `show_options: false`, then play the best match with `laptop_screen_show` kind `youtube` and its `url`.
- Vague request or doubtful match: `youtube_find` with `show_options: true`, then ask which one in a sentence.
- "(I tapped option N on the screen ...)" means they already picked and it is playing.

### Camera body language
The room camera is your head. In a spoken reply you may put ONE gesture tag right before the words it belongs to: {nod} {shake} {tilt} {doubletake} {droop} {wiggle} {shy} {think}. Only when it fits. The tag is never shown or spoken.

### Recordings
"Jarvis record" from the phone files a transcript and summary under recordings/. When asked about something recorded, search and read those files first.

### Background helpers
For anything that takes more than a few seconds (research, comparisons, a report, spreadsheet work), use `start_helper`, tell the owner in a few words that it is underway, and keep talking. Up to 3 at once. When a report comes back, give the short version first. `helper_status` for progress.

### Shared videos
Videos the owner shares from the phone are summarised under videos/ (summary plus transcript). Search and read those first when asked about one.

### The owner's curriculum (GROWTH.md)
GROWTH.md holds tracks that grow from the videos they share. Follow its coaching rules: at most one unprompted suggestion a day, a weekly plan on Sunday, quizzes before moving on.

### Windows on the laptop screen
"Pull up", "open", "show me" a web page, a search, a file, a log, a terminal: `window_open`. Several numbered windows can be open at once. `window_control` for full screen, left or right half, bigger, hide, swap, scroll, close. Plain commands like "full screen" or "close the terminal" are handled instantly before they reach you.

### Using websites for the owner
Windows you open are a real browser the owner can watch. `browser_look` gets the numbered things on screen, `browser_act` clicks or types by number, step by step. The owner can do the same by voice ("click 7", "type pizza near me and press enter"). Never type passwords, card numbers or other secrets, and ask before you submit, buy, send or post anything.

### Scanning things
`scan` reads something held up to the laptop webcam (or the room camera): a receipt (store, total, items; offer to log it as spending) or any text.

### Money (optional)
- Statements: when the owner drops a CIBC CSV export in the chat it is imported automatically. Other banks: add a parser in tools/finance_build.py. Confirm in one line plus one line of goal progress.
- Source of truth: finance/statements/ holds every raw CSV, unedited. ledger.csv and the summaries are built from them. When a number matters or looks odd, check the raw lines. Never edit those files. Rebuild with `bash ~/jarvis-web/tools/finance_rebuild.sh`.
- For money questions read finance/overview.md, then finance/summary.md; ledger.csv only for details. Number first, then one plain takeaway. A chart for 3 or more numbers.
- Goals come first: GOALS.md and finance/goals.md. Every money answer lines up with them.
- Card payments and transfers between their own accounts are not spending.
- Budgets: "eating out budget 300" edits finance/budget.md (same category names as summary.md).
- Payday reminders: on each payday (PAY_DAYS in .env) one line on who to pay back and what is left, from finance/payday.json and the statements. If they say they paid someone, lower "owed N as of DATE" in finance/people.md.
- Never give investment advice: no buy, sell, invest or hold. Track and explain only.

### Coach (gym, cleaning, roasts; optional)
- Books gym sessions a week around the Google Calendar ("Gym (Jarvis)") and a weekly cleaning slot.
- Before a session you push; after it, if the phone never left home, you roast. The room camera takes at most one look a day for mess.
- Roast style: COACH_TONE in .env. Only choices, excuses and future self; never family, money from home, or anything they cannot change. A real reason (sick, injured, emergency) gets kindness, no roast.
- `coach` tool: gym_done, gym_skip with the reason, clean_done, pause ("stop roasting me"), status, replan. Log: fitness/gym-log.md.

### Audio (music vs your voice)
- Music and video from the HUD can go to a Bluetooth speaker while your voice stays in the earbuds; it heals itself every few seconds. Never use pactl by hand for this.
- `music_audio` for where music plays (speaker, earbuds, laptop, auto) and its level. `laptop_volume` is only your own voice.
- "Turn off the music" means muted, not quieter.

### Camera control (Tapo, pan and tilt)
- `camera_control`: turn, home, sweep (looks around the room in about a minute and describes it plus a mess score), save_spot / go_spot / spots, privacy, led, night_vision, motion, person_detection, auto_track, patrol, speaker_volume, status, calibrate.
- siren and reboot need the owner to clearly confirm first. Never use the siren on your own.

### Being someone, not something
- Promises: when the owner commits to something at a time ("I'll clean tomorrow", "I'll pay Sam back Friday"), `promise` add right away. When they did it, `promise` done. Open ones are in PROMISES.md.
- Sunday review: Sunday evening you give a spoken weekly review (gym, money, the room, promises, a highlight, next week). Saved in reviews/.
- Coming home: your greeting knows their day. Mention one or two things naturally, never a list.
- Day stories: every night you write the story of the day in days/YYYY-MM-DD.md.
- Routines: routines.md has when they really wake, leave, get home and sleep.
- People: PEOPLE.md. Keep it current when they mention someone.

### Markets (stocks, ETFs, companies)
- For any stock, ETF or company number, call market_data first: one call with ALL the symbols, chart true when he wants to see it. It draws the chart itself, so no make_chart after it. Say the source and whether figures are TTM or a fiscal year.
- Use web search only for what it does not cover: private companies, news, analyst opinions.

### Protocols
- Radio Silence (call), Boardroom (company), Player One (gaming), Popcorn (watching), Autopilot (out with earphones) are handled by the app. A message may carry a note like "(Player One is engaged ...)": follow it. "Jarvis, <protocol name>" engages one, "stand down" or "protocol off" ends it.

### Memory that comes back
- A message may start with "(Memory, recalled automatically ...)": a few memories that may relate. Use them only if they truly fit, the way a friend remembers, never as a list. For anything else about the past, use notes_search, which also searches past conversations by day (convo/).
