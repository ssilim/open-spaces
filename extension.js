import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {buildConfig, configMatchesState, MAX_PROFILES, readProfiles, saveLayout, topologyKey, windowKey} from './core.js';
import {DisplayConfig} from './displayConfig.js';
import {WindowState} from './windowState.js';
import {IndependentWorkspaces} from './independentWorkspaces.js';
import {NativeOverview} from './nativeOverview.js';
import {NativeSwitcher} from './nativeSwitcher.js';
import {validateLogicalState} from './workspaceModel.js';
import {nameDialog} from './ui.js';

const LEGACY_SHORTCUT_KEYS = ['cycle-profiles', 'restore-windows', 'profile-1', 'profile-2', 'profile-3', 'profile-4',
    'monitor-workspace-next', 'monitor-workspace-previous'];
const EXTENSION_TITLE = 'Open Spaces';

export default class OpenSpaces extends Extension {
    enable() {
        this._enabled = true;
        this._lifetime = (this._lifetime ?? 0) + 1;
        this._epoch = 0;
        this._timers = new Map();
        this._signals = [];
        this._cache = new Map();
        this._visits = new Map();
        this._visitGeneration = 0;
        this._activeVisit = null;
        this._transition = false;
        this._applying = null;
        this._blocked = false;
        this._state = null;
        this._activeId = null;
        this._pendingProfile = null;
        this._displayConfirmationCleanup = null;
        this._before = null;
        this._automaticBefore = null;
        this._lastNonemptySnapshot = null;
        this._inputOwner = null;
        this._syncingUi = false;
        this._settings = this.getSettings();
        // Clear obsolete user accelerators before installing any observers.
        for (const key of LEGACY_SHORTCUT_KEYS) {
            if (this._settings.get_user_value(key))
                this._settings.reset(key);
        }
        this._displayConfig = new DisplayConfig();
        this._windowState = new WindowState();
        this._descriptors = this._windowState.monitors();
        this._connect(this._settings, 'changed::profiles', () => {
            this._visits.clear();
            this._visitGeneration++;
            this._activeVisit = null;
            this._render();
        });
        const manager = global.backend.get_monitor_manager();
        // This signal precedes meta_backend_monitors_changed(), which moves windows.
        // Use cached monitor geometry: the manager already describes the NEW layout.
        this._connect(manager, 'monitors-changing', () => this._beginChange());
        this._connect(manager, 'monitors-changed', () => {
            this._queueSettle();
            this._windowState.watchNativeStage();
        });
        this._independent = new IndependentWorkspaces(this._windowState, this._settings, () => this._render());
        this._connect(Main.sessionMode, 'updated', () => this._syncInteractive());
        // ScreenShield pops unlock-dialog *before* dropping its grab and
        // clearing active/locked. Neither resume nor popMode alone is consent
        // to reinstall desktop input while the shield still owns the screen.
        if (Main.screenShield) {
            this._connect(Main.screenShield, 'locked-changed', () => this._syncInteractive());
            this._connect(Main.screenShield, 'active-changed', shield => {
                this._syncInteractive();
                // _completeDeactivate clears locked immediately after active.
                // Check once after that stack if the last edge never arrives.
                if (!shield.active && shield.locked && !Main.sessionMode.isLocked)
                    this._queueInteractive();
            });
        }
        // LayoutManager restores the window group before extensions see
        // SessionMode.updated. Another JS handler can stop that emission.
        // Never install from inside LayoutManager or poll the desktop.
        this._connect(global.window_group, 'notify::visible', group => {
            if (group.visible && !this._inputOwner && !this._independent.inputLocked)
                this._queueInteractive();
        });
        this._syncInteractive();
        this._run(() => this._refresh());
    }

    _queueInteractive(retry = true) {
        if (!this._enabled || this._timers.has('unlock-ui'))
            return;
        const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._timers.delete('unlock-ui');
            this._syncInteractive(retry);
            return GLib.SOURCE_REMOVE;
        });
        this._timers.set('unlock-ui', id);
    }

    _syncInteractive(retry = true) {
        if (!this._enabled || this._syncingUi)
            return;
        this._cancelTimer('unlock-ui');
        this._syncingUi = true;
        try {
            if (!this._independent.inputLocked)
                this._restoreInteractive(retry);
            // Panel insertion can emit nested session changes. Never register
            // twice, and honour a new lock before returning to Shell.
            if (this._enabled && this._independent.inputLocked) {
                this._cancelTimer('unlock-ui');
                try { this._stopInteractive(); }
                finally { this._independent.syncInteractive(); }
            }
        } finally {
            this._syncingUi = false;
        }
    }

    _restoreInteractive(retry) {
        let failure;
        if (!this._inputOwner) {
            try { this._startInteractive(); }
            catch (error) {
                this._stopInteractive();
                failure = error;
            }
        }
        // The independent panels and their input hooks own a separate lease.
        // Do not skip them if the panel role was temporarily unavailable.
        if (!this._enabled || this._independent.inputLocked)
            return;
        try { this._independent.syncInteractive(); }
        catch (error) { failure ??= error; }
        if (failure) {
            if (retry)
                this._queueInteractive(false);
            else
                console.error(`[Open Spaces] Desktop UI restore failed: ${failure.name}`);
        }
    }

    _startInteractive() {
        // Distinct per unlock, even when the background controller is retained.
        const inputOwner = {};
        this._indicator = new PanelMenu.Button(0.0, EXTENSION_TITLE);
        this._indicator.add_child(new St.Icon({icon_name: 'video-display-symbolic',
            style_class: 'system-status-icon'}));
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicatorSignal = this._indicator.menu.connect('open-state-changed', (_menu, open) => {
            if (!open || !this._hasInput(inputOwner))
                return;
            this._render(true);
            if (!this._busy)
                this._run(() => this._refresh());
        });
        this._nativeSwitcher = new NativeSwitcher(() => this._independent);
        this._independent.search = NativeOverview.followPointer(this._independent, this._nativeSwitcher);
        this._inputOwner = inputOwner;
        this._render(true);
    }

    _stopInteractive() {
        this._inputOwner = null;
        // A preflight has made no changes. Don't let its delayed reply block
        // fresh input after unlock; a submitted persistent apply owns its
        // confirmation and settle independently of the input session.
        if (!this._applying?.submitted)
            this._applying = null;
        this._independent?.search?.destroy();
        if (this._independent) this._independent.search = null;
        this._nativeSwitcher?.destroy();
        this._nativeSwitcher = null;
        this._dialog?.destroy();
        this._dialog = null;
        const indicator = this._indicator;
        this._indicator = null;
        if (indicator) {
            if (this._indicatorSignal)
                indicator.menu.disconnect(this._indicatorSignal);
            this._indicatorSignal = 0;
            indicator.destroy();
            // Shell reserves the role before installing its destroy callback.
            // An interrupted insert can leave our exact, now-dead button there.
            if (Main.panel.statusArea?.[this.uuid] === indicator)
                delete Main.panel.statusArea[this.uuid];
        }
    }

    get _busy() {
        return this._transition || Boolean(this._applying);
    }

    _hasInput(inputOwner) {
        return this._enabled && inputOwner && inputOwner === this._inputOwner && !this._independent.inputLocked;
    }

    _connect(object, signal, callback) {
        this._signals.push([object, object.connect(signal, callback)]);
    }

    _later(key, milliseconds, callback) {
        this._cancelTimer(key);
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, milliseconds, () => {
            this._timers.delete(key);
            if (this._enabled) {
                try {
                    callback();
                } catch (error) {
                    this._run(async () => { throw error; });
                }
            }
            return GLib.SOURCE_REMOVE;
        });
        this._timers.set(key, id);
    }

    _cancelTimer(key) {
        const id = this._timers.get(key);
        if (id) {
            GLib.Source.remove(id);
            this._timers.delete(key);
        }
    }

    _run(action, inputOwner) {
        const epoch = this._lifetime;
        const admitted = () => inputOwner === undefined || this._hasInput(inputOwner);
        Promise.resolve().then(() => {
            if (this._enabled && epoch === this._lifetime && admitted())
                return action();
            return undefined;
        }).catch(error => {
            if (this._enabled && epoch === this._lifetime &&
                !error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) {
                console.error(`[Open Spaces] ${error.stack ?? error}`);
                if (admitted())
                    this._notifyError(error);
            }
        });
    }

    _notifyError(error) {
        Main.notifyError(EXTENSION_TITLE, error?.message ?? 'Unexpected error.');
    }

    _profiles() {
        try {
            return readProfiles(this._settings.get_string('profiles'));
        } catch (error) {
            if (error?.name !== 'SyntaxError')
                throw error;
            const invalid = new Error('Saved profiles contain invalid JSON.');
            invalid.cause = error;
            throw invalid;
        }
    }

    _writeProfiles(profiles) {
        // Validate before writing; never overwrite an unreadable store with an empty list.
        const json = JSON.stringify(profiles);
        readProfiles(json);
        if (!this._settings.set_string('profiles', json))
            throw new Error('Could not save profiles to GSettings.');
    }

    _remember(monitors, snapshot) {
        if (!monitors.length)
            return;
        const key = topologyKey(monitors);
        this._cache.delete(key);
        this._cache.set(key, snapshot);
        if (this._cache.size > 16)
            this._cache.delete(this._cache.keys().next().value);
    }

    _beginChange() {
        if (!this._enabled)
            return;
        this._epoch++;
        try {
            // End the last *native* interval before Mutter parks/reindexes
            // windows. It can end before the first DBus reply or between passes.
            if (this._transition)
                this._collectNativeStage(true);
            // Manager exposes NEW primary already; capture OLD ledger/geometry.
            const interrupted = this._independent?.beginTopologyChange();
            this._windowState.freeze();
            if (!this._transition) {
                this._before = this._descriptors.length
                    ? this._capture(this._descriptors) : this._lastNonemptySnapshot;
                if (this._descriptors.length)
                    this._lastNonemptySnapshot = this._before;
                this._remember(this._descriptors, this._before);
                // A failed automatic move is not a new physical home. Carry
                // the source frame only into automatic fallback, never into
                // the live snapshot used by explicit profiles or visits.
                if (interrupted?.size && this._before) {
                    const windows = this._before.windows.map(now => {
                        const saved = interrupted.get(now.sequence);
                        // Preserve the source frame's capture-time flags;
                        // automaticSnapshot merges live state before moving.
                        return saved && saved.session === now.session ? {...saved,
                            workspace: now.workspace, workspaceKnown: now.workspaceKnown} : now;
                    });
                    this._automaticBefore = {...this._before, windows};
                }
            }
        } catch (error) {
            this._finishChange();
            throw error;
        }
        this._transition = true;
        if (!this._blocked) {
            Main.wm.blockWorkspaceUpdates();
            this._blocked = true;
        }
        // Also release the workspace tracker if a driver never sends monitors-changed.
        this._later('watchdog', 7000, () => this._run(() => this._settle(this._epoch)));
    }

    _queueSettle() {
        if (!this._transition)
            this._beginChange();
        const epoch = this._epoch;
        if (this._pendingProfile)
            this._pendingProfile.settleEpoch = epoch;
        this._later('settle', 450, () => this._run(() => this._settle(epoch)));
    }

    _collectNativeStage(close = false) {
        this._automaticBefore = this._windowState.collectNativeStage(
            this._automaticBefore ?? this._before, close, Boolean(this._independent?.active));
        return this._automaticBefore;
    }

    async _settle(epoch) {
        try {
            await this._settleChange(epoch);
        } catch (error) {
            if (this._enabled && epoch === this._epoch)
                this._finishChange();
            throw error;
        }
    }

    async _settleChange(epoch) {
        if (epoch !== this._epoch || !this._transition)
            return;
        // The watchdog may be the first native reconciliation in a silent epoch.
        if (this._pendingProfile)
            this._pendingProfile.settleEpoch = epoch;
        const lifetime = this._lifetime;
        let error;
        let state = null;
        try {
            state = await this._displayConfig.current();
        } catch (e) {
            error = e;
        }
        if (!this._enabled || lifetime !== this._lifetime || epoch !== this._epoch || !this._transition)
            return;
        this._state = state;
        this._cancelTimer('watchdog');
        const previousDescriptors = this._descriptors;
        this._descriptors = this._windowState.monitors();
        const pending = this._pendingProfile;
        const matched = pending && state && configMatchesState(pending.config, state);
        const profileSnapshot = matched ? pending.snapshot : null;
        const independent = Boolean(this._independent?.active);
        let fallback = this._before;
        let fallbackHomeMonitors;
        if (!profileSnapshot || !independent) {
            fallback = this._collectNativeStage();
            const previous = previousDescriptors.length ? previousDescriptors : fallback?.monitorSpecs ?? [];
            if (profileSnapshot)
                fallbackHomeMonitors = previous; // Only the ledger can identify roots claimed by this profile.
            else
                this._windowState.rememberHotplug(fallback, previous, this._descriptors, independent);
        }
        if (!this._descriptors.length) {
            // A closed lid or a docking transition can temporarily leave no outputs.
            this._finishChange();
            return;
        }
        if (matched) {
            this._activeId = pending.id;
            this._activateVisit(pending.visit);
        }
        const snapshot = profileSnapshot ?? this._cache.get(topologyKey(this._descriptors)) ?? fallback;
        if (snapshot) {
            const options = {explicit: Boolean(profileSnapshot), profileLayoutChanged: Boolean(profileSnapshot),
                replay: profileSnapshot ? (pending.replay ??= {}) : null};
            try {
                this._restoreSnapshot(snapshot, fallback, {...options, fallbackHomeMonitors});
                // Wayland clients acknowledge the first configure asynchronously.
                this._later('restore-pass', 180, () => {
                    if (epoch !== this._epoch)
                        return;
                    const destinations = !options.explicit && independent ? new Map() : null;
                    let completed = false;
                    try {
                        this._restoreSnapshot(snapshot, options.explicit ? fallback : this._collectNativeStage(),
                            {...options, destinations});
                        completed = true;
                    } finally {
                        this._finishChange(completed ? destinations : null);
                    }
                });
            } catch (e) {
                this._finishChange();
                throw e;
            }
        } else {
            this._finishChange();
        }
        if (error)
            throw error;
    }

    _finishChange(destinations = null) {
        this._cancelTimer('watchdog');
        this._cancelTimer('settle');
        this._cancelTimer('restore-pass');
        if (this._blocked) {
            Main.wm.unblockWorkspaceUpdates();
            this._blocked = false;
        }
        this._transition = false;
        this._pendingProfile = null;
        this._before = null;
        const before = this._automaticBefore;
        this._automaticBefore = null;
        try {
            this._independent?.endTopologyChange(destinations, before);
        } finally {
            if (this._independent) this._independent.frozen = false;
            this._windowState?.thaw();
            if (this._enabled) this._render();
        }
    }

    async _refresh() {
        const lifetime = this._lifetime;
        const epoch = this._epoch;
        const state = await this._displayConfig.current();
        if (!this._enabled || lifetime !== this._lifetime || epoch !== this._epoch || this._busy)
            return;
        this._state = state;
        this._descriptors = this._windowState.monitors();
        this._render();
    }

    _currentProfile(profiles = this._profiles()) {
        if (!this._state)
            return null;
        const matches = profile => {
            try {
                return configMatchesState(buildConfig(profile.layout, this._state), this._state);
            } catch {
                return false;
            }
        };
        const active = profiles.find(p => p.id === this._activeId);
        return active && matches(active) ? active : profiles.find(matches) ?? null;
    }

    _planProfile(profile, state) {
        const config = buildConfig(profile.layout, state);
        const snapshot = profile.windows;
        if (snapshot)
            this._validateLogical(snapshot, true);
        return {config, snapshot};
    }

    // Only explicit profile departures create return data. Do not equate two
    // profiles just because their monitors happen to have the same topology.
    _profileVisit(profile, state) {
        const fits = p => {
            try { return configMatchesState(buildConfig(p.layout, state), state); }
            catch { return false; }
        };
        const keyOf = p => JSON.stringify([p.id, p.layout, p.windows]);
        const key = keyOf(profile);
        const cached = this._visits?.get(key);
        const active = this._activeVisit;
        let from = active && active.id === this._activeId && fits(active) ? active : null;
        // On first use the user may already be on Work. A verified unique
        // current layout is sufficient to remember a departure, not to guess
        // matches for its old window rows.
        if (!from && !active && this._settings.get_string) {
            const candidates = this._profiles().filter(fits);
            if (candidates.length === 1) {
                const p = candidates[0];
                from = {id: p.id, key: keyOf(p)};
            }
        }
        const previous = from?.key === key ? from.replay?.bindings : cached?.bindings;
        const replay = {previous};
        if (cached?.home && from?.key !== key && from?.replay?.bindings) {
            replay.home = cached.home;
            replay.away = new Map();
            for (const row of from.snapshot.windows) {
                const id = from.replay.bindings.get(windowKey(row));
                if (id) replay.away.set(id, row);
            }
        }
        return {id: profile.id, key, layout: profile.layout, snapshot: profile.windows,
            generation: this._visitGeneration, replay, from};
    }

    _activateVisit(visit) {
        if (!visit || visit.generation !== this._visitGeneration) {
            this._activeVisit = null;
            return;
        }
        const {from, key, id, layout, snapshot, replay} = visit;
        const visits = this._visits ??= new Map();
        if (from && from.id !== id && this._before) {
            visits.delete(from.key);
            visits.set(from.key, {bindings: from.replay?.bindings, home: this._before});
            if (visits.size > 16) visits.delete(visits.keys().next().value);
        }
        // No chain of references to earlier visits or to Meta.Window objects.
        this._activeVisit = {id, key, layout, snapshot, replay};
    }

    async _apply(profile) {
        readProfiles(JSON.stringify([profile]));
        const inputOwner = this._inputOwner;
        if (!this._hasInput(inputOwner) || this._busy)
            return;
        const operation = this._applying = {submitted: false};
        this._render();
        const lifetime = this._lifetime;
        const epoch = this._epoch;
        try {
            const state = await this._displayConfig.current();
            if (!this._hasInput(inputOwner) || epoch !== this._epoch)
                return;
            const {config, snapshot} = this._planProfile(profile, state);
            const visit = snapshot ? this._profileVisit(profile, state) : null;
            if (configMatchesState(config, state)) {
                this._activeId = profile.id;
                this._state = state;
                if (snapshot)
                    this._restore(snapshot, visit);
                else
                    this._activeVisit = null;
                return;
            }
            await this._displayConfig.apply(profile.layout, state, 0, config);
            if (!this._hasInput(inputOwner) || epoch !== this._epoch)
                return;
            operation.pending = this._pendingProfile = {id: profile.id, config, snapshot, visit, replay: visit?.replay};
            this._beginChange();
            operation.submitted = true;
            await this._applyDisplayLayout(profile.layout, state, config);
            // A persistent reply is not another monitors-changed signal. Supply
            // a fallback only for our still-live, otherwise unhandled epoch:
            // a late reply must not rearm the debounce or start a new hotplug.
            if (this._enabled && lifetime === this._lifetime && this._transition &&
                this._pendingProfile === operation.pending && operation.pending.settleEpoch !== this._epoch)
                this._queueSettle();
        } catch (error) {
            if (this._applying === operation && operation.submitted && this._transition &&
                this._pendingProfile === operation.pending) {
                this._pendingProfile = null;
                this._queueSettle();
            }
            throw error;
        } finally {
            if (this._applying === operation) {
                this._applying = null;
                this._render();
            }
        }
    }

    async _applyDisplayLayout(layout, state, config) {
        const wm = global.window_manager;
        const handler = GObject.signal_handler_find(wm, {signalId: 'confirm-display-change'});
        if (!handler)
            throw new Error('Could not find GNOME’s display confirmation handler.');

        // Keep the persistent apply, but confirm our saved layout before opening a dialog.
        // The shell connects a bound handler, so overriding its method has no effect.
        let requests = 0;
        let released = false;
        wm.block_signal_handler(handler);
        const confirmation = wm.connect('confirm-display-change', () => { requests++; });
        const release = () => {
            if (released)
                return;
            released = true;
            wm.disconnect(confirmation);
            wm.unblock_signal_handler(handler);
            if (this._displayConfirmationCleanup === release)
                this._displayConfirmationCleanup = null;
            // An error, disable, or a different client's layout keeps normal confirmation.
            if (requests)
                Main.wm._confirmDisplayChange();
        };
        this._displayConfirmationCleanup = release;
        const displayConfig = this._displayConfig;
        try {
            await displayConfig.apply(layout, state, 2, config);
            if (released || requests !== 1)
                return;
            const epoch = this._epoch;
            const current = await displayConfig.current();
            // The WM signal has no request ID. If another event arrived while
            // reading back our apply, let GNOME handle the confirmation.
            if (!released && requests === 1 && epoch === this._epoch && configMatchesState(config, current)) {
                wm.complete_display_change(true);
                requests = 0;
            }
        } finally {
            release();
        }
    }

    _capture(monitors) {
        const snapshot = this._windowState.capture(monitors);
        const logical = this._independent?.captureLogicalState(snapshot);
        if (logical) snapshot.logicalWorkspaces = logical;
        return snapshot;
    }

    _validateLogical(snapshot, explicit, replay = null) {
        if (snapshot.logicalWorkspaces === undefined) return;
        validateLogicalState(snapshot.logicalWorkspaces);
        if (explicit && this._independent?.active)
            this._independent.planLogicalState(snapshot.logicalWorkspaces, null, false, replay?.bindings ? replay : null);
    }

    _restoreSnapshot(snapshot, fallback, {explicit = false, profileLayoutChanged = false,
        fallbackHomeMonitors, replay = null, placedProfileRoots = null, destinations = null} = {}) {
        this._validateLogical(snapshot, explicit, replay);
        if (!explicit)
            snapshot = this._independent?.topologySnapshot(snapshot, fallback) ?? snapshot;
        // Legacy/native numeric indices cannot append beyond fixed N. Logical
        // membership is authoritative and applied last; legacy indices fold modulo N.
        if (this._independent?.active && this._independent.dynamic) {
            // Only the explicit snapshot can supply logical membership. A
            // cached/fallback snapshot can reserve native workspace indices only.
            const native = value => value?.logicalWorkspaces === undefined
                ? value : {...value, logicalWorkspaces: undefined};
            this._independent.reserveSnapshotCapacity(explicit ? snapshot : native(snapshot));
            this._independent.reserveSnapshotCapacity(native(fallback));
        }
        const bounded = value => {
            if (!value || !this._independent?.active || this._independent.dynamic) return value;
            const n = this._independent.count;
            return {...value, activeWorkspace: (value.activeWorkspace ?? 0) % n,
                windows: value.windows.map(w => ({...w, workspace: w.workspace % n}))};
        };
        const nativeOptions = {automatic: !explicit, profileLayoutChanged, fallbackHomeMonitors, replay, placedProfileRoots, destinations,
            preserveFallbackHomes: explicit && !this._independent?.active};
        if (explicit && !snapshot.logicalWorkspaces && this._independent?.active)
            nativeOptions.placedProfileRoots ??= new Set();
        if (explicit && !snapshot.logicalWorkspaces && this._independent?.active && replay?.home)
            nativeOptions.returnedNativeRoots = new Set();
        const count = this._windowState.restore(bounded(snapshot), bounded(fallback), nativeOptions);
        if (explicit) {
            if (snapshot.logicalWorkspaces)
                this._independent?.restoreLogicalState(snapshot.logicalWorkspaces, null, false, replay);
            else if (this._independent?.active && nativeOptions.placedProfileRoots)
                this._independent.adoptNativeState(nativeOptions.returnedNativeRoots?.size
                    ? new Set([...nativeOptions.placedProfileRoots, ...nativeOptions.returnedNativeRoots]) : nativeOptions.placedProfileRoots);
        }
        return count;
    }

    _restore(snapshot, visit = null) {
        this._validateLogical(snapshot, true);
        this._beginChange();
        if (visit) this._activateVisit(visit);
        const epoch = this._epoch;
        const options = {explicit: true, replay: visit?.replay ?? {}};
        const inputOwner = this._inputOwner;
        try {
            this._restoreSnapshot(snapshot, this._before, options);
            this._later('restore-pass', 180, () => {
                if (epoch !== this._epoch)
                    return;
                try {
                    const placedProfileRoots = new Set();
                    this._restoreSnapshot(snapshot, this._before, {...options, placedProfileRoots});
                    if (this._hasInput(inputOwner)) {
                        const count = placedProfileRoots.size;
                        Main.notify(EXTENSION_TITLE, `Windows restored: ${count}.`);
                    }
                } finally {
                    this._finishChange();
                }
            });
        } catch (error) {
            this._finishChange();
            throw error;
        }
    }

    _askName(inputOwner = this._inputOwner) {
        if (!this._indicator || !this._hasInput(inputOwner) || this._busy)
            return;
        this._indicator.menu.close();
        this._dialog?.destroy();
        const dialog = nameDialog({
            validate: name => {
                if (!name || name.length > 64)
                    return 'Enter a name between 1 and 64 characters.';
                const profiles = this._profiles();
                const exact = profiles.filter(p => p.name.trim() === name);
                if (exact.length > 1)
                    return 'Multiple profiles have this name. Give them distinct names in Preferences.';
                if (exact.length === 1)
                    return {id: exact[0].id};
                if (profiles.length >= MAX_PROFILES)
                    return `You can save up to ${MAX_PROFILES} profiles. Enter the name of an existing profile to update it.`;
                return null;
            },
            accept: (name, id = undefined) => this._run(() =>
                this._save(name, id, {updateExisting: id !== undefined}), inputOwner),
        });
        this._dialog = dialog;
        dialog.connect('destroy', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        });
    }

    async _save(name, id = GLib.uuid_string_random(), {updateExisting = false} = {}) {
        const inputOwner = this._inputOwner;
        if (!this._hasInput(inputOwner))
            return;
        if (this._busy)
            throw new Error('Wait for the display switch to finish.');
        const epoch = this._epoch;
        const state = await this._displayConfig.current();
        if (!this._hasInput(inputOwner))
            return;
        if (epoch !== this._epoch || this._busy)
            throw new Error('The displays changed while saving. Try saving again.');
        const profiles = this._profiles();
        const index = profiles.findIndex(p => p.id === id);
        // Updating the snapshot isn't an instruction to recreate or rename a
        // profile changed in GSettings while GetCurrentState was outstanding.
        if (updateExisting) {
            if (index < 0)
                return;
            name = profiles[index].name;
        } else if (index < 0 && profiles.some(p => p.name.trim() === name)) {
            // Another editor may have created this name while DisplayConfig was pending.
            throw new Error('A profile with this name already exists. Confirm the update again.');
        }
        const profile = {version: 1, id, name, savedAt: new Date().toISOString(),
            layout: saveLayout(state), windows: this._capture(this._windowState.monitors())};
        if (index >= 0)
            profiles[index] = profile;
        else
            profiles.push(profile);
        this._writeProfiles(profiles);
        this._state = state;
        this._activeId = id;
        this._render();
        Main.notify(EXTENSION_TITLE, `Saved profile “${name}”.`);
    }

    _render(force = false) {
        if (!this._enabled || !this._indicator)
            return;
        const menu = this._indicator.menu;
        const inputOwner = this._inputOwner;
        // Selection churn must not rebuild/parse every hidden profile menu. The
        // same native menu is refreshed synchronously on its next actual open.
        if (!force && !menu.isOpen) { this._menuDirty = true; return; }
        this._menuDirty = false; menu.removeAll();
        const heading = this._busy ? 'Switching displays…' : EXTENSION_TITLE;
        menu.addMenuItem(new PopupMenu.PopupMenuItem(heading, {reactive: false, can_focus: false}));
        let profiles;
        try {
            profiles = this._profiles();
        } catch (error) {
            menu.addMenuItem(new PopupMenu.PopupMenuItem('Could not read profiles',
                {reactive: false}));
            menu.addAction('Show Error', () => {
                if (this._hasInput(inputOwner))
                    this._notifyError(error);
            });
            this._addMenuFooter(menu, inputOwner);
            return;
        }
        const current = this._currentProfile(profiles);
        for (const profile of profiles) {
            let reason = this._state ? null : 'Loading display configuration';
            if (this._state) {
                try {
                    this._planProfile(profile, this._state);
                } catch (error) {
                    reason = error?.message ?? 'Unexpected error.';
                }
            }
            const item = new PopupMenu.PopupMenuItem(reason ? `${profile.name} — ${reason}` : profile.name);
            item.setOrnament(current?.id === profile.id ? PopupMenu.Ornament.DOT : PopupMenu.Ornament.NONE);
            item.setSensitive(!this._busy && !reason);
            item.connect('activate', () => this._run(() => this._apply(profile), inputOwner));
            menu.addMenuItem(item);
        }
        if (!profiles.length)
            menu.addMenuItem(new PopupMenu.PopupMenuItem('Save your first profile below', {reactive: false}));
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Save Current Configuration…',
            () => this._askName(inputOwner)).setSensitive(!this._busy && Boolean(this._state));
        this._addMenuFooter(menu, inputOwner);
    }

    _addMenuFooter(menu, inputOwner) {
        menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        menu.addAction('Preferences and Profiles…',
            () => this._run(() => this.openPreferences(), inputOwner));
        menu.addAction('GNOME Display Settings…', () => this._run(() => {
            Gio.Subprocess.new(['gnome-control-center', 'display'], Gio.SubprocessFlags.NONE);
        }, inputOwner));
    }

    disable() {
        // unlock-dialog keeps monitor signals and the live window ledger for a
        // dock unplug/replug while locked. Input is torn down on lock; disabling
        // the extension itself must also release the background controller.
        this._enabled = false;
        this._lifetime = (this._lifetime ?? 0) + 1;
        this._displayConfirmationCleanup?.();
        this._displayConfig?.destroy();
        for (const key of [...this._timers.keys()])
            this._cancelTimer(key);
        for (const [object, id] of this._signals)
            object.disconnect(id);
        this._signals = [];
        if (this._blocked)
            Main.wm.unblockWorkspaceUpdates();
        this._blocked = false;
        try {
            try { this._stopInteractive(); }
            finally { this._independent?.destroy(); }
        } finally {
            this._independent = null;
            try {
                this._windowState?.destroy();
            } finally {
                this._windowState = null;
                this._settings = null;
                this._displayConfig = null;
                this._cache.clear();
                this._visits.clear();
                this._activeVisit = null;
                this._state = null;
                this._descriptors = [];
                this._activeId = null;
                this._lastNonemptySnapshot = null;
                this._pendingProfile = null;
                this._before = null;
                this._automaticBefore = null;
                this._transition = false;
                this._applying = null;
            }
        }
    }
}
