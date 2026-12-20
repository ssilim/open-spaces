import Gio from 'gi://Gio';
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import {MonitorDesktopUi} from './monitorDesktopUi.js';
import {DynamicWorkspacePolicy} from './dynamicWorkspaces.js';
import {DesktopWorkspaceAnimation} from './desktopWorkspaceAnimation.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WindowMenu from 'resource:///org/gnome/shell/ui/windowMenu.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {physicalKey, resolveMonitor, matchWindows} from './core.js';
import {mod, nativeSlot, logicalSlot, validateLogicalState, dynamicSlots} from './workspaceModel.js';

// Live identities survive extension disable/re-enable, not a Shell restart.
let retained = null;
export class IndependentWorkspaces {
    constructor(ledger, settings, changed) {
        this.ledger = ledger;
        this.settings = settings;
        this.changed = changed;
        this.mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this.wmSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this.groups = [];
        this.mirrors = new Map();
        this.records = new Map();
        this._placementIntents = new Map();
        this._dockChecks = new Map();
        this._moveGrabs = new Map();
        this.activationSignals = new Map();
        this._launchFrames = new Map();
        this.signals = [];
        this.patches = new InjectionManager();
        this.frozen = false;
        this.mutating = false;
        this._materializing = false;
        this._pendingSelections = new Map();
        this._desktopIntents = new Map();
        this._launches = new Map();
        this.stats = {materializations: 0, maxDepth: 0, activations: 0};
        this.active = false;
        this._global = global.workspace_manager.get_active_workspace_index();
        this._connect(settings, 'changed::independent-count', () => this.checkCompatibility());
        this._connect(settings, 'changed::independent-dynamic', () => this.checkCompatibility());
        this._connect(this.mutter, 'changed', (_s, key) => {
            if (this.saved && !this.mutating && !(this.dynamic && ['dynamic-workspaces', 'workspaces-only-on-primary'].includes(key) && !this.mutter.get_boolean(key))) this.dirty.add(key);
            this.checkCompatibility();
        });
        this._connect(this.wmSettings, 'changed::num-workspaces', () => {
            if (this.saved && !this.mutating && !(this.dynamic && this.wmSettings.get_int('num-workspaces') === this.count)) this.dirty.add('num-workspaces');
            this.checkCompatibility();
        });
        this._connect(global.workspace_manager, 'active-workspace-changed', () => this.nativeChanged());
        this._connect(global.display, 'window-created', (_d, w) => {
            this.watchLaunchFrame(w); this.track(w);
        });
        this._connect(Shell.WindowTracker.get_default(), 'tracked-windows-changed', () => this.claimLaunches());
        this._connect(global.display, 'window-entered-monitor', (_d, monitor, w) => this.observe(w, true, '', monitor));
        this._connect(global.display, 'grab-op-begin', (_d, w, op) => this.beginMoveGrab(w, op));
        this._connect(global.display, 'grab-op-end', (_d, w) => this.endMoveGrab(w));
        this.configure();
    }

    _connect(object, signal, callback) {
        this.signals.push([object, object.connect(signal, callback)]);
    }

    primaryIndex() { return global.display.get_primary_monitor(); }
    newSlotSeed() { return GLib.get_real_time?.() ?? 0; }
    localCount(group) {
        if (!this.dynamic) return this.count;
        if (typeof group === 'number') group = this.groups.find(g => g.index === group);
        if (!group) return 1;
        this.localPolicy.initialize(group); return group.slots.length;
    }
    // Read at admission, not enable: changing the preference affects the next
    // relative input without restarting the independent-workspace controller.
    // Backing rotation and explicit absolute selection still use their own modulo.
    relativeSlot(group, previous, delta, wrap = this.settings.get_boolean('workspace-wraparound')) {
        const count = this.localCount(group);
        return wrap ? mod(previous + mod(delta, count), count)
            : previous + Math.max(-previous, Math.min(delta, count - 1 - previous));
    }
    workspaceAt(index) { return this._capacityMap?.[index] ?? global.workspace_manager.get_workspace_by_index(index); }
    effectiveSlot(record) { return this.dynamic && record.group.index < 0 ? record.fallbackSlot ?? record.slot : record.slot; }
    returnHomeFor(record) {
        return record.returnHome ?? (record.group.index < 0 ?
            {group: record.group, slot: record.slot, slotId: record.group.slots?.[record.slot]} : record.returnHome);
    }
    rememberReturnHome(record) { record.returnHome = this.returnHomeFor(record); }
    returnSlot(home) { return this.dynamic ? home.group.slots.indexOf(home.slotId) : home.slot; }
    reclaimReturnHomes() {
        for (const record of this.records.values()) {
            const home = record.returnHome;
            if (home?.group.index >= 0 && !this.mirrors.has(home.group)) {
                const slot = this.returnSlot(home);
                if (slot < 0) throw new Error('The returning window lost its saved workspace.');
                Object.assign(record, {group: home.group, slot, fallback: null, fallbackSlot: null, fallbackSlotId: null});
            }
        }
    }
    placementSpec(index) {
        // Both readers resolve the first active physical member, live on
        // every check. Avoid collecting geometry and work areas just for its
        // identity. Startup and lock can materialize without a desktop UI.
        if (this.ui) return this.ui.monitorSpec(index) ?? undefined;
        return this.ledger.monitors().find(m => m.index === index)?.spec;
    }
    placementOwned(window, intent) {
        const {record, group, spec, slot, slotId} = intent;
        return this.active && this.records.get(window) === record && this.root(window) === window &&
            !window.get_transient_for() && !window.is_override_redirect() && window.get_window_type() === Meta.WindowType.NORMAL &&
            this.groups.includes(group) && group.index >= 0 && JSON.stringify(group.spec) === spec &&
            (record.group.index >= 0 ? record.group : record.fallback) === group &&
            (this.dynamic ? group.slots[this.effectiveSlot(record)] === slotId : this.effectiveSlot(record) === slot);
    }
    placementCurrent(window, intent) {
        return this.placementOwned(window, intent) && JSON.stringify(this.placementSpec(intent.group.index)) === intent.spec;
    }
    placementTarget(record, group, slot) {
        return {record, group, spec: JSON.stringify(group.spec), slot, slotId: group.slots?.[slot]};
    }
    placementIntent(window, record, group, slot) {
        const intent = {...this.placementTarget(record, group, slot), arrived: window.get_monitor() === group.index};
        this._placementIntents.set(window, intent);
        return intent;
    }
    assignWindowTarget(window, group, slot) {
        const root = this.root(window), record = this.records.get(root);
        if (!this.active || this.frozen || this.mutating || this._materializing || this._resizing || !record ||
            root.get_transient_for() || root.is_override_redirect() || root.get_window_type() !== Meta.WindowType.NORMAL || !root.get_workspace() ||
            !this.groups.includes(group) || group.index < 0 || !Number.isSafeInteger(slot) || slot < 0 || slot >= this.localCount(group) ||
            JSON.stringify(this.placementSpec(group.index)) !== JSON.stringify(group.spec)) return false;
        const placement = {group, slot, fallback: null, fallbackSlot: null, fallbackSlotId: null,
            pinned: root.is_on_all_workspaces(), returnHome: this.returnHomeFor(record)};
        // Drag holds structural reconciliation. Admit only a projected scene
        // that can settle with an empty tail, before moving the window or
        // replacing either its effective placement or physical return home.
        if (this.dynamic && !this.localPolicy.canFit({record, placement})) return false;
        this._dockChecks.delete(root);
        this._placementIntents.delete(root);
        Object.assign(record, placement);
        this.placementIntent(root, record, group, slot);
        this.materialize(true, group.index, true);
        this.rebuildOverview(); this.queueDynamic(); this.changed();
        return true;
    }
    dynamicBusy() {
        return this.frozen || this._materializing || this._drainingSelections || this._dragging || this._insertingDrop || this._nativeMoveTarget ||
            this._stepSource || this._navigationSource || this._pendingSelections.size ||
            Main.overview.animationInProgress || Main.wm._workspaceAnimation?._switchData || this._desktopAnimation?.current ||
            this.ui?.overview?.structuralBusy?.() ||
            [...(this.ui?.overview?.views ?? [])].some(v => v._animating || v._gestureActive);
    }
    watchDynamicLifecycle() {
        this._dynamicSignals = [];
        for (const signal of ['shown', 'hidden', 'item-drag-begin', 'item-drag-end', 'item-drag-cancelled',
            'window-drag-begin', 'window-drag-end', 'window-drag-cancelled']) {
            const id = Main.overview.connect(signal, () => {
                if (signal.endsWith('drag-begin')) this._dragging = true;
                else if (signal.includes('drag-')) this._dragging = false;
                if (signal.includes('drag-') || this._dynamicDeferred || this.capacityHold) this.queueDynamic();
            });
            this._dynamicSignals.push([Main.overview, id]);
        }
    }
    endDynamicLifecycle() {
        for (const [object, id] of this._dynamicSignals ?? []) object.disconnect(id);
        this._dynamicSignals = []; this._dragging = false;
    }
    queueDynamic() {
        if (!this.dynamic || !this.active || this._dynamicSource) return;
        this._dynamicSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._dynamicSource = 0;
            if (!this.active || this.dynamicBusy()) { this._dynamicDeferred = true; return GLib.SOURCE_REMOVE; }
            this._dynamicDeferred = false;
            try {
                this.expireLaunches();
                const plan = this.localPolicy.reconcile(true); this.markProjectionChanges(plan.changed);
                const resized = this.resizeCapacity(plan.capacity);
                if (plan.changed.size || resized) { this.materialize(false, null, true); this.rebuildOverview(); this.changed(); }
            }
            catch (error) { this.stop(); this.failure = error.message; this.changed(); throw error; }
            return GLib.SOURCE_REMOVE;
        });
    }
    reconcileDynamic(reclaim = false) {
        if (!this.dynamic || this._resizing || this._reconcilingDynamic) return;
        if (this.dynamicBusy()) { this._dynamicDeferred = true; return; }
        this._reconcilingDynamic = true;
        try {
            this.expireLaunches();
            const plan = this.localPolicy.reconcile(true); this.markProjectionChanges(plan.changed);
            this.resizeCapacity(plan.capacity, reclaim);
        } finally { this._reconcilingDynamic = false; }
    }
    markProjectionChanges(groups) {
        this._projectionDirty ??= new Set();
        for (const group of groups) if (group.index >= 0) this._projectionDirty.add(group.index);
    }
    ensureFallbackLeases() {
        if (!this.dynamic) return;
        const fallback = this.groups.find(g => g.index === this.primaryIndex()) ?? this.groups.find(g => g.index >= 0);
        if (!fallback || ![...this.records.values()].some(record => record.group.index < 0 &&
            (record.fallback !== (this.mirrors.get(record.group) ?? fallback) || !record.fallbackSlotId ||
                record.fallback.slots[record.fallbackSlot] !== record.fallbackSlotId))) return;
        // A reveal cannot modulo a detached home ordinal through a shorter
        // fallback. Append-only allocation preserves accepted input IDs while
        // pruning remains deferred; topology closes unsafe presentation first.
        const plan = this.localPolicy.reconcile(false); this.markProjectionChanges(plan.changed);
        if (plan.capacity > this.count) this.resizeCapacity(plan.capacity);
    }
    resizeCapacity(target, reclaim = false) {
        if (!this.dynamic) return false;
        if (!Number.isSafeInteger(target) || target < 2 || target > 36) throw new Error('Invalid native workspace pool size.');
        const manager = global.workspace_manager, oldCount = manager.n_workspaces;
        if (target === this.count && target === oldCount) { this.capacityHold = null; return false; }
        const active = manager.get_workspace_by_index(manager.get_active_workspace_index());
        const all = Array.from({length: oldCount}, (_, i) => manager.get_workspace_by_index(i));
        const actors = global.get_window_actors?.() ?? [];
        let survivors = null;
        if (target < oldCount) {
            // Keep the ACTIVE MetaWorkspace object even when its ordinal is high.
            // Removing other suffix/interior objects reindexes it without a
            // synthetic activate(), primary navigation or background animation.
            if (Main.overview.visible || this.dynamicBusy()) { this.capacityHold = 'presentation/input transaction'; return false; }
            survivors = all.slice(0, target);
            if (!survivors.includes(active)) survivors[target - 1] = active;
            const removed = new Set(all.filter(ws => !survivors.includes(ws)));
            for (const actor of actors) {
                const w = actor.meta_window;
                if (!w || w.is_override_redirect() || w.is_on_all_workspaces() || !removed.has(w.get_workspace())) continue;
                const root = this.root(w), record = this.records.get(root);
                if (!record || root.get_window_type() !== Meta.WindowType.NORMAL) {
                    this.capacityHold = 'untracked native suffix occupant';
                    return false;
                }
                // A root on a retiring desk must reach its physical destination
                // before it can rotate to that output's workspace. Leave ALL
                // siblings on the live K until the normal monitor-entry path
                // acknowledges the move. No polling and no synthetic activation.
                const destination = record.group.index >= 0 ? record.group : record.fallback;
                // If no request exists and the caller will not issue one,
                // let the evacuation below initiate it rather than waiting forever.
                if ((reclaim || this._placementIntents.has(root)) && destination?.index >= 0 &&
                    root.get_monitor() !== destination.index) {
                    this.capacityHold = 'pending monitor arrival';
                    return false;
                }
            }
        }
        const wasMutating = this.mutating;
        this.mutating = true; this._resizing = true; this.capacityHold = null;
        Main.wm.blockWorkspaceUpdates();
        try {
            if (target > oldCount) {
                this.count = target;
                while (manager.n_workspaces < target) manager.append_new_workspace(false, global.get_current_time());
                this.stats.capacityGrows = (this.stats.capacityGrows ?? 0) + 1;
            } else if (target < oldCount) {
                this.count = target; this._global = survivors.indexOf(active); this._capacityMap = survivors;
                this.materialize(true); // evacuate managed roots/families BEFORE removing real workspaces
                const removed = all.filter(ws => !survivors.includes(ws));
                const waiting = new Set();
                for (const {meta_window: w} of global.get_window_actors?.() ?? []) {
                    if (w && !w.is_on_all_workspaces() && !w.is_override_redirect() && removed.includes(w.get_workspace()))
                        waiting.add(this.root(w));
                }
                if (waiting.size) {
                    // Native workspace delivery may itself lag the request.
                    // Restore the old rotation before leaving the transaction:
                    // an idle reconciliation need not have an outer materialize.
                    this.capacityHold = 'pending native evacuation';
                    this._capacityMap = null;
                    this.count = oldCount;
                    this._global = manager.get_active_workspace_index();
                    this.materialize();
                    // A late workspace ACK belongs to our provisional request,
                    // not to a user edit of the currently displayed rotation.
                    for (const w of waiting) {
                        const r = this.records.get(w);
                        if (!r || this._placementIntents.has(w) || !removed.includes(w.get_workspace())) continue;
                        const g = r.group.index >= 0 ? r.group : r.fallback;
                        if (g && g.index >= 0 && w.get_monitor() === g.index)
                            this.placementIntent(w, r, g, this.effectiveSlot(r));
                    }
                    return false;
                }
                for (const workspace of removed.reverse()) manager.remove_workspace(workspace, global.get_current_time());
                this.stats.capacityShrinks = (this.stats.capacityShrinks ?? 0) + 1;
            }
            if (manager.n_workspaces !== target || manager.get_workspace_by_index(manager.get_active_workspace_index()) !== active)
                throw new Error('GNOME did not confirm the requested workspace count or active workspace.');
            this._global = manager.get_active_workspace_index();
            this.wmSettings.set_int('num-workspaces', target);
            this._projectionAll = true;
            return true;
        } finally {
            this._capacityMap = null; this.count = manager.n_workspaces;
            this._global = manager.get_active_workspace_index();
            Main.wm.unblockWorkspaceUpdates();
            this._resizing = false; this.mutating = wasMutating;
        }
    }
    reserveSnapshotCapacity(snapshot) {
        if (!this.dynamic || !snapshot) return;
        const logical = snapshot.logicalWorkspaces;
        if (logical) validateLogicalState(logical);
        const required = Math.max(this.count, (snapshot.activeWorkspace ?? 0) + 1,
            ...snapshot.windows.map(w => (w.workspace ?? 0) + 1),
            ...(logical?.monitors ?? []).map(m => logical.version === 1 ? logical.count : m.slots.length));
        if (required > 36) throw new Error('This profile exceeds the 36-workspace limit. No data was changed.');
        // The profile/topology transaction may already have removed monitors
        // while groups still describe its BEFORE layout. Reserve real backing
        // now, but let restore/endTopology rematerialize after identity sync.
        if (this.resizeCapacity(required) && !this.frozen) this.materialize(true);
    }

    migrateLocalPolicy(dynamic, count) {
        const policy = dynamic ? new DynamicWorkspacePolicy(this) : null;
        if (dynamic !== this.dynamic || (!dynamic && count !== this.count)) {
            const states = new Map(), updates = new Map();
            const translate = slot => dynamic ? slot : mod(slot, count);
            for (const group of this.groups) {
                const state = {selected: translate(group.selected), slots: undefined, nextId: undefined, slotEpoch: undefined};
                // The old FIXED domain, not the current global backing pool,
                // defines these ordinals (including those of absent outputs).
                if (dynamic) policy.initialize(state, this.count);
                states.set(group, state);
            }
            for (const record of this.records.values()) {
                let returnHome = null;
                if (record.returnHome) {
                    const group = record.returnHome.group, slot = translate(this.returnSlot(record.returnHome));
                    returnHome = {group, slot, slotId: states.get(group).slots?.[slot]};
                }
                updates.set(record, {slot: translate(record.slot), returnHome, fallback: null, fallbackSlot: null, fallbackSlotId: null});
            }
            for (const [group, state] of states) Object.assign(group, state);
            for (const [record, update] of updates) Object.assign(record, update);
        }
        this.dynamic = dynamic; this.count = count; this.localPolicy = policy;
    }

    configure() {
        if (this.saved)
            return;
        this.failure = null;
        const dynamic = Boolean(this.settings.get_boolean('independent-dynamic'));
        const count = dynamic ? Math.max(2, global.workspace_manager.n_workspaces ?? this.wmSettings.get_int('num-workspaces'))
            : this.settings.get_int('independent-count');
        this.migrateLocalPolicy(dynamic, count);
        this.dirty = new Set();
        this.saved = {
            dynamic: this.mutter.get_boolean('dynamic-workspaces'),
            primary: this.mutter.get_boolean('workspaces-only-on-primary'),
            count: this.wmSettings.get_int('num-workspaces'),
        };
        this.mutating = true;
        try {
            this.mutter.set_boolean('dynamic-workspaces', false);
            this.mutter.set_boolean('workspaces-only-on-primary', false);
            this.wmSettings.set_int('num-workspaces', this.count);
        } finally { this.mutating = false; }
        // Preferences are applied by Mutter in an idle, not synchronously.
        this._startSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._startSource = 0;
            try {
                if (this.compatible()) {
                    this.active = true;
                    this._global = global.workspace_manager.get_active_workspace_index();
                    this.ledger._sync(true);
                    this.syncTopology();
                    for (const w of this.ledger._windows()) this.track(w);
                    for (const actor of global.get_window_actors?.() ?? []) this.watchActivation(actor.meta_window);
                    if (retained) this.restoreLogicalState(retained, null, true);
                    else this.reclaimReturnHomes();
                    this.materialize(true);
                    this.installAnimationPolicy();
                    this.installActivationPolicy();
                    this.installMovePolicy();
                    this.syncInteractive();
                    if (this.dynamic) { this.watchDynamicLifecycle(); this.queueDynamic(); }
                }
            } catch (error) {
                this.stop();
                this.failure = error.message;
            }
            this.changed();
            return GLib.SOURCE_REMOVE;
        });
    }

    compatible() {
        return !this.mutter.get_boolean('dynamic-workspaces') &&
            !this.mutter.get_boolean('workspaces-only-on-primary') &&
            this.wmSettings.get_int('num-workspaces') === this.count &&
            Boolean(this.settings.get_boolean('independent-dynamic')) === Boolean(this.dynamic) &&
            (this.dynamic || this.settings.get_int('independent-count') === this.count);
    }

    checkCompatibility() {
        if (this.mutating || !this.saved || this.compatible()) return;
        // External settings win. Suspend until the extension is restarted.
        this.quiesce();
        this.changed();
    }

    cleanup(action) {
        try { action(); }
        catch (error) {
            this.failure ??= error.message;
            console.error(`[Open Spaces] ${error.stack ?? error}`);
        }
    }

    get inputLocked() {
        return Boolean(Main.sessionMode?.isLocked || Main.screenShield?.locked || Main.screenShield?.active);
    }

    syncInteractive() {
        if (!this.active || this.inputLocked) {
            this.stopInteractive();
            return;
        }
        if (this.inputPatches)
            return;
        this.inputPatches = new InjectionManager();
        try {
            this.installWorkspaceKeyPolicy();
            this.installWindowMenuPolicy();
            this.ui = new MonitorDesktopUi(this);
            const tracker = Main.wm._workspaceAnimation._swipeTracker;
            if (tracker?.connect) {
                this._desktopAnimation ??= new DesktopWorkspaceAnimation(this);
                this._desktopAnimation.leaseSwipe(tracker);
            }
        } catch (error) {
            this.stopInteractive();
            throw error;
        }
    }

    stopInteractive() {
        // Retire actor keyboard signals and restore key dispatch without
        // throwing away any monitor identities, pending topology or windows.
        const ui = this.ui, patches = this.inputPatches;
        this.cleanup(() => this._desktopAnimation?.releaseSwipe());
        this.ui = null; this.inputPatches = null;
        this.cleanup(() => patches?.clear());
        this.cleanup(() => ui?.destroy());
    }

    quiesce() {
        if (this.active) {
            // A snapshot is optional; teardown is not. Never replay an older
            // retained scene after failing to save the current one.
            retained = null;
            this.cleanup(() => { retained = this.captureLogicalState(null, true); });
        }
        this.cleanup(() => this.finishAnimation());
        this.active = false;
        this.cleanup(() => this.endDynamicLifecycle());
        this.stopInteractive();
        this.cleanup(() => this.cancelPending());
        this.cleanup(() => this.patches.clear());
        this.cleanup(() => this.rebuildOverview());
    }

    stop() {
        if (!this.saved && !this.active && !this._startSource) return;
        const source = this._startSource; this._startSource = 0;
        if (source) this.cleanup(() => GLib.Source.remove(source));
        this.quiesce();
        const saved = this.saved; this.saved = null;
        if (saved) {
            this.mutating = true;
            try {
                for (const [key, value] of [['dynamic-workspaces', saved.dynamic], ['workspaces-only-on-primary', saved.primary]])
                    this.cleanup(() => {
                        if (!this.dirty.has(key) && !this.mutter.get_boolean(key)) this.mutter.set_boolean(key, value);
                    });
                this.cleanup(() => {
                    if (!this.dirty.has('num-workspaces') && this.wmSettings.get_int('num-workspaces') === this.count)
                        this.wmSettings.set_int('num-workspaces', saved.count);
                });
            } finally { this.mutating = false; }
        }
    }

    topologyPlan() {
        const monitors = this.ledger.monitors(), groups = [...this.groups], assignments = new Map();
        const byIndex = new Map(), mirrors = new Map();
        for (const monitor of monitors) {
            const shared = monitors.some(m => m !== monitor && m.index === monitor.index);
            // A shared index is not evidence that a lookalike is the missing
            // member. Require an exact port or a proven unique serial there.
            const available = groups.filter(g => !assignments.has(g) && physicalKey(g.spec) === physicalKey(monitor.spec));
            let group = available.find(g => g.spec[0] === monitor.spec[0]);
            if (!group && shared) group = resolveMonitor(monitor.spec, available, monitors, false, {proofOnly: true});
            if (!group && !shared && available.length === 1 && monitors.filter(m =>
                physicalKey(m.spec) === physicalKey(monitor.spec)).length === 1) group = available[0];
            if (!group) {
                group = {spec: [...monitor.spec], selected: mod(this._global, this.count), index: -1};
                // Import native ordinals on all outputs of the initial scene. A
                // never-seen hotplug identity has no inherited local desks: the
                // global active index can be 35 without its selected ID being last.
                this.localPolicy?.initialize(group, this.groups.length ? 1 : this.count);
                groups.push(group);
            }
            assignments.set(group, monitor);
            // As in MonitorDesktopUi, only the first member owns the viewport.
            // Keep every physical home, including the owner's, until a split.
            if (!byIndex.has(monitor.index)) byIndex.set(monitor.index, group);
            if (shared) mirrors.set(group, byIndex.get(monitor.index));
        }
        // A logical restore can publish the topology before thaw. Remember the
        // independent home here, while the BEFORE indices are still intact.
        const newHomes = new Map();
        for (const [window, {group, slot, returnHome}] of this.records) {
            if (returnHome || group.index < 0) continue;
            if (!assignments.has(group) || (mirrors.has(group) && !this.mirrors.has(group)))
                newHomes.set(window, {group, slot, slotId: group.slots?.[slot]});
        }
        return {monitors, groups, assignments, byIndex, mirrors, newHomes};
    }

    boundedGroups(groups, active, updates = new Map(), records = this.records) {
        // Detached selections are a bounded cache; live homes/fallbacks and pending
        // physical intents are NOT cache entries and must never be silently evicted.
        const required = new Set(active);
        for (const [window, record] of records) {
            const next = updates.get(window) ?? record;
            required.add(next.group);
            if (next.returnHome) required.add(next.returnHome.group);
            if (next.fallback && !active.has(next.group)) required.add(next.fallback);
        }
        for (const group of this._pendingSelections.keys()) required.add(group);
        this.expireLaunches();
        for (const launch of this._launches.values()) required.add(launch.group);
        if (required.size > 32) throw new Error('More than 32 display groups are needed. Existing window assignments were preserved.');
        const cached = groups.filter(g => !required.has(g));
        const room = 32 - required.size;
        const keep = new Set([...required, ...(room ? cached.slice(-room) : [])]);
        return groups.filter(g => keep.has(g));
    }

    applyTopologyPlan(plan) {
        for (const [window, home] of plan.newHomes)
            (plan.updates?.get(window) ?? this.records.get(window)).returnHome = home;
        this.groups = plan.groups;
        this.mirrors = plan.mirrors;
        for (const group of this.groups) group.index = -1;
        for (const [group, monitor] of plan.assignments) {
            group.spec = [...monitor.spec];
            if (plan.byIndex.get(monitor.index) === group) group.index = monitor.index;
        }
    }

    syncTopology() {
        const plan = this.topologyPlan();
        plan.groups = this.boundedGroups(plan.groups, new Set(plan.assignments.keys()));
        this.applyTopologyPlan(plan);
        return plan.monitors;
    }

    findGroup(spec, known = []) {
        try { return resolveMonitor(spec, this.groups, known); } catch { return null; }
    }

    inputGroup(index, spec = null) {
        if (!this.frozen) return spec ? this.findGroup(spec) : this.groups.find(g => g.index === index);
        // Mutter exposes the AFTER index while groups still hold BEFORE indices.
        spec ??= this.ui?.monitorSpec(index);
        if (!spec) return null;
        const group = this.findGroup(spec);
        if (!group || group.spec[0] === spec[0]) return group;
        // Only a connector change needs the live duplicate evidence. An extra
        // identical sibling must not alias the lone group in the BEFORE scene.
        return this.findGroup(spec, this.ledger.monitors());
    }

    initialRecord(window, group) {
        return {group, pinned: window.is_on_all_workspaces(), slot: logicalSlot(this._global,
            window.get_workspace()?.index() ?? this._global, group.selected, this.count), signals: []};
    }

    track(window, planned = null) {
        this.watchActivation(window);
        if (!this.active || (this.frozen && !planned) || this.records.has(window) || !window || window.is_override_redirect() ||
            window.get_transient_for() || window.get_window_type() !== Meta.WindowType.NORMAL) return;
        const group = planned?.group ?? this.groups.find(g => g.index === window.get_monitor());
        if (!group) return;
        const record = planned ?? this.initialRecord(window, group);
        this.localPolicy?.ensureSlot(group, record.slot);
        this.records.set(window, record);
        for (const signal of ['workspace-changed', 'position-changed', 'notify::transient-for', 'notify::window-type',
            'notify::on-all-workspaces', 'notify::title', 'notify::minimized'])
            record.signals.push(window.connect(signal, () => this.observe(window, false, signal)));
        record.signals.push(window.connect('unmanaged', () => this.untrack(window)));
        if (!this.dynamic) this.ui?.queue();
        this.claimLaunch(window);
        this.queueDynamic();
    }

    watchActivation(window) {
        if (!this.active || !window || window.is_override_redirect() || this.activationSignals.has(window)) return;
        // Transients do not own memberships, but C activation notifies THEIR
        // user-time before moving ancestors. Observe all families at that boundary.
        const ids = [window.connect('notify::user-time', () => this.observe(window, false, 'notify::user-time')),
            window.connect('unmanaged', () => { this.unwatchActivation(window); this.queueDynamic(); })];
        this.activationSignals.set(window, ids);
    }
    watchLaunchFrame(window) {
        if (!this.active || !this._launches.size || this._launchFrames.has(window)) return;
        const actor = window.get_compositor_private?.();
        if (!actor) return;
        // Mutter documents window-created as the reliable pre-first-frame point.
        // Initial Wayland configure/placement is not a deliberate fallback drag.
        const ids = [actor.connect('first-frame', () => this.forgetLaunchFrame(window, true)),
            actor.connect('destroy', () => this.forgetLaunchFrame(window))];
        this._launchFrames.set(window, {actor, ids});
    }
    forgetLaunchFrame(window, painted = false) {
        const frame = this._launchFrames.get(window);
        if (!frame) return;
        this._launchFrames.delete(window);
        for (const id of frame.ids) frame.actor.disconnect(id);
        const record = this.records.get(window), launching = record?.launching;
        if (record) record.launching = false;
        // A pre-map move_to_monitor may be ignored by a Wayland client. Reapply
        // the retained physical intent at the first REAL mapped frame, deferred
        // outside paint. No sleep, ACK guessing, or post-launch drag suppression.
        if (painted && launching && this.active) {
            const intent = this._placementIntents.get(window);
            if (intent) intent.requested = false;
            this._reclaimAgain = true; this.queueMaterialize();
        }
    }
    unwatchActivation(window) {
        this.forgetLaunchFrame(window);
        for (const id of this.activationSignals.get(window) ?? []) window.disconnect(id);
        this.activationSignals.delete(window);
    }

    untrack(window) {
        this._dockChecks.delete(window);
        this._placementIntents.delete(window);
        this._moveGrabs.delete(window);
        const record = this.records.get(window);
        if (!record) return;
        for (const id of record.signals) window.disconnect(id);
        this.records.delete(window);
        if (!this.dynamic) this.ui?.queue(); this.queueDynamic();
    }

    detachedMoveRecord(window) {
        const record = this.active && !this.frozen && !this.mutating ? this.records.get(window) : null;
        return record && !record.launching ? record : null;
    }
    nativePlacementIntent(window, entered, reason) {
        if (this.inputLocked) return null;
        if (global.display.focus_window !== window || (!entered && !['position-changed', 'workspace-changed'].includes(reason))) return null;
        const event = Clutter.get_current_event();
        if (event?.type?.() !== Clutter.EventType.KEY_PRESS || !event.get_key_code || !global.display.get_keybinding_action) return null;
        const action = global.display.get_keybinding_action(event.get_key_code(), event.get_state());
        this._workspaceKeyNames ??= new Map(Object.entries(Meta.KeyBindingAction).map(([name, value]) => [value, name]));
        const name = this._workspaceKeyNames.get(action) ?? '';
        // Mutter's built-in placement keys call C directly, not the JS methods
        // below. Only their focused root's synchronous key dispatch is intent.
        if (reason === 'workspace-changed' && /^MOVE_TO_WORKSPACE_(\d+|LAST|LEFT|RIGHT|UP|DOWN)$/.test(name)) return 'user-workspace';
        if ((entered || reason === 'position-changed') && /^MOVE_TO_(MONITOR_(LEFT|RIGHT|UP|DOWN)|CORNER_(NW|NE|SW|SE)|SIDE_[NSEW]|CENTER)$/.test(name)) return 'user-move';
        return null;
    }
    beginMoveGrab(window, op) {
        this._moveGrabs.delete(window);
        const record = this.detachedMoveRecord(window);
        if (!record || ![Meta.GrabOp.MOVING, Meta.GrabOp.KEYBOARD_MOVING, Meta.GrabOp.MOVING_UNCONSTRAINED].includes(op)) return;
        this._dockChecks.delete(window);
        this._placementIntents.delete(window);
        this._moveGrabs.set(window, {record, home: record.group, monitor: window.get_monitor(), rect: window.get_frame_rect()});
    }
    endMoveGrab(window) {
        const move = this._moveGrabs.get(window); this._moveGrabs.delete(window);
        if (!move || this.detachedMoveRecord(window) !== move.record || move.record.group !== move.home) return;
        const rect = window.get_frame_rect();
        // A titlebar click / cancelled move with no final displacement is not
        // placement intent. The native grab bounds this evidence, not a timer.
        if (window.get_monitor() !== move.monitor || rect.x !== move.rect.x || rect.y !== move.rect.y)
            this.observe(window, false, 'user-move');
    }
    installMovePolicy() {
        const owner = this;
        for (const method of ['move_frame', 'move_resize_frame', 'move_to_monitor', 'change_workspace', 'change_workspace_by_index']) {
            this.patches.overrideMethod(Meta.Window.prototype, method, original => function (...args) {
                const record = owner.detachedMoveRecord(this), home = record?.group;
                let reason = '', workspace = null;
                if (record) {
                    if (method === 'move_frame' || method === 'move_resize_frame') {
                        const rect = this.get_frame_rect();
                        if (args[0] && (args[1] !== rect.x || args[2] !== rect.y)) reason = 'user-move';
                    } else if (method === 'move_to_monitor') {
                        if (args[0] !== this.get_monitor()) reason = 'user-move';
                    } else workspace = this.get_workspace();
                }
                if (record && (reason || workspace)) {
                    owner._dockChecks.delete(this);
                    owner._placementIntents.delete(this);
                }
                const result = original.apply(this, args);
                // JS callers expose explicit intent that a later native signal
                // cannot. Internal C-to-C pin/configure changes bypass these
                // wrappers. Own topology/materialization is frozen/mutating.
                if (record && owner.detachedMoveRecord(this) === record && record.group === home) {
                    if (workspace && this.get_workspace() !== workspace) reason = 'user-workspace';
                    if (reason) owner.observe(this, false, reason);
                }
                return result;
            });
        }
    }

    observe(window, entered = false, reason = '', enteredIndex = null) {
        // Native placement shortcuts call C-to-C, bypassing our JS wrappers.
        // Authenticate their focused-root key dispatch BEFORE suppressing late
        // configure signals for an older destination. Supersede only this
        // placement: an absent physical returnHome remains an obligation.
        if ((this._placementIntents.has(window) || this._dockChecks.has(window)) && this.detachedMoveRecord(window)) {
            const nativeIntent = this.nativePlacementIntent(window, entered, reason);
            if (nativeIntent) {
                this._dockChecks.delete(window);
                this._placementIntents.delete(window);
                reason = nativeIntent;
            }
        }
        const placement = this._placementIntents.get(window);
        if (placement) {
            if (!this.placementCurrent(window, placement)) {
                // The manager can already expose the NEXT layout while a late
                // position signal still describes the old one. Never move by
                // that stale index or adopt the unacknowledged parking place.
                if (this.interruptedDockSource(window)) {
                    if (reason !== 'notify::user-time') return;
                } else this._placementIntents.delete(window);
            } else {
                placement.record.pinned = window.is_on_all_workspaces();
                if (entered && (enteredIndex === null || enteredIndex === placement.group.index) && window.get_monitor() === placement.group.index) {
                    placement.arrived = true;
                    const check = this._dockChecks.get(window);
                    if (check) check.source = null;
                }
                if (placement.arrived && !this.frozen && !this.mutating && !this._materializing &&
                    (entered || reason === 'workspace-changed' || reason === 'notify::on-all-workspaces'))
                    this.materialize(false, placement.group.index, true);
                // Old-monitor position/configure/workspace signals are facts, not
                // permission to overwrite a root-specific accepted destination.
                if (reason !== 'notify::user-time') return;
            }
        }
        // A native workspace change can first emit notify::on-all-workspaces
        // with an UNCHANGED pin and the new workspace already visible. Do not
        // let that early read overwrite the logical slot before workspace-changed.
        // Real pin/unpin transitions still belong to the normal handler below.
        if (!this.frozen && !this.mutating && this._dockChecks.has(window) &&
            (entered || reason === 'position-changed' || reason === 'workspace-changed' ||
             (reason === 'notify::on-all-workspaces' && this.records.get(window)?.pinned === window.is_on_all_workspaces())) &&
            this.checkDockTarget(window)) return;
        // Mutter's allowed direct C/Wayland activation updates user-time BEFORE
        // deciding whether to activate a global workspace. Reveal the retained
        // local membership at that boundary, without recursively activating focus.
        if (this.active && reason === 'notify::user-time') {
            const root = this.root(window), record = this.records.get(root);
            const navigation = this._nativeNavigation;
            let rolledBack = false;
            if (record && navigation?.candidates.has(root) && navigation.next === this._global &&
                navigation.group.selected === navigation.selected) {
                this.clearNativeNavigation();
                // Clamping is not invertible: subtracting a speculative native
                // delta would lose a later step at an edge. Keep the separately
                // admitted wheel-only branch instead. Explicit select clears it.
                const pending = this._pendingSelections.get(navigation.group);
                if (pending !== undefined) {
                    const slot = navigation.pendingPrevious ?? navigation.previous;
                    this._pendingSelections.set(navigation.group, slot);
                    const request = this._desktopIntents.get(navigation.group);
                    if (request && this.dynamic) request.slotId = navigation.group.slots[slot];
                }
                navigation.group.selected = navigation.previous;
                rolledBack = true;
            }
            if (record && (this.frozen || this._materializing)) {
                this._pendingActivation = [window, window.get_user_time?.() ?? global.get_current_time()];
                if (!this.frozen) this.queueMaterialize();
            }
            else if (record && !this.mutating && !root.is_on_all_workspaces() &&
                // Pending wheel input can make the rollback baseline equal a
                // parked root's slot. It still needs synchronous materialization.
                (rolledBack || this.effectiveSlot(record) !== (record.group.index >= 0 ? record.group : record.fallback)?.selected))
                this.reveal(window);
            return;
        }
        if (!this.active || this.frozen || this.mutating) return;
        if (reason === 'notify::title' || reason === 'notify::minimized') return;
        if (window.get_transient_for() || window.get_window_type() !== Meta.WindowType.NORMAL) {
            this.untrack(window);
            this.materialize();
            return;
        }
        this.track(window);
        const record = this.records.get(window);
        if (!record || !window.get_workspace()) return;
        const group = this.groups.find(g => g.index === window.get_monitor());
        if (!group) return;
        if (record.launching && this._launchFrames.has(window)) return;
        const pinned = window.is_on_all_workspaces();
        // Geometry-only movement in the same authoritative home does not change
        // occupancy. Keep this AFTER type/transient and first-frame checks, and
        // never treat a detached fallback or a pin transition as unchanged.
        if (this.dynamic && reason === 'position-changed' && !entered && group === record.group &&
            record.pinned === pinned && Number.isSafeInteger(record.slot) && group.slots?.[record.slot] &&
            (pinned || record.slot === logicalSlot(this._global, window.get_workspace().index(), group.selected, this.count))) {
            // Existing deferred/shrink work still needs its normal retry path.
            if (this._dynamicDeferred || this.capacityHold) this.queueDynamic();
            return;
        }
        const unpinned = record.pinned && !pinned, pinChanged = record.pinned !== pinned;
        record.pinned = pinned;
        if (record.group.index < 0) reason = this.nativePlacementIntent(window, entered, reason) ?? reason;
        if (record.group.index < 0 && !['user-move', 'user-workspace'].includes(reason)) {
            // Position/monitor-entry are facts, not user intent: Wayland may
            // deliver them after topology thaw. Pin changes also emit native
            // workspace-changed. Neither can erase the absent physical home.
            if (unpinned) this.materialize();
            if (pinChanged) this.rebuildOverview(group.index);
            this.queueDynamic();
            return;
        }
        if (group !== record.group || (record.group.index < 0 && entered)) {
            this.rememberReturnHome(record);
            record.group = group;
            record.slot = reason === 'user-workspace' && !pinned
                ? logicalSlot(this._global, window.get_workspace().index(), group.selected, this.count) : group.selected;
            record.fallback = null; record.fallbackSlot = null; record.fallbackSlotId = null;
            this.localPolicy?.ensureSlot(group, record.slot);
            this.materialize();
            this.rebuildOverview(group.index);
        } else if (unpinned) {
            // Native pins keep an unobservable backing workspace while other
            // windows rotate. Unpin returns to the retained LOGICAL slot, not
            // that now-stale native number. No change_workspace while pinned.
            this.materialize();
            this.rebuildOverview(group.index);
        } else {
            const previous = record.slot;
            if (!window.is_on_all_workspaces()) {
                record.slot = logicalSlot(this._global, window.get_workspace().index(), group.selected, this.count);
                this.localPolicy?.ensureSlot(group, record.slot); // native padding becomes a NEW occupied local identity, never modulo another desk
            }
            // Publish external logical membership/pin changes into the keyed
            // native projection; materialization itself owns its atomic refresh.
            if (previous !== record.slot || reason === 'notify::on-all-workspaces')
                this.rebuildOverview(group.index);
        }
        this.queueDynamic();
    }

    adoptNativeState(placedProfileRoots) {
        if (!this.active) return;
        this.syncTopology();
        // Profiles without logicalWorkspaces only own the native roots they
        // actually placed. Native parking must not replace other live homes.
        for (const w of placedProfileRoots) {
            const record = this.records.get(w);
            if (!record) continue;
            this._placementIntents.delete(w);
            const group = this.groups.find(g => g.index === w.get_monitor());
            if (!group) continue;
            const pinned = w.is_on_all_workspaces(), workspace = w.get_workspace();
            // A pin's native workspace is not its home. Keep the logical home
            // within the same group, but don't carry its ordinal across outputs.
            const slot = !pinned && workspace ? logicalSlot(this._global, workspace.index(), group.selected, this.count)
                : record.group === group && record.slot >= 0 && record.slot < this.localCount(group) ? record.slot : group.selected;
            this.localPolicy?.ensureSlot(group, slot);
            Object.assign(record, {group, slot, pinned, returnHome: null, fallback: null, fallbackSlot: null, fallbackSlotId: null});
        }
    }

    forgetDockTarget(window, target) {
        if (target.request && this._placementIntents.get(window) === target.request)
            this._placementIntents.delete(window);
        this._dockChecks.delete(window);
    }

    clearDockChecks() {
        for (const [window, target] of this._dockChecks) this.forgetDockTarget(window, target);
        if (this._dockRetry) GLib.Source.remove(this._dockRetry);
        if (this._dockExpiry) GLib.Source.remove(this._dockExpiry);
        this._dockRetry = this._dockExpiry = 0;
    }

    interruptedDockSource(window) {
        const target = this._dockChecks.get(window), request = this._placementIntents.get(window);
        if (!target?.source || !request?.requested || request !== target.request || request.arrived ||
            target.record.returnHome || target.record.launching || this.mirrors.has(target.group) ||
            window.get_monitor() === target.group.index || !this.placementOwned(window, target)) return null;
        return target.source;
    }

    watchDockTargets(destinations, before) {
        // Only a completed automatic pass with an unambiguous, attached
        // physical target may establish this short-lived observation. Never
        // infer a target from a parked window, a clone or an application ID.
        let rows;
        for (const [window, spec] of destinations) {
            const record = this.records.get(window), group = record?.group;
            if (!group || record.launching || group.index < 0 || this.mirrors.has(group) ||
                JSON.stringify(spec) !== JSON.stringify(group.spec)) continue;
            const check = {...this.placementTarget(record, group, record.slot), retries: 3};
            // Only a move still outstanding at thaw can lend its actual BEFORE
            // row to another transaction. A successful placement never does.
            const request = this._placementIntents.get(window);
            if (before && request?.requested && !request.arrived && !record.returnHome) {
                rows ??= new Map(before.windows.map(row => [row.sequence, row]));
                const source = rows.get(window.get_stable_sequence());
                if (source && JSON.stringify(source.monitor) === check.spec)
                    Object.assign(check, {source, request});
            }
            this._dockChecks.set(window, check);
            this.checkDockTarget(window);
        }
        if (!this._dockChecks.size) return;
        // Hidden surfaces can first reconfigure when Overview paints them.
        // One expiry for the whole transaction, no per-window polling.
        this._dockExpiry = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 15000, () => {
            this._dockExpiry = 0;
            this.clearDockChecks();
            return GLib.SOURCE_REMOVE;
        });
    }

    dockMismatch(window, target) {
        const workspace = window.get_workspace();
        if (!workspace || !this.placementCurrent(window, target)) {
            if (!workspace || !this.interruptedDockSource(window)) this.forgetDockTarget(window, target);
            return false;
        }
        const {group, record} = target;
        return window.get_monitor() !== group.index || (!window.is_on_all_workspaces() &&
            workspace !== this.workspaceAt(nativeSlot(this._global, record.slot, group.selected, this.count)));
    }

    checkDockTarget(window) {
        const target = this._dockChecks.get(window);
        if (!target || !this.dockMismatch(window, target)) return false;
        if (!target.retries) {
            // Do not suppress a final asynchronous monitor entry. Its own
            // intent may still complete, but cannot outlive this transaction.
            if (!target.request) this.forgetDockTarget(window, target);
            return false;
        }
        target.pending = true;
        if (!this._dockRetry) this._dockRetry = GLib.timeout_add(GLib.PRIORITY_LOW, 160, () => {
            this._dockRetry = 0;
            if (!this.active || this.frozen) return GLib.SOURCE_REMOVE;
            const repair = new Set();
            for (const [w, t] of this._dockChecks) {
                if (!t.pending) continue;
                t.pending = false;
                if (!this.dockMismatch(w, t)) continue;
                t.retries--;
                // An outstanding request that never reached its monitor must
                // be reissued; do not replay rectangles or unrelated windows.
                this._placementIntents.delete(w);
                repair.add(w);
            }
            if (repair.size) {
                this.materialize(true, null, false, repair);
                for (const w of repair) {
                    const check = this._dockChecks.get(w);
                    if (!check) continue;
                    check.request = this._placementIntents.get(w);
                    this.checkDockTarget(w);
                }
            }
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    beginTopologyChange() {
        const interrupted = new Map();
        for (const window of this._dockChecks.keys()) {
            const source = this.interruptedDockSource(window);
            if (source) interrupted.set(source.sequence, source);
        }
        this.clearDockChecks();
        this._placementIntents.clear();
        this._moveGrabs.clear();
        this.finishAnimation();
        this.ui?.closeMenus?.(true);
        this.ui?.overview?.closePopups();
        // Native animated overview teardown otherwise retains WorkspaceBackgrounds
        // with the removed monitor index until the fade completes (GNOME50 race).
        // Close this per-transition UI, never alter the user's animation preference.
        if (this.active && Main.overview.visible) {
            Main.overview.hide();
            Main.overview._overview?.controls?._workspacesDisplay?.hide();
        }
        this.clearNativeNavigation();
        this.frozen = true;
        this.ui?.visibility();
        return interrupted;
    }
    endTopologyChange(destinations = null, before = null) {
        if (!this.active) { this.frozen = false; return; }
        try {
            this.syncTopology();
            this.reclaimReturnHomes();
            this.frozen = false;
            for (const w of this.ledger._windows()) this.track(w);
            this.claimLaunches(); this.ensureFallbackLeases();
            this.materialize(true);
            this.flushPending();
            if (destinations) this.watchDockTargets(destinations, before);
            this.ui?.queue(); this.queueDynamic();
        } catch (error) {
            this.stop(); this.failure = error.message; throw error;
        } finally { this.frozen = false; }
    }

    materialize(reclaim = false, index = null, synchronousUi = false, only = null) {
        if (!this.active) return;
        if (this._materializing) {
            this._reclaimAgain ||= reclaim;
            this.queueMaterialize();
            return;
        }
        this.reconcileDynamic(reclaim); this.ensureFallbackLeases();
        this._materializing = true;
        this.stats.materializations++; this.stats.maxDepth = Math.max(this.stats.maxDepth, 1);
        const wasMutating = this.mutating;
        this.mutating = true;
        try {
            const fallback = this.groups.find(g => g.index === global.display.get_primary_monitor()) ??
                this.groups.find(g => g.index >= 0);
            for (const [w, r] of this.records) {
                if (only && !only.has(w)) continue;
                // A Wayland surface can acquire its transient/type after creation,
                // including while observation is frozen for topology.
                if (w.is_override_redirect() || w.get_transient_for() || w.get_window_type() !== Meta.WindowType.NORMAL) {
                    this.untrack(w);
                    continue;
                }
                if (!w.get_workspace()) continue; // workspace-changed may precede unmanaged
                const destination = r.group.index >= 0 ? r.group : this.mirrors.get(r.group) ?? fallback;
                if (!destination) continue;
                if (this.dynamic && r.fallback !== (r.group.index < 0 ? destination : null)) {
                    r.fallbackSlot = r.group.index < 0 ? (r.slot === r.group.selected ? destination.selected : r.slot) : null;
                    r.fallbackSlotId = r.group.index < 0 ? destination.slots?.[r.fallbackSlot] ?? null : null;
                }
                r.fallback = r.group.index < 0 ? destination : null;
                let intent = this._placementIntents.get(w);
                if (intent && !this.placementCurrent(w, intent)) { this._placementIntents.delete(w); intent = null; }
                if (reclaim && w.get_monitor() !== destination.index && !intent) {
                    intent = this.placementIntent(w, r, destination, this.effectiveSlot(r));
                    intent.requested = true;
                    w.move_to_monitor(destination.index);
                } else if (reclaim && intent && !intent.arrived && !intent.requested) {
                    intent.requested = true; w.move_to_monitor(destination.index);
                }
                // Stock Shell also defers workspace assignment until monitor-entry.
                // Never rotate a delayed cross-monitor move on its old output.
                if (intent && (!intent.arrived || w.get_monitor() !== destination.index)) continue;
                // With primary-only=false, effective sticky is a real pin. Never unstick.
                if (!w.is_on_all_workspaces()) {
                    const selected = r.group.index < 0 ? destination.selected : r.group.selected;
                    const workspace = this.workspaceAt(nativeSlot(this._global, this.effectiveSlot(r), selected, this.count));
                    if (workspace && w.get_workspace() !== workspace) w.change_workspace(workspace);
                }
                if (intent || r.returnHome) {
                    const expected = this.workspaceAt(nativeSlot(this._global, this.effectiveSlot(r), destination.selected, this.count));
                    if (w.get_monitor() === destination.index && (w.is_on_all_workspaces() || w.get_workspace() === expected)) {
                        this._placementIntents.delete(w);
                        if (r.returnHome?.group === r.group && r.group.index >= 0 && !this.mirrors.has(r.group) &&
                            this.returnSlot(r.returnHome) === r.slot) r.returnHome = null;
                    }
                }
            }
            // Mutter moves transient workspaces with the ancestor, but not every
            // non-attached Wayland dialog follows move_to_monitor(). It is never
            // a separate membership owner; synchronize its root's physical home.
            for (const actor of global.get_window_actors?.() ?? []) {
                const child = actor.meta_window;
                this.watchActivation(child);
                let root = child?.get_transient_for();
                if (!root || child.is_override_redirect()) continue;
                const seen = new Set([child]);
                while (root.get_transient_for() && !seen.has(root)) {
                    seen.add(root); root = root.get_transient_for();
                }
                if ((only && !only.has(root)) || !this.records.has(root) || !root.get_workspace() || !child.get_workspace()) continue;
                if (child.get_monitor() !== root.get_monitor()) child.move_to_monitor(root.get_monitor());
                if (!child.is_on_all_workspaces() && !root.is_on_all_workspaces() &&
                    child.get_workspace() !== root.get_workspace()) child.change_workspace(root.get_workspace());
            }
        } finally { this.mutating = wasMutating; this._materializing = false; }
        if (!this._resizing && !synchronousUi) {
            this.ui?.queue(this._projectionAll ? null : index);
            if (!this._projectionAll) for (const dirty of this._projectionDirty ?? []) this.ui?.queue(dirty);
            this._projectionAll = false; this._projectionDirty?.clear();
        }
    }

    select(index, slot, desktop = null, {visiblePreview = null} = {}) {
        if (!this.active || !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(slot)) return false;
        const group = this.groups.find(g => g.index === index);
        if (!group) return false;
        if (this.frozen || this._materializing) {
            this.deferSelection(group, mod(slot, this.localCount(group)));
            return true;
        }
        this.clearNativeNavigation();
        this._pendingSelections.delete(group); // Explicit selection supersedes queued wheel intent for this home.
        this._desktopIntents.delete(group);
        if (visiblePreview && this._pendingActivation) {
            // A queued request may name the dialog rather than its parent.
            // Supersede older input on this output, not on another monitor.
            const pendingRoot = this.root(this._pendingActivation[0]);
            const record = this.records.get(pendingRoot);
            const home = record?.group?.index >= 0 ? record.group : record?.fallback;
            if (pendingRoot === this.root(visiblePreview) || home === group)
                this._pendingActivation = null;
        }
        this.finishAnimation();
        const target = mod(slot, this.localCount(group));
        let transition = null;
        if (desktop) {
            this._desktopAnimation ??= new DesktopWorkspaceAnimation(this);
            transition = this._desktopAnimation.prepare(group, target, desktop);
        }
        try {
            // A live preview on the active native workspace already has the
            // correct projection. Keep the queue semantics of explicit input,
            // but leave its tree intact for GNOME's native activation.
            if (!visiblePreview || target !== group.selected)
                this.applySelection(group, target);
            this._desktopAnimation?.play(transition);
            if (this._pendingSelections.size && !this._drainingSelections) this.queueMaterialize();
        } catch (error) { this._desktopAnimation?.cancel(); throw error; }
        return true;
    }

    applySelection(group, target) {
        group.selected = target;
        this.materialize(false, group.index, true);
        this.rebuildOverview(group.index);
        this.changed();
    }

    deferSelection(group, slot) {
        this.clearNativeNavigation();
        this._pendingSelections.set(group, slot);
        this._desktopIntents.delete(group);
        if (!this.frozen) this.queueMaterialize();
    }

    targetMonitor() {
        const focused = global.display.focus_window;
        if (focused) return focused.get_monitor();
        const [x, y] = global.get_pointer();
        return Main.layoutManager.monitors.find(m => x >= m.x && x < m.x + m.width &&
            y >= m.y && y < m.y + m.height)?.index ?? global.display.get_primary_monitor();
    }

    stepOn(index, delta, spec = null, desktop = false) {
        if (!this.active || !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(delta)) return false;
        const group = this.inputGroup(index, spec);
        if (!group) return false;
        if (spec && !this.frozen && JSON.stringify(this.ui?.monitorSpec(group.index)) !== JSON.stringify(group.spec)) return false;
        if (group.index < 0 && !this.frozen && !this._materializing) return false;
        const wrap = this.settings.get_boolean('workspace-wraparound');
        const previous = this._pendingSelections.get(group) ??
            (desktop ? this._desktopAnimation?.settlingSlot(group) : null) ?? group.selected;
        const slot = this.relativeSlot(group, previous, delta, wrap);
        const navigation = this._nativeNavigation?.group === group ? this._nativeNavigation : null;
        const rollbackPrevious = navigation?.pendingPrevious ?? navigation?.previous;
        const rollbackSlot = navigation ? this.relativeSlot(group, rollbackPrevious, delta, wrap) : null;
        // Consume a boundary input without materialization, an idle, or cancelling
        // the current animation. A speculative C activation still needs its
        // independent wheel branch even when the visible branch is saturated.
        if (!wrap && slot === previous && (!navigation || rollbackSlot === rollbackPrevious)) return true;
        const request = desktop && !Main.overview.visible && !Main.overview.animationInProgress
            ? {direction: Math.sign(delta), bounded: !wrap, spec: [...group.spec], slotId: group.slots?.[slot]} : null;
        const remember = () => {
            if (navigation) navigation.pendingPrevious = rollbackSlot;
            this._pendingSelections.set(group, slot);
            if (request) this._desktopIntents.set(group, request); else this._desktopIntents.delete(group);
        };
        if (this.frozen || this._materializing) {
            remember(); if (!this.frozen) this.queueMaterialize(); return true;
        }
        if (group.index < 0) return false;
        // Let the current native strip reach its endpoint. Bursts/reversals retain
        // one final stable target per physical home, rather than finishing a live
        // animation on every wheel event or allocating an unbounded strip queue.
        if (request && this._desktopAnimation?.current) { remember(); return true; }
        // First navigation stays synchronous. Further steps in the SAME main-loop
        // turn apply each relative step (including its boundary policy) in order,
        // but materialize only the final slot per physical group at idle. A thaw
        // must not turn 100 unpaintable rotations into a multi-second stall.
        if (this._stepSource) { remember(); return true; }
        const accepted = this.select(group.index, slot, request);
        if (accepted) this._stepSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._stepSource = 0; this.flushPending(); this.queueDynamic(); return GLib.SOURCE_REMOVE;
        });
        return accepted;
    }

    step(delta) {
        if (!this.active || !Number.isSafeInteger(delta)) return false;
        return this.stepOn(this.targetMonitor(), delta);
    }

    workspaceTargetForAction(name, window = null) {
        const match = /^(MOVE_TO_)?WORKSPACE_(\d+|LAST|LEFT|RIGHT|UP|DOWN)$/.exec(name ?? '');
        if (!match || Boolean(match[1]) !== Boolean(window)) return null;
        const record = window ? this.records.get(this.root(window)) : null;
        const group = window ? (record?.group.index >= 0 ? record.group : record?.fallback) : this.inputGroup(this.primaryIndex());
        if (!group) return this.frozen && !window ? {invalid: true} : null;
        const count = this.localCount(group), previous = this._pendingSelections.get(group) ?? group.selected, target = match[2];
        const vertical = global.workspace_manager.layout_rows === -1, rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        let slot, direction;
        if (target === 'LAST' || /^\d+$/.test(target)) slot = target === 'LAST' ? count - 1 : Number(target) - 1;
        else {
            direction = Meta.MotionDirection[target];
            let delta = ['LEFT','UP'].includes(target) ? -1 : 1;
            if (!vertical && rtl && ['LEFT','RIGHT'].includes(target)) delta *= -1;
            slot = this.relativeSlot(group, previous, delta);
        }
        if (slot < 0 || slot >= count) return {invalid: true};
        direction ??= vertical ? (slot < previous ? Meta.MotionDirection.UP : Meta.MotionDirection.DOWN)
            : (slot < previous) !== rtl ? Meta.MotionDirection.LEFT : Meta.MotionDirection.RIGHT;
        return {group, record, slot, workspace: this.workspaceAt(nativeSlot(this._global, slot, group.selected, this.count)), direction};
    }
    nativeWorkspaceKeyTarget(window = null) {
        if (this.inputLocked) return null;
        const event = Clutter.get_current_event();
        if (!event?.type || ![Clutter.EventType.KEY_PRESS, Clutter.EventType.KEY_RELEASE].includes(event.type()) ||
            !event.get_key_code || !global.display.get_keybinding_action) return null;
        const action = global.display.get_keybinding_action(event.get_key_code(), event.get_state());
        this._workspaceKeyNames ??= new Map(Object.entries(Meta.KeyBindingAction).map(([name, value]) => [value, name]));
        return this.workspaceTargetForAction(this._workspaceKeyNames.get(action), window);
    }
    dispatchNativeWorkspaceTarget(target, callback) {
        if (target.invalid) return;
        if (this.frozen || this._materializing) {
            // Selection can be queued by physical home; do not move a window
            // through stale native indices during a topology transaction.
            if (!target.record) this.deferSelection(target.group, target.slot);
            return;
        }
        if (target.slot === target.group.selected) {
            // Native action emits no signal for its already-active workspace.
            // The later key still supersedes this home's accepted wheel target.
            if (this._pendingSelections.has(target.group)) this.select(target.group.index, target.slot);
            return;
        }
        this.finishAnimation();
        const hint = {group: target.group, slot: target.slot, slotId: target.group.slots?.[target.slot], workspace: target.workspace};
        this._nativeKeyTarget = hint; this._nativeKeyDirection = target.direction;
        try { return callback(); }
        finally { if (this._nativeKeyTarget === hint) this._nativeKeyTarget = null; this._nativeKeyDirection = null; }
    }

    nativeChanged() {
        const next = global.workspace_manager.get_active_workspace_index();
        const delta = next - this._global;
        this._global = next;
        if (!this.active || this.frozen || this._resizing || !delta) return;
        if (this._desktopAnimation?.current?.tracker) this._desktopAnimation.cancel();
        // External/global workspace changes and native shortcuts target PRIMARY by role,
        // not focus after Mutter's automatic focus transfer. Own keys target either display.
        const target = this.groups.find(g => g.index === global.display.get_primary_monitor());
        this.clearNativeNavigation();
        if (target) {
            // Linearize already accepted relative wheel input BEFORE the native
            // delta. Its pending absolute slot is now committed by this same
            // materialization, so the older wheel idle must not select it again.
            const previous = this._pendingSelections.get(target) ?? target.selected;
            this._pendingSelections.delete(target); this._desktopIntents.delete(target);
            // A C-to-C workspace-with-focus call emits this signal BEFORE
            // Window.activate/user-time. Keep one same-turn rollback token for
            // parked secondary targets; rollback preserves the accepted wheel
            // baseline above. Ordinary native navigation expires at idle.
            const candidates = new Set([...this.records].filter(([w, r]) => r.group !== target &&
                !w.is_on_all_workspaces() && w.get_workspace()?.index() === next &&
                this.effectiveSlot(r) !== (r.group.index >= 0 ? r.group : r.fallback)?.selected).map(([w]) => w));
            const gesture = this._nativeKeyTarget ?? this._nativeGestureTarget;
            const direct = gesture?.group === target && gesture.workspace === global.workspace_manager.get_workspace_by_index(next)
                ? (this.dynamic ? target.slots.indexOf(gesture.slotId) : gesture.slot) : -1;
            target.selected = direct >= 0 ? direct : mod(previous + delta, this.localCount(target));
            this._nativeGestureTarget = null; this._nativeKeyTarget = null;
            if (candidates.size) {
                this._nativeNavigation = {group: target, previous, selected: target.selected, next, candidates};
                this._navigationSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                    this._navigationSource = 0; this._nativeNavigation = null; this.queueDynamic(); return GLib.SOURCE_REMOVE;
                });
            }
        }
        this.materialize(); // non-target native assignments rotate by PLUS delta
        this.changed();
    }

    clearNativeNavigation() {
        if (this._navigationSource) GLib.Source.remove(this._navigationSource);
        this._navigationSource = 0; this._nativeNavigation = null;
    }

    topologySnapshot(snapshot, fallback) {
        // Temporary fallback placement never cancels a live physical return home.
        // Authoritative logical obligations are applied at topology thaw.
        return snapshot;
    }

    captureLogicalState(snapshot = null, retainHomes = false) {
        if (!this.active) return null;
        this.groups = this.boundedGroups(this.groups, new Set(this.groups.filter(g => g.index >= 0)));
        const current = snapshot ?? this.ledger.capture(this.ledger.monitors());
        const windows = current.windows.flatMap(w => {
            const live = [...this.records.keys()].find(v => v.get_stable_sequence() === w.sequence);
            const record = this.records.get(live);
            if (!record) return [];
            const leased = this.dynamic && record.group.index < 0 && record.fallback?.index >= 0 &&
                record.fallbackSlotId && record.fallback.slots[record.fallbackSlot] === record.fallbackSlotId;
            return [{...w, monitor: record.group.spec, slot: record.slot,
                ...(retainHomes && record.returnHome ? {returnHome: {monitor: record.returnHome.group.spec,
                    slot: this.returnSlot(record.returnHome), slotId: record.returnHome.slotId}} : {}),
                ...(this.dynamic ? {slotId: record.group.slots[record.slot]} : {}),
                ...(leased ? {fallbackLease: {monitor: record.fallback.spec, slotId: record.fallbackSlotId}} : {})}];
        });
        return validateLogicalState(this.dynamic ? {version: 2, backend: 'dynamic-rotation',
            monitors: this.groups.map(g => ({spec: g.spec, slots: [...g.slots], selected: g.selected, nextId: g.nextId})), windows}
            : {version: 1, backend: 'fixed-rotation', count: this.count,
                monitors: this.groups.map(g => ({spec: g.spec, selected: g.selected})), windows});
    }

    mergeDynamicReferences(plan, localStates, updates, selections, savedLeases) {
        const occupied = new Map(), protectedIds = new Map(), references = new Map(), launches = new Map(), pending = new Map();
        for (const group of plan.groups) {
            const source = plan.sources.get(group) ?? group;
            const saved = localStates.get(group) ?? {slots: source.slots, selected: source.selected, nextId: source.nextId};
            localStates.set(group, {...saved, slots: [...saved.slots], nextId: Math.max(saved.nextId, source.nextId ?? 0)});
            occupied.set(group, new Set()); protectedIds.set(group, new Set());
        }
        const primary = plan.byIndex.get(this.primaryIndex()) ?? plan.byIndex.values().next().value;
        const fallbackFor = group => plan.mirrors.get(group) ?? (plan.assignments.has(group) ? null : primary);
        const leases = new Map();
        for (const [window, record] of plan.records) {
            const next = updates.get(window) ?? record;
            const source = plan.sources.get(record.group) ?? record.group;
            const id = updates.has(window) ? localStates.get(next.group).slots[next.slot] : source.slots[record.slot];
            if (!id) throw new Error('The profile plan lost an open window assignment.');
            references.set(window, {next, id}); occupied.get(next.group).add(id);
            if (next.returnHome) occupied.get(next.returnHome.group).add(next.returnHome.slotId);
            const fallback = fallbackFor(next.group);
            if (!fallback || fallback === next.group) continue;
            // A saved lease applies only to a matched live root on this very
            // fallback output. Older profiles can reuse a live lease if the
            // logical home ID also survived; never assume ordinal equality.
            const saved = savedLeases.get(window);
            const current = record.group === next.group && record.group.slots[record.slot] === id &&
                record.fallback === fallback && record.fallback.slots[record.fallbackSlot] === record.fallbackSlotId
                ? record.fallbackSlotId : null;
            const savedId = saved?.group === fallback ? saved.id : null, lease = savedId ?? current;
            if (!lease) continue;
            if (!leases.has(next.group)) leases.set(next.group, new Map());
            const groupLeases = leases.get(next.group);
            if (savedId || !groupLeases.has(id)) groupLeases.set(id, lease);
        }
        for (const [group, groupLeases] of leases)
            for (const id of groupLeases.values()) occupied.get(fallbackFor(group)).add(id);
        for (const launch of this._launches.values()) {
            const id = launch.group.slots[launch.slot]; if (!id) throw new Error('The profile plan lost a pending launch.');
            occupied.get(launch.group).add(id); launches.set(launch, id);
        }
        for (const [group, slot] of this._pendingSelections) {
            const id = group.slots[slot]; if (!id) throw new Error('The profile plan lost a queued input target.');
            protectedIds.get(group).add(id); pending.set(group, id);
        }
        for (const [group, state] of localStates) {
            const selectedId = state.slots[state.selected], roots = occupied.get(group), targets = protectedIds.get(group);
            const options = {nextId: state.nextId, protectedSlots: [...targets].map(id => state.slots.indexOf(id)).filter(i => i >= 0)};
            // Prune CLOSED saved roots before reserving space for unmatched LIVE
            // roots. A short old profile cannot truncate new homes, nor can36
            // unused saved ordinals falsely overflow a sparse valid merge.
            let next = dynamicSlots(state.slots, state.selected, [...roots].map(id => state.slots.indexOf(id)).filter(i => i >= 0), options);
            for (const id of new Set([...roots, ...targets])) if (!next.slots.includes(id)) {
                if (next.slots.length >= 36) throw new Error('This profile and the open windows require more than 36 workspaces. No changes were made.');
                next.slots.push(id);
            }
            next = dynamicSlots(next.slots, next.slots.indexOf(selectedId), [...roots].map(id => next.slots.indexOf(id)),
                {nextId: next.nextId, protectedSlots: [...targets].map(id => next.slots.indexOf(id))});
            localStates.set(group, {slots: next.slots, nextId: next.nextId, selected: next.selected}); selections.set(group, next.selected);
        }
        for (const [window, {next, id}] of references) {
            const lease = leases.get(next.group)?.get(id);
            const fallback = fallbackFor(next.group);
            updates.set(window, {...next, slot: localStates.get(next.group).slots.indexOf(id),
                fallback: lease ? fallback : null, fallbackSlot: lease ? localStates.get(fallback).slots.indexOf(lease) : null,
                fallbackSlotId: lease ?? null});
        }
        return {launchSlots: new Map([...launches].map(([launch, id]) => [launch, localStates.get(launch.group).slots.indexOf(id)])),
            pendingSlots: new Map([...pending].map(([group, id]) => [group, localStates.get(group).slots.indexOf(id)]))};
    }

    planLogicalState(state, snapshot = null, retainHomes = false, replay = null) {
        validateLogicalState(state);
        if (!this.dynamic && !retainHomes && (state.version !== 1 || state.count !== this.count))
            throw new Error('This profile requires dynamic workspaces or a matching legacy fixed count.');
        const translate = slot => this.dynamic ? slot : mod(slot, this.count);
        const plan = this.topologyPlan(), selections = new Map(), updates = new Map(), localStates = new Map();
        // A root born while frozen already reports the AFTER monitor index. Stage
        // it against this plan, not the BEFORE groups, without connecting signals
        // or growing live slots until the entire restore has passed validation.
        plan.records = new Map(this.records); plan.sources = new Map();
        for (const w of this.ledger._windows()) {
            if (plan.records.has(w)) continue;
            const group = plan.byIndex.get(w.get_monitor());
            if (!group) continue;
            const record = this.initialRecord(w, group);
            plan.records.set(w, record);
            if (this.dynamic && !group.slots[record.slot]) {
                if (!plan.sources.has(group)) plan.sources.set(group, {...group});
                this.localPolicy.ensureSlot(plan.sources.get(group), record.slot);
            }
        }
        const bindings = new Map(), claimed = new Set(), oldMonitors = new Map(), savedLeases = new Map();
        const mirrorKeys = new Set([...plan.mirrors.keys()].map(g => physicalKey(g.spec)));
        for (const saved of state.monitors) {
            let group = null;
            // The saved topology can prove duplicates even when only one sibling
            // is attached in a fresh controller. Never merge two saved homes or
            // recompute their bindings after detached groups have been appended.
            try {
                group = resolveMonitor(saved.spec, plan.groups, state.monitors, false, {proofOnly: mirrorKeys.has(physicalKey(saved.spec))});
            } catch { /* retain detached identity */ }
            if (claimed.has(group)) group = null;
            if (!group) { group = {spec: [...saved.spec], index: -1}; plan.groups.push(group); }
            const key = JSON.stringify(saved.spec);
            bindings.set(key, group); oldMonitors.set(key, saved); claimed.add(group);
            selections.set(group, translate(saved.selected));
            if (this.dynamic) localStates.set(group, state.version === 2
                ? {slots: [...saved.slots], nextId: saved.nextId, selected: saved.selected}
                : {slots: Array.from({length: state.count}, (_, i) => 's' + i), nextId: state.count, selected: saved.selected});
        }
        const find = spec => bindings.get(JSON.stringify(spec));
        const current = snapshot ?? this.ledger.capture(plan.monitors);
        const windows = new Map([...plan.records.keys()].map(w => [w.get_stable_sequence(), w]));
        for (const [saved, live] of matchWindows(state.windows, current.windows, retainHomes, replay)) {
            const window = windows.get(live.sequence), record = plan.records.get(window), group = find(saved.monitor);
            if (record && group) {
                let returnHome = null;
                if (retainHomes && saved.returnHome) {
                    const home = saved.returnHome, homeGroup = find(home.monitor), original = oldMonitors.get(JSON.stringify(home.monitor));
                    if (!homeGroup || !Number.isSafeInteger(home.slot) || home.slot < 0 ||
                        (state.version === 2 ? !original.slots[home.slot] || original.slots[home.slot] !== home.slotId : home.slot >= state.count))
                        throw new Error('Invalid pending return for an open window.');
                    const slot = translate(home.slot);
                    returnHome = {group: homeGroup, slot, slotId: localStates.get(homeGroup)?.slots[slot]};
                }
                updates.set(window, {...record, group, slot: translate(saved.slot), fallback: null,
                    returnHome, pinned: window.is_on_all_workspaces()});
                const lease = state.version === 2 && saved.session === live.session && saved.sequence === live.sequence ? saved.fallbackLease : null;
                if (lease) savedLeases.set(window, {group: find(lease.monitor), id: lease.slotId});
            }
        }
        // Supplement only unclaimed live roots that actually survived the
        // intervening profile. Dynamic homes are IDs, not saved ordinals.
        for (const [sequence, home] of replay?.returning ?? []) {
            const window = windows.get(sequence), record = plan.records.get(window), group = find(home.monitor);
            if (!record || !group || updates.has(window) || !plan.assignments.has(group) || plan.mirrors.has(group)) continue;
            const slot = this.dynamic ? localStates.get(group)?.slots.indexOf(home.slotId) : home.slot;
            if (!Number.isInteger(slot) || slot < 0 || (!this.dynamic && slot >= this.count)) continue;
            updates.set(window, {...record, group, slot, returnHome: null, pinned: window.is_on_all_workspaces()});
        }
        // Only matched profile rows supersede a live physical return. Dynamic
        // remapping below will also add updates for the unmatched roots.
        for (const window of updates.keys()) plan.newHomes.delete(window);
        const references = this.dynamic ? this.mergeDynamicReferences(plan, localStates, updates, selections, savedLeases) : {};
        plan.groups = this.boundedGroups(plan.groups, new Set(plan.assignments.keys()), updates, plan.records);
        return {...plan, selections, updates, localStates, ...references};
    }

    restoreLogicalState(state, snapshot = null, retainHomes = false, replay = null) {
        if (!state || !this.active) return;
        const plan = this.planLogicalState(state, snapshot, retainHomes, replay); // fail before changing live identities/selections
        this.clearDockChecks();
        this._placementIntents.clear();
        this.clearNativeNavigation();
        this.applyTopologyPlan(plan);
        if (this.dynamic) {
            for (const [group, state] of plan.localStates) if (this.groups.includes(group)) Object.assign(group, state);
            this.localPolicy.fallbacks.clear();
        }
        for (const [group, selected] of plan.selections) if (this.groups.includes(group)) group.selected = selected;
        for (const [window, next] of plan.updates) Object.assign(plan.records.get(window), next);
        for (const [launch, slot] of plan.launchSlots ?? []) launch.slot = slot;
        for (const [group, slot] of plan.pendingSlots ?? []) this._pendingSelections.set(group, slot);
        if (this.dynamic) {
            const required = Math.max(2, ...this.groups.map(group => this.localCount(group)));
            if (required > this.count) this.resizeCapacity(required);
        }
        for (const [w, record] of plan.records) if (!this.records.has(w)) this.track(w, record);
        if (retainHomes) this.reclaimReturnHomes();
        this.materialize(true);
    }

    queueMaterialize() {
        if (this._materializeSource) return;
        this._materializeSource = GLib.idle_add(GLib.PRIORITY_LOW, () => {
            this._materializeSource = 0;
            const reclaim = this._reclaimAgain; this._reclaimAgain = false;
            if (this.active && !this.frozen) { this.materialize(reclaim); this.flushPending(); }
            return GLib.SOURCE_REMOVE;
        });
    }

    cancelPending() {
        this.clearDockChecks();
        this._moveGrabs.clear();
        this.clearNativeNavigation();
        if (this._stepSource) GLib.Source.remove(this._stepSource);
        this._stepSource = 0;
        for (const w of [...this.activationSignals.keys()]) this.unwatchActivation(w);
        for (const w of [...this._launchFrames.keys()]) this.forgetLaunchFrame(w);
        if (this._materializeSource) GLib.Source.remove(this._materializeSource);
        this._materializeSource = 0; this._reclaimAgain = false;
        this._pendingSelections.clear(); this._desktopIntents.clear(); this._pendingActivation = null;
        this._placementIntents.clear();
        this._launches.clear();
        for (const key of ['_dynamicSource', '_launchExpirySource']) { if (this[key]) GLib.Source.remove(this[key]); this[key] = 0; }
        this._dynamicDeferred = false; this._nativeGestureTarget = null; this._nativeGestureGroup = null; this._nativeGestureSlots = null; this._nativeKeyTarget = null; this._nativeKeyDirection = null;
    }

    flushPending() {
        if (!this.active || this.frozen || this._materializing || this._desktopAnimation?.current ||
            (this._desktopIntents.size && Main.wm._workspaceAnimation?._switchData)) return;
        const pending = [...this._pendingSelections];
        this._drainingSelections = true;
        try {
            for (const [group, slot] of pending) {
                if (this._pendingSelections.get(group) !== slot) continue;
                this._pendingSelections.delete(group);
                const request = this._desktopIntents.get(group); this._desktopIntents.delete(group);
                if (group.index < 0) continue;
                // Profiles/topology may compact ordinals while frozen. Resolve
                // captured local identity again, never reuse an old numeric slot.
                const target = request && this.dynamic ? group.slots.indexOf(request.slotId) : slot;
                if (target < 0) continue;
                this.select(group.index, target, request);
                if (this._desktopAnimation?.current) break;
            }
        } finally { this._drainingSelections = false; }
        const activation = this._pendingActivation; this._pendingActivation = null;
        if (activation) this.activateWindow(...activation);
        this.queueDynamic();
    }

    root(window) {
        const seen = new Set();
        while (window?.get_transient_for() && !seen.has(window)) {
            seen.add(window); window = window.get_transient_for();
        }
        return window;
    }

    reveal(window) {
        const root = this.root(window), record = this.records.get(root);
        if (!this.active || !record || !root.get_workspace()) return false;
        if (this.frozen || this._materializing) return false;
        const scope = this._switcherActivation?.window === window ? this._switcherActivation : null;
        const currentHome = record.group.index >= 0 ? record.group : record.fallback;
        if (scope?.revealed && currentHome && currentHome.selected === this.effectiveSlot(record) &&
            root.get_workspace() === global.workspace_manager.get_active_workspace()) return true;
        // Overview may be only milliseconds into its opening transition. Destroy
        // its per-monitor preview transaction BEFORE rotating memberships; merely
        // hide() leaves unallocated/closing clones alive through another frame.
        if (Main.overview.visible) {
            Main.overview.hide();
            Main.overview._overview?.controls?._workspacesDisplay?.hide();
        }
        this.finishAnimation(); this.ensureFallbackLeases();
        const destination = record.group.index >= 0 ? record.group : record.fallback;
        if (!destination) return false;
        const slot = this.effectiveSlot(record), request = scope?.request;
        const desktop = request && request.slot === slot && !this.frozen && !Main.overview.visible &&
            JSON.stringify(request.spec) === JSON.stringify(destination.spec) &&
            JSON.stringify(this.ui?.monitorSpec(destination.index)) === JSON.stringify(destination.spec) &&
            (!this.dynamic || destination.slots[slot] === request.slotId) ? request : null;
        if (!root.is_on_all_workspaces()) this.select(destination.index, slot, desktop);
        else {
            this.materialize();
            // Pinned activation cancels the strip but skips select(), so resume
            // its queued steps on idle, after the native focus change.
            if (this._pendingSelections.size && !this._drainingSelections) this.queueMaterialize();
        }
        if (scope) { scope.revealed = true; scope.presentation = desktop ? this._desktopAnimation?.current : null; }
        return true;
    }

    activateWindow(window, timestamp = global.get_current_time()) {
        if (this.frozen || this._materializing) {
            this._pendingActivation = [window, timestamp]; if (!this.frozen) this.queueMaterialize(); return true;
        }
        if (!this.reveal(window)) return false;
        this.stats.activations++;
        // No workspace.activate_with_focus here: the local slot is materialized
        // onto the CURRENT native workspace before focus crosses the C boundary.
        const root = this.root(window);
        if (root.minimized) root.unminimize();
        if (window.minimized) window.unminimize();
        window.activate(timestamp || global.get_current_time());
        Main.overview.hide(); this.ui?.queue();
        return true;
    }

    expireLaunches() {
        let expired = false;
        for (const [id, value] of this._launches)
            if (value.expires < GLib.get_monotonic_time()) { this._launches.delete(id); expired = true; }
        if (expired) this.queueDynamic();
    }
    armLaunchExpiry() {
        if (!this.dynamic) return;
        if (this._launchExpirySource) GLib.Source.remove(this._launchExpirySource);
        this._launchExpirySource = 0;
        if (!this._launches.size) return;
        const next = Math.min(...[...this._launches.values()].map(launch => launch.expires));
        this._launchExpirySource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.ceil((next - GLib.get_monotonic_time()) / 1000) + 1), () => {
            this._launchExpirySource = 0; this.expireLaunches(); this.armLaunchExpiry(); return GLib.SOURCE_REMOVE;
        });
    }
    launch(app, index, spec = null, open = null, slot = null) {
        if (!this.active || this.frozen || !Number.isSafeInteger(index) || index < 0) return false;
        const group = spec ? this.findGroup(spec) : this.groups.find(g => g.index === index);
        if (!group || group.index < 0) return false;
        if (slot !== null && (!Number.isSafeInteger(slot) || slot < 0 || slot >= this.localCount(group))) return false;
        this.expireLaunches();
        if (this._launches.has(app.get_id()) || this._launches.size >= 32) return false;
        const launch = {group, slot: slot ?? group.selected};
        if (this.dynamic && !this.localPolicy.canFit({launch})) return false;
        // Bind identity and slot, NEVER a reusable monitor number. A late new
        // root may land on fallback while home is absent and reclaim on replug.
        // Snapshot before open(): tracker association (or controller tracking)
        // of an existing root can arrive late, but cannot consume a new-root lease.
        const existingRoots = new Set([...this.records.keys(), ...this.ledger._windows()].map(window => this.root(window)));
        this._launches.set(app.get_id(), {...launch, existingRoots, expires: GLib.get_monotonic_time() + 5000000});
        this.armLaunchExpiry(); this.queueDynamic();
        try { if (open) open(); else app.open_new_window(-1); }
        catch (error) { this._launches.delete(app.get_id()); this.armLaunchExpiry(); this.queueDynamic(); throw error; }
        return true;
    }

    claimLaunches() {
        if (!this.active || this.frozen || !this._launches.size) return;
        // A Wayland window-created signal can precede gtk_application_id/app
        // association. Retry at the tracker boundary, not with an arbitrary delay.
        for (const window of this.records.keys()) this.claimLaunch(window);
    }

    claimLaunch(window) {
        this.expireLaunches();
        if (!this._launches.size) return;
        const app = Shell.WindowTracker.get_default().get_window_app(window);
        const launch = this._launches.get(app?.get_id()), record = this.records.get(window);
        if (!launch || !record || launch.existingRoots.has(this.root(window))) return;
        this._launches.delete(app.get_id()); this.armLaunchExpiry();
        this._dockChecks.delete(window);
        record.group = launch.group; record.slot = launch.slot; record.fallback = null;
        this.localPolicy?.ensureSlot(launch.group, launch.slot);
        record.launching = this._launchFrames.has(window);
        this.materialize(true);
    }

    dropTargetContext(index) {
        const group = this.groups.find(g => g.index === index);
        if (!group) return null;
        const context = {group, index, spec: group.spec, policy: this.localPolicy};
        return this.dropTargetCurrent(context) ? context : null;
    }
    dropTargetCurrent(context) {
        if (!context) return false;
        const {group, index, spec, policy} = context;
        return this.active && this.dynamic && !this.frozen && !this.mutating && !this._materializing && !this._resizing &&
            !this._drainingSelections && !Main.overview.animationInProgress && !Main.wm._workspaceAnimation?._switchData &&
            !this._desktopAnimation?.current && !this._nativeNavigation && !this._nativeGestureGroup && !this._nativeKeyTarget &&
            policy === this.localPolicy && this.groups.includes(group) && group.index === index && index >= 0 &&
            group.spec === spec && JSON.stringify(this.ui?.monitorSpec(index)) === JSON.stringify(spec);
    }
    dropSourceContext(window) {
        const root = this.root(window), record = this.records.get(root);
        if (!record || !this.groups.includes(record.group) || record.launching || root.is_override_redirect() || root.get_window_type() !== Meta.WindowType.NORMAL) return null;
        const group = record.group.index >= 0 ? record.group : record.fallback;
        const target = group && this.dropTargetContext(group.index), workspace = root.get_workspace();
        if (!target || target.group !== group || !workspace || root.get_monitor() !== group.index) return null;
        const slot = this.effectiveSlot(record), pinned = root.is_on_all_workspaces();
        if (!group.slots[slot] || !record.group.slots[record.slot] ||
            (record.group.index < 0 && record.fallbackSlotId !== group.slots[slot]) ||
            (!pinned && workspace !== this.workspaceAt(nativeSlot(this._global, slot, group.selected, this.count)))) return null;
        return {window, root, record, target, workspace, pinned, home: record.group,
            homeId: record.group.slots[record.slot], effectiveId: group.slots[slot]};
    }
    dropSourceCurrent(context) {
        if (!context || !this.dropTargetCurrent(context.target)) return false;
        const {window, root, record, target, workspace, pinned, home, homeId, effectiveId} = context;
        return this.root(window) === root && this.records.get(root) === record && !record.launching &&
            !root.is_override_redirect() && root.get_window_type() === Meta.WindowType.NORMAL &&
            this.groups.includes(home) && record.group === home && home.slots[record.slot] === homeId &&
            (home.index >= 0 ? home : record.fallback) === target.group &&
            target.group.slots[this.effectiveSlot(record)] === effectiveId &&
            (home.index >= 0 || record.fallbackSlotId === effectiveId) &&
            root.get_monitor() === target.index && root.get_workspace() === workspace && root.is_on_all_workspaces() === pinned;
    }
    canDropApp(app) {
        return Boolean(app?.can_open_new_window() && !this._launches.has(app.get_id()) && this._launches.size < 32);
    }
    insertDrop(target, leftId, rightId, source, app = null, open = null, validate = null) {
        if (this._insertingDrop || !this.dropTargetCurrent(target) ||
            (source ? !this.dropSourceCurrent(source) : !this.canDropApp(app)) || (validate && !validate())) return null;
        const {group, index, spec} = target;
        let plan = this.localPolicy.planInsertion(group, leftId, rightId);
        if (!plan) return null;
        let reservationAttempted = false, published = false, materialized = false;
        this._insertingDrop = true;
        try {
            // Reserve REAL backing capacity first. Never insert a global native
            // workspace in the middle or spoof an index/MetaWorkspace identity.
            if (plan.capacity > this.count) {
                // An allocator can mutate K/G and then throw its postcondition.
                // Its finally publishes actual native state even without return.
                reservationAttempted = true; this.resizeCapacity(plan.capacity);
            }
            if (!this.dropTargetCurrent(target) || (source ? !this.dropSourceCurrent(source) : !this.canDropApp(app)) ||
                (validate && !validate())) return null;
            plan = this.localPolicy.planInsertion(group, leftId, rightId);
            if (!plan || plan.capacity > this.count) return null;
            this.localPolicy.commitInsertion(plan); published = true; this.markProjectionChanges(new Set([group]));
            if (source) {
                if (!this.assignWindowTarget(source.root, group, plan.slot)) return null;
            } else {
                // The existing launch lease owns delayed tracker/first-frame
                // placement, roots present BEFORE launch, expiry and fallbacks.
                const launch = () => {
                    const nativeIndex = this.workspaceAt(nativeSlot(this._global, plan.slot, group.selected, this.count)).index();
                    if (open) open(nativeIndex); else app.open_new_window(nativeIndex);
                };
                if (!this.launch(app, index, spec, launch, plan.slot)) return null;
            }
            if (!source) this.materialize(true, index, true);
            materialized = true; this.changed();
            return plan.id;
        } finally {
            try {
                // Native append emits synchronous signals. If that invalidated
                // the intent (or app launch failed), the larger K still changes
                // rotation. Remap survivors without physical reclaim; topology
                // owns this step while frozen. Never leave an old modulo alias.
                if (!materialized && (reservationAttempted || published) && this.active && !this.frozen && !this._resizing) {
                    this.materialize(false, null, true); this.rebuildOverview();
                }
            } catch (error) {
                // Same fail-stop policy as dynamic reconciliation. Even a
                // teardown failure must not leave broken mappings advertised active.
                try { this.stop(); }
                finally { this.active = false; this.failure = error.message; this.changed(); }
                throw error;
            } finally { this._insertingDrop = false; this.queueDynamic(); }
        }
    }

    windowMenuContext(window) {
        if (!this.active) return null;
        const root = this.root(window), record = this.records.get(root);
        const group = record?.group.index >= 0 ? record.group : record?.fallback;
        if (!record || !group || group.index < 0 ||
            root.get_monitor() !== group.index || !root.get_workspace() ||
            record.pinned || root.is_on_all_workspaces()) return null;
        return {root, record, group, index: group.index, spec: JSON.stringify(group.spec),
            sourceId: this.dynamic ? group.slots[this.effectiveSlot(record)] : this.effectiveSlot(record)};
    }
    moveFromWindowMenu(context, targetId, wrapped = false) {
        const {root, record, group, index, spec, sourceId} = context;
        const current = this.windowMenuContext(root), slot = this.dynamic ? group.slots.indexOf(targetId) : targetId;
        // An open native menu is a captured intent, not a reusable ordinal. A
        // different root home, removed target or changed physical role is stale.
        if (this.frozen || this._materializing || !current || current.record !== record ||
            current.group !== group || current.index !== index || current.spec !== spec ||
            current.sourceId !== sourceId || !Number.isSafeInteger(slot) || slot < 0 || slot >= this.localCount(group) || sourceId === targetId ||
            (wrapped && !this.settings.get_boolean('workspace-wraparound')) ||
            JSON.stringify(this.ui?.monitorSpec(index)) !== spec) return false;
        // Menu movement, unlike MOVE keys, does not follow or focus the root.
        return this.assignWindowTarget(root, group, slot);
    }
    installWindowMenuPolicy() {
        const owner = this;
        this.inputPatches.overrideMethod(WindowMenu.WindowMenu.prototype, '_buildMenu', original => function (window) {
            if (!owner.active || !owner.records.has(owner.root(window))) return original.call(this, window);
            const context = owner.windowMenuContext(window), group = context?.group;
            const labels = {LEFT: _('Move to Workspace Left'), RIGHT: _('Move to Workspace Right'),
                UP: _('Move to Workspace Up'), DOWN: _('Move to Workspace Down')};
            const nativeLabels = new Set(Object.values(labels));
            const descriptor = Object.getOwnPropertyDescriptor(this, 'addAction'), add = this.addAction;
            let inserted = false;
            // Keep the canonical native menu and all its unrelated actions. Only
            // its four backing-neighbor actions cross this local-domain boundary.
            this.addAction = function (label, callback) {
                if (!nativeLabels.has(label)) return add.call(this, label, callback);
                if (!inserted && context && !owner.frozen) {
                    const vertical = global.workspace_manager.layout_rows === -1;
                    const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
                    const slot = owner.dynamic ? group.slots.indexOf(context.sourceId) : context.sourceId;
                    for (const delta of [-1, 1]) {
                        const target = owner.relativeSlot(group, slot, delta);
                        if (target === slot) continue;
                        const targetId = owner.dynamic ? group.slots[target] : target;
                        const wrapped = slot + delta < 0 || slot + delta >= owner.localCount(group);
                        const direction = vertical ? (delta < 0 ? 'UP' : 'DOWN')
                            : (delta < 0) !== rtl ? 'LEFT' : 'RIGHT';
                        add.call(this, labels[direction], () => owner.moveFromWindowMenu(context, targetId, wrapped));
                    }
                }
                inserted = true; return null;
            };
            try { return original.call(this, window); }
            finally { if (descriptor) Object.defineProperty(this, 'addAction', descriptor); else delete this.addAction; }
        });
    }

    installActivationPolicy() {
        const owner = this;
        // Main.activateWindow (overview/window switcher) has already cached a
        // native workspace. Redirect THAT boundary, not get_workspace(), which
        // would corrupt native membership and reenter workspace signal handlers.
        this.patches.overrideMethod(Meta.Workspace.prototype, 'activate_with_focus', original => function (window, time) {
            if (owner.active && owner.records.has(owner.root(window))) {
                owner.activateWindow(window, time); return;
            }
            return original.call(this, window, time);
        });
        this.patches.overrideMethod(Shell.App.prototype, 'activate_window', original => function (window, time) {
            const target = window ?? this.get_windows()[0];
            if (target && owner.active && owner.records.has(owner.root(target))) {
                owner.activateWindow(target, time); return;
            }
            return original.call(this, window, time);
        });
        for (const method of ['activate', 'activate_full']) {
            this.patches.overrideMethod(Shell.App.prototype, method, original => function (...args) {
                const target = this.get_windows()[0];
                if (target && owner.active && owner.records.has(owner.root(target))) {
                    owner.activateWindow(target, method === 'activate_full' ? args[1] : undefined); return;
                }
                return original.apply(this, args);
            });
        }
    }

    rebuildOverview(index = null) {
        if (this._projectionAll || [...(this._projectionDirty ?? [])].some(dirty => dirty !== index)) index = null;
        this._projectionAll = false; this._projectionDirty?.clear();
        this.ui?.overview?.refresh(index);
    }

    finishAnimation() {
        this._desktopAnimation?.cancel();
        const animation = Main.wm._workspaceAnimation;
        if (this.active && animation?._switchData) {
            animation._finishWorkspaceSwitch(animation._switchData);
            Main.wm._switchWorkspaceDone();
            animation._swipeTracker.enabled = !Main.overview.visible;
        }
    }

    installWorkspaceKeyPolicy() {
        const animation = Main.wm._workspaceAnimation;
        const owner = this;
        if (typeof Main.wm.actionMoveWorkspace === 'function') {
            const moveWorkspace = Main.wm.actionMoveWorkspace.bind(Main.wm);
            this.inputPatches.overrideMethod(Main.wm, 'actionMoveWorkspace', original => function (workspace) {
                const target = owner.nativeWorkspaceKeyTarget();
                return target ? owner.dispatchNativeWorkspaceTarget(target, () => original.call(this, target.workspace)) : original.call(this, workspace);
            });
            this.inputPatches.overrideMethod(Main.wm, 'actionMoveWindow', original => function (window, workspace) {
                const target = owner.nativeWorkspaceKeyTarget(window);
                if (!target) return original.call(this, window, workspace);
                if (target.invalid || owner.frozen || owner._materializing) return;
                // Admission and stock follow form ONE input transaction. Filling
                // the tail must not prune/reuse its ordinal between the two.
                const previous = owner._nativeMoveTarget; owner._nativeMoveTarget = target;
                try {
                    if (!owner.assignWindowTarget(window, target.group, target.slot)) return;
                    if (target.record?.pinned) {
                        if (target.group.index === owner.primaryIndex()) owner.dispatchNativeWorkspaceTarget(target, () => moveWorkspace(target.workspace));
                        else owner.select(target.group.index, target.slot);
                        owner.materialize(); return owner.activateWindow(window);
                    }
                    return owner.dispatchNativeWorkspaceTarget(target, () => original.call(this, window, target.workspace));
                } finally {
                    owner._nativeMoveTarget = previous; owner.queueDynamic();
                    if (!animation._switchData && animation.movingWindow === window) animation.movingWindow = null;
                }
            });
            this.inputPatches.overrideMethod(animation, 'animateSwitch', original => function (from, to, direction, onComplete) {
                return original.call(this, from, to, owner._nativeKeyDirection ?? direction, onComplete);
            });
        }
    }

    installAnimationPolicy() {
        const animation = Main.wm._workspaceAnimation;
        if (!animation || typeof animation._prepareWorkspaceSwitch !== 'function')
            throw new Error('Unsupported GNOME workspace animation API.');
        const owner = this;
        this.patches.overrideMethod(animation, '_prepareWorkspaceSwitch', original => function (...args) {
            owner._desktopAnimation?.cancel();
            const group = owner.groups.find(g => g.index === global.display.get_primary_monitor());
            // The local touchpad strip never calls this function. Stock pan,
            // scroll and explicit tracker signals keep the finite primary domain.
            const localGesture = !args[0] && !this._switchData && group;
            if (localGesture) args[0] = Array.from({length: owner.localCount(group)}, (_id, slot) => nativeSlot(owner._global, slot, group.selected, owner.count));
            original.apply(this, args);
            if (!owner.active || !this._switchData) return;
            // Leave primary intact: GNOME50's completion callback relies on it.
            // Destroy non-target clone groups BEFORE a frame; real windows stay stationary.
            const primary = global.display.get_primary_monitor();
            this._switchData.monitors = this._switchData.monitors.filter(group => {
                if (group.index === primary) return true;
                group.destroy();
                return false;
            });
            if (localGesture) {
                owner._nativeGestureGroup = this._switchData.monitors[0];
                owner._nativeGestureSlots = args[0].map((index, slot) => ({workspace: global.workspace_manager.get_workspace_by_index(index), slot, slotId: group.slots?.[slot], group}));
            }
        });
        // Stock begin is pre-bound and can receive a secondary index, but the
        // stock completion above retains only the primary group. Local
        // touchpad tracking uses its own physical leaf, never this lookup.
        this.patches.overrideMethod(animation, '_findMonitorGroup', original => function (monitor) {
            return original.call(this, owner.active ? global.display.get_primary_monitor() : monitor);
        });
        this.patches.overrideMethod(WorkspaceAnimation.MonitorGroup.prototype, 'findClosestWorkspace', original => function (...args) {
            const workspace = original.apply(this, args);
            if (this === owner._nativeGestureGroup && animation._switchData?.gestureActivated)
                owner._nativeGestureTarget = owner._nativeGestureSlots.find(slot => slot.workspace === workspace) ?? null;
            return workspace;
        });
        if (typeof animation._finishWorkspaceSwitch === 'function')
            this.patches.overrideMethod(animation, '_finishWorkspaceSwitch', original => function (...args) {
                owner._nativeGestureGroup = null; owner._nativeGestureSlots = null; owner._nativeGestureTarget = null;
                const result = original.apply(this, args);
                if (owner._pendingSelections.size) owner.queueMaterialize();
                owner.queueDynamic(); return result;
            });
    }

    destroy() {
        this.cleanup(() => this.stop());
        for (const [o, id] of this.signals.splice(0)) this.cleanup(() => o.disconnect(id));
        for (const w of [...this.records.keys()]) this.cleanup(() => this.untrack(w));
        this.groups = []; this.mirrors.clear();
    }
}
