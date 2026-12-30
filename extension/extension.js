import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const PRAYERS = [
    {key: 'fajr', name: 'Fajr'},
    {key: 'dhuhr', name: 'Dhuhr'},
    {key: 'asr', name: 'Asr'},
    {key: 'maghrib', name: 'Maghrib'},
    {key: 'isha', name: 'Isha'},
];

const TICK_SECONDS = 15;
// Close the alarm by itself after this long if nobody touches it.
const AUTO_STOP_SEC = 120;
const FADE_MS = 250;

// ---------- helpers ----------

function parseHM(str) {
    const m = /^(\d{1,2}):(\d{2})$/.exec((str ?? '').trim());
    if (!m)
        return null;
    const h = Number(m[1]), min = Number(m[2]);
    return h > 23 || min > 59 ? null : [h, min];
}

function format12(date) {
    const h = date.getHours();
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h % 12 || 12}:${m} ${h >= 12 ? 'PM' : 'AM'}`;
}

function formatShort(date) {
    return `${date.getHours() % 12 || 12}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatCountdown(ms) {
    const total = Math.max(0, Math.ceil(ms / 60000));
    const h = Math.floor(total / 60), m = total % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function dayKey(date) {
    return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function addDays(date, n) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);
}

function samePrayer(a, b) {
    return !!a && !!b && a.key === b.key && a.time.getTime() === b.time.getTime();
}

// ---------- top-bar indicator ----------

const PrayerIndicator = GObject.registerClass(
class PrayerIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Prayer Times');
        this._ext = ext;
        this._next = null;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box prayer-times-panel'});
        this._offIcon = new St.Icon({
            icon_name: 'notifications-disabled-symbolic',
            style_class: 'system-status-icon',
            visible: false,
        });
        this._label = new St.Label({
            text: 'Prayer Times',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'prayer-times-tnum',
        });
        box.add_child(this._label);
        box.add_child(this._offIcon);
        this.add_child(box);

        this._rows = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._rows);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._skipItem = new PopupMenu.PopupImageMenuItem('Turn off next alarm', 'notifications-disabled-symbolic');
        this._skipItem.connect('activate', () => {
            if (this._next)
                ext._toggleSkip(this._next);
        });
        this.menu.addMenuItem(this._skipItem);

        const test = new PopupMenu.PopupImageMenuItem('Test alarm', 'alarm-symbolic');
        test.connect('activate', () => ext._testAlarm());
        this.menu.addMenuItem(test);

        const edit = new PopupMenu.PopupImageMenuItem('Edit', 'document-edit-symbolic');
        edit.connect('activate', () => ext.openPreferences());
        this.menu.addMenuItem(edit);
    }

    update(schedule, next, now) {
        this._next = next;
        const nextOff = !!next && this._ext._isSkipped(next);

        this._label.text = next
            ? `${next.name} ${formatShort(next.time)} · ${formatCountdown(next.time - now)}`
            : 'Set prayer times';
        this._offIcon.visible = nextOff;

        this._skipItem.visible = !!next;
        this._skipItem.label.text = nextOff ? 'Turn on next alarm' : 'Turn off next alarm';
        this._skipItem.setIcon(nextOff ? 'alarm-symbolic' : 'notifications-disabled-symbolic');

        this._rows.removeAll();
        if (schedule.length === 0) {
            this._rows.addMenuItem(new PopupMenu.PopupMenuItem('No times set yet. Click Edit.', {reactive: false}));
            return;
        }
        for (const p of schedule) {
            const item = new PopupMenu.PopupBaseMenuItem({reactive: false, style_class: 'prayer-times-row'});
            item.add_child(new St.Label({text: p.name, x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            if (this._ext._isSkipped(p)) {
                item.add_child(new St.Icon({
                    icon_name: 'notifications-disabled-symbolic',
                    style_class: 'popup-menu-icon prayer-times-row-off',
                }));
            }
            item.add_child(new St.Label({
                text: format12(p.time),
                style_class: 'prayer-times-tnum',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (samePrayer(p, next))
                item.add_style_class_name('prayer-times-row-next');
            else if (p.time < now)
                item.opacity = 128; // already passed today
            this._rows.addMenuItem(item);
        }
    }
});

// ---------- extension ----------

export default class PrayerTimesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._lidClosed = false;
        this._soundProc = null;
        this._alarmActive = false;
        this._autoStopId = 0;
        this._snoozeId = 0;
        this._snoozedPrayer = null;
        this._currentPrayer = null;
        this._savedBrightness = null;
        this._savedVolume = null;

        this._settingsId = this._settings.connect('changed', (_s, key) => {
            if (key === 'test-alarm')
                this._testAlarm();
            else if (key !== 'fired')
                this._tick();
        });

        this._indicator = new PrayerIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        this._initLidProxy();

        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SECONDS, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this._tick();
    }

    disable() {
        if (this._timerId)
            GLib.source_remove(this._timerId);
        this._timerId = 0;

        if (this._settingsId)
            this._settings.disconnect(this._settingsId);
        this._settingsId = 0;

        if (this._lidProxy && this._lidSignalId)
            this._lidProxy.disconnect(this._lidSignalId);
        this._lidProxy = null;
        this._lidSignalId = 0;
        this._lidCancellable?.cancel();
        this._lidCancellable = null;

        // Locking turns the extension off. If an alarm was ringing or snoozed
        // (not turned off), forget that it rang so it comes back after unlock.
        const pending = this._currentPrayer ?? this._snoozedPrayer;
        if (pending && !pending.test) {
            const id = `${this._skipId(pending)}|${this._alarmOffset()}`;
            this._settings.set_strv('fired', this._settings.get_strv('fired').filter(x => x !== id));
        }
        this._stopAlarm();

        this._indicator?.destroy();
        this._indicator = null;
        this._settings = null;
    }

    // ---- lid state (UPower) ----

    _initLidProxy() {
        this._lidCancellable = new Gio.Cancellable();
        Gio.DBusProxy.new_for_bus(
            Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, null,
            'org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower',
            this._lidCancellable,
            (_o, res) => {
                try {
                    this._lidProxy = Gio.DBusProxy.new_for_bus_finish(res);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`prayer-times: UPower unavailable: ${e.message}`);
                    return;
                }
                this._lidSignalId = this._lidProxy.connect('g-properties-changed', () => this._readLid());
                this._readLid();
            });
    }

    _readLid() {
        const v = this._lidProxy?.get_cached_property('LidIsClosed');
        const wasClosed = this._lidClosed;
        this._lidClosed = v ? v.unpack() : false;
        if (this._lidClosed)
            this._stopAlarm();
        else if (wasClosed)
            this._tick(); // lid just opened: ring a pending alarm right away
    }

    // ---- schedule ----

    _scheduleFor(date) {
        const isFriday = date.getDay() === 5;
        const list = [];
        for (let {key, name} of PRAYERS) {
            if (isFriday && key === 'dhuhr') {
                key = 'jummah';
                name = 'Jummah';
            }
            const hm = parseHM(this._settings.get_string(key));
            if (hm)
                list.push({key, name, time: new Date(date.getFullYear(), date.getMonth(), date.getDate(), hm[0], hm[1])});
        }
        return list.sort((a, b) => a.time - b.time);
    }

    _alarmOffset() {
        const [first] = this._settings.get_value('alert-offsets').deepUnpack();
        return Number.isInteger(first) ? first : 15;
    }

    _tick() {
        if (!this._settings)
            return;
        const now = new Date();
        const today = this._scheduleFor(now);
        const tomorrow = this._scheduleFor(addDays(now, 1));
        const next = today.find(p => p.time > now) ?? tomorrow[0] ?? null;

        this._pruneOld(now);
        this._indicator?.update(today, next, now);
        this._checkAlarms(now, [...today, ...tomorrow]);
    }

    // ---- "turn off next alarm" ----

    _skipId(p) {
        return `${dayKey(p.time)}|${p.key}`;
    }

    _isSkipped(p) {
        return this._settings?.get_strv('skipped').includes(this._skipId(p)) ?? false;
    }

    _toggleSkip(p) {
        const id = this._skipId(p);
        const list = this._settings.get_strv('skipped');
        if (list.includes(id)) {
            this._settings.set_strv('skipped', list.filter(x => x !== id));
            return;
        }
        this._settings.set_strv('skipped', [...list, id]);
        // If this prayer is ringing or snoozed right now, stop it as well.
        if (this._currentPrayer && this._skipId(this._currentPrayer) === id)
            this._stopAlarm();
    }

    _pruneOld(now) {
        const keep = new Set([dayKey(now), dayKey(addDays(now, 1))]);
        const list = this._settings.get_strv('skipped');
        const kept = list.filter(x => keep.has(x.split('|')[0]));
        if (kept.length !== list.length)
            this._settings.set_strv('skipped', kept);
        const fired = this._settings.get_strv('fired');
        const firedKept = fired.filter(x => keep.has(x.split('|')[0]));
        if (firedKept.length !== fired.length)
            this._settings.set_strv('fired', firedKept);
    }

    // Alarms that already rang (or were missed) are remembered in settings so
    // locking/unlocking, which restarts the extension, doesn't ring them again.
    _markFired(id) {
        const fired = this._settings.get_strv('fired');
        if (!fired.includes(id))
            this._settings.set_strv('fired', [...fired, id]);
    }

    _checkAlarms(now, prayers) {
        const offset = this._alarmOffset();
        const fired = new Set(this._settings.get_strv('fired'));
        for (const p of prayers) {
            const id = `${this._skipId(p)}|${offset}`;
            if (fired.has(id))
                continue;
            const alarmAt = p.time.getTime() - offset * 60000;
            if (now < alarmAt)
                continue; // not time yet
            if (now >= p.time) {
                // Jamaat already started (e.g. we were locked/asleep the whole
                // time): too late to be useful, skip silently.
                this._markFired(id);
                continue;
            }
            // Lid closed: wait. It rings when the lid opens, if still before jamaat.
            if (this._lidClosed)
                continue;
            this._markFired(id);
            // Covers both the normal case and coming back late (unlock / wake)
            // while jamaat is still ahead.
            if (!this._isSkipped(p))
                this._ring(p);
        }
    }

    // ---- alarm ----

    _testAlarm() {
        const now = new Date();
        const next = this._scheduleFor(now).find(p => p.time > now);
        this._ring({
            key: 'test',
            name: next ? next.name : 'Test',
            time: new Date(now.getTime() + this._alarmOffset() * 60000),
            test: true,
        });
    }

    _ring(prayer) {
        this._cancelSnooze();
        this._currentPrayer = prayer;

        const mins = Math.round((prayer.time - new Date()) / 60000);
        let status;
        if (mins > 0)
            status = `Jamaat in ${mins} minute${mins === 1 ? '' : 's'}`;
        else if (mins === 0)
            status = 'Jamaat is starting now';
        else
            status = 'Jamaat has started';

        this._showOverlay({
            name: prayer.name,
            status,
            time: format12(prayer.time),
            tag: prayer.test ? 'TEST ALARM' : '',
        });
        this._alarmActive = true;
        this._playSound();

        if (this._autoStopId)
            GLib.source_remove(this._autoStopId);
        this._autoStopId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, AUTO_STOP_SEC, () => {
            this._autoStopId = 0;
            this._stopAlarm();
            return GLib.SOURCE_REMOVE;
        });
    }

    _snooze() {
        const prayer = this._currentPrayer;
        this._stopAlarm();
        if (!prayer)
            return;
        const min = Math.max(1, this._settings.get_int('snooze-minutes'));
        this._snoozedPrayer = prayer;
        this._snoozeId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, min * 60, () => {
            this._snoozeId = 0;
            this._snoozedPrayer = null;
            if (!this._lidClosed && !this._isSkipped(prayer))
                this._ring(prayer);
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelSnooze() {
        if (this._snoozeId)
            GLib.source_remove(this._snoozeId);
        this._snoozeId = 0;
        this._snoozedPrayer = null;
    }

    _stopAlarm() {
        this._cancelSnooze();
        this._currentPrayer = null;
        this._alarmActive = false;
        if (this._autoStopId)
            GLib.source_remove(this._autoStopId);
        this._autoStopId = 0;
        this._stopSound();
        this._hideOverlay();
    }

    // ---- full-screen overlay ----

    _showOverlay({name, status, time, tag}) {
        if (this._overlay) {
            this._ov.tag.text = tag;
            this._ov.tag.visible = !!tag;
            this._ov.name.text = name;
            this._ov.status.text = status;
            this._ov.time.text = time;
            return;
        }

        const overlay = new St.Widget({
            style_class: 'prayer-times-overlay',
            reactive: true,
            can_focus: true,
            x: 0, y: 0,
            width: global.stage.width,
            height: global.stage.height,
            opacity: 0,
        });

        // Center the content on the primary monitor.
        const mon = Main.layoutManager.primaryMonitor;
        const holder = new St.Widget({
            x: mon.x, y: mon.y, width: mon.width, height: mon.height,
            layout_manager: new Clutter.BinLayout(),
        });
        const box = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'prayer-times-overlay-box',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = (text, cls) => new St.Label({text, style_class: cls, x_align: Clutter.ActorAlign.CENTER});

        const ov = {
            tag: label(tag, 'prayer-times-overlay-tag'),
            name: label(name, 'prayer-times-overlay-name'),
            status: label(status, 'prayer-times-overlay-status'),
            time: label(time, 'prayer-times-overlay-time'),
        };
        ov.tag.visible = !!tag;

        const snoozeMin = Math.max(1, this._settings.get_int('snooze-minutes'));

        // One column per action: the button, with its keyboard shortcut under it.
        const action = (text, keys, extraClass, onClick) => {
            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'prayer-times-overlay-action',
            });
            const btn = new St.Button({
                label: text,
                style_class: `prayer-times-overlay-button ${extraClass}`.trim(),
                can_focus: true,
                x_expand: true,
            });
            btn.connect('clicked', onClick);
            const keyRow = new St.BoxLayout({
                style_class: 'prayer-times-overlay-keys',
                x_align: Clutter.ActorAlign.CENTER,
            });
            keys.forEach((k, i) => {
                if (i > 0)
                    keyRow.add_child(new St.Label({text: '+', style_class: 'prayer-times-overlay-plus', y_align: Clutter.ActorAlign.CENTER}));
                keyRow.add_child(new St.Label({text: k, style_class: 'prayer-times-overlay-key', y_align: Clutter.ActorAlign.CENTER}));
            });
            col.add_child(btn);
            col.add_child(keyRow);
            return col;
        };

        const buttons = new St.BoxLayout({style_class: 'prayer-times-overlay-buttons', x_align: Clutter.ActorAlign.CENTER});
        buttons.add_child(action(`Snooze ${snoozeMin} min`, ['Space'], 'prayer-times-overlay-snooze', () => this._snooze()));
        buttons.add_child(action('Turn off', ['Ctrl', 'Space'], '', () => this._stopAlarm()));

        const divider = new St.Widget({style_class: 'prayer-times-overlay-divider', x_align: Clutter.ActorAlign.CENTER});

        for (const w of [ov.tag, ov.name, ov.status, ov.time, divider, buttons])
            box.add_child(w);
        holder.add_child(box);
        overlay.add_child(holder);

        overlay.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_space) {
                if (event.get_state() & Clutter.ModifierType.CONTROL_MASK)
                    this._stopAlarm();
                else
                    this._snooze();
            }
            return Clutter.EVENT_STOP; // swallow all keys while ringing
        });

        // Above all windows and panels.
        Main.uiGroup.add_child(overlay);
        Main.uiGroup.set_child_above_sibling(overlay, null);
        this._overlay = overlay;
        this._ov = ov;

        try {
            this._grab = Main.pushModal(overlay);
        } catch (e) {
            console.warn(`prayer-times: pushModal failed: ${e.message}`);
            this._grab = null;
        }
        overlay.grab_key_focus();
        overlay.ease({opacity: 255, duration: FADE_MS, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._maxBrightness();
        this._setAlarmVolume();
    }

    _hideOverlay() {
        if (!this._overlay)
            return;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._restoreBrightness();
        this._restoreVolume();
        this._overlay.destroy();
        this._overlay = null;
        this._ov = null;
    }

    _maxBrightness() {
        try {
            const scale = Main.brightnessManager?.globalScale;
            if (!scale)
                return;
            this._savedBrightness ??= scale.value;
            scale.value = 1.0;
        } catch (e) {
            console.warn(`prayer-times: brightness: ${e.message}`);
        }
    }

    // ---- speaker volume: set while ringing, restored afterwards ----

    _setAlarmVolume() {
        try {
            const control = Volume.getMixerControl();
            const sink = control.get_default_sink();
            if (!sink)
                return;
            this._savedVolume ??= {stream: sink, volume: sink.volume, muted: sink.is_muted};
            const pct = Math.min(100, Math.max(1, this._settings.get_int('alarm-volume')));
            sink.volume = Math.round(control.get_vol_max_norm() * pct / 100);
            sink.push_volume();
            if (sink.is_muted)
                sink.change_is_muted(false);
        } catch (e) {
            console.warn(`prayer-times: volume: ${e.message}`);
        }
    }

    _restoreVolume() {
        const saved = this._savedVolume;
        this._savedVolume = null;
        if (!saved)
            return;
        try {
            saved.stream.volume = saved.volume;
            saved.stream.push_volume();
            if (saved.muted)
                saved.stream.change_is_muted(true);
        } catch (e) {
            console.warn(`prayer-times: volume: ${e.message}`);
        }
    }

    _restoreBrightness() {
        if (this._savedBrightness == null)
            return;
        try {
            const scale = Main.brightnessManager?.globalScale;
            if (scale)
                scale.value = this._savedBrightness;
        } catch (e) {
            console.warn(`prayer-times: brightness: ${e.message}`);
        }
        this._savedBrightness = null;
    }

    // ---- sound: repeats while the alarm is showing ----

    _playSound() {
        this._stopSound();
        const file = this._settings.get_string('sound-file');
        if (!file || !GLib.file_test(file, GLib.FileTest.EXISTS)) {
            global.display.get_sound_player().play_from_theme('alarm-clock-elapsed', 'Prayer alarm', null);
            return;
        }
        try {
            const proc = Gio.Subprocess.new(['pw-play', file], Gio.SubprocessFlags.NONE);
            this._soundProc = proc;
            proc.wait_async(null, () => {
                if (this._soundProc !== proc)
                    return; // stopped or replaced
                this._soundProc = null;
                if (this._alarmActive && !this._lidClosed)
                    this._playSound();
            });
        } catch (e) {
            console.warn(`prayer-times: could not play sound: ${e.message}`);
            global.display.get_sound_player().play_from_file(Gio.File.new_for_path(file), 'Prayer alarm', null);
        }
    }

    _stopSound() {
        const proc = this._soundProc;
        this._soundProc = null;
        proc?.force_exit();
    }
}
