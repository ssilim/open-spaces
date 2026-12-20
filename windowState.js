import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {fitRect, matchWindows, resolveMonitor, windowKey} from './core.js';

// Keep stable sequence matching across disable/enable (including screen locking).
const SESSION_ID = GLib.uuid_string_random();
// In-memory automatic-placement evidence only; JSON profiles retain their
// existing relative-rectangle contract. Object spreads keep this provenance.
const HOTPLUG_FRAME = Symbol('hotplug-frame');
const sameSpec = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
const copyRect = ({x, y, width, height}) => ({x, y, width, height});
const relativeRect = (rect, area) => ({x: (rect.x - area.x) / area.width,
    y: (rect.y - area.y) / area.height, width: rect.width / area.width, height: rect.height / area.height});
function floatingFrame(frame, area, monitor) {
    return {monitor: [...monitor.spec], width: monitor.width, height: monitor.height, scale: monitor.scale,
        rect: {x: frame.x - monitor.x, y: frame.y - monitor.y, width: frame.width, height: frame.height},
        relative: relativeRect(frame, area)};
}
// Private, per-live-root provenance; never serialized into explicit profiles.
const MONITOR_EVIDENCE = Symbol('monitor-evidence');
// A window reports a logical index, not which physical member of a mirror it
// occupies. Keep this ambiguity private to automatic placement.
const MIRRORED_SOURCE = Symbol('mirrored-source');
const POSITION_CHANGE = 1, SIZE_CHANGE = 2, WORKSPACE_CHANGE = 4;
const isMirrored = (monitor, monitors) => monitors.some(m => m !== monitor && m.index === monitor.index);
const monitorKey = spec => JSON.stringify(spec.slice(1));
const sourceSpecs = saved => saved[MIRRORED_SOURCE] ?? [saved.monitor];
function duplicateWitness(spec, monitors) {
    const ports = new Map(monitors.filter(m => monitorKey(m.spec) === monitorKey(spec)).map(m => [m.spec[0], m]));
    return ports.size > 1 ? [...ports.values()].slice(0, 2).map(m => ({spec: [...m.spec]})) : null;
}

// A retained MetaWorkspace wrapper can outlive its membership in Mutter's
// pool. Even index() on that wrapper is a native CRITICAL, not a liveness test.
// Never cache this across operations: the same live object can be reordered.
function liveWorkspaceIndices() {
    const manager = global.workspace_manager, indices = new Map();
    for (let i = 0, n = manager.n_workspaces; i < n; i++) {
        const workspace = manager.get_workspace_by_index(i);
        if (workspace) indices.set(workspace, i);
    }
    return indices;
}

// Keep one co-observed pair per member fingerprint. Never construct a
// duplicate by combining lone sightings of a replugged display across time.
function memberWitnesses(specs, lookup) {
    const pairs = new Map();
    for (const spec of specs) {
        const pair = lookup(spec);
        if (pair) pairs.set(monitorKey(spec), pair);
    }
    return [...pairs.values()].flat();
}

function mirrorMembers(mirror, monitors, known) {
    return mirror.map(spec => resolveMonitor(spec, monitors, known, false, {proofOnly: true}));
}

function moveMaximizedAfterLayoutChange(window, index) {
    const wm = Main.wm;
    const actor = window.get_compositor_private();
    const skipped = wm._skippedActors;
    if (!actor || typeof wm.skipNextEffect !== 'function' || !(skipped instanceof Set) ||
        !(wm._resizePending instanceof Set) || !(wm._resizing instanceof Set) ||
        skipped.has(actor) || wm._resizePending.has(actor) || wm._resizing.has(actor)) {
        window.move_to_monitor(index);
        return;
    }
    // The old viewport belongs to a different layout. Move and configure the
    // live window natively, without a full-frame copy of that old viewport.
    // Shell consumes this per-actor flag synchronously on MONITOR_MOVE. Do
    // not leave it armed for another action if Mutter emits no size change.
    try {
        wm.skipNextEffect(actor);
        window.move_to_monitor(index);
    } finally {
        skipped.delete(actor);
    }
}

export class WindowState {
    constructor() {
        this._session = SESSION_ID;
        this._records = new Map();
        this._hotplugHomes = new Map();
        this._workspaceHolds = new Set();
        this._frozen = false;
        this._observing = false;
        this._geometryEpoch = 0;
        this._monitorManager = global.backend?.get_monitor_manager?.();
        this._nativeStage = null;
        this._settings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this._signals = [
            [global.display, global.display.connect('window-created', (_display, window) => {
                // Creation can precede the first real allocation. Wait for a
                // geometry report before remembering a new root's normal size.
                this._track(window, false);
            })],
            [global.display, global.display.connect('window-entered-monitor', (_display, _monitor, window) => {
                // Position can precede the native monitor change; only a pending
                // return needs this additional acknowledgement path.
                if (this._hotplugHomes.has(window)) {
                    try { this._observe(window); } catch (error) {
                        console.warn(`[Open Spaces] ${error.message}`);
                    }
                }
            })],
            [this._settings, this._settings.connect('changed::workspaces-only-on-primary', () => {
                this._queueModeSync();
            })],
        ];
        this._holdTimer = 0;
        this._sync();
    }

    _implicit(window) {
        return this._settings.get_boolean('workspaces-only-on-primary') &&
            !window.is_on_primary_monitor();
    }

    _track(window, existing = true) {
        if (!window || this._records.has(window) || window.is_override_redirect() ||
            window.get_transient_for() || window.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const record = {workspace: window.get_workspace(), workspaceKnown: false,
            sticky: null, implicit: this._implicit(window), signals: []};
        this._records.set(window, record);
        this._noteNativeChange(window, POSITION_CHANGE | SIZE_CHANGE | WORKSPACE_CHANGE);
        for (const signal of ['workspace-changed', 'notify::on-all-workspaces',
            'position-changed', 'size-changed']) {
            record.signals.push(window.connect(signal, () => {
                try {
                    if (signal !== 'notify::on-all-workspaces')
                        this._noteNativeChange(window, signal === 'workspace-changed' ? WORKSPACE_CHANGE :
                            signal === 'size-changed' ? SIZE_CHANGE : POSITION_CHANGE);
                    this._observe(window, false, signal === 'position-changed' || signal === 'size-changed');
                } catch (error) {
                    console.warn(`[Open Spaces] ${error.message}`);
                }
            }));
        }
        record.signals.push(window.connect('unmanaged', () => this._untrack(window)));
        this._observe(window, false, existing);
    }

    _untrack(window) {
        this._nativeStage?.changes.delete(window);
        this._hotplugHomes.delete(window);
        const record = this._records.get(window);
        if (!record)
            return;
        for (const id of record.signals)
            window.disconnect(id);
        this._records.delete(window);
        this._workspaceHolds.delete(record);
    }

    _queueModeSync() {
        if (this._modeSync)
            return;
        // Mutter dispatches preference changes from an idle. Let native derived
        // stickiness settle before deciding an unchanged true means explicit.
        this._modeSync = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._modeSync = 0;
            this._sync(true);
            return GLib.SOURCE_REMOVE;
        });
    }

    _observe(window, modeSettled = false, geometry = false) {
        if (this._frozen || this._observing)
            return;
        const record = this._records.get(window);
        if (!record)
            return;
        const implicit = this._implicit(window);
        const all = window.is_on_all_workspaces();
        if (record.implicit && !implicit && all && record.sticky !== true && !modeSettled) {
            this._queueModeSync();
            return;
        }
        try {
            if (!implicit) {
                // Mutter returns an implicit-sticky window to ACTIVE, not its old
                // workspace. Repair only a workspace we actually observed/saved.
                if (record.implicit && record.workspaceKnown && !all &&
                    liveWorkspaceIndices().has(record.workspace)) {
                    this._observing = true;
                    try {
                        window.change_workspace(record.workspace);
                    } finally {
                        this._observing = false;
                    }
                }
                record.sticky = all;
                if (!all) {
                    record.workspace = window.get_workspace();
                    record.workspaceKnown = true;
                }
            }
            // Initially secondary means unknown, NOT explicitly sticky. Mutter
            // exposes neither requested-stickiness nor the former workspace.
            record.implicit = implicit;
        } finally {
            // Native reads may throw while a window is being unmanaged. Keep the
            // index consistent even when only part of the observation succeeded.
            this._updateWorkspaceHold(window, record);
        }
        this._releaseHotplugHome(window);
        this._holdWorkspaces();
        if (geometry && !window.is_fullscreen() && !window.get_maximize_flags()) {
            // A nested configure can precede our own monitors-changing
            // handler. Even a valid index (including zero) then refers to
            // a new MetaLogicalMonitor without workspace data. Keep the
            // previous geometry until a settled observation is available.
            const hint = this._monitorManager && GObject.signal_get_invocation_hint(this._monitorManager);
            if (hint && GObject.signal_name(hint.signal_id) === 'monitors-changing') return;
            // Read only a live index on settled geometry signals. At
            // monitors-changing that index may already have disappeared; bind
            // the sample to the pre-change descriptors in capture(), below.
            const index = window.get_monitor(), frame = window.get_frame_rect();
            if (index >= 0 && index < (global.display.get_n_monitors?.() ?? Infinity) &&
                frame.width > 0 && frame.height > 0) {
                const ws = !implicit && !all ? record.workspace : global.workspace_manager.get_active_workspace();
                const area = ws?.get_work_area_for_monitor(index);
                if (area?.width > 0 && area.height > 0)
                    record.floatSample = {epoch: this._geometryEpoch, index, frame: copyRect(frame), area: copyRect(area)};
            }
        }
    }

    _sync(modeSettled = false) {
        for (const window of this._windows()) {
            try {
                this._track(window);
                this._observe(window, modeSettled);
            } catch (error) {
                console.warn(`[Open Spaces] ${error.message}`);
            }
        }
    }

    _updateWorkspaceHold(window, record) {
        if (this._records.get(window) === record && record.implicit &&
            record.workspaceKnown && record.sticky !== true) {
            this._workspaceHolds.add(record);
            // Even a partially failed observation can leave a valid lease.
            this._ensureHoldTimer();
        } else {
            this._workspaceHolds.delete(record);
        }
    }

    _ensureHoldTimer() {
        if (this._holdTimer) return;
        // Observe and renew synchronously as before. Stop waking up once
        // neither an implicit occupant nor a detached home needs a 3 s lease.
        this._holdTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1000, () => {
            if (this._holdWorkspaces()) return GLib.SOURCE_CONTINUE;
            this._holdTimer = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    _holdWorkspaces() {
        // Index only the records requiring a derived-sticky prefix. In independent
        // mode this set is empty, even while every rotated root emits signals.
        // Read live workspace indexes on every renewal: pruning/reordering can
        // change them without changing the saved MetaWorkspace identity.
        let last = -1, indices;
        for (const record of this._workspaceHolds) {
            const index = (indices ??= liveWorkspaceIndices()).get(record.workspace);
            if (index !== undefined) last = Math.max(last, index);
            else {
                record.workspace = null;
                record.workspaceKnown = false;
                this._workspaceHolds.delete(record);
            }
        }
        for (const home of this._hotplugHomes.values()) {
            if (home.independent || !home.workspace || !home.saved.workspaceKnown) continue;
            const index = (indices ??= liveWorkspaceIndices()).get(home.workspace);
            if (index !== undefined) last = Math.max(last, index);
            else home.workspace = null; // The numeric global restore fallback still exists.
        }
        for (let i = 0; i <= last; i++) {
            const workspace = global.workspace_manager.get_workspace_by_index(i);
            if (workspace)
                Main.wm.keepWorkspaceAlive(workspace, 3000);
        }
        if (last >= 0) this._ensureHoldTimer();
        return last >= 0;
    }

    freeze() {
        this._frozen = true;
    }

    watchNativeStage() {
        // monitors-changed: windows and descriptors now refer to the SAME
        // layout. This is native evidence, not an accepted DisplayConfig read.
        this._nativeStage ??= {monitors: this.monitors(), changes: new Map()};
        this._requestedFrames ??= new WeakMap();
    }

    _noteNativeChange(window, fields) {
        const changes = this._nativeStage?.changes;
        if (changes && !this._restoring)
            changes.set(window, (changes.get(window) ?? 0) | fields);
    }

    collectNativeStage(before, close, independent) {
        const stage = this._nativeStage;
        if (close) this._nativeStage = null;
        if (!stage?.changes.size || !stage.monitors.length) return before;

        // Capture at the boundary, not at window-created (which can report an
        // unplaced root), and never treat Mutter's own migration as an edit.
        const touched = new Map([...stage.changes].map(([w, fields]) => [w.get_stable_sequence(), {w, fields}]));
        stage.changes.clear();
        const observed = this.capture(stage.monitors);
        const rows = new Map((before?.windows ?? []).map(row => [row.sequence, row]));
        const primaryOnly = this._settings.get_boolean('workspaces-only-on-primary');
        for (const now of observed.windows) {
            const change = touched.get(now.sequence);
            if (!change || this._hotplugHomes.has(change.w)) continue;
            const {w, fields} = change, prior = rows.get(now.sequence);
            const monitor = stage.monitors.find(m => m.index === w.get_monitor());
            if (prior) {
                // A parked root, a split mirror or a lookalike is not evidence
                // of a new home, even if its native index happens to match.
                if (prior[MIRRORED_SOURCE] || now[MIRRORED_SOURCE]) continue;
                try {
                    if (this._automaticMonitor(prior, stage.monitors, before.monitorSpecs).index !== monitor.index) continue;
                } catch { continue; }
            }
            // Delayed notifications for our own configure can arrive after
            // restore() or in a later native stage. They are not user edits.
            const requested = this._requestedFrames?.get(w), frame = w.get_frame_rect();
            const moved = (fields & POSITION_CHANGE) && (frame.x !== requested?.x || frame.y !== requested?.y);
            const resized = (fields & SIZE_CHANGE) && (frame.width !== requested?.width || frame.height !== requested?.height);
            const row = {...(!prior || moved || resized ? now : prior)};
            // The frozen record can predate a real move to another workspace.
            // A pin/derived sticky workspace, on the other hand, is not a home.
            const ws = (!prior || fields & WORKSPACE_CHANGE) && !independent &&
                (!primaryOnly || monitor.primary) && !w.is_on_all_workspaces() ? w.get_workspace() : null;
            row.workspace = ws ? ws.index() : (prior ?? now).workspace;
            row.workspaceKnown = ws ? true : (prior ?? now).workspaceKnown;
            rows.set(row.sequence, row);
        }
        return {...(before ?? observed), windows: [...rows.values()]};
    }

    thaw() {
        this._nativeStage = null;
        this._requestedFrames = null;
        this._frozen = false;
        this._geometryEpoch++;
        this._sync();
    }

    destroy() {
        this._nativeStage = null;
        this._requestedFrames = null;
        if (this._holdTimer)
            GLib.Source.remove(this._holdTimer);
        this._holdTimer = 0;
        if (this._modeSync)
            GLib.Source.remove(this._modeSync);
        this._modeSync = 0;
        for (const [object, id] of this._signals)
            object.disconnect(id);
        this._signals = [];
        for (const window of [...this._records.keys()])
            this._untrack(window);
        this._settings = null;
    }

    monitors({identityOnly = false} = {}) {
        const manager = global.backend.get_monitor_manager();
        return manager.get_monitors().filter(m => m.is_active()).map(monitor => {
            const connector = monitor.get_connector();
            const index = manager.get_monitor_for_connector(connector);
            const spec = [connector, monitor.get_vendor(), monitor.get_product(), monitor.get_serial()];
            if (identityOnly) return {spec, index};
            const geometry = global.display.get_monitor_geometry(index);
            const area = global.workspace_manager.get_active_workspace().get_work_area_for_monitor(index);
            return {
                spec, index, x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height,
                scale: global.display.get_monitor_scale(index),
                primary: index === global.display.get_primary_monitor(),
                area: {x: area.x, y: area.y, width: area.width, height: area.height},
            };
        });
    }

    _monitorKnown(saved, known = []) {
        return memberWitnesses(sourceSpecs(saved), spec =>
            duplicateWitness(spec, saved[MONITOR_EVIDENCE] ?? []) ?? duplicateWitness(spec, known));
    }

    _automaticMonitor(saved, monitors, known) {
        const mirror = saved[MIRRORED_SOURCE];
        known = this._monitorKnown(saved, known);
        if (!mirror) return resolveMonitor(saved.monitor, monitors, known);
        const members = mirrorMembers(mirror, monitors, known);
        const [target] = members;
        if (!target || members.some(m => !m || m.index !== target.index) ||
            new Set(members).size !== mirror.length ||
            monitors.filter(m => m.index === target.index).length !== mirror.length)
            throw new Error('Not all displays in the original mirror group are connected.');
        return target;
    }

    _monitorWitnesses(monitors, windows) {
        const evidence = new Map();
        const remember = (spec, known) => {
            const witness = duplicateWitness(spec, known);
            if (witness) evidence.set(monitorKey(spec), witness);
        };
        for (const monitor of monitors) remember(monitor.spec, monitors);
        for (const window of windows) {
            const record = this._records.get(window), home = this._hotplugHomes.get(window);
            // A witness follows live occupants of this fingerprint, not all old
            // connector aliases. Moving the last root elsewhere/closing it drops
            // its history; a detached home keeps it until actual arrival.
            if (record?.monitorEvidence?.length) {
                const index = window.get_monitor();
                for (const m of monitors)
                    if (m.index === index) remember(m.spec, record.monitorEvidence);
            }
            if (home)
                for (const spec of sourceSpecs(home.saved)) remember(spec, home.known);
        }
        // A previously unique absent home can acquire a duplicate witness while
        // parked on an unrelated fallback. Retain that fact before the next stage
        // removes one sibling; it must not become unique by disappearance alone.
        for (const window of windows) {
            const home = this._hotplugHomes.get(window);
            if (home) home.known = memberWitnesses(sourceSpecs(home.saved), spec => evidence.get(monitorKey(spec)));
        }
        return evidence;
    }

    rememberHotplug(snapshot, previous, monitors, independent = false, excluded = null) {
        if (!snapshot || !previous.length) return;
        const live = new Map(this._windows().map(w => [w.get_stable_sequence(), w]));
        for (const saved of snapshot.windows) {
            const window = live.get(saved.sequence);
            if (!window || saved.session !== this._session || excluded?.has(saved.sequence) ||
                this._hotplugHomes.has(window)) continue;
            const known = this._monitorKnown(saved, previous);
            if (saved[MIRRORED_SOURCE]) {
                // A split does not give a clone-born root a physical home. If
                // the entire viewport disappears, retain the actual GROUP.
                if (mirrorMembers(saved[MIRRORED_SOURCE], monitors, known).some(Boolean)) continue;
            } else {
                try {
                    const target = resolveMonitor(saved.monitor, monitors, known);
                    if (!isMirrored(target, monitors)) continue;
                } catch { /* retain unresolved physical home */ }
            }
            const floating = this._records.get(window)?.floating;
            this._hotplugHomes.set(window, {saved: {...saved, monitor: [...saved.monitor]},
                // Immutable source observation: subsequent laptop edits belong
                // to the fallback, not to the detached physical home.
                floating: floating && sameSpec(floating.monitor, saved.monitor) ? floating : null,
                known, independent, fresh: true,
                workspace: independent || !saved.workspaceKnown ? null
                    : global.workspace_manager.get_workspace_by_index(saved.workspace)});
        }
        this._holdWorkspaces();
    }

    _releaseHotplugHome(window) {
        const home = this._hotplugHomes.get(window);
        if (!home || this._frozen || this._observing) return;
        // Every motion of a parked root needs fresh identity and mirror membership,
        // not every output's geometry or work area. Never confirm a partial mapping.
        const monitors = this.monitors({identityOnly: true});
        const count = global.display.get_n_monitors?.() ?? Infinity;
        if (monitors.some(m => m.index < 0 || m.index >= count)) return;
        let physical;
        try { physical = this._automaticMonitor(home.saved, monitors, home.known); } catch { return; }
        // A move to the shared logical viewport is actionable, but not proof
        // that the root arrived at its own independently addressable home.
        if (!home.saved[MIRRORED_SOURCE] && isMirrored(physical, monitors)) return;
        if (window.get_monitor() !== physical.index) return;
        if (!home.independent && home.saved.workspaceKnown && !window.is_on_all_workspaces() && !this._implicit(window)) {
            const indices = liveWorkspaceIndices();
            if (indices.get(window.get_workspace()) !== (indices.get(home.workspace) ?? home.saved.workspace)) return;
        }
        const record = this._records.get(window);
        if (record) record.monitorEvidence = memberWitnesses(sourceSpecs(home.saved), spec =>
            duplicateWitness(spec, monitors) ?? duplicateWitness(spec, home.known));
        this._hotplugHomes.delete(window);
    }

    automaticSnapshot(snapshot, fallback, current, monitors) {
        const before = new Map(matchWindows(fallback?.windows ?? snapshot.windows, current.windows, true)
            .map(([saved, live]) => [live.sequence, saved]));
        const live = new Map(this._windows().map(w => [w.get_stable_sequence(), w]));
        const onLiveOutput = (row, now) => ({...row, monitor: now.monitor,
            [MIRRORED_SOURCE]: now[MIRRORED_SOURCE], [MONITOR_EVIDENCE]: now[MONITOR_EVIDENCE]});
        let indices;
        const windows = current.windows.map(now => {
            const home = this._hotplugHomes.get(live.get(now.sequence));
            let saved = before.get(now.sequence) ?? now;
            let returning = false;
            if (home) {
                try { this._automaticMonitor(home.saved, monitors, home.known); returning = true; } catch { /* not a sibling */ }
                saved = returning ? home.saved : home.fresh ? onLiveOutput(home.saved, now) : now;
                // Independent membership belongs to the local policy, not to
                // a (possibly already retired) slot of its native backing pool.
                if (home.independent) saved = {...saved, workspace: now.workspace, workspaceKnown: now.workspaceKnown};
                else if (returning && home.workspace)
                    saved = {...saved, workspace: (indices ??= liveWorkspaceIndices()).get(home.workspace) ?? saved.workspace};
                home.fresh = false;
            } else if (saved[MIRRORED_SOURCE]) {
                // Keep the intact group if present. Otherwise Mutter's split
                // placement has better evidence than the first captured port.
                try { this._automaticMonitor(saved, monitors, fallback?.monitorSpecs ?? snapshot.monitorSpecs); }
                catch { saved = onLiveOutput(saved, now); }
            }
            if ((saved.maximized || saved.fullscreen) && !now.maximized && !now.fullscreen) {
                // A forced allocation is not a normal rectangle. Prefer the
                // observed ordinary home; absent that, translate actual detached
                // logical pixels, clamped to the destination. Pin the choice
                // across both passes, not across later detached user edits.
                let frame = now[HOTPLUG_FRAME];
                if (returning) {
                    const parked = before.get(now.sequence)?.[HOTPLUG_FRAME];
                    if (!home.floating && (parked || home.returnEpoch !== this._geometryEpoch)) {
                        const choice = parked ?? frame;
                        home.returnFloating = choice && {...choice, transfer: true};
                        home.returnEpoch = this._geometryEpoch;
                    }
                    frame = home.floating ?? home.returnFloating;
                }
                // No valid normal allocation even now? Move to the monitor but
                // leave the size to Mutter/client rather than replaying force.
                saved = {...saved, rect: frame?.relative ?? saved.rect, [HOTPLUG_FRAME]: frame ?? null};
            }
            // Placement obligations never undo current pin/minimize/fullscreen choices.
            return {...saved, session: now.session, sequence: now.sequence, appId: now.appId,
                minimized: now.minimized, maximized: now.maximized, fullscreen: now.fullscreen, sticky: now.sticky};
        });
        return {...current, windows, activeWorkspace: fallback?.activeWorkspace ?? current.activeWorkspace};
    }

    _windows() {
        return global.get_window_actors().map(a => a.meta_window).filter(window =>
            window && !window.is_override_redirect() && !window.get_transient_for() &&
            window.get_window_type() === Meta.WindowType.NORMAL);
    }

    capture(monitors) {
        if (!this._frozen)
            this._sync();
        const tracker = Shell.WindowTracker.get_default();
        const live = this._windows(), evidence = this._monitorWitnesses(monitors, live);
        const indices = liveWorkspaceIndices();
        const windows = [];
        for (const window of live) {
            const monitor = monitors.find(m => m.index === window.get_monitor());
            this._track(window);
            const record = this._records.get(window);
            if (record.workspaceKnown && !indices.has(record.workspace)) {
                record.workspace = null;
                record.workspaceKnown = false;
                this._updateWorkspaceHold(window, record);
            }
            const workspace = indices.get(record.workspaceKnown ? record.workspace : window.get_workspace());
            if (!monitor || workspace === undefined)
                continue;
            const frame = window.get_frame_rect();
            const sample = record.floatSample?.epoch === this._geometryEpoch ? record.floatSample : null;
            if (sample && !sample.source) {
                sample.source = monitors.find(m => m.index === sample.index);
                if (sample.source) record.floating = floatingFrame(sample.frame, sample.area, sample.source);
            }
            const src = sample?.source;
            const area = src && sameSpec(src.spec, monitor.spec) && src.x === monitor.x && src.y === monitor.y &&
                src.width === monitor.width && src.height === monitor.height && src.scale === monitor.scale
                ? sample.area : monitor.area;
            const specs = monitors.filter(m => m.index === monitor.index).map(m => m.spec);
            record.monitorEvidence = memberWitnesses(specs, spec => evidence.get(monitorKey(spec)));
            const maximized = window.get_maximize_flags(), fullscreen = window.is_fullscreen();
            const floating = !maximized && !fullscreen && frame.width > 0 && frame.height > 0
                ? floatingFrame(frame, area, monitor) : null;
            if (floating) record.floating = floating;
            windows.push({
                session: this._session, sequence: window.get_stable_sequence(),
                appId: tracker.get_window_app(window)?.get_id() ?? window.get_wm_class() ?? '',
                title: window.get_title() ?? '', role: window.get_role() ?? '',
                workspace, monitor: monitor.spec,
                ...(specs.length > 1 ? {[MIRRORED_SOURCE]: specs} : {}),
                ...(record.monitorEvidence.length ? {[MONITOR_EVIDENCE]: record.monitorEvidence} : {}),
                rect: relativeRect(frame, floating ? area : monitor.area),
                // Eligibility belongs to the source frame, not the current
                // state flags automaticSnapshot later merges into its home.
                ...(floating ? {[HOTPLUG_FRAME]: floating} : {}),
                maximized, fullscreen,
                minimized: window.minimized,
                workspaceKnown: record.workspaceKnown,
                sticky: record.sticky,
            });
        }
        return {workspaceStateVersion: 2, windows, monitorSpecs: monitors.map(m => ({spec: [...m.spec]})),
            activeWorkspace: global.workspace_manager.get_active_workspace_index()};
    }

    restore(snapshot, fallback = null, options = {}) {
        const wasFrozen = this._frozen;
        const wasRestoring = this._restoring;
        this._restoring = true;
        this.freeze();
        try {
            return this._restoreSnapshot(snapshot, fallback, options);
        } finally {
            this._restoring = wasRestoring;
            if (!wasFrozen)
                this.thaw();
        }
    }

    _restoreSnapshot(snapshot, fallback, {automatic: automaticRestore = false, placedProfileRoots = null, profileLayoutChanged = false,
        preserveFallbackHomes = false, fallbackHomeMonitors, replay = null, returnedNativeRoots = null, destinations = null} = {}) {
        const monitors = this.monitors();
        if (!monitors.length)
            return 0;
        const currentState = this.capture(monitors), current = currentState.windows;
        if (automaticRestore) snapshot = this.automaticSnapshot(snapshot, fallback, currentState, monitors);
        const pairs = matchWindows(snapshot.windows, current, automaticRestore, replay)
            .map(([saved, live]) => [saved, live, snapshot.workspaceStateVersion, automaticRestore ? 'automatic' : 'profile']);
        const claimed = new Set(pairs.map(([, w]) => w.sequence));
        const windows = new Map(this._windows().map(w => [w.get_stable_sequence(), w]));
        if (!automaticRestore && replay?.home && replay.away) {
            // A profile may have no row for this root, yet the profile we are
            // leaving explicitly moved it. Use its own observed destination,
            // never a best guess or another window's cached title.
            replay.returning = new Map();
            const local = new Map((replay.home.logicalWorkspaces?.windows ?? []).map(row => [windowKey(row), row]));
            for (const [home, live] of matchWindows(replay.home.windows, current, true)) {
                const key = windowKey(live);
                const away = replay.away.get(key);
                if (claimed.has(live.sequence) || !away || home[MIRRORED_SOURCE] ||
                    this._hotplugHomes.has(windows.get(live.sequence))) continue;
                // The other profile must have requested a different location.
                // Matching a row alone does not undo a subsequent manual edit.
                if (sameSpec(away.monitor, home.monitor) && away.workspace === home.workspace) continue;
                let monitor;
                try { monitor = this._automaticMonitor(home, monitors, replay.home.monitorSpecs); }
                catch { continue; }
                if (isMirrored(monitor, monitors)) continue;
                claimed.add(live.sequence);
                const rect = home.maximized || home.fullscreen ? live.rect : home.rect;
                pairs.push([{...home, rect, monitor: monitor.spec, minimized: live.minimized,
                    maximized: live.maximized, fullscreen: live.fullscreen, sticky: live.sticky}, live, 2, 'return']);
                if (local.has(key)) replay.returning.set(live.sequence, local.get(key));
            }
        }
        if (preserveFallbackHomes && !automaticRestore) {
            // Explicit rows win. For other surviving roots, a disappearing output
            // creates the same return obligation as a layout-only change. Do not
            // give it to a same-app replacement or let a fallback row erase it.
            if (fallbackHomeMonitors && fallback?.windows.some(row => !claimed.has(row.sequence)))
                this.rememberHotplug(fallback, fallbackHomeMonitors, monitors, false, claimed);
            const parked = this._hotplugHomes.size ? current.filter(row =>
                !claimed.has(row.sequence) && this._hotplugHomes.has(windows.get(row.sequence))) : [];
            if (parked.length) {
                const placement = this.automaticSnapshot(snapshot, fallback, {...currentState, windows: parked}, monitors);
                placement.windows.forEach((saved, index) => {
                    const live = parked[index];
                    claimed.add(live.sequence);
                    pairs.push([saved, live, placement.workspaceStateVersion, 'automatic']);
                });
            }
        }
        if (fallback) {
            // Fallback comes from this live transaction, not a saved profile.
            // Never transfer it to a new same-app root, regardless of workspace
            // policy or whether automatic return is enabled.
            pairs.push(...matchWindows(fallback.windows, current, true)
                .filter(([, w]) => !claimed.has(w.sequence))
                .map(([saved, live]) => [saved, live, fallback.workspaceStateVersion, automaticRestore ? 'automatic' : 'fallback']));
        }
        const workspaceManager = global.workspace_manager;
        // Legacy snapshots conflated secondary-derived and explicit sticky.
        // Do not replay their true flag or fabricated workspace number blindly.
        for (const pair of pairs) {
            const [saved, live, version] = pair;
            const uncertain = (version !== 2 && saved.sticky === true) ||
                (version === 2 && saved.workspaceKnown === false);
            pair[0] = {...saved,
                workspace: uncertain ? live.workspace : saved.workspace,
                workspaceKnown: uncertain ? live.workspaceKnown : true,
                sticky: uncertain && saved.sticky === true ? live.sticky : saved.sticky};
        }
        const maxWorkspace = Math.min(35, Math.max(snapshot.activeWorkspace ?? 0,
            ...pairs.map(([saved]) => saved.workspace)));
        while (workspaceManager.n_workspaces <= maxWorkspace)
            workspaceManager.append_new_workspace(false, global.get_current_time());
        let count = 0;
        for (const [saved, live, , kind] of pairs) {
            const window = windows.get(live.sequence);
            if (!window)
                continue;
            const automatic = kind === 'automatic';
            if (!automatic) this._hotplugHomes.delete(window);
            try {
                let monitor, resolved = false;
                try {
                    monitor = automatic ? this._automaticMonitor(saved, monitors,
                        this._hotplugHomes.get(window)?.known ?? snapshot.monitorSpecs ?? [])
                        : resolveMonitor(saved.monitor, monitors);
                    resolved = true;
                } catch {
                    monitor = monitors.find(m => m.primary) ?? monitors[0];
                }
                const workspaceIndex = Math.max(0, Math.min(35, saved.workspace));
                const workspace = workspaceManager.get_workspace_by_index(workspaceIndex);
                Main.wm.keepWorkspaceAlive(workspace, 2000);
                // A fullscreen snapshot's rect is the native VIEWPORT, not its
                // floating restore rectangle. Bouncing fullscreen twice before
                // Wayland ACKs saved that viewport as normal geometry, creating
                // an oversized floating window after the user leaves fullscreen.
                const fullscreen = window.is_fullscreen();
                if (fullscreen && !saved.fullscreen)
                    window.unmake_fullscreen();
                const maximized = window.get_maximize_flags();
                // A fully maximized profile stores the visible viewport, not
                // the hidden normal frame. Let Mutter place it in that state.
                // Replaying the viewport as a floating rect generates extra
                // Wayland configures and overwrites the hidden normal frame.
                const keepMaximized = (kind === 'profile' || kind === 'return') && !fullscreen && !saved.fullscreen &&
                    maximized && saved.maximized === maximized && maximized === Meta.MaximizeFlags.BOTH;
                if (maximized && !keepMaximized && (!saved.fullscreen || maximized !== saved.maximized))
                    window.unmaximize();
                // Store desired state BEFORE moving: a Wayland configure can
                // move the monitor after restore() returns.
                const record = this._records.get(window);
                Object.assign(record, {workspace, workspaceKnown: saved.workspaceKnown,
                    sticky: saved.sticky ?? null, implicit: this._implicit(window)});
                this._updateWorkspaceHold(window, record);
                if (!automatic && saved.sticky === false)
                    window.unstick();
                if (!keepMaximized)
                    window.move_to_monitor(monitor.index);
                else if (window.get_monitor() !== monitor.index) {
                    if (profileLayoutChanged && resolved)
                        moveMaximizedAfterLayoutChange(window, monitor.index);
                    else
                        window.move_to_monitor(monitor.index);
                }
                if (!saved.fullscreen && !keepMaximized && !(automatic && saved[HOTPLUG_FRAME] === null)) {
                    const area = workspace.get_work_area_for_monitor(monitor.index);
                    let relative = saved.rect;
                    const frame = automatic && !saved.maximized ? saved[HOTPLUG_FRAME] : null;
                    // Cached topology descriptors can predate panel struts.
                    // Renormalizing their stale work area into today's area
                    // shrinks/shifts even an UNCHANGED laptop viewport. Retain
                    // observed pixels only for the proven same physical output
                    // and viewport/scale; a fallback or mode change still fits
                    // the relative rectangle. Clamp against the live work area.
                    if (resolved && frame && (frame.transfer || (sameSpec(frame.monitor, saved.monitor) &&
                        frame.width === monitor.width && frame.height === monitor.height && frame.scale === monitor.scale))) {
                        relative = {x: (monitor.x + frame.rect.x - area.x) / area.width,
                            y: (monitor.y + frame.rect.y - area.y) / area.height,
                            width: frame.rect.width / area.width, height: frame.rect.height / area.height};
                    }
                    const rect = fitRect(relative, area);
                    this._requestedFrames?.set(window, rect);
                    window.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
                }
                // Automatic placement must leave the native pin request alone:
                // the ledger can be frozen or a secondary's derived pin can
                // mask an explicit change. Even change_workspace can unpin.
                if (!this._implicit(window) && (automatic
                    ? saved.workspaceKnown && !window.is_on_all_workspaces() : saved.sticky === false))
                    window.change_workspace(workspace);
                if (!automatic && saved.sticky === true)
                    window.stick();
                record.implicit = this._implicit(window);
                this._updateWorkspaceHold(window, record);
                if (saved.maximized && (!keepMaximized || window.get_maximize_flags() !== saved.maximized))
                    window.set_maximize_flags(saved.maximized);
                if (saved.fullscreen && !window.is_fullscreen())
                    window.make_fullscreen();
                if (saved.minimized)
                    window.minimize();
                else if (window.minimized)
                    window.unminimize();
                // A successful first pass is NOT the transaction commit. Keep
                // this root's physical destination through the second Wayland
                // pass; otherwise automaticSnapshot replays the old fallback.
                // thaw() observes and releases completed homes. A genuinely late
                // monitor-entry/workspace signal can finish one after thaw.
                // A fallback row keeps a live root usable during detachment. It
                // is not an authoritative new home from the explicit profile.
                if (automatic && resolved) destinations?.set(window, monitor.spec);
                if (kind === 'return' && returnedNativeRoots && resolved && window.get_monitor() === monitor.index)
                    returnedNativeRoots.add(window);
                if (kind === 'profile' && placedProfileRoots &&
                    resolved && window.get_monitor() === monitor.index)
                    placedProfileRoots.add(window);
                count++;
            } catch (error) {
                // A window can close while a Wayland reconfiguration is pending.
                console.warn(`[Open Spaces] ${error.message}`);
            }
        }
        const active = workspaceManager.get_workspace_by_index(
            Math.min(maxWorkspace, Math.max(0, snapshot.activeWorkspace ?? 0)));
        active?.activate(global.get_current_time());
        return count;
    }
}
