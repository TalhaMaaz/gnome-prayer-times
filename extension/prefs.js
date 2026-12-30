import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

// key, label, which half of the day a time without AM/PM most likely means
const FIELDS = [
    ['fajr', 'Fajr', 'am'],
    ['dhuhr', 'Dhuhr', 'noon'],
    ['asr', 'Asr', 'pm'],
    ['maghrib', 'Maghrib', 'pm'],
    ['isha', 'Isha', 'pm'],
    ['jummah', 'Jummah (Friday)', 'noon'],
];

const DEFAULT_SOUND = '/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga';

// Accepts "1:30 PM", "1:30pm", "13:30", "1:30", "1.30".
// Without AM/PM, guesses from the prayer: Fajr = morning, Dhuhr/Jummah = around
// noon, Asr/Maghrib/Isha = afternoon/evening.
// Returns "HH:MM" (24h), '' for empty, or null if invalid.
function parseInput(text, guess) {
    const s = text.trim().toLowerCase().replace(/\s+/g, '');
    if (s === '')
        return '';
    const m = /^(\d{1,2})(?:[:.](\d{2}))?(am|pm)?$/.exec(s);
    if (!m)
        return null;
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    const ap = m[3];
    if (min > 59)
        return null;
    if (ap) {
        if (h < 1 || h > 12)
            return null;
        if (ap === 'am' && h === 12)
            h = 0;
        else if (ap === 'pm' && h !== 12)
            h += 12;
    } else if (h > 23) {
        return null;
    } else if (h >= 1 && h <= 11) {
        if (guess === 'pm' || (guess === 'noon' && h <= 6))
            h += 12;
    }
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function to12(hm) {
    const m = /^(\d{2}):(\d{2})$/.exec(hm ?? '');
    if (!m)
        return '';
    const h = Number(m[1]);
    return `${h % 12 || 12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
}

export default class PrayerTimesPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(560, 760);
        window.title = 'Prayer Times';

        const toast = msg => window.add_toast(new Adw.Toast({title: msg, timeout: 2}));

        const page = new Adw.PreferencesPage({title: 'Prayer Times', icon_name: 'alarm-symbolic'});
        window.add(page);

        // ---- Jamaat times ----
        const times = new Adw.PreferencesGroup({
            title: 'Jamaat times',
            description: 'Type a time like 6:45 and press Enter. AM/PM is optional. Leave empty to turn a prayer off.',
        });
        page.add(times);

        for (const [key, label, guess] of FIELDS) {
            const row = new Adw.EntryRow({title: label, show_apply_button: true});
            row.text = to12(settings.get_string(key));
            row.connect('apply', () => {
                const v = parseInput(row.text, guess);
                if (v === null) {
                    row.add_css_class('error');
                    toast(`Couldn't read "${row.text}". Try something like 6:45 PM`);
                    return;
                }
                row.remove_css_class('error');
                settings.set_string(key, v);
                row.text = to12(v);
                toast(v ? `${label.replace(/ \(.*\)/, '')} set to ${to12(v)}` : `${label} turned off`);
            });
            row.connect('changed', () => row.remove_css_class('error'));
            times.add(row);
        }

        // ---- Alarm ----
        const alarm = new Adw.PreferencesGroup({title: 'Alarm'});
        page.add(alarm);

        const beforeRow = Adw.SpinRow.new_with_range(1, 60, 1);
        beforeRow.title = 'Ring before jamaat';
        beforeRow.subtitle = 'Minutes';
        beforeRow.value = settings.get_value('alert-offsets').deepUnpack()[0] ?? 15;
        beforeRow.connect('notify::value', () => {
            settings.set_value('alert-offsets', new GLib.Variant('ai', [beforeRow.value]));
        });
        alarm.add(beforeRow);

        const snoozeRow = Adw.SpinRow.new_with_range(1, 30, 1);
        snoozeRow.title = 'Snooze length';
        snoozeRow.subtitle = 'Minutes';
        settings.bind('snooze-minutes', snoozeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        alarm.add(snoozeRow);

        const volumeRow = Adw.SpinRow.new_with_range(10, 100, 5);
        volumeRow.title = 'Alarm volume';
        volumeRow.subtitle = 'Percent. Your normal volume comes back afterwards';
        settings.bind('alarm-volume', volumeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        alarm.add(volumeRow);

        // Sound
        const soundRow = new Adw.ActionRow({title: 'Sound'});
        const updateSubtitle = () => {
            const f = settings.get_string('sound-file');
            soundRow.subtitle = !f || f === DEFAULT_SOUND ? 'Default alarm' : GLib.path_get_basename(f);
        };
        updateSubtitle();

        let preview = null;
        const playBtn = new Gtk.Button({
            icon_name: 'media-playback-start-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Preview',
            css_classes: ['flat'],
        });
        const stopPreview = () => {
            preview?.force_exit();
            preview = null;
            playBtn.icon_name = 'media-playback-start-symbolic';
        };
        playBtn.connect('clicked', () => {
            if (preview) {
                stopPreview();
                return;
            }
            try {
                const proc = Gio.Subprocess.new(['pw-play', settings.get_string('sound-file') || DEFAULT_SOUND], Gio.SubprocessFlags.NONE);
                preview = proc;
                playBtn.icon_name = 'media-playback-stop-symbolic';
                proc.wait_async(null, () => {
                    if (preview === proc)
                        stopPreview();
                });
            } catch (e) {
                toast(`Couldn't play sound: ${e.message}`);
            }
        });
        window.connect('close-request', () => {
            stopPreview();
            return false;
        });

        const chooseBtn = new Gtk.Button({label: 'Choose…', valign: Gtk.Align.CENTER});
        chooseBtn.connect('clicked', () => {
            const filter = new Gtk.FileFilter({name: 'Audio'});
            filter.add_mime_type('audio/*');
            const filters = new Gio.ListStore({item_type: Gtk.FileFilter});
            filters.append(filter);
            const dialog = new Gtk.FileDialog({title: 'Choose alarm sound', filters});
            dialog.open(window, null, (d, res) => {
                try {
                    const path = d.open_finish(res)?.get_path();
                    if (path) {
                        stopPreview();
                        settings.set_string('sound-file', path);
                        updateSubtitle();
                    }
                } catch (_e) {
                    // cancelled
                }
            });
        });

        const resetBtn = new Gtk.Button({
            icon_name: 'edit-undo-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Use default sound',
            css_classes: ['flat'],
        });
        resetBtn.connect('clicked', () => {
            stopPreview();
            settings.reset('sound-file');
            updateSubtitle();
        });

        soundRow.add_suffix(playBtn);
        soundRow.add_suffix(chooseBtn);
        soundRow.add_suffix(resetBtn);
        alarm.add(soundRow);

        // Test
        const testRow = new Adw.ActionRow({
            title: 'Test alarm',
            subtitle: 'Show the full-screen alarm now',
        });
        const testBtn = new Gtk.Button({label: 'Ring now', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
        testBtn.connect('clicked', () => {
            stopPreview();
            settings.set_int('test-alarm', settings.get_int('test-alarm') + 1);
        });
        testRow.add_suffix(testBtn);
        alarm.add(testRow);
    }
}
