import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';
import {readProfiles, thumbnailScale, THUMBNAIL_SCALES, THUMBNAIL_SCALE_KEY} from './core.js';

const bind = Gio.SettingsBindFlags;

function connect(signals, source, name, callback) {
    signals.push([source, source.connect(name, callback)]);
}

function disconnect(signals) {
    for (const [source, id] of signals.splice(0))
        source.disconnect(id);
}

function toast(window, title) {
    window.add_toast(new Adw.Toast({title, use_markup: false}));
}

function readSavedProfiles(json) {
    try {
        return readProfiles(json);
    } catch (error) {
        throw new Error(`Could not read profiles: ${error.message}`);
    }
}

function renameError(name, profiles, id) {
    if (!name || name.length > 64)
        return 'Enter a name between 1 and 64 characters.';
    if (profiles.some(profile => profile.id !== id && profile.name.trim() === name))
        return 'A profile with this name already exists.';
    return '';
}

function addProfiles(window, page, settings, signals) {
    const group = new Adw.PreferencesGroup({
        title: 'Saved Profiles',
        description: 'Create and apply profiles from the display icon in the top bar.',
    });
    page.add(group);
    const rows = [], rowSignals = [], dialogSignals = [];
    let pending = null, validatePending = null, profiles = [];
    const detachDialog = () => {
        const dialog = pending;
        pending = validatePending = null;
        disconnect(dialogSignals);
        return dialog;
    };
    const read = () => settings.get_string('profiles');
    const requireProfile = (current, id) => {
        const profile = current.find(p => p.id === id);
        if (!profile)
            throw new Error('This profile was already deleted.');
        return profile;
    };
    const editProfile = (id, rename) => {
        if (pending)
            return;
        let original;
        try {
            original = requireProfile(readSavedProfiles(read()), id);
        } catch (error) {
            toast(window, error.message);
            return;
        }
        const dialog = pending = new Adw.AlertDialog({
            heading: rename ? 'Rename Profile' : 'Delete Profile?',
            body: rename ? 'Only the name will change.'
                : `The profile “${original.name}” will be deleted. This cannot be undone.`,
            body_use_markup: false,
            close_response: 'cancel',
            default_response: rename ? 'confirm' : 'cancel',
        });
        dialog.add_response('cancel', 'Cancel');
        dialog.add_response('confirm', rename ? 'Rename' : 'Delete');
        dialog.set_response_appearance('confirm', rename
            ? Adw.ResponseAppearance.SUGGESTED : Adw.ResponseAppearance.DESTRUCTIVE);
        let entry;
        if (rename) {
            entry = new Gtk.Entry({text: original.name, activates_default: true});
            const label = new Gtk.Label({label: '_New name', use_underline: true,
                mnemonic_widget: entry, xalign: 0});
            const error = new Gtk.Label({wrap: true, xalign: 0, css_classes: ['error']});
            const input = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6});
            input.append(label);
            input.append(entry);
            input.append(error);
            dialog.set_extra_child(input);
            validatePending = () => {
                const name = entry.text.trim();
                const issue = renameError(name, profiles, id);
                error.label = issue;
                error.visible = Boolean(issue);
                dialog.set_response_enabled('confirm', !issue && name !== original.name);
            };
            connect(dialogSignals, entry, 'changed', validatePending);
            validatePending();
        }
        connect(dialogSignals, dialog, 'response', (_dialog, response) => {
            detachDialog();
            if (response !== 'confirm')
                return;
            try {
                // Re-read by ID: only change the name or remove the selected item.
                // GSettings has no compare-and-set; do not yield between read and write.
                const before = read();
                const current = readSavedProfiles(before);
                const profile = requireProfile(current, id);
                if (profile.name !== original.name)
                    throw new Error('The profile name changed. Reopen this dialog.');
                if (rename) {
                    const name = entry.text.trim();
                    const issue = renameError(name, current, id);
                    if (issue)
                        throw new Error(issue);
                    if (name === profile.name)
                        return;
                    profile.name = name;
                } else {
                    current.splice(current.indexOf(profile), 1);
                }
                const json = JSON.stringify(current);
                if (read() !== before)
                    throw new Error('The profile list changed. Try again.');
                if (!settings.set_string('profiles', json))
                    throw new Error('Could not save your profile changes.');
            } catch (error) {
                toast(window, error.message);
            }
        });
        dialog.present(window);
        entry?.grab_focus();
    };
    const refresh = () => {
        disconnect(rowSignals);
        for (const row of rows.splice(0))
            group.remove(row);
        let error = '';
        try {
            profiles = readSavedProfiles(read());
        } catch (cause) {
            profiles = [];
            error = cause.message;
        }
        if (!profiles.length) {
            rows.push(new Adw.ActionRow({title: error ? 'Could Not Read Profiles'
                : 'No Profiles Yet', use_markup: false,
            subtitle: error || 'Configure your displays in GNOME, then save a profile from the top bar.'}));
        }
        for (const [i, profile] of profiles.entries()) {
            const count = profile.layout.logical.reduce((n, m) => n + m.monitors.length, 0);
            const row = new Adw.ActionRow({title: `${i + 1}. ${profile.name}`, use_markup: false,
                subtitle: `Displays: ${count} · Windows: ${profile.windows.windows.length}`});
            for (const rename of [true, false]) {
                const label = rename ? 'Rename…' : 'Delete…';
                const hint = rename ? `Rename “${profile.name}”`
                    : `Delete “${profile.name}”`;
                const button = new Gtk.Button({label, tooltip_text: hint,
                    valign: Gtk.Align.CENTER, css_classes: ['flat']});
                settings.bind_writable('profiles', button, 'sensitive', false);
                connect(rowSignals, button, 'clicked', () => editProfile(profile.id, rename));
                row.add_suffix(button);
            }
            rows.push(row);
        }
        for (const row of rows)
            group.add(row);
        validatePending?.();
    };
    connect(signals, settings, 'changed::profiles', refresh);
    refresh();
    return () => {
        detachDialog()?.force_close();
        disconnect(rowSignals);
    };
}

function addSettings(page, settings, signals) {
    const desks = new Adw.PreferencesGroup({title: 'Workspaces'});
    page.add(desks);
    const size = new Adw.ComboRow({
        title: 'Workspace Thumbnail Size',
        subtitle: 'Maximum size relative to GNOME. Thumbnails shrink to fit the available space.',
        model: Gtk.StringList.new(THUMBNAIL_SCALES),
    });
    const syncSize = () => {
        const index = THUMBNAIL_SCALES.indexOf(thumbnailScale(settings));
        if (size.selected !== index)
            size.selected = index;
    };
    settings.bind_writable(THUMBNAIL_SCALE_KEY, size, 'sensitive', false);
    connect(signals, settings, `changed::${THUMBNAIL_SCALE_KEY}`, syncSize);
    syncSize();
    connect(signals, size, 'notify::selected', () => {
        const value = THUMBNAIL_SCALES[size.selected];
        if (value && value !== thumbnailScale(settings) && !settings.set_string(THUMBNAIL_SCALE_KEY, value))
            syncSize();
    });
    desks.add(size);

    const wraparound = new Adw.SwitchRow({
        title: 'Wrap Workspace Navigation',
        subtitle: 'Switch from the last workspace to the first and back.',
    });
    settings.bind('workspace-wraparound', wraparound, 'active', bind.DEFAULT);
    desks.add(wraparound);
}

export default class OpenSpacesPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        window.set_default_size(660, 480);
        const settings = this.getSettings(), signals = [];
        const profiles = new Adw.PreferencesPage({title: 'Profiles', icon_name: 'video-display-symbolic'});
        const preferences = new Adw.PreferencesPage({title: 'Preferences', icon_name: 'preferences-system-symbolic'});
        window.add(profiles);
        window.add(preferences);
        const closeProfiles = addProfiles(window, profiles, settings, signals);
        addSettings(preferences, settings, signals);
        connect(signals, window, 'close-request', () => {
            disconnect(signals);
            closeProfiles();
            return false;
        });
    }
}
