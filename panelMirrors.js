import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Layout from 'resource:///org/gnome/shell/ui/layout.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const BOXES = ['_leftBox', '_centerBox', '_rightBox'];
const ACTOR_PROPERTIES = ['visible', 'opacity', 'text-direction', 'x-align', 'y-align',
    'margin-top', 'margin-bottom', 'margin-left', 'margin-right'];
const STYLE_PROPERTIES = ['name', 'style-class', 'style'];
const REQUEST_PROPERTIES = ['min-width', 'min-width-set', 'natural-width', 'natural-width-set',
    'min-height', 'min-height-set', 'natural-height', 'natural-height-set'];

// Native Clone paints with *independent* X/Y ratios. Keep arbitrary drawing
// areas, custom label stacks and decorated widgets as their canonical painting,
// at source size if it fits, uniformly contained if the local slot is tighter.
const PanelContentClone = GObject.registerClass(class OpenSpacesPanelContentClone extends Clutter.Clone {
    // ClutterClone delegates to the source's PUBLIC size request (margins
    // included). ClutterActor then adds our mirrored margins a second time.
    vfunc_get_preferred_width(height) {
        const outer = height < 0 ? -1 : height + this.margin_top + this.margin_bottom;
        const margin = this.margin_left + this.margin_right;
        return super.vfunc_get_preferred_width(outer).map(w => Math.max(0, w - margin));
    }
    vfunc_get_preferred_height(width) {
        const outer = width < 0 ? -1 : width + this.margin_left + this.margin_right;
        const margin = this.margin_top + this.margin_bottom;
        return super.vfunc_get_preferred_height(outer).map(h => Math.max(0, h - margin));
    }
    vfunc_allocate(box) {
        const source = this.source;
        if (source) {
            let w, h;
            if (source.has_allocation()) {
                const src = source.get_allocation_box();
                w = src.get_width(); h = src.get_height();
            } else {
                // On first map (or primary fullscreen), Mutter's Clone may
                // allocate its source at preferred size. Predict its content
                // box without forcing allocation or making the primary visible.
                const [, , width, height] = source.get_preferred_size();
                w = width - source.margin_left - source.margin_right;
                h = height - source.margin_top - source.margin_bottom;
            }
            this.sourceWidth = w; this.sourceHeight = h;
            if (w > 0 && h > 0) {
                const width = box.get_width(), height = box.get_height();
                const factor = Math.min(1, width / w, height / h);
                const fit = box.copy();
                fit.x1 += (width - w * factor) / 2;
                fit.y1 += (height - h * factor) / 2;
                fit.x2 = fit.x1 + w * factor;
                fit.y2 = fit.y1 + h * factor;
                super.vfunc_allocate(fit);
                return;
            }
        }
        super.vfunc_allocate(box);
    }
});

function syncExpansion(source, target) {
    // Writing the raw default x/y-expand=false *disables* Clutter's recursive
    // needs_expand() for that axis. Bins must see their visible child's real
    // expansion, including after insert/hide/replace. Never change the source.
    if (!source.needs_expand) return;
    target.x_expand = source.needs_expand(Clutter.Orientation.HORIZONTAL);
    target.y_expand = source.needs_expand(Clutter.Orientation.VERTICAL);
}

function syncBoxLayout(source, target) {
    const from = source.layout_manager, to = target.layout_manager;
    if (!from || !to) return;
    for (const property of ['spacing', 'homogeneous'])
        if (property in from && property in to && to[property] !== from[property]) to[property] = from[property];
}

function plainPresentation(source, type, layoutType = null) {
    if (!(source instanceof type) || (layoutType && !(source.layout_manager instanceof layoutType))) return false;
    // Some widget subclasses do custom drawing or allocation. Use the
    // structured adapter only for inherited presentation. Behavior-only
    // subclasses (SystemIndicator) retain their individual interactive leaves.
    for (let p = Object.getPrototypeOf(source); p && p !== type.prototype; p = Object.getPrototypeOf(p)) {
        if (['vfunc_allocate', 'vfunc_get_preferred_width', 'vfunc_get_preferred_height',
            'vfunc_paint', 'vfunc_paint_node'].some(key => Object.hasOwn(p, key))) return false;
    }
    return true;
}

// Copy presentation properties, never constructors, actions, providers or menus.
// GBinding dies with its native target, including source-first destruction.
function bind(source, target, properties) {
    for (const property of properties) {
        const key = property.replaceAll('-', '_');
        if (key in source && key in target)
            source.bind_property(property, target, property, GObject.BindingFlags.SYNC_CREATE);
    }
}
function place(parent, child, index) {
    if (child.get_parent() !== parent) {
        child.get_parent()?.remove_child(child);
        parent.insert_child_at_index(child, index);
    } else if (parent.get_child_at_index(index) !== child) {
        parent.set_child_at_index(child, index);
    }
}

// One source inventory, shared by every secondary. Structural/layout notifications
// coalesce; text/icon values flow through bindings without rebuilding view actors.
export class PanelMirrors {
    constructor(ui) {
        this.ui = ui;
        this.watches = new Map();
        this.deadSources = new WeakSet();
        this.deadMenus = new WeakSet();
        this.menuWatches = new Map();
        this.views = new Set();
        this.pending = 0;
        this.destroyed = false;
    }
    queue() {
        if (this.destroyed || this.pending) return;
        this.pending = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this.pending = 0;
            if (!this.destroyed && this.ui.controller.active && !this.ui.controller.frozen) this.refresh();
            return GLib.SOURCE_REMOVE;
        });
    }
    watch(actor, nodes) {
        if (!actor || this.deadSources.has(actor) || nodes.has(actor)) return;
        nodes.add(actor);
        if (!this.watches.has(actor)) {
            const ids = [];
            const on = (signal, callback) => ids.push(actor.connect(signal, callback));
            this.watches.set(actor, ids);
            on('destroy', () => {
                this.deadSources.add(actor);
                this.watches.delete(actor); // emitter is dying; do not touch it later
                for (const view of [...this.views]) {
                    if (view.record.container === actor || view.record.indicator === actor) this.retire(view);
                    else if (view.nodes.has(actor)) this.dropNode(view, view.nodes.get(actor));
                }
                this.queue();
            });
            on('child-added', () => this.queue());
            on('child-removed', (_actor, child) => {
                // Removal invalidates the root immediately, before the idle and
                // before an old popup can accept another action on a retired UI.
                for (const view of [...this.views]) if (view.record.container === child) this.retire(view);
                this.queue();
            });
            // Clutter's in-place sibling reordering does NOT emit child-added.
            on('queue-relayout', () => this.queue());
            on('notify::visible', () => this.queue());
            on('notify::reactive', () => this.queue());
            if (actor instanceof PanelMenu.Button) on('menu-set', () => {
                for (const view of this.views) if (view.record.indicator === actor)
                    this.ui.closeButtonMenus(view.button);
                this.queue();
            });
        }
        for (const child of actor.get_children()) this.watch(child, nodes);
    }
    forgetMenu(menu, dying = null) {
        const watches = this.menuWatches.get(menu); if (!watches) return;
        this.menuWatches.delete(menu);
        for (const [object, id] of watches) if (object !== dying) object.disconnect(id);
    }
    managedMenu(menu) {
        // A live indicator may still reference a disposed popup. During a
        // single-output interval there are no mirror destroy subscriptions;
        // Shell removes a destroyed menu from its manager independently.
        return menu instanceof PopupMenu.PopupMenu && !this.deadMenus.has(menu) &&
            Main.panel.menuManager._menus.includes(menu);
    }
    watchMenu(menu, menus) {
        if (!this.managedMenu(menu)) return;
        menus.add(menu);
        if (this.menuWatches.has(menu)) return;
        const watches = [];
        this.menuWatches.set(menu, watches);
        try {
            for (const object of new Set([menu, menu.actor])) watches.push([object, object.connect('destroy', () => {
                this.deadMenus.add(menu);
                // Inventory connects first, before an open-menu lease. Tell that
                // lease about destruction before any close could touch the actor.
                this.ui.menuDestroyed(menu, object);
                this.forgetMenu(menu, object);
                this.queue();
            })]);
        } catch (error) {
            this.forgetMenu(menu);
            throw error;
        }
    }
    snapshot() {
        const nodes = new Set(), menus = new Set(), records = [];
        const indicators = new Map();
        for (const [role, indicator] of Object.entries(Main.panel.statusArea)) {
            if (indicator?.container && !this.deadSources.has(indicator)) {
                indicators.set(indicator.container, {role, indicator});
                this.watchMenu(indicator.menu, menus);
            }
        }
        for (const boxName of BOXES) {
            const box = Main.panel[boxName];
            if (!box || this.deadSources.has(box)) continue;
            this.watch(box, nodes);
            for (const container of box.get_children()) {
                if (this.deadSources.has(container)) continue;
                const entry = indicators.get(container) ?? {role: null, indicator: null};
                records.push({boxName, box, container, ...entry});
            }
        }
        for (const [actor, ids] of this.watches) if (!nodes.has(actor)) {
            for (const id of ids) actor.disconnect(id);
            this.watches.delete(actor);
        }
        for (const menu of this.menuWatches.keys()) if (!menus.has(menu)) this.forgetMenu(menu);
        return records;
    }
    current(view) {
        const {record, bar} = view;
        return !this.destroyed && !view.dead && this.views.has(view) && !bar.primary &&
            bar.index !== global.display.get_primary_monitor() && this.ui.currentBar(bar) &&
            !this.deadSources.has(record.container) && !this.deadSources.has(record.indicator) &&
            Main.panel[record.boxName] === record.box && record.container.get_parent() === record.box &&
            (!record.role || (Main.panel.statusArea[record.role] === record.indicator && record.indicator.container === record.container));
    }
    visibleSource(view) {
        // Do NOT consult mapped/paint visibility: the primary panel can be
        // unmapped by its fullscreen window while this secondary remains live.
        const {container, indicator} = view.record;
        return container.visible && (!indicator || indicator.visible);
    }
    supportedMenu(view) {
        const menu = view.record.indicator?.menu;
        return this.managedMenu(menu) ? menu : null;
    }
    admitted(view, event, keyboard = false) {
        if (!this.current(view) || !this.visibleSource(view) || !this.ui.controller.active ||
            this.ui.controller.frozen || Main.sessionMode.isLocked || !view.record.indicator?.reactive ||
            !view.button?.get_paint_visibility() || !view.button.has_allocation() || !this.supportedMenu(view)) return false;
        if (keyboard) return global.stage.get_key_focus() === view.button;
        if (!event || this.ui.pointerMonitor(event) !== view.bar.index) return false;
        if (event.type() === Clutter.EventType.BUTTON_PRESS) {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY) return false;
        } else if (event.type() !== Clutter.EventType.TOUCH_BEGIN) return false;
        const [x, y] = event.get_coords(), [left, top] = view.button.get_transformed_position();
        const [width, height] = view.button.get_transformed_size();
        return width > 0 && height > 0 && x >= left && y >= top && x < left + width && y < top + height;
    }
    makeView(bar, record) {
        // Standard popup open/actions only. Peer hover switching and canonical
        // panel Left/Right navigation are NOT aliased by this minimum adapter.
        const view = {bar, record, nodes: new Map(), dead: false, interaction: 'standard-popup-open-only'};
        this.views.add(view);
        if (record.indicator instanceof PanelMenu.Button) {
            const button = new PanelMenu.Button(record.role === 'dateMenu' ? 0.5 : 0,
                record.indicator.accessible_name, true);
            view.button = button;
            view.container = button.container;
            bind(record.indicator, button, [...STYLE_PROPERTIES, ...ACTOR_PROPERTIES, ...REQUEST_PROPERTIES, 'accessible-name']);
            bind(record.container, view.container, [...STYLE_PROPERTIES, ...ACTOR_PROPERTIES, ...REQUEST_PROPERTIES]);
            const click = new Clutter.ClickGesture({recognize_on_press: true});
            click.connect('recognize', () => {
                const event = Clutter.get_current_event(), menu = this.supportedMenu(view);
                if (this.admitted(view, event))
                    this.ui.toggleMenu(button, record.indicator, () => this.admitted(view, event) && this.supportedMenu(view) === menu);
            });
            button.add_action(click);
            button.connect('key-release-event', (_button, event) => {
                if ([Clutter.KEY_Return, Clutter.KEY_space].includes(event.get_key_symbol()) && this.admitted(view, event, true)) {
                    const menu = this.supportedMenu(view);
                    this.ui.toggleMenu(button, record.indicator, () => this.admitted(view, event, true) && this.supportedMenu(view) === menu);
                    return Clutter.EVENT_STOP;
                }
                return Clutter.EVENT_PROPAGATE;
            });
            button.connect('destroy', () => {
                if (!view.dead) this.retire(view, true);
            });
        }
        return view;
    }
    makeNode(view, source) {
        let actor, recursive = false;
        if (plainPresentation(source, St.Icon)) {
            actor = new St.Icon();
            bind(source, actor, ['gicon', 'icon-name', 'fallback-icon-name', 'icon-size']);
        } else if (plainPresentation(source, St.Label)) {
            actor = new St.Label();
            bind(source, actor, ['text']);
            bind(source.clutter_text, actor.clutter_text, ['use-markup', 'ellipsize', 'line-wrap', 'single-line-mode']);
        } else if (plainPresentation(source, St.BoxLayout, Clutter.BoxLayout)) {
            actor = new St.BoxLayout(); recursive = true;
            bind(source, actor, ['orientation']);
        } else if (plainPresentation(source, St.Bin, Clutter.BinLayout)) {
            actor = new St.Bin(); recursive = true;
        } else {
            // Paint-only fallback retains custom graphs/content. It cannot clone
            // custom input actions. No canonical allocation/visibility overrides.
            actor = new PanelContentClone({source, reactive: false});
        }
        bind(source, actor, ACTOR_PROPERTIES);
        if (actor instanceof St.Widget) bind(source, actor, [...STYLE_PROPERTIES, ...REQUEST_PROPERTIES]);
        actor.reactive = false;
        const node = {source, actor, recursive, children: [], dead: false};
        view.nodes.set(source, node);
        if (actor instanceof St.BoxLayout && actor.layout_manager) {
            // StBoxLayout applies CSS spacing to its layout in its default
            // style-changed handler. Preserve programmatic spacing too.
            actor.connect_after('style-changed', () => { if (!node.dead) syncBoxLayout(source, actor); });
        }
        if (actor instanceof PanelContentClone) {
            // A parent can resize the primary without the clone getting a new
            // size request. Refit at the coalesced idle, not synchronously
            // inside the source's (possibly clone-induced) allocation cycle.
            node.allocationId = source.connect('notify::allocation', () => {
                if (node.dead || !source.has_allocation()) return;
                const box = source.get_allocation_box();
                if (box.get_width() !== actor.sourceWidth || box.get_height() !== actor.sourceHeight) {
                    node.refit = true;
                    this.queue();
                }
            });
        }
        if (source instanceof St.Icon) {
            const mirror = {source, icon: actor};
            node.mirror = mirror;
            view.bar.iconMirrors.set(source, mirror);
        }
        return node;
    }
    syncSpeaker(view, node) {
        const {mirror, source, actor} = node, quick = Main.panel.statusArea.quickSettings;
        const speaker = view.record.indicator === quick && source === quick?._volumeOutput?._indicator && source.reactive;
        actor.reactive = speaker;
        if (!speaker && mirror.scroll) {
            mirror.scroll.disconnectObject(actor);
            actor.remove_action(mirror.scroll);
            mirror.scroll = null;
        } else if (speaker && !mirror.scroll) {
            // Same flags as VolumeIndicator: Clutter handles physical direction,
            // fractional deltas and filtering of pointer-emulated wheel events.
            const scroll = new Clutter.ScrollController({flags: Clutter.ScrollControllerFlags.SCROLL_VERTICAL |
                Clutter.ScrollControllerFlags.PHYSICAL_DIRECTION});
            mirror.scroll = scroll;
            scroll.connectObject('scroll', (action, sprite, scrollSource, dx, dy) => {
                if (!node.dead && mirror.scroll === action && this.current(view) &&
                    !this.deadSources.has(source) && view.record.container.contains(source))
                    this.ui.relaySpeakerScroll(view.bar, mirror, Clutter.get_current_event(), sprite, scrollSource, dx, dy);
            }, actor);
            actor.add_action(scroll);
        }
    }
    syncNode(view, source, used) {
        if (!source || this.deadSources.has(source)) return null;
        let node = view.nodes.get(source);
        if (!node || node.dead) node = this.makeNode(view, source);
        used.add(source);
        if (node.refit) { node.refit = false; node.actor.queue_relayout(); }
        syncExpansion(source, node.actor);
        if (node.actor instanceof St.BoxLayout) syncBoxLayout(source, node.actor);
        if (node.mirror) this.syncSpeaker(view, node);
        if (node.recursive) {
            node.children = source.get_children().map(child => this.syncNode(view, child, used)).filter(Boolean);
            node.children.forEach((child, index) => place(node.actor, child.actor, index));
        }
        return node;
    }
    syncView(view) {
        const used = new Set();
        const source = view.button ? view.record.indicator.get_first_child() : view.record.container;
        const root = this.syncNode(view, source, used);
        if (view.button && root) place(view.button, root.actor, 0);
        // ButtonBox without a PopupMenu (e.g. the native screen-sharing pill)
        // and other visual-only roots already mirror their source container.
        // Another Bin here negotiates *natural height* a second time and
        // squeezes a full-panel-height button along just one axis.
        if (!view.button) view.container = root?.actor;
        for (const [actor, node] of [...view.nodes]) if (!used.has(actor)) this.dropNode(view, node);
        if (view.button) {
            syncExpansion(view.record.container, view.container);
            syncExpansion(view.record.indicator, view.button);
            view.button.visible = view.record.indicator.visible;
            view.button.setSensitive(Boolean(this.supportedMenu(view) && view.record.indicator.reactive));
        }
        if (view.record.role === 'dateMenu') view.bar.clock = view.button;
        if (view.record.role === 'quickSettings') {
            view.bar.system = view.button;
            view.bar.icons = root?.actor ?? null;
        }
    }
    dropNode(view, node) {
        if (node.dead) return;
        node.dead = true;
        if (node.allocationId && !this.deadSources.has(node.source)) node.source.disconnect(node.allocationId);
        view.nodes.delete(node.source);
        for (const child of node.children) if (!child.dead && child.actor.get_parent() === node.actor) this.dropNode(view, child);
        if (node.mirror && view.bar.iconMirrors.get(node.source) === node.mirror) view.bar.iconMirrors.delete(node.source);
        node.actor.destroy();
    }
    retire(view, alreadyDestroying = false) {
        if (view.dead) return;
        view.dead = true;
        this.views.delete(view);
        view.bar.panelMirrors?.delete(view.record.container);
        if (view.button) this.ui.closeButtonMenus(view.button);
        for (const node of [...view.nodes.values()]) this.dropNode(view, node);
        if (view.bar.clock === view.button) view.bar.clock = null;
        if (view.bar.system === view.button) { view.bar.system = null; view.bar.icons = null; }
        if (!alreadyDestroying) view.button?.destroy(); // visual-only root retired by dropNode
    }
    releaseWatches() {
        for (const [actor, ids] of this.watches) for (const id of ids) actor.disconnect(id);
        this.watches.clear();
        for (const menu of this.menuWatches.keys()) this.forgetMenu(menu);
    }
    refresh() {
        if (this.destroyed || !this.ui.controller.active || this.ui.controller.frozen) return;
        // A synchronous refresh also covers changes queued before it.
        // Clear first so new invalidations during this pass keep their idle.
        if (this.pending) {
            GLib.Source.remove(this.pending);
            this.pending = 0;
        }
        // A single logical output (including hardware clones) has no mirrors.
        // MonitorDesktopUi retires old bars first and calls us after inserting
        // new ones, so reconnect always rebuilds from the live panel tree.
        if (!this.views.size && ![...this.ui.bars.values()].some(bar => !bar.primary)) {
            this.releaseWatches();
            return;
        }
        const records = this.snapshot();
        for (const bar of this.ui.bars.values()) {
            if (bar.primary || bar.removing || bar.panelDestroyed || !this.ui.currentBar(bar)) continue;
            bar.panelMirrors ??= new Map();
            for (const view of [...bar.panelMirrors.values()]) {
                const replacement = records.find(r => r.container === view.record.container);
                if (!replacement || replacement.indicator !== view.record.indicator || replacement.role !== view.record.role) this.retire(view);
            }
            const positions = new Map(BOXES.map(name => [name, 0]));
            for (const record of records) {
                let container;
                if (record.indicator === Main.panel.statusArea.activities) {
                    container = bar.control.container;
                    container.visible = record.container.visible;
                    bar.control.visible = record.indicator.visible;
                } else {
                    let view = bar.panelMirrors.get(record.container);
                    if (!view) {
                        view = this.makeView(bar, record);
                        bar.panelMirrors.set(record.container, view);
                    }
                    view.record = record;
                    this.syncView(view);
                    container = view.container;
                }
                const index = positions.get(record.boxName);
                place(bar.panel[record.boxName], container, index);
                positions.set(record.boxName, index + 1);
            }
            if (!records.some(r => r.indicator === Main.panel.statusArea.activities)) bar.control.container.hide();
        }
    }
    removeBar(bar) {
        for (const view of [...(bar.panelMirrors?.values() ?? [])]) this.retire(view);
        bar.panelMirrors?.clear();
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        if (this.pending) GLib.Source.remove(this.pending);
        this.pending = 0;
        for (const view of [...this.views]) this.retire(view);
        this.releaseWatches();
    }
}

const OwnedHotCorner = GObject.registerClass(class OpenSpacesHotCorner extends Layout.HotCorner {
    _init(owner, bar, monitor) {
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        super._init(Main.layoutManager, monitor, rtl ? monitor.x + monitor.width : monitor.x, monitor.y);
        this._openSpacesOwner = owner;
        this._openSpacesBar = bar;
    }
    _toggleOverview() {
        if (this._openSpacesOwner?.current(this._openSpacesBar, this)) super._toggleOverview();
    }
});

// Supplement only stock null slots. Never mutate native hotCorners or replace
// LayoutManager methods; the native pressure/ripple/toggle implementation stays.
export class SupplementalHotCorners {
    constructor(ui) {
        this.ui = ui; this.corners = new Map(); this.signals = []; this.destroyed = false;
        this.settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        const on = (object, signal, callback) => this.signals.push([object, object.connect(signal, callback)]);
        on(Main.layoutManager, 'hot-corners-changed', () => { this.clear(); ui.queue(); });
        on(this.settings, 'changed::enable-hot-corners', () => { this.clear(); ui.queue(); });
    }
    eligible(bar) {
        const monitor = Main.layoutManager.monitors[bar.index];
        return !this.destroyed && this.ui.currentBar(bar) && this.ui.controller.active && !this.ui.controller.frozen &&
            !Main.sessionMode.isLocked && !bar.primary && bar.index !== global.display.get_primary_monitor() &&
            this.settings.get_boolean('enable-hot-corners') && !Main.layoutManager.hotCorners[bar.index] &&
            Boolean(monitor) && (!monitor.inFullscreen || Main.overview.visible) && Boolean(bar.panel?.visible);
    }
    current(bar, corner) { return this.corners.get(bar) === corner && this.eligible(bar); }
    sync() {
        if (this.destroyed) return;
        for (const [bar, corner] of this.corners) if (!this.eligible(bar)) {
            this.corners.delete(bar); corner.destroy();
        }
        for (const bar of this.ui.bars.values()) if (this.eligible(bar)) {
            let corner = this.corners.get(bar);
            if (!corner) {
                corner = new OwnedHotCorner(this, bar, Main.layoutManager.monitors[bar.index]);
                this.corners.set(bar, corner);
            }
            const size = Math.max(0, bar.panel.height);
            if (corner._openSpacesBarrierSize !== size) { corner._openSpacesBarrierSize = size; corner.setBarrierSize(size); }
        }
    }
    clear() {
        const corners = [...this.corners.values()]; this.corners.clear();
        for (const corner of corners) corner.destroy();
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        for (const [object, id] of this.signals) object.disconnect(id);
        this.signals = [];
        this.clear();
    }
}
