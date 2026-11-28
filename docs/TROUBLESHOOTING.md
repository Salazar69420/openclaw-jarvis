# Troubleshooting

Real problems from running this every day, and what fixed them. Start with `./scripts/doctor.sh` and the logs:

```bash
journalctl --user -u jarvis-web -f            # Jarvis
journalctl --user -u openclaw-gateway -f      # the brain
```

## Jarvis answers "what time is it" but nothing else

The fast lane and instant routes work without the brain, so this means the brain is refusing turns. The classic cause: a Jarvis tool has the same name as an OpenClaw built in tool, and the gateway rejects every request ("client tool name conflict"). It once kept Jarvis deaf for eight hours. Run `./scripts/doctor.sh`, rename the clashing tool in `server.js`, restart. After adding any tool, run a real brain turn:

```bash
./scripts/jarvis-internal.sh POST /internal/lab-ask '{"q":"say hi","sid":"bench-x","as":"chat"}'
```

## Replies got slow

Most often the DeepSeek prompt cache stopped hitting, so every turn re-reads the whole context. Check `journalctl --user -u openclaw-gateway | grep prompt-cache`. Common causes: editing `USER.md`, `MEMORY.md` or `IDENTITY.md` during the day (it changes the cached prefix; let the nightly reflection do it), or `IDENTITY.md` growing too long.

## Jarvis hears himself, or will not stop talking when you talk over him

The echo cancelled mic is not the default input. `wpctl status`, find "Laptop mic (Jarvis, echo cancelled)", `wpctl set-default <id>`. If it is missing, check `~/.config/pipewire/pipewire.conf.d/60-jarvis-aec.conf` and restart PipeWire: `systemctl --user restart pipewire pipewire-pulse wireplumber`.

## Claps do not wake him, or random noises do

Run the guided clap test: say "clap test" (Jarvis talks you through 16 rounds) and he tunes the thresholds to your claps and your room. A USB mic close to where you sit helps a lot.

## "Cannot hear him" but the captions show text

Check the real audio path before anything else: `wpctl status` (which sink is default), `pactl list short sink-inputs`. If you use Bluetooth earbuds for his voice, a disconnect can leave the default sink pointing at nothing. "Earphones mode off" and reconnecting usually fixes it; the audio routing heals itself every few seconds once the device is back.

## The camera stopped answering after a password change

After a failed login Jarvis waits 35 minutes before trying again, so a wrong password never locks the camera. Fix the password in `.env`, then delete `~/jarvis-web/.tapo-authfail` and restart.

## The HUD is a black screen

That is probably rest mode (idle and nobody on camera): talk, clap or touch to wake it. If the HUD is not running at all: `~/jarvis-web/hud.sh status`, `~/jarvis-web/hud.sh restart`. It needs a logged in desktop session (autologin).

## The laptop runs hot

A high refresh rate panel plus constant animations were the cause once. Rest mode exists for this. Lower the panel to 60 Hz in the display settings if it stays hot.

## Memory keeps growing

The OpenClaw gateway grows over the day and leaves small helper processes behind for side sessions. The memory guard timer restarts it when memory is above 7.5 GB and Jarvis is idle, and every night at 4:45. Change the limit with `MEMGUARD_MB` in the service if you have more or less RAM.

## The phone app will not load

- Is the phone on Tailscale (the app shows "connected")?
- `tailscale serve status` should show 8443 pointing at 127.0.0.1:8787.
- Is `JW_PUBLIC_URL` exactly that URL? Restart Jarvis after changing it.
- Token link lost? `./scripts/phone-link.sh` again.

## Calendar says it is not connected

Make sure the redirect URI in Google Cloud is exactly `<JW_PUBLIC_URL>/oauth/google`, then get a fresh sign in link with `./scripts/jarvis-internal.sh GET /internal/google-auth`.

## After changing OpenClaw's config

MCP server changes need the gateway stopped first, then started, and Jarvis restarted:

```bash
systemctl --user stop openclaw-gateway
# edit, or: openclaw config patch --stdin
systemctl --user start openclaw-gateway && systemctl --user restart jarvis-web
```

## Node was upgraded and the gateway will not start

The gateway service records the absolute node path. Reinstall the service with the current node:

```bash
openclaw gateway install --runtime-path "$(command -v node)" --force
```

## Things to avoid

- `curl | bash` installers, `sudo` inside agent sessions, and anything that binds a Jarvis or OpenClaw port to `0.0.0.0`.
- Tailscale funnel for the gateway or for port 8443. Only the webhook port 10000 should ever be funnelled.
- Letting the agent start its own web servers or system services for a quick page: they die and leave broken links. `make_file` plus `laptop_screen_show` is the way.
