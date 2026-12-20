import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';
import {BackgroundManager} from 'resource:///org/gnome/shell/ui/background.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import {nativeSlot} from './workspaceModel.js';

// Reuse the installed native strip/background/window/sticky components, not a
// copied renderer or the global controller's primary-only completion callback.
// The real backing rotation commits synchronously beneath this one output's
// native clone strip. Other real windows, trackers and native switch data stay
// untouched; no modal grab or screenshot/visibility ownership is introduced.
const LocalMonitorGroup = GObject.registerClass(class OpenSpacesDesktopMonitorGroup extends WorkspaceAnimation.MonitorGroup {
    _init(monitor, ...args) {
        super._init(monitor, ...args);
        // A clone of the real desktop background inherits Mutter's occlusion
        // holes behind windows. Use Shell's shared wallpaper cache with a fresh
        // actor, independent of desktop culling, in monitor-local coordinates instead.
        const backdrop = new Meta.BackgroundGroup();
        this.insert_child_below(backdrop, this._container);
        const manager = new BackgroundManager({container: backdrop, monitorIndex: monitor.index, controlPosition: false});
        this.connect('destroy', () => manager.destroy());

        // Blur my Shell uses the same wallpaper pipeline for Overview and the
        // global switch. Its switch group is detached during a local gesture.
        // Mirror only the stage-backed wallpaper; do not activate global hooks,
        // reparent third-party actors or clone real windows. A disappearing
        // source leaves the native wallpaper in place, including mid-swipe.
        const blur = global.blur_my_shell?._overview_blur;
        const source = blur?.enabled && blur.overview_background_managers?.[monitor.index]?._bms_pipeline?.actor;
        if (source instanceof St.Widget && source.get_stage() === global.stage &&
            source.get_parent() === blur.overview_background_group) {
            const clone = new Clutter.Clone({source, width: monitor.width, height: monitor.height});
            this.insert_child_below(clone, this._container);
        }
    }

    vfunc_style_changed() {
        super.vfunc_style_changed();
        // Unlike a global workspace switch, a local swipe keeps the real
        // windows mapped underneath. Keep the fallback below both
        // wallpaper layers in case a new image has not loaded yet.
        if (this.get_theme_node().get_background_color().alpha < 255)
            this.set_background_color(new Cogl.Color({red: 46, green: 46, blue: 51, alpha: 255}));
        else if (this.background_color_set)
            this.set_background_color(null);
    }

    bind_property_full(source, target, destination, ...args) {
        // Native primary progress otherwise drives Main's bidirectionally shared
        // global workspace adjustment. Local rotation never changes that global
        // workspace. Suppress this ONE constructor binding, not native geometry
        // or the adjustment's lifetime/capacity binding; delegate every other call.
        if (source === 'progress' && target === this._workspacesAdjustment && destination === 'value') {
            this._openSpacesLocalProgressBridge = true;
            return null;
        }
        return super.bind_property_full(source, target, destination, ...args);
    }
});

// Shell 51 TouchpadState is private. _interrupt() resets SwipeTracker but not
// its still-held recognizer. IGNORED is cleared by the next physical BEGIN.
const PAD_HANDLING = 2, PAD_IGNORED = 3;

export class DesktopWorkspaceAnimation {
    constructor(owner) { this.owner = owner; this.current = null; }

    prepare(group, target, request) {
        const c = this.owner;
        if (this.current || !c.active || c.frozen || Main.sessionMode.isLocked || Main.overview.visible || Main.overview.animationInProgress ||
            !St.Settings.get().enable_animations || target === group.selected ||
            group.index < 0 || JSON.stringify(c.ui?.monitorSpec(group.index)) !== JSON.stringify(group.spec) ||
            JSON.stringify(request.spec) !== JSON.stringify(group.spec) ||
            (c.dynamic && group.slots[target] !== request.slotId)) return null;
        const monitor = Main.layoutManager.monitors.find(m => m.index === group.index);
        if (!monitor) return null;
        const from = c.workspaceAt(c._global);
        const to = c.workspaceAt(nativeSlot(c._global, target, group.selected, c.count));
        if (!from || !to || from === to) return null;
        // Coalesced input can end with a reversal that doesn't cross its
        // starting slot. For bounded navigation, animate the actual endpoints.
        const direction = request.bounded ? Math.sign(target - group.selected) : request.direction;
        const indices = direction < 0 ? [to.index(), from.index()] : [from.index(), to.index()];
        return this.createStrip(monitor, indices, {group, spec: [...group.spec], from, to, targetId: c.dynamic ? request.slotId : target,
            actor: null, unredirect: false, signals: []});
    }

    createStrip(monitor, indices, tx) {
        const c = this.owner, {group, from} = tx;
        this.current = tx;
        try {
            tx.actor = new LocalMonitorGroup(monitor, indices, null);
            if (monitor.index === Main.layoutManager.primaryIndex && !tx.actor._openSpacesLocalProgressBridge)
                throw new Error('Unsupported GNOME primary monitor progress binding.');
            // Native intersection includes a foreign straddling family. Its
            // currently visible portion must stay stationary, not slide with
            // this home's source/destination or vanish behind the background.
            // Use the SAME native sticky group/clone lifecycle; real actors and
            // all foreign backing assignments remain completely untouched.
            const sticky = tx.actor.get_children().find(child => child._windowRecords && child.workspace === null);
            if (!sticky) throw new Error('Unsupported GNOME stationary workspace group.');
            for (const child of tx.actor._workspaceGroups) {
                child._windowRecords = child._windowRecords.filter(record => {
                    const window = record.windowActor.meta_window, root = c.root(window), member = c.records.get(root);
                    const home = member ? (member.group.index >= 0 ? member.group : member.fallback) : null;
                    if (home ? home === group : window.get_monitor() === group.index) return true;
                    // The native clone tracks notify::minimized, including a
                    // restore while the strip still covers this intersection.
                    if (window.get_workspace() === from &&
                        !sticky._windowRecords.some(r => r.windowActor === record.windowActor))
                        sticky.add_child(sticky._createClone(record.windowActor));
                    record.windowActor.disconnectObject(child); window.disconnectObject(child);
                    record.clone.destroy(); return false;
                });
            }
            sticky._syncStacking();
            tx.actor.progress = tx.actor.getWorkspaceProgress(from);
            tx.start = tx.actor.progress;
            if (tx.to) tx.end = tx.actor.getWorkspaceProgress(tx.to);
            // No global workspace switch/update is requested. The controller
            // keeps native dynamic workspaces OFF and dynamicBusy() protects
            // this local strip/captured IDs; do not borrow a global WM tracker
            // block (and make unrelated native input look transaction-blocked).
            global.compositor.disable_unredirect(); tx.unredirect = true;
            Main.uiGroup.insert_child_above(tx.actor, global.window_group);
            tx.signals.push([Main.overview, Main.overview.connect('showing', () => { this.cancel(); c.flushPending(); })]);
            tx.signals.push([Main.sessionMode, Main.sessionMode.connect('updated', () => {
                if (Main.sessionMode.isLocked) { this.cancel(); c.flushPending(); }
            })]);
            // The raw recognizer can stop receiving updates as soon as some
            // other UI grabs the stage. Do not strand our ungrabbed strip.
            if (tx.tracker) tx.signals.push([global.stage, global.stage.connect('notify::is-grabbed', () => {
                if (global.stage.is_grabbed) this.cancel();
            })]);
            return tx;
        } catch (error) { this.finish(tx, false); throw error; }
    }

    // WorkspaceAnimation's tracker merges three devices, and its controller
    // listeners are already bound. Only the touchpad recognizer emits these
    // lower signals *inside* a raw TOUCHPAD_SWIPE. Pan, smooth scroll and
    // ordinary tracker.emit() must still reach the original primary controller.
    leaseSwipe(tracker) {
        const producer = tracker._touchpadGesture;
        const methods = {begin: 'beginSwipe', update: 'updateSwipe', end: 'endSwipe'};
        const ids = Object.fromEntries(Object.keys(methods).map(signal => {
            const id = GObject.signal_handler_find(tracker, {signalId: signal});
            if (!id) throw new Error('Native desktop SwipeTracker handler missing: ' + signal);
            return [signal, id];
        }));
        const c = this.swipeControl = {tracker, producer, methods: [], signals: [], orientation: tracker.orientation};
        const patch = (object, key, wrap) => {
            const original = object?.[key];
            if (typeof original !== 'function') throw new Error('Native desktop swipe method missing: ' + key);
            const descriptor = Object.getOwnPropertyDescriptor(object, key), replacement = wrap(original);
            Object.defineProperty(object, key, descriptor && 'value' in descriptor ? {...descriptor, value: replacement} :
                {value: replacement, writable: true, configurable: true});
            c.methods.push({object, key, descriptor, replacement});
        };
        // Block only the stock listener for this synchronous dispatch, not
        // other observers or the time between packets. Blocks are balanced even
        // when _interrupt emits end before resetting, or teardown is reentrant.
        const route = (signal, sequence, dispatch) => {
            const previous = c.dispatch;
            tracker.block_signal_handler(ids[signal]);
            c.dispatch = {signal, sequence};
            try { return dispatch(); }
            finally { c.dispatch = previous; tracker.unblock_signal_handler(ids[signal]); }
        };
        const owns = sequence => sequence?.points && tracker._snapPoints === sequence.points;
        const hasStrip = sequence => owns(sequence) && this.current?.points === sequence.points;
        const cancelOwned = () => { if (hasStrip(c.sequence)) this.cancel(); };
        const updateOrientation = () => {
            if (this.current?.tracker === tracker) this.cancel();
            if (tracker._snapPoints.length) return; // do not change a live stock pan/scroll
            c.applied = global.workspace_manager.layout_rows === -1 ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
            tracker.orientation = c.applied;
        };
        try {
            for (const [signal, method] of Object.entries(methods)) {
                c.signals.push(tracker.connect(signal, (...args) => {
                    const scope = c.dispatch;
                    if (scope?.signal !== signal) return;
                    if (signal === 'begin') scope.sequence.points = this.beginSwipe(...args)?.points;
                    else if (this.current?.points === scope.sequence.points) this[method](...args);
                }));
            }
            // The stage callback and each native producer->tracker listener stay
            // untouched. Shell 51.1's _handleEvent dynamically calls this one
            // producer's emit. Never replace tracker.emit or add a stage receiver.
            patch(producer, 'emit', original => function (signal, ...args) {
                if (c.released) return original.call(this, signal, ...args);
                const event = Clutter.get_current_event();
                if (event?.type() !== Clutter.EventType.TOUCHPAD_SWIPE || !Object.hasOwn(methods, signal))
                    return original.call(this, signal, ...args);
                let sequence = c.sequence;
                if (signal === 'begin') {
                    cancelOwned();
                    // Only a begin from THIS raw recognizer can mint this token.
                    // Capture the actual event point; the native 1x1-rect lookup
                    // otherwise returns primary for a gap. (0,0) can be valid.
                    const [, x, y] = args, [ex, ey] = event.get_coords(), phase = event.get_gesture_phase();
                    const monitor = [Clutter.TouchpadGesturePhase.BEGIN, Clutter.TouchpadGesturePhase.UPDATE].includes(phase) &&
                        event.get_touchpad_gesture_finger_count() >= 3 && x === ex && y === ey && Number.isFinite(x) && Number.isFinite(y) &&
                        Main.layoutManager.monitors.find(m => m.x <= x && x < m.x + m.width && m.y <= y && y < m.y + m.height);
                    sequence = c.sequence = {monitor};
                    // A rejected stream never falls back to primary, or feeds
                    // its tail into a pre-existing, unrelated stock transaction.
                    if (!monitor || tracker._snapPoints.length) return;
                } else if (!sequence) {
                    // Installed mid stock drag: leave its original completion alone.
                    return original.call(this, signal, ...args);
                }
                try {
                    if (signal !== 'begin' && !hasStrip(sequence)) return;
                    // The recognizer collapses END and CANCEL. Reuse the native
                    // tracker cancellation flag *before* its projection/duration.
                    if (signal === 'end' && event.get_gesture_phase() === Clutter.TouchpadGesturePhase.CANCEL)
                        tracker._cancelled = true;
                    return route(signal, sequence, () => original.call(this, signal, ...args));
                } finally { if (signal === 'end' && c.sequence === sequence) c.sequence = null; }
            });
            // A different producer may begin before the old pad sends END.
            // Retire only our confirmed points; its remaining raw packets are
            // discarded by the token above, not applied to the new stock drag.
            patch(tracker, '_beginGesture', original => (...args) => {
                if (!c.dispatch) cancelOwned();
                return original.apply(tracker, args);
            });
            patch(tracker, '_interrupt', original => (...args) => owns(c.sequence)
                ? route('end', c.sequence, () => original.apply(tracker, args)) : original.apply(tracker, args));
            patch(tracker, '_reset', original => (...args) => {
                // Ordinary native END resets before emitting; interrupt resets
                // after emitting. Only a reset outside our dispatch abandons it.
                const abandoned = !c.dispatch && hasStrip(c.sequence) ? this.current : null;
                try { return original.apply(tracker, args); }
                finally { if (abandoned) this.finish(abandoned, false); }
            });
            c.layoutSignal = global.workspace_manager.connect('notify::layout-rows', updateOrientation);
            updateOrientation();
        } catch (error) { this.releaseSwipe(); throw error; }
    }

    releaseSwipe() {
        const c = this.swipeControl;
        if (!c) return;
        try { if (this.current?.tracker === c.tracker) this.cancel(); }
        finally {
            // No method or blocked handler survives release. If our physical
            // fingers are STILL down, ignore just that retired recognizer tail:
            // its later END must not finish a new, already-confirmed stock pan.
            const pad = c.producer;
            if (c.sequence?.points && pad._state === PAD_HANDLING) pad._state = PAD_IGNORED;
            c.released = true; c.sequence = null; this.swipeControl = null;
            if (c.layoutSignal) global.workspace_manager.disconnect(c.layoutSignal);
            if (!c.tracker._snapPoints.length && c.tracker.orientation === c.applied) c.tracker.orientation = c.orientation;
            for (const id of c.signals) c.tracker.disconnect(id);
            for (const {object, key, descriptor, replacement} of c.methods.reverse()) {
                if (object[key] !== replacement) continue;
                if (descriptor) Object.defineProperty(object, key, descriptor);
                else delete object[key];
            }
        }
    }

    swipeCurrent(tx) {
        const c = this.owner;
        return this.current === tx && c.active && !c.frozen && !Main.sessionMode.isLocked &&
            !Main.overview.visible && !Main.overview.animationInProgress && Main.actionMode === Shell.ActionMode.NORMAL &&
            tx.index === tx.group.index && Main.layoutManager.monitors[tx.index] === tx.monitor &&
            tx.group.selected === tx.selected && c.workspaceAt(c._global) === tx.from;
    }

    beginSwipe(tracker, index) {
        const c = this.owner, control = this.swipeControl, monitor = control?.dispatch?.sequence.monitor;
        if (!monitor || control.tracker !== tracker || control.dispatch.signal !== 'begin' || Main.layoutManager.monitors[index] !== monitor) return;
        if (!c.active || c.frozen || c._materializing || Main.sessionMode.isLocked || Main.overview.visible ||
            Main.overview.animationInProgress || Main.actionMode !== Shell.ActionMode.NORMAL || global.stage.is_grabbed || Main.wm._workspaceAnimation._switchData) return;
        // Shell derives the begin index from recognized event coords, not focus,
        // primary role or a pointer sample taken later in the gesture.
        const group = c.groups.find(g => g.index === index);
        if (!group || JSON.stringify(c.ui?.monitorSpec(index)) !== JSON.stringify(group.spec)) return;
        let tx = this.current;
        if (tx?.tracker === tracker && tx.group === group && this.swipeCurrent(tx)) {
            // Re-grab the native strip AT its actual fractional progress. Retire
            // the previous callback token before stopping its transition.
            tx.settle = null;
            tx.actor.remove_transition('progress');
        } else {
            if (tx) this.cancel();
            const count = c.localCount(group);
            if (count < 2 || c._pendingSelections.size) { c.flushPending(); return; }
            const slots = Array.from({length: count}, (_, slot) => c.dynamic ? group.slots[slot] : slot);
            const indices = slots.map((_, slot) => nativeSlot(c._global, slot, group.selected, c.count));
            tx = this.createStrip(monitor, indices, {tracker, monitor, index, group, spec: [...group.spec],
                selected: group.selected, slotFor: new Map(indices.map((i, n) => [c.workspaceAt(i), slots[n]])),
                from: c.workspaceAt(c._global), actor: null, signals: []});
        }
        tx.points = tx.actor.getSnapPoints();
        const cancelWs = tx.actor.findClosestWorkspace(tx.actor.progress);
        tx.cancelProgress = tx.actor.getWorkspaceProgress(cancelWs);
        tracker.confirmSwipe(tx.actor.baseDistance, tx.points, tx.actor.progress, tx.cancelProgress);
        return tx;
    }

    updateSwipe(tracker, progress) {
        const tx = this.current;
        if (tx?.tracker !== tracker || tx.settle) return;
        if (!this.swipeCurrent(tx)) { this.cancel(); return; }
        // Native tracker owns direction, velocity, RTL and per-swipe bounds;
        // native MonitorGroup translates that progress into signed pixels.
        tx.actor.progress = Math.max(tx.points[0], Math.min(progress, tx.points.at(-1)));
    }

    // Wheel input can follow the released endpoint before the strip commits it.
    // Re-grabbing clears the settle token, including its destination identity.
    settlingSlot(group) {
        const tx = this.current, c = this.owner;
        if (!tx?.settle || tx.group !== group || !this.swipeCurrent(tx) ||
            JSON.stringify(c.ui?.monitorSpec(tx.index)) !== JSON.stringify(tx.spec)) return null;
        const slot = c.dynamic ? group.slots.indexOf(tx.settle.id) : tx.settle.id;
        return Number.isSafeInteger(slot) && slot >= 0 ? slot : null;
    }

    endSwipe(tracker, duration, endProgress) {
        const tx = this.current;
        if (tx?.tracker !== tracker || tx.settle) return;
        // Native interrupt emits end before resetting itself. Do not re-enter it
        // if the gesture's physical/mode context is already gone.
        if (!this.swipeCurrent(tx)) { this.finish(tx, false); return; }
        const ws = tx.actor.findClosestWorkspace(endProgress), end = tx.actor.getWorkspaceProgress(ws);
        const settle = tx.settle = {id: tx.slotFor.get(ws)};
        const complete = () => {
            if (this.current !== tx || tx.settle !== settle) return;
            try {
                const slot = this.settlingSlot(tx.group);
                if (slot !== null && slot !== tx.selected) this.owner.applySelection(tx.group, slot);
            } finally { this.finish(tx, true); }
        };
        tx.actor.ease_property('progress', end, {duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: complete, onStopped: done => {
                if (!done && this.current === tx && tx.settle === settle) this.finish(tx, true);
            }});
    }

    play(tx) {
        if (!tx || this.current !== tx) return;
        tx.actor.ease_property('progress', tx.end, {
            duration: WorkspaceAnimation.WINDOW_ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onComplete: () => this.finish(tx, true),
            onStopped: complete => { if (!complete) this.finish(tx, true); },
        });
    }

    finish(tx, drain) {
        if (!tx || this.current !== tx) return;
        this.current = null; // native cancellation/destruction can be synchronous
        for (const [object, id] of tx.signals) object.disconnect(id);
        tx.signals = [];
        try {
            if (tx.actor) { tx.actor.remove_all_transitions(); tx.actor.destroy(); }
        } finally {
            if (tx.unredirect) global.compositor.enable_unredirect();
            tx.unredirect = false;
        }
        if (drain && this.owner.active && !this.owner.frozen) this.owner.flushPending();
        this.owner.queueDynamic();
    }

    cancel() {
        const tx = this.current;
        this.finish(tx, false);
        // _interrupt emits end synchronously BEFORE resetting. Clear ownership
        // first; never interrupt a later/unrelated recognizer transaction.
        if (tx?.tracker && tx.points && tx.tracker._snapPoints === tx.points)
            tx.tracker._interrupt();
    }
}
