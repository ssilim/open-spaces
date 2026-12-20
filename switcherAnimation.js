import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Approved Alt+Tab-only focus presentation. A timeline owns NO real-actor
// transition: exact opacity writes are leased, external notify writers win.
export class SwitcherAnimation {
    constructor(controller) { this.controller = controller; this.current = null; this.enabled = true; }

    eligible(window, c) {
        return this.enabled && window && window !== global.display.focus_window &&
            St.Settings.get().enable_animations && !Main.sessionMode.isLocked &&
            !Main.overview.visible && !Main.overview.animationInProgress &&
            !Main.wm._workspaceAnimation?._switchData && !c?.frozen && !c?._materializing &&
            !c?._desktopAnimation?.current && !c?._nativeNavigation && !c?._pendingSelections?.size &&
            !c?._stepSource && !c?._navigationSource && !c?._drainingSelections && !window.minimized && !window.is_fullscreen() &&
            !window.is_on_all_workspaces() && !window.get_transient_for() &&
            !window.is_override_redirect() && window.get_window_type() === Meta.WindowType.NORMAL;
    }

    request(window, c) {
        if (!c?.active) return null;
        const record = c.records.get(window), group = record?.group, slot = record && c.effectiveSlot(record);
        if (!group || group.index < 0 || slot === group.selected || !Number.isSafeInteger(slot) ||
            slot < 0 || slot >= c.localCount(group) ||
            JSON.stringify(c.ui?.monitorSpec(group.index)) !== JSON.stringify(group.spec)) return null;
        return {spec: [...group.spec], slotId: c.dynamic ? group.slots[slot] : undefined,
            slot, direction: Math.sign(slot - group.selected)};
    }

    run(window, callback) {
        this.cancel();
        const c = this.controller();
        if (!this.eligible(window, c)) return callback();
        const request = this.request(window, c), actor = window.get_compositor_private();
        if (!actor || ['opacity', 'scale-x', 'scale-y', 'translation-x', 'translation-y'].some(p => actor.get_transition(p))) return callback();
        // A parked managed root needs the existing native strip, not a focus
        // fade or a requirement that its currently hidden buffer be painted.
        if (!request && (window.get_workspace() !== global.workspace_manager.get_active_workspace() ||
            !actor.visible || !actor.has_allocation() || !actor.get_paint_visibility() ||
            !Number.isInteger(actor.opacity) || actor.opacity <= 0 ||
            ['opacity', 'scale-x', 'scale-y', 'translation-x', 'translation-y'].some(p => actor.get_transition(p))))
            return callback();
        const tx = {window, actor, c, kind: request ? 'cross' : 'fade', signals: [], timeline: null,
            original: actor.opacity, last: actor.opacity, writing: false, dead: false, activating: true, strip: null};
        this.current = tx;
        const on = (object, name, fn) => tx.signals.push([object, object.connect(name, fn)]);
        const scope = request ? {window, request, revealed: false, presentation: null} : null;
        tx.scope = scope;
        const previous = c?._switcherActivation;
        try {
            on(window, 'unmanaged', () => this.finish(tx));
            for (const name of ['notify::minimized', 'notify::fullscreen', 'notify::on-all-workspaces'])
                on(window, name, () => { if (window.minimized || window.is_fullscreen() || window.is_on_all_workspaces()) this.finish(tx); });
            const manager = global.backend?.get_monitor_manager();
            if (manager) on(manager, 'monitors-changing', () => this.finish(tx, true, false));
            on(actor, 'destroy', () => { tx.dead = true; this.finish(tx, false); });
            on(Main.overview, 'showing', () => this.finish(tx));
            on(Main.sessionMode, 'updated', () => { if (Main.sessionMode.isLocked) this.finish(tx); });
            on(St.Settings.get(), 'notify::enable-animations', () => { if (!St.Settings.get().enable_animations) this.finish(tx); });
            on(global.display, 'notify::focus-window', () => {
                if (!tx.activating && global.display.focus_window !== window) this.finish(tx);
            });
            if (tx.kind === 'fade') {
                on(actor, 'notify::opacity', () => { if (!tx.writing) this.finish(tx, false); });
                this.write(tx, 0);
            }
            if (scope) c._switcherActivation = scope;
            const result = callback(); // native MRU/activation/return ordering stays intact
            tx.activating = false;
            if (this.current !== tx) return result;
            if (global.display.focus_window !== window || window.get_compositor_private() !== actor) { this.finish(tx); return result; }
            if (scope) {
                tx.strip = scope.presentation;
                if (!tx.strip || c._desktopAnimation?.current !== tx.strip) this.finish(tx);
                else on(tx.strip.actor, 'destroy', () => this.finish(tx));
            } else {
                // Match the native local-workspace presentation interval. At 140ms a
                // slow first paint can consume nearly the whole appearance on three views.
                tx.timeline = new Clutter.Timeline({duration: 250, actor});
                tx.timeline.set_progress_mode(Clutter.AnimationMode.EASE_OUT_QUAD);
                on(tx.timeline, 'new-frame', () => {
                    if (this.current !== tx) return;
                    if (c?.frozen || c?._materializing || !St.Settings.get().enable_animations ||
                        window.get_workspace() !== global.workspace_manager.get_active_workspace()) { this.finish(tx); return; }
                    if (actor.opacity !== tx.last || actor.get_transition('opacity')) { this.finish(tx, false); return; }
                    this.write(tx, Math.round(tx.original * tx.timeline.get_progress()));
                });
                on(tx.timeline, 'completed', () => this.finish(tx));
                tx.timeline.start();
            }
            return result;
        } catch (error) { this.finish(tx); throw error; }
        finally { if (scope && c._switcherActivation === scope) {
            if (previous === undefined) delete c._switcherActivation; else c._switcherActivation = previous;
        } }
    }

    write(tx, value) {
        tx.last = value; tx.writing = true;
        try { tx.actor.opacity = value; } finally { tx.writing = false; }
    }

    finish(tx, restore = true, resumeInput = true) {
        if (!tx || this.current !== tx) return;
        this.current = null; // disconnect/stop/destroy can synchronously reenter
        for (const [object, id] of tx.signals) object.disconnect(id);
        tx.signals = [];
        tx.timeline?.stop();
        if (tx.kind === 'cross') {
            const strip = tx.strip ?? tx.scope?.presentation;
            const c = tx.c;
            if (strip && c._desktopAnimation?.current === strip) {
                c._desktopAnimation.cancel();
                // Cancel has no completion callback. Resume the admitted input
                // on idle, not while the new popup/activation is being set up.
                if (resumeInput && c.active && !c.frozen && (c._pendingSelections.size || c._pendingActivation))
                    c.queueMaterialize();
            }
        } else if (restore && !tx.dead && tx.actor.opacity === tx.last && !tx.actor.get_transition('opacity'))
            this.write(tx, tx.original);
    }

    cancel(resumeInput = true) { this.finish(this.current, true, resumeInput); }
    destroy() { this.enabled = false; this.cancel(false); }
}
