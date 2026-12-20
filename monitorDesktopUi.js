import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Panel from 'resource:///org/gnome/shell/ui/panel.js';
import {ScrollAccumulator} from './scrollModel.js';
import {NativeOverview} from './nativeOverview.js';
import {PanelMirrors, SupplementalHotCorners} from './panelMirrors.js';

// New secondary containers, ACTUAL native Activities/indicators and PanelMenu
// controls/theme/allocation. Never reparent primary or duplicate system providers.
const MonitorPanel = GObject.registerClass(class OpenSpacesPanel extends St.Widget {
    _init() {
        super._init({name: 'panel', reactive: true});
        this._leftBox = new St.BoxLayout({name: 'panelLeft'});
        this._centerBox = new St.BoxLayout({name: 'panelCenter'});
        this._rightBox = new St.BoxLayout({name: 'panelRight'});
        for (const box of [this._leftBox, this._centerBox, this._rightBox]) this.add_child(box);
    }
    vfunc_allocate(box) { Panel.Panel.prototype.vfunc_allocate.call(this, box); }
});
export class MonitorDesktopUi {
    constructor(controller) {
        this.controller = controller; this.bars = new Map(); this.signals = [];
        this.scroll = new ScrollAccumulator(); this.queuedNativeInput = 0; this.menuLeases = new Map();
        try {
            this.panelMirrors = new PanelMirrors(this);
            this.corners = new SupplementalHotCorners(this);
            this.overview = new NativeOverview(controller, this);
            this._connect(global.stage, 'captured-event', (_stage, event) => this.onEvent(event));
            this._connect(Shell.WindowTracker.get_default(), 'tracked-windows-changed', () => this.queue());
            this._connect(global.display, 'in-fullscreen-changed', () => this.visibility());
            this._connect(Main.overview, 'showing', () => this.refresh());
            this._connect(Main.overview, 'hidden', () => this.visibility());
            this._connect(Main.sessionMode, 'updated', () => this.visibility());
            const panel = Main.panel;
            this._connect(panel, 'notify::height', () => this.queue());
            // uiGroup can destroy the primary panel before secondary chrome
            // tears down this UI. The dying panel clears its own handlers.
            this._connect(panel, 'destroy', () => {
                this.signals = this.signals.filter(([object]) => object !== panel);
            });
            this.refresh();
        } catch (error) { this.destroy(); throw error; }
    }
    _connect(o, signal, cb) { this.signals.push([o, o.connect(signal, cb)]); }
    queue(index = null) {
        if (this.destroyed) return;
        this.dirtyIndices ??= new Set();
        if (index === null) this.dirtyAll = true; else this.dirtyIndices.add(index);
        if (this.pending) return;
        this.pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.pending = 0;
            const all = this.dirtyAll, indices = new Set(this.dirtyIndices); this.dirtyAll = false; this.dirtyIndices.clear();
            // Publish addressed outputs together: one current topology and
            // actor snapshot, without absorbing changes queued during refresh.
            if (all) this.refresh(); else if (indices.size) this.refresh(indices);
            return GLib.SOURCE_REMOVE;
        });
    }
    pointerMonitor(event = null) {
        const [x, y] = event ? event.get_coords() : global.get_pointer();
        return Main.layoutManager.monitors.find(m => x >= m.x && x < m.x + m.width &&
            y >= m.y && y < m.y + m.height)?.index ?? global.display.get_primary_monitor();
    }
    monitorSpec(index) {
        // MonitorManager publishes new physical roles before windows/groups settle.
        // Never let a queued old numeric index silently become a different display.
        const manager = global.backend.get_monitor_manager();
        const monitor = manager.get_monitors().find(m => m.is_active() &&
            manager.get_monitor_for_connector(m.get_connector()) === index);
        return monitor ? [monitor.get_connector(), monitor.get_vendor(), monitor.get_product(), monitor.get_serial()] : null;
    }
    onEvent(event) {
        if (this.destroyed || !this.controller.active || Main.sessionMode.isLocked ||
            event.type() !== Clutter.EventType.SCROLL) return Clutter.EVENT_PROPAGATE;
        const index = this.pointerMonitor(event);
        const source = event.get_source();
        const control = this.bars.get(index)?.control;
        const [x, y] = event.get_coords();
        const [cx, cy] = control?.get_transformed_position() ?? [-1, -1];
        const [cw, ch] = control?.get_transformed_size() ?? [0, 0];
        const picked = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
        const hitsControl = actor => actor && (actor === control || control.contains(actor));
        // Hidden chrome can retain its last allocation. Only use coordinates
        // when neither the live pick nor the event source is known.
        const overControl = control?.mapped && control.get_paint_visibility() &&
            (hitsControl(picked) || hitsControl(source) ||
                (!picked && !source && x >= cx && y >= cy && x < cx + cw && y < cy + ch));
        this.lastScroll = {index, coords: [x, y], control: [cx, cy, cw, ch], overlay: Main.overview.visible, state: event.get_state(), direction: event.get_scroll_direction(), overControl: Boolean(overControl)};
        // Native evdev delivers Mod4; some backends also supply virtual Super.
        const overWorkspace = Main.overview.visible && (this.overview?.ownsScroll(source, index) || this.overview?.ownsScroll(picked, index));
        Object.assign(this.lastScroll, {overWorkspace: Boolean(overWorkspace), picked: picked?.constructor?.name});
        if (!(event.get_state() & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK)) && !overControl && !overWorkspace)
            return Clutter.EVENT_PROPAGATE;
        if (event.get_state() & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK))
            this.suppressOverlay();
        const direction = event.get_scroll_direction();
        let discrete = 0, dx = 0, dy = 0;
        if ([Clutter.ScrollDirection.UP, Clutter.ScrollDirection.LEFT].includes(direction)) discrete = -1;
        if ([Clutter.ScrollDirection.DOWN, Clutter.ScrollDirection.RIGHT].includes(direction)) discrete = 1;
        if (direction === Clutter.ScrollDirection.SMOOTH) [dx, dy] = event.get_scroll_delta();
        const step = this.scroll.consume(index, discrete, dx, dy, event.get_time());
        Object.assign(this.lastScroll, {step, dx, dy});
        if (this.controller.frozen) this.queuedNativeInput++;
        if (step) this.controller.stepOn(index, step, this.monitorSpec(index), !Main.overview.visible);
        return Clutter.EVENT_STOP;
    }
    suppressOverlay() {
        // Mutter treats a lone Super RELEASE as overview even when the wheel
        // was handled by Shell chrome. Temporarily balance ONLY its existing
        // overlay signal handler; never rewrite overlay-key or animation settings.
        this.overlayDeadline = GLib.get_monotonic_time() + 5000000;
        if (!this.overlayHandler) {
            const id = GObject.signal_handler_find(global.display, {signalId: 'overlay-key'});
            if (id) { global.display.block_signal_handler(id); this.overlayHandler = id; }
        }
        if (this.overlayTimer || !this.overlayHandler) return;
        this.overlayTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
            const modifiers = global.get_pointer()[2];
            if ((modifiers & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK)) &&
                GLib.get_monotonic_time() < this.overlayDeadline) return GLib.SOURCE_CONTINUE;
            this.overlayTimer = 0; this.restoreOverlay(); return GLib.SOURCE_REMOVE;
        });
    }
    restoreOverlay() {
        if (this.overlayTimer) GLib.Source.remove(this.overlayTimer);
        this.overlayTimer = 0;
        if (this.overlayHandler) global.display.unblock_signal_handler(this.overlayHandler);
        this.overlayHandler = 0;
    }
    currentBar(bar) {
        // A numeric index/primary role can be reused by different hardware before
        // the next refresh. A stale actor may never dispatch to that old identity.
        return !this.destroyed && !bar.removing && this.bars.get(bar.index) === bar &&
            JSON.stringify(this.monitorSpec(bar.index)) === JSON.stringify(bar.spec);
    }
    makeBar(monitor) {
        const primary = monitor.index === global.display.get_primary_monitor();
        const bar = {primary, index: monitor.index, spec: [...monitor.spec]};
        if (primary) { bar.control = Main.panel.statusArea.activities; return bar; }
        const panel = new MonitorPanel();
        const NativeActivities = Main.panel.statusArea.activities.constructor;
        const control = new NativeActivities();
        panel._leftBox.add_child(control.container);
        this.overview.bindActivities(control, monitor.index);
        Object.assign(bar, {panel, control, clock: null, system: null, iconMirrors: new Map(), panelMirrors: new Map()});
        Main.layoutManager.addChrome(panel, {affectsStruts: true, trackFullscreen: true});
        panel.connect('destroy', () => {
            bar.panelDestroyed = true;
            if (!bar.removing && !this.destroyed) { this.shuttingDown = true; this.destroy(); }
        });
        return bar;
    }
    relaySpeakerScroll(bar, mirror, event, sprite, scrollSource, dx, dy) {
        const source = Main.panel.statusArea.quickSettings?._volumeOutput?._indicator, icon = mirror.icon;
        if (!this.currentBar(bar) || this.controller.frozen || !this.controller.active || Main.sessionMode.isLocked ||
            source !== mirror.source || bar.iconMirrors.get(source) !== mirror || !source?.get_stage() ||
            !source.visible || !source.reactive || !icon.get_paint_visibility() || !icon.has_allocation() ||
            !mirror.scroll || event?.type() !== Clutter.EventType.SCROLL ||
            event.get_state() & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK) ||
            this.pointerMonitor(event) !== bar.index) return;
        const [x, y] = event.get_coords(), [left, top] = icon.get_transformed_position(), [width, height] = icon.get_transformed_size();
        if (x < left || y < top || x >= left + width || y >= top + height) return;
        // GNOME 51 status/volume.js listens to ScrollController::scroll, NOT
        // St.Icon::scroll-event. Forward Clutter's already-normalized signal on
        // the live source action; Shell retains its slider, stream and OSD.
        const receivers = source.get_actions().filter(a => a instanceof Clutter.ScrollController && a.flags === mirror.scroll.flags);
        if (receivers.length === 1 && receivers[0].enabled)
            receivers[0].emit('scroll', sprite, scrollSource, dx, dy);
    }
    toggleMenu(button, canonical, isCurrent = null) {
        if (isCurrent && !isCurrent()) return;
        const menu = canonical.menu;
        if (!menu || this.panelMirrors?.deadMenus.has(menu)) return;
        const active = this.menuLeases.get(menu);
        if (active && (menu.sourceActor !== active.button || active.opened && !this.ownsMenuPointer(active))) {
            this.releaseMenu(active); return;
        }
        if (active && !menu.isOpen) return;
        // An ordinary toggle uses Shell's own animation, including when the
        // manager is switching menus. Never restart a logically closed fade.
        if (menu.isOpen) menu.close();
        if (active?.button === button || menu.isOpen || this.menuLeases.has(menu) ||
            canonical.menu !== menu || this.panelMirrors?.deadMenus.has(menu) || (isCurrent && !isCurrent())) return;
        const retiring = this.closingMenus?.get(menu), pointer = menu._boxPointer;
        const inherits = retiring && this.ownsMenuPointer(retiring);
        const lease = {button, canonical, menu, signals: [], dead: new Set(), actor: menu.actor,
            source: menu.sourceActor, focus: menu.focusActor, pointer, arrow: menu._arrowAlignment,
            boxSource: inherits ? retiring.boxSource : pointer?._sourceActor ?? menu.sourceActor,
            boxArrow: inherits ? retiring.boxArrow : pointer?._arrowAlignment ?? menu._arrowAlignment,
            style: inherits && menu.actor.style === retiring.writtenStyle ? retiring.style : menu.actor.style,
            properties: []};
        this.menuLeases.set(menu, lease);
        const set = (object, property, value) => {
            const descriptor = Object.getOwnPropertyDescriptor(object, property);
            object[property] = value;
            lease.properties.push({object, property, descriptor, written: Object.getOwnPropertyDescriptor(object, property), value});
        };
        const on = (object, signal, callback) => {
            if (object?.connect) lease.signals.push([object, object.connect(signal, (...args) => {
                if (this.menuLeases.get(menu) === lease || this.closingMenus?.get(menu) === lease) callback(...args);
            })]);
        };
        try {
            // Menu.actor can die before PopupMenu emits destroy. Invalidate first;
            // disposal callbacks must not touch its already disposed native actor.
            for (const object of new Set([menu, menu.actor, pointer, button, canonical, lease.source, lease.focus, lease.boxSource])) {
                on(object, 'destroy', () => {
                    lease.dead.add(object);
                    if (object === menu || object === lease.actor || object === pointer) this.releaseMenu(lease);
                    else this.closeMenu(menu, lease);
                });
            }
            // PopupMenu.destroy() detaches its constructor's key controller and
            // mapped/destroy handlers from *sourceActor* BEFORE closing or
            // emitting destroy. setMenu() and native actor disposal both use
            // this method. Return the input lease before that stock cleanup.
            const ui = this, destroy = menu.destroy;
            set(menu, 'destroy', function (...args) {
                if (this === menu && ui.menuLeases.get(menu) === lease) ui.restoreMenuInputs(lease);
                return destroy.apply(this, args);
            });
            set(menu, 'sourceActor', button); set(menu, 'focusActor', button);
            on(menu, 'open-state-changed', (_menu, open) => {
                if (menu.isOpen !== open) return; // superseded by a nested stock open/close
                // A fresh native open (including a primary click) sets its own
                // BoxPointer position *after* this signal. Retire only the old
                // generation; do not touch the new owner's input, style or arrow.
                if (open && this.closingMenus?.get(menu) === lease) { this.releaseMenu(lease, true); return; }
                if (!lease.dead.has(button)) button[open ? 'add_style_pseudo_class' : 'remove_style_pseudo_class']('active');
                if (open) return;
                this.restoreMenuInputs(lease);
                if (pointer?.visible && this.ownsMenuPointer(lease) && menu.sourceActor === lease.source) {
                    this.menuLeases.delete(menu);
                    (this.closingMenus ??= new Map()).set(menu, lease);
                    // PanelMenu.Button just reapplied its primary max-height. Keep
                    // our local height through the fade only for this stock write.
                    if (lease.writtenStyle !== undefined && lease.actor.style === lease.nativeStyle)
                        lease.actor.style = lease.writtenStyle;
                } else this.releaseMenu(lease);
            });
            // Shell 51 releases the grab at open-state-changed(false), but its
            // BoxPointer paints until ease.onComplete calls hide(). QS' menu.actor
            // is a different, zero-size grab wrapper. Never relocate a visible tail.
            on(pointer, 'notify::visible', () => { if (!pointer.visible && !menu.isOpen) this.releaseMenu(lease); });
            on(button, 'notify::mapped', () => { if (!button.mapped) this.closeMenu(menu, lease); });
            on(canonical, 'menu-set', () => { if (canonical.menu !== menu) this.closeMenu(menu, lease); });
            menu.open();
            if (menu.isOpen && this.menuLeases.get(menu) === lease) {
                lease.opened = true;
                if (!lease.dead.has(canonical)) canonical.remove_style_pseudo_class('active');
                const index = Main.layoutManager.findMonitorForActor(button)?.index, area = this.bars.get(index)?.area;
                const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
                if (area) {
                    lease.nativeStyle = menu.actor.style;
                    lease.writtenStyle = 'max-height: ' + Math.round((area.height - menu.actor.margin_top - menu.actor.margin_bottom) / scale) + 'px;';
                    menu.actor.style = lease.writtenStyle;
                }
            }
        } catch (error) {
            this.closeMenu(menu, lease); throw error;
        } finally {
            if (!menu.isOpen && this.menuLeases.get(menu) === lease) this.releaseMenu(lease);
        }
    }
    menuDestroyed(menu, object) {
        for (const lease of [this.menuLeases.get(menu), this.closingMenus?.get(menu)]) if (lease) {
            lease.dead.add(object);
            this.releaseMenu(lease);
        }
    }
    ownsMenuPointer(lease) {
        const {menu, pointer} = lease;
        return pointer && !lease.dead.has(pointer) && menu._boxPointer === pointer &&
            pointer._sourceActor === lease.button && pointer._arrowAlignment === lease.arrow && menu._arrowAlignment === lease.arrow;
    }
    closeMenu(menu, lease = this.menuLeases.get(menu) ?? this.closingMenus?.get(menu)) {
        if (!lease) return;
        const active = this.menuLeases.get(menu) === lease, closing = this.closingMenus?.get(menu) === lease;
        if (!active && !closing) return;
        // Owner loss (unmap/lock/hotplug/disable), not an ordinary dismissal.
        // Shell 51 can finish a visible BoxPointer even after isOpen went false.
        // A later native/foreign owner's anchor wins; never close its menu.
        try {
            if (!lease.dead.has(menu) && !lease.dead.has(lease.actor) && !lease.dead.has(lease.pointer) &&
                ((active && menu.isOpen && menu.sourceActor === lease.button && (!lease.opened || this.ownsMenuPointer(lease))) ||
                (closing && !menu.isOpen && menu.sourceActor === lease.source && this.ownsMenuPointer(lease))))
                menu.close({animate: false});
        } finally { this.releaseMenu(lease); }
    }
    menuPresentations() { return [...this.menuLeases, ...(this.closingMenus ?? [])]; }
    closeButtonMenus(button) {
        for (const [menu, lease] of this.menuPresentations()) if (lease.button === button) this.closeMenu(menu, lease);
    }
    restoreMenuInputs(lease) {
        const sameDescriptor = (a, b) => !!a === !!b && (!a ||
            ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(key => a[key] === b[key]));
        for (const {object, property, descriptor, written, value} of lease.properties.splice(0)) {
            if (object[property] !== value || !sameDescriptor(Object.getOwnPropertyDescriptor(object, property), written)) continue;
            if (descriptor) Object.defineProperty(object, property, descriptor); else delete object[property];
        }
    }
    releaseMenu(lease, handoff = false) {
        const {menu} = lease;
        if (this.menuLeases.get(menu) === lease) this.menuLeases.delete(menu);
        else if (this.closingMenus?.get(menu) === lease) this.closingMenus.delete(menu);
        else return;
        for (const [object, id] of lease.signals) if (!lease.dead.has(object)) object.disconnect(id);
        const liveMenu = !lease.dead.has(menu) && !lease.dead.has(lease.actor);
        if (liveMenu) {
            this.restoreMenuInputs(lease);
            if (!handoff && lease.writtenStyle !== undefined && lease.actor.style === lease.writtenStyle) lease.actor.style = lease.style;
            if (!handoff && !this.shuttingDown && !lease.dead.has(lease.boxSource) && menu.sourceActor === lease.source &&
                this.ownsMenuPointer(lease) && !lease.pointer.visible)
                lease.pointer.setPosition(lease.boxSource, lease.boxArrow);
        }
        if (!handoff && !lease.dead.has(lease.button) && this.menuLeases.get(menu)?.button !== lease.button)
            lease.button.remove_style_pseudo_class('active');
    }
    removeBar(bar) {
        bar.removing = true;
        for (const [menu, lease] of this.menuPresentations()) if (bar.panel?.contains(lease.button)) this.closeMenu(menu, lease);
        this.panelMirrors?.removeBar(bar);
        if (!bar.primary) {
            // GBinding is weakly owned by these native target actors; target
            // destruction unbinds even when Shell disposes the source first.
            bar.iconMirrors.clear();
            if (!bar.panelDestroyed) { Main.layoutManager.removeChrome(bar.panel); bar.panel.destroy(); }
        }
    }
    closeMenus(changing = false) {
        if (changing) this.corners?.clear();
        const presentations = this.menuPresentations();
        if (!presentations.length) return;
        // 50.6 PanelMenu's pre-bound close callback recalculates max-height even
        // while MonitorManager has invalidated native work-area data. A menu is
        // presentation-only: close against the last VALID chrome snapshot, not
        // a native query in that half-rebuilt transaction. Restore the exact
        // method descriptor synchronously; no GI/window/workspace API is changed.
        const layout = Main.layoutManager, descriptor = Object.getOwnPropertyDescriptor(layout, 'getWorkAreaForMonitor');
        const original = layout.getWorkAreaForMonitor;
        const areas = new Map([...this.bars].map(([index, bar]) => [index, bar.area]));
        const temporary = index => areas.get(index) ?? areas.values().next().value;
        if (changing) layout.getWorkAreaForMonitor = temporary;
        try { for (const [menu, lease] of presentations) this.closeMenu(menu, lease); }
        finally { if (changing && layout.getWorkAreaForMonitor === temporary) {
            if (descriptor) Object.defineProperty(layout, 'getWorkAreaForMonitor', descriptor); else delete layout.getWorkAreaForMonitor;
            if (layout.getWorkAreaForMonitor !== original) throw new Error('Native menu work-area presentation lease did not restore');
        } }
    }
    visibility() {
        if (this.destroyed) return;
        if (Main.sessionMode.isLocked || this.controller.frozen) this.closeMenus();
        if (Main.sessionMode.isLocked) this.overview?.closePopups();
        for (const [index, bar] of this.bars) if (bar.panel && !bar.panelDestroyed) {
            bar.panel.visible = !this.controller.frozen && !Main.sessionMode.isLocked && index < global.display.get_n_monitors() &&
                (!Main.layoutManager.monitors[index]?.inFullscreen || Main.overview.visible);
            if (Main.overview.visible) bar.panel.add_style_pseudo_class('overview');
            else bar.panel.remove_style_pseudo_class('overview');
        }
        this.corners?.sync();
    }
    refresh(index = null) {
        if (this.destroyed || !this.controller.active) return;
        if (this.controller.frozen) { this.visibility(); return; }
        const live = new Map();
        // Mirrors share a logical index. Use the same first physical member as
        // monitorSpec() and the independent controller, both for reuse and creation.
        for (const monitor of this.controller.ledger.monitors())
            if (!live.has(monitor.index)) live.set(monitor.index, monitor);
        for (const [index, bar] of this.bars) {
            if (live.has(index) && bar.primary === (index === global.display.get_primary_monitor()) &&
                JSON.stringify(bar.spec) === JSON.stringify(live.get(index).spec)) continue;
            this.removeBar(bar); this.bars.delete(index); this.scroll.states.delete(index);
        }
        for (const monitor of live.values()) {
            if (!this.bars.has(monitor.index)) this.bars.set(monitor.index, this.makeBar(monitor));
            const bar = this.bars.get(monitor.index);
            bar.area = {...monitor.area};
            if (bar.panel && !bar.panelDestroyed) { bar.panel.set_position(monitor.x, monitor.y); bar.panel.set_size(monitor.width, Main.panel.height || 32); }
        }
        this.panelMirrors?.refresh();
        this.overview.refresh(index); this.visibility();
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true; this.restoreOverlay();
        if (this.pending) GLib.Source.remove(this.pending); this.pending = 0;
        for (const [o, id] of this.signals) o.disconnect(id); this.signals = [];
        for (const [menu, lease] of this.menuPresentations()) this.closeMenu(menu, lease);
        this.corners?.destroy(); this.corners = null;
        this.panelMirrors?.destroy(); this.panelMirrors = null;
        this.overview?.destroy(); this.overview = null;
        for (const bar of this.bars.values()) this.removeBar(bar);
        this.bars.clear(); this.scroll.clear();
    }
}
