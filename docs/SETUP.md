# Setup: from a blank laptop to talking to Jarvis

Plan on about two hours for the base, plus 15 to 30 minutes per optional module. Commands are for Kali Linux; Debian 13 and Ubuntu 24.04 work the same way.

Contents
1. [What you need](#1-what-you-need)
2. [Install Kali Linux](#2-install-kali-linux)
3. [Set the laptop up as an always on home device](#3-set-the-laptop-up-as-an-always-on-home-device)
4. [Install Jarvis](#4-install-jarvis)
5. [The brain: OpenClaw and DeepSeek](#5-the-brain-openclaw-and-deepseek)
6. [Keys and your settings](#6-keys-and-your-settings)
7. [Your phone: Tailscale](#7-your-phone-tailscale)
8. [First run](#8-first-run)
9. [Optional modules](#9-optional-modules)
10. [Updating, backups, uninstalling](#10-updating-backups-uninstalling)

---

## 1. What you need

**Hardware**
- A 64 bit (x86_64) laptop or mini PC that can stay on at home. A laptop is easiest: it has a mic, speakers, a screen and a battery.
- 16 GB of RAM recommended (8 GB works with fewer helpers at once), 40 GB free disk.
- An NVIDIA GPU is optional; it only feeds the laptop dashboard.
- Optional: a Tapo C200 or C210 pan and tilt camera, a Bluetooth speaker, earbuds.
- A phone (iPhone or Android) for the app.
- A USB stick of 8 GB or more for the Kali installer.

**Accounts** (details and links in [API-KEYS.md](API-KEYS.md))
- Required: DeepSeek (the brain), OpenRouter (speech, voice, eyes), Tailscale (free, for the phone).
- Optional: Google Cloud (calendar), Tapo app (camera), Twilio and ElevenLabs (texts and calls).

## 2. Install Kali Linux

This wipes the disk you install to. Back up anything on it first, or use a spare machine.

1. On another computer, download the **Installer** image for 64 bit from [kali.org/get-kali](https://www.kali.org/get-kali/#kali-installer-images). Check its SHA256 against the one on the page.
2. Write it to the USB stick. Windows: [Rufus](https://rufus.ie) (pick DD mode if asked). macOS or Linux: [balenaEtcher](https://etcher.balena.io).
3. Plug it into the laptop, power on and open the boot menu (usually F12, F10, F2 or Esc). Pick the USB stick. If it will not boot, turn off Secure Boot in the BIOS.
4. Choose **Graphical install** and go through it:
   - Hostname: anything, for example `jarvis`. This becomes part of your Tailscale URL.
   - Create your user and a strong password. Do not use root for Jarvis.
   - Partitioning: "Guided, use entire disk" is simplest.
   - Software selection: keep the default desktop (**Xfce**). The default tools are fine; you can untick the large tool sets to save space.
5. Reboot, log in, then update everything:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo reboot
```

6. Set your timezone (Jarvis uses it for reminders and the morning brief):

```bash
timedatectl list-timezones | grep -i toronto      # find yours
sudo timedatectl set-timezone America/Toronto
```

Kali is a security focused distro, but here it is simply a rolling Debian desktop with PipeWire and recent packages. Nothing in Jarvis needs its security tools.

## 3. Set the laptop up as an always on home device

Jarvis's HUD runs on the laptop's own screen and the services run at boot, so:

1. **Log in automatically** so the HUD starts after a power cut. Edit LightDM:

```bash
sudo nano /etc/lightdm/lightdm.conf
# under [Seat:*] set (use your own user name):
#   autologin-user=YOUR_USER
#   autologin-user-timeout=0
```

2. **Never sleep.** Xfce Settings > Power Manager: on AC never suspend, lid closed "switch off display" (or "nothing" if the screen stays open), display blanking off. The HUD also keeps the screen awake while it runs.
3. **Plugged in, close to where you talk.** The built in mic hears a normal voice from a few metres. A USB mic helps in big rooms.
4. **Give it a fixed address** on your router (a DHCP reservation) so the camera and SSH always find it.
5. Optional, for working on it from another computer: `sudo systemctl enable --now ssh`.

## 4. Install Jarvis

```bash
sudo apt install -y git
git clone https://github.com/Salazar69420/openclaw-jarvis.git ~/openclaw-jarvis
cd ~/openclaw-jarvis
./scripts/install.sh
```

What `install.sh` does (it is safe to run again; it never overwrites your settings or workspace files):

1. apt packages: Node build tools, Python (matplotlib, numpy, venv), ffmpeg, espeak-ng, PipeWire tools, xdotool, Chromium, Bluetooth, qrencode.
2. Tailscale from its official apt repository.
3. Node.js 24 through nvm (cloned from GitHub, not piped from curl).
4. Copies `jarvis-web/` to `~/jarvis-web` and creates `~/jarvis-web/.env` from `.env.example` (mode 600).
5. `npm ci` for the five Node packages (ws, exceljs, hyperformula, sherpa-onnx).
6. Downloads the local speech models (about 600 MB) from the official sherpa-onnx releases: Whisper base.en, the Piper "Alan" British voice, a keyword spotter, voice activity, speaker ID and sound tagging.
7. yt-dlp (YouTube) through pipx, and pytapo (camera control) in its own venv.
8. The echo cancelled mic for PipeWire.
9. Copies `workspace-template/` into `~/.openclaw/workspace` (files that already exist are kept).
10. Installs the user services `jarvis-web` and `hudchart`, the HUD autostart entry, and turns on linger so services start at boot.

If any step fails, the script stops and prints where. Fix it and run it again.

## 5. The brain: OpenClaw and DeepSeek

```bash
./scripts/setup-openclaw.sh
```

It will:

1. Install OpenClaw 2026.11.3 globally with npm, plus the official DeepSeek provider plugin.
2. Ask for your DeepSeek key with hidden input and save it in `~/.openclaw/.env` (mode 600), and generate a random gateway token there.
3. Onboard a **local** gateway: loopback only, port 18789, token auth, no chat channels, Tailscale off, installed as the `openclaw-gateway` user service.
4. Patch the config with what Jarvis needs: the OpenAI compatible chat completions endpoint on, DeepSeek Flash as the model with a 160k context cap, DuckDuckGo web search, and Jarvis's laptop tools registered as the `jarvis` MCP server.
5. Check the gateway and run one test turn. You should see `OCREADY`.

**If onboarding fails non-interactively,** run `openclaw onboard` yourself and choose: local mode, DeepSeek API key (it reads it from `~/.openclaw/.env`), token auth from env `OPENCLAW_GATEWAY_TOKEN`, bind loopback, port 18789, Tailscale off, skip channels, install the gateway service. Then run `./scripts/setup-openclaw.sh` again to apply the patch.

Rules for the gateway that keep you safe:
- Never bind it to `lan` or `0.0.0.0`, and never use Tailscale funnel for it.
- Its dashboard is optional. Reach it through an SSH tunnel (`ssh -N -L 18789:127.0.0.1:18789 you@laptop`, then http://127.0.0.1:18789) or `sudo tailscale serve --bg --https=8444 http://127.0.0.1:18789` (tailnet only). Add the 8444 URL to `gateway.controlUi.allowedOrigins` if you do.
- After you stop and start the gateway or change MCP settings: `systemctl --user restart jarvis-web` too.

## 6. Keys and your settings

```bash
./scripts/set-key.sh OPENROUTER_API_KEY        # hidden input, saved to ~/jarvis-web/.env
nano ~/jarvis-web/.env
```

Set at least `OWNER_NAME`, `HOME_CITY` and (after step 7) `JW_PUBLIC_URL`. Every option is explained in [CONFIG.md](CONFIG.md).

In your OpenRouter account, if you limit providers, allow **Azure** (Microsoft MAI Transcribe runs there) and **Xiaomi** (MiMo, the eyes and ears model). Put a small amount of credit on it and set a monthly limit.

Then make Jarvis yours. In `~/.openclaw/workspace`:
- `USER.md`: your name, city, how you like answers.
- `GOALS.md`: your goals, one per line (the coach, money and Sunday review use them).
- `IDENTITY.md`: change `YOUR_CITY` in the weather line, and the personality if you like.
- `HOWTO.md`: change `YOUR_CITY` in the morning section.

## 7. Your phone: Tailscale

Tailscale gives the laptop and your phone a private network with real HTTPS, without opening anything to the internet.

1. On the laptop: `sudo tailscale up` and open the link it prints to sign in (Google, Microsoft, GitHub or email).
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns): turn on **MagicDNS** and **HTTPS certificates**.
3. Put Jarvis on port 8443 of your tailnet:

```bash
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8787
tailscale serve status          # shows https://<laptop>.<tailnet>.ts.net:8443
```

4. Copy that URL into `JW_PUBLIC_URL` in `~/jarvis-web/.env`.
5. Install the Tailscale app on your phone and sign in with the same account.
6. Optional, so Jarvis knows when you are home: `tailscale status` lists your phone's 100.x.y.z address. Put it in `PRESENCE_IP`.

## 8. First run

```bash
systemctl --user restart jarvis-web
./scripts/doctor.sh
```

`doctor.sh` checks the services, ports, keys (names only), models, the echo cancelled mic, OpenClaw tool name clashes, and runs one real brain turn through Jarvis. Fix anything marked FAIL.

**Pick the echo cancelled mic as the default input:**

```bash
wpctl status                     # find "Laptop mic (Jarvis, echo cancelled)" under Sources, note its id
wpctl set-default <id>
```

**Start the HUD:** log out and back in (it autostarts), or run `~/jarvis-web/hud.sh start`. Close it with Alt+F4.

**Talk to it:** clap twice (or tap the orb), wait for the chime, and speak. Try "what's the weather", "set a timer for 2 minutes", "show me a chart of my week", "what's on my screen".

**The phone:** run `./scripts/phone-link.sh` on the laptop and scan the QR code with your phone (Tailscale on). Open it in Safari or Chrome, then Share > Add to Home Screen, and allow notifications. The link holds your access token: do not share it. To add another device later, a signed in screen (the HUD or your phone) can show a one time pairing QR code that works for 10 minutes.

## 9. Optional modules

### Room camera (Tapo C200 / C210)
1. Set the camera up in the Tapo app on the same Wi-Fi. Give it a DHCP reservation.
2. In the Tapo app: camera settings > Advanced settings > Camera account: create a user and password (this is for the video stream).
3. Turn on "Third party compatibility" in the Tapo app if your firmware has it.
4. Save the details:

```bash
nano ~/jarvis-web/.env                         # TAPO_HOST=192.168.x.x
./scripts/set-key.sh TAPO_USER
./scripts/set-key.sh TAPO_PASS
./scripts/set-key.sh TAPO_CLOUD_PASS           # your Tapo app password, for pan and tilt
systemctl --user restart jarvis-web
```

Note: after a failed camera login, Jarvis waits 35 minutes before trying again so the camera never locks you out. If the password was wrong, fix it and delete `~/jarvis-web/.tapo-authfail`.

### Google Calendar
1. In [Google Cloud Console](https://console.cloud.google.com): create a project, enable the **Google Calendar API**.
2. OAuth consent screen: External, add your own Google account as a test user.
3. Credentials > Create credentials > OAuth client ID > **Web application**. Authorized redirect URI: your `JW_PUBLIC_URL` plus `/oauth/google`, for example `https://jarvis.tail1234.ts.net:8443/oauth/google`.
4. Save the client ID and secret into `~/jarvis-web/.google-client.json`:

```bash
umask 077; cat > ~/jarvis-web/.google-client.json <<'EOF'
{"web": {"client_id": "PASTE_CLIENT_ID", "client_secret": "PASTE_CLIENT_SECRET"}}
EOF
```

5. Get the sign in link and open it on your phone or any device on your tailnet:

```bash
./scripts/jarvis-internal.sh GET /internal/google-auth
```

After you approve, Jarvis keeps the token in `~/jarvis-web/.google-token.json` (mode 600) and refreshes it by itself.

### Bluetooth speaker and earbuds
```bash
sudo systemctl enable --now bluetooth
bluetoothctl                      # then: scan on, pair XX:XX..., trust XX:XX..., connect XX:XX...
pactl list short sinks            # copy the bluez_output... names
nano ~/jarvis-web/.env            # SPEAKER_SINK, EARBUDS_SINK, LAPTOP_SINK, SPEAKER_NAME, EARBUDS_NAME
```

Then "music on the speaker" and "your voice in my earbuds" work, and the routing heals itself after reconnects.

### Texting and phone calls (Twilio and ElevenLabs)
1. Buy a number in [Twilio](https://www.twilio.com) with SMS (and voice if you want calls).
2. Save the keys in their own folder:

```bash
./scripts/set-key.sh TWILIO_ACCOUNT_SID ~/jarvis-calls/.env.local
./scripts/set-key.sh TWILIO_AUTH_TOKEN ~/jarvis-calls/.env.local
./scripts/set-key.sh ELEVENLABS_API_KEY ~/jarvis-calls/.env.local     # only for calls
cat > ~/jarvis-calls/config.json <<'EOF'
{"owner_number": "+1YOURCELL", "sms_from": "+1TWILIONUMBER", "agent_id": "", "phone_number_id": ""}
EOF
chmod 600 ~/jarvis-calls/config.json
```

3. Twilio has to reach the laptop for incoming texts, so this is the one public entry point, on its own port:

```bash
sudo tailscale funnel --bg --https=10000 http://127.0.0.1:8790
```

4. In Twilio, set the number's Messaging webhook to `https://<laptop>.<tailnet>.ts.net:10000/twilio/sms` (POST).
5. Calls: create an ElevenLabs Conversational AI agent with your Twilio number, and put its `agent_id` and `phone_number_id` in `config.json`. Make a key for the agent's brain and set it as the agent's custom LLM:

```bash
umask 077; openssl rand -hex 24 > ~/jarvis-calls/.llm-key
# ElevenLabs agent > LLM > Custom LLM:
#   URL:     https://<laptop>.<tailnet>.ts.net:10000/v1/chat/completions
#   API key: the contents of ~/jarvis-calls/.llm-key
```

Texts and calls to anyone but you are held until you approve the exact words.

### "Hey Jarvis" wake word
Claps are the default. For a spoken wake word, install openWakeWord in its own venv and turn it on in the HUD settings:

```bash
python3 -m venv ~/jarvis-lab/oww && ~/jarvis-lab/oww/bin/pip install openwakeword
```

### Teaching Jarvis your voice
With the ears running, talk normally for about 30 seconds after:

```bash
./scripts/jarvis-internal.sh POST /internal/teach-voice
```

Jarvis then tells your voice from guests and the TV.

### Money
Drop a CIBC CSV export (chequing or Visa) into the Jarvis chat. It is filed in `finance/statements/`, merged into `finance/ledger.csv`, and summarised. Other banks: add your bank's CSV columns to `jarvis-web/tools/finance_build.py`. Set budgets by voice ("eating out budget 250") and paydays with `PAY_DAYS`.

### Asking Claude Code for advice (advanced)
The `ask_claude` tool writes requests into `~/jarvis-web/advice/inbox/` and reads replies from `advice/`. You need your own watcher (for example a Claude Code session on another computer that polls that folder over SSH) to answer them. Without one, the tool simply says no one answered.

## 10. Updating, backups, uninstalling

**Update:**

```bash
cd ~/openclaw-jarvis && git pull && ./scripts/install.sh && systemctl --user restart jarvis-web && ./scripts/doctor.sh
```

**Back up** (these hold everything that is yours):
`~/jarvis-web/.env`, `~/jarvis-web/.*.json`, `~/.openclaw/` (config, keys, workspace, memory), `~/jarvis-calls/`.

**Uninstall:**

```bash
systemctl --user disable --now jarvis-web hudchart openclaw-gateway
rm ~/.config/systemd/user/jarvis-web.service ~/.config/systemd/user/hudchart.service ~/.config/autostart/jarvis-hud.desktop
rm ~/.config/pipewire/pipewire.conf.d/60-jarvis-aec.conf
npm uninstall -g openclaw
# your data stays in ~/jarvis-web and ~/.openclaw until you delete those folders yourself
```
