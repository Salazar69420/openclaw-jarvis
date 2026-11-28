"""p219: Tapo C210 control for Jarvis (pytapo, owner login: admin + Tapo app password from ~/jarvis-web/.env, never printed).
Usage: tapo_ctl.py <action> [args]   -> one JSON line {"ok": bool, ...}
Actions: status | move X Y | home | home-save | preset-go NAME | preset-save NAME | preset-delete NAME | presets
         privacy on|off | led on|off | night auto|on|off | motion on|off [low|normal|high] | person on|off
         babycry on|off | track on|off | patrol on|off | siren on|off | speaker 0-100 | flip on|off | calibrate | reboot
After a failed login it refuses for 35 minutes, so a wrong password can never lock the camera by retrying."""
import os, sys, json, time
LOCK = os.path.expanduser('~/jarvis-web/.tapo-authfail')
def out(o): print(json.dumps(o)); sys.exit(0)
if os.path.exists(LOCK) and time.time() - os.path.getmtime(LOCK) < 35 * 60:
    out({'ok': False, 'error': 'camera login failed recently; waiting 35 minutes before trying again so the camera does not lock'})
e = {}
for l in open(os.path.expanduser('~/jarvis-web/.env')):
    if l.startswith('TAPO_') and '=' in l: k, v = l.split('=', 1); e[k] = v.strip()
a = sys.argv[1:] or ['status']; act = a[0]; arg = a[1].lower() if len(a) > 1 else ''
onoff = lambda: arg in ('on', 'true', '1', 'yes', 'enable')
try:
    from pytapo import Tapo
    try: t = Tapo(e['TAPO_HOST'], 'admin', e['TAPO_CLOUD_PASS'])
    except Exception as x:
        m = str(x)
        if any(w in m.lower() for w in ('invalid authentication', 'suspension', 'password', 'unauthor')): open(LOCK, 'w').write(m[:200])
        raise
    if os.path.exists(LOCK): os.remove(LOCK)
    presets = lambda: t.getPresets() or {}
    pid = lambda name: next((k for k, v in presets().items() if v.lower() == name.lower()), None)
    if act == 'status':
        md = t.getMotionDetection(); al = t.getAlarm(); tr = t.getAutoTrackTarget(); au = t.getAudioConfig()['audio_config']['speaker']
        out({'ok': True, 'privacy': t.getPrivacyMode().get('enabled'), 'led': t.getLED().get('enabled'), 'night_vision': t.getDayNightMode(),
             'motion': md.get('enabled'), 'motion_sensitivity': md.get('sensitivity'), 'person': t.getPersonDetection().get('enabled'),
             'babycry': t.getBabyCryDetection().get('enabled'), 'auto_track': tr.get('enabled'), 'siren_on_detection': al.get('enabled'),
             'patrol': t.getCruise().get('patrol', {}).get('patrol', {}).get('action', ''), 'speaker_volume': au.get('volume'),
             'presets': list(presets().values()), 'sd_card': 'none (not recording)'})
    if act == 'move':
        x, y = int(float(a[1])), int(float(a[2]) if len(a) > 2 else 0); t.moveMotor(x, y); out({'ok': True})
    if act == 'home':
        p = pid('jarvis-home')
        if not p: out({'ok': False, 'error': 'no home position saved'})
        t.setPreset(p); out({'ok': True})
    if act in ('home-save', 'preset-save'):
        name = 'jarvis-home' if act == 'home-save' else ' '.join(a[1:])[:30]
        if not name: out({'ok': False, 'error': 'need a name'})
        p = pid(name)
        if p: t.deletePreset(p)
        t.savePreset(name); out({'ok': True, 'saved': name})
    if act == 'preset-go':
        p = pid(' '.join(a[1:]))
        if not p: out({'ok': False, 'error': 'no such position', 'positions': list(presets().values())})
        t.setPreset(p); out({'ok': True})
    if act == 'preset-delete':
        p = pid(' '.join(a[1:]))
        if not p: out({'ok': False, 'error': 'no such position'})
        t.deletePreset(p); out({'ok': True})
    if act == 'presets': out({'ok': True, 'positions': list(presets().values())})
    if act == 'privacy': t.setPrivacyMode(onoff()); out({'ok': True, 'privacy': arg})
    if act == 'led': t.setLEDEnabled(onoff()); out({'ok': True, 'led': arg})
    if act == 'night':
        if arg not in ('auto', 'on', 'off'): out({'ok': False, 'error': 'auto, on or off'})
        t.setDayNightMode(arg); out({'ok': True, 'night_vision': arg})
    if act == 'motion':
        sens = a[2].lower() if len(a) > 2 else None
        if sens and sens not in ('low', 'normal', 'high'): out({'ok': False, 'error': 'sensitivity low, normal or high'})
        t.setMotionDetection(onoff(), sens) if sens else t.setMotionDetection(onoff()); out({'ok': True, 'motion': arg, 'sensitivity': sens})
    if act == 'person': t.setPersonDetection(onoff()); out({'ok': True, 'person': arg})
    if act == 'babycry': t.setBabyCryDetection(onoff()); out({'ok': True, 'babycry': arg})
    if act == 'track': t.setAutoTrackTarget(onoff()); out({'ok': True, 'auto_track': arg})
    if act == 'patrol':
        t.setCruise(onoff(), 'x') if onoff() else t.setCruise(False); out({'ok': True, 'patrol': arg})
    if act == 'siren':
        t.startManualAlarm() if onoff() else t.stopManualAlarm(); out({'ok': True, 'siren': arg})
    if act == 'speaker':
        v = max(0, min(100, int(float(arg or 0)))); t.setSpeakerVolume(v); out({'ok': True, 'speaker_volume': v})
    if act == 'flip': t.setImageFlipVertical(onoff()); out({'ok': True, 'flip': arg})
    if act == 'calibrate': t.calibrateMotor(); out({'ok': True})
    if act == 'reboot': t.reboot(); out({'ok': True})
    out({'ok': False, 'error': 'unknown action ' + act})
except SystemExit: raise
except Exception as x:
    out({'ok': False, 'error': str(x)[:200]})
