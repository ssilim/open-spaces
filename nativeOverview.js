import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Mtk from 'gi://Mtk';
import St from 'gi://St';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ControlsState} from 'resource:///org/gnome/shell/ui/overviewControls.js';
import * as WorkspacesView from 'resource:///org/gnome/shell/ui/workspacesView.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as Thumbnail from 'resource:///org/gnome/shell/ui/workspaceThumbnail.js';
import {BackgroundManager} from 'resource:///org/gnome/shell/ui/background.js';
import * as Dash from 'resource:///org/gnome/shell/ui/dash.js';
import * as DND from 'resource:///org/gnome/shell/ui/dnd.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as WorkspaceSwitcherPopup from 'resource:///org/gnome/shell/ui/workspaceSwitcherPopup.js';
import {nativeSlot} from './workspaceModel.js';
import {thumbnailScale, THUMBNAIL_SCALE_KEY} from './core.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

const ESCAPE_REPLAY_MAX_US = 250_000;

// Shell resources remain the renderer/layout/input implementation. Monitor
// membership, local input policy and logical adjustment are adapted; native
// workspaces/get_workspace() are NEVER falsified. No copied Shell renderer.
// Dash tooltip timers assume the canonical actor lasts the entire Shell.
// Local native Dashes must cancel those timers before their native items die.
const NativeDash = GObject.registerClass(class OpenSpacesDash extends Dash.Dash {
    _init() { super._init(); this.connect('destroy', () => this.disposePresentation()); }
    disposePresentation() {
        if (this._openSpacesDisposed) return; this._openSpacesDisposed = true;
        this.cancelLabels();
        // Native Dash assumes Shell lifetime. Its global DND registry is NOT
        // tied to actor destruction; remove only this presentation's monitor.
        const targets = new Set([this._dragPlaceholder, this._emptyDropTarget].filter(Boolean));
        // Native clear helpers may finish animateOutAndDestroy synchronously.
        // Detach first: disposal owns these targets, not native animation.
        this._dragPlaceholder = null; this._emptyDropTarget = null; this._dragPlaceholderPos = -1;
        for (const target of targets) target.connect('destroy', () => targets.delete(target));
        this._dragCancelled = true;
        if (this._dragMonitor) this._endItemDrag();
        else this._showAppsIcon.setDragApp(null);
        this._dragMonitor = null;
        for (const target of targets) {
            target.remove_all_transitions();
            if (targets.has(target)) target.destroy();
        }
        // Already-cleared native placeholders still have destroy-count leases;
        // their child destruction must settle the count, not decrement a reset0.
    }
    destroy() { this.disposePresentation(); super.destroy(); }
    cancelLabels() {
        for (const property of ['_showLabelTimeoutId', '_resetHoverTimeoutId']) {
            if (this[property]) GLib.Source.remove(this[property]); this[property] = 0;
        }
        this._labelShowing = false;
    }
    _hookUpLabel(item, icon) { super._hookUpLabel(item, icon); item.connect('destroy', () => this.cancelLabels()); }
});
// AppDisplay's Settings are private API. Only capture the raw constructor
// connection we know: newer Shell may move it or own its lifetime itself.
const STOCK_FOLDER_INIT_TAIL = [
    "this._folderSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.app-folders'});",
    'this._ensureDefaultFolders();',
    "this._folderSettings.connect('changed::folder-children', () => {",
    'Main.queueDeferredWork(this._redisplayWorkId);',
    '}); }',
].join(' ');
// AppDisplay is otherwise a Shell-lifetime singleton: 50.6 keeps two raw
// global connections and a lazy overview-hidden callback. Capture ONLY the
// synchronous constructor registrations, restore method descriptors immediately,
// and balance these exact native handlers when the local resource actor dies.
const NativeAppGrid = GObject.registerClass(class OpenSpacesAppGrid extends AppDisplay.AppDisplay {
    _init() {
        const leases = [], saved = [];
        const captureConnect = (object, signal) => {
            const descriptor = Object.getOwnPropertyDescriptor(object, 'connect'), original = object.connect;
            const connect = function (...args) {
                const id = original.apply(this, args);
                if (!signal || (this === object && args[0] === signal && id > 0)) leases.push([this, id]);
                return id;
            };
            if (signal) Object.defineProperty(object, 'connect', {value: connect, configurable: true, writable: true});
            else object.connect = connect;
            saved.push([object, descriptor]);
        };
        try {
            for (const object of [Shell.AppSystem.get_default(), global.settings]) captureConnect(object);
            if (Function.prototype.toString.call(super._init).replace(/\s+/g, ' ').endsWith(STOCK_FOLDER_INIT_TAIL)) {
                this._openSpacesCaptureFolderConnect = folders => {
                    if (!Object.hasOwn(folders, 'connect') && Object.isExtensible(folders))
                        captureConnect(folders, 'changed::folder-children');
                };
            }
            super._init();
        } catch (error) {
            for (const [object, id] of leases) object.disconnect(id);
            throw error;
        }
        finally {
            delete this._openSpacesCaptureFolderConnect;
            for (const [object, descriptor] of saved) {
                if (descriptor) Object.defineProperty(object, 'connect', descriptor); else delete object.connect;
            }
        }
        this._openSpacesSignalLeases = leases;
    }
    _ensureDefaultFolders() {
        super._ensureDefaultFolders();
        // Stock connects next. Observe the returned ID on this fresh emitter,
        // not the first matching ID (which may belong to another subscriber).
        if (this._openSpacesCaptureFolderConnect && this._folderSettings instanceof Gio.Settings)
            this._openSpacesCaptureFolderConnect(this._folderSettings);
    }
    vfunc_unmap() {
        // Stock unmap drops the DND monitor, not its pending page switches.
        this._resetDragPageSwitch();
        super.vfunc_unmap();
    }
    _setupDragPageSwitchRepeat(direction) {
        // The initial timeout's goToPage() can synchronously unmap this grid.
        // Do not arm a new timeout after the active drag monitor was removed.
        if (this._dragMonitor) super._setupDragPageSwitchRepeat(direction);
    }
    _onDestroy() {
        this._resetDragPageSwitch();
        for (const [object, id] of this._openSpacesSignalLeases ?? []) {
            if (GObject.signal_handler_is_connected(object, id)) object.disconnect(id);
        }
        this._openSpacesSignalLeases = [];
        if (this._overviewHiddenId) { Main.overview.disconnect(this._overviewHiddenId); this._overviewHiddenId = 0; }
        super._onDestroy();
    }
});
// FolderView is a separate BaseAppView, not our NativeAppGrid. Both its
// unmap and destroy paths call _disconnectDnD but omit the paging timers.
// Fence this disposable instance (including the tail of a running initial
// timeout), without changing canonical folders or retaining the adapter.
function guardFolderPaging(view) {
    const disconnect = view._disconnectDnD, repeat = view._setupDragPageSwitchRepeat;
    view._disconnectDnD = function () {
        this._resetDragPageSwitch();
        return disconnect.call(this);
    };
    view._setupDragPageSwitchRepeat = function (direction) {
        if (this._dragMonitor) return repeat.call(this, direction);
    };
}
function releaseThumbnailDrag(box) {
    if (!box || box._openSpacesDragDisposed) return; box._openSpacesDragDisposed = true;
    // Native secondary ThumbnailsBox has the same interrupted global-DND
    // lifetime assumption as Dash. Canonical primary box is never passed here.
    if (box._dragMonitor) box._endDrag();
    box._dragMonitor = null; box._dragCancelled = true; box._clearDropPlaceholderLater();
}
function ignoreDestroyedWindow() {}
function releaseFolderSignals(folder, ids) { for (const id of ids) folder.disconnect(id); }
// A late extension can retain this factory inside an opaque closure. Revoke
// its handler rather than rewrapping that closure or consulting a dead owner.
function thumbnailFactoryLease(target, handler) {
    const name = 'addThumbnails', descriptor = Object.getOwnPropertyDescriptor(target, name);
    const original = target[name];
    if (typeof original !== 'function' || (descriptor && (!('value' in descriptor) || !descriptor.configurable)))
        throw new Error('Unsupported native thumbnail factory.');
    const installed = descriptor ?? {writable: true, configurable: true, enumerable: false};
    const lease = {target, name, descriptor, installed, original, handler};
    lease.wrapper = function (...args) { return (lease.handler ?? lease.original).apply(this, args); };
    Object.defineProperty(target, name, {...installed, value: lease.wrapper});
    return lease;
}
function revokeThumbnailFactory(lease) {
    if (!lease) return;
    lease.handler = null;
    const current = Object.getOwnPropertyDescriptor(lease.target, lease.name), saved = lease.installed;
    if (current?.value === lease.wrapper && current.writable === saved.writable &&
        current.configurable === saved.configurable && current.enumerable === saved.enumerable)
        if (lease.descriptor) Object.defineProperty(lease.target, lease.name, lease.descriptor);
        else delete lease.target[lease.name];
}
function retireThumbnailBirth(birth) { birth.ready = false; birth.retired = true; }
function attachedDialogParent(window) {
    // Match WorkspaceThumbnail._doAddWindow: stop at the first non-attached
    // transient, not necessarily the controller's root of the whole family.
    let parent = window.get_transient_for();
    while (parent?.is_attached_dialog()) parent = parent.get_transient_for();
    return parent;
}
function* thumbnailDialogs(root) {
    // GNOME 50.6 WindowClone uses actual child Clutter.Clones for attached
    // dialogs, including those inserted by its constructor's transient walk.
    for (const child of root.get_children()) {
        if (!(child instanceof Clutter.Clone)) continue;
        const source = child.source;
        const window = source?.meta_window;
        if (window && source !== root.realWindow) yield {child, source, window};
    }
}
function detachThumbnailDialog(root, {child, source}) {
    // Native position/destroy subscriptions live on the dialog's compositor
    // actor and are owned by this exact parent clone, not by the child clone.
    source.disconnectObject(root);
    child.destroy();
}
function thumbnailWallpaper(actor) {
    // The reviewed UI Tune constructor has already installed its native
    // manager and bound its own destroy handler. Borrow the presentation, not
    // its lifetime; never add a second background or claim its _bgManager.
    if (actor._bgManager) return null;
    const lease = {manager: null, signals: [], disposed: false};
    const dispose = () => {
        if (lease.disposed) return;
        lease.disposed = true;
        const manager = lease.manager, signals = lease.signals;
        lease.manager = null; lease.signals = [];
        if (!manager) return;
        try { for (const id of signals) manager.disconnect(id); }
        finally { manager.destroy(); }
    };
    // Register before construction: child-added can synchronously retire the
    // containing thumbnail. No overview/controller reference escapes here.
    actor.connect('destroy', dispose);
    try {
        // A cancelled drag lowers the first WindowClone to the bottom of
        // _contents. Keep the wallpaper (including both sides of a fade)
        // below that entire stack, not among the windows it can reorder.
        const layer = new Clutter.Actor({reactive: false});
        actor._viewport.insert_child_below(layer, actor._contents);
        if (lease.disposed) return lease;
        // Share the native viewport's scale and clipping. setPorthole()
        // moves _contents in monitor coordinates, including negative origins.
        for (const axis of ['x', 'y'])
            actor._contents.bind_property(axis, layer, axis, GObject.BindingFlags.SYNC_CREATE);
        const manager = new BackgroundManager({
            container: layer, monitorIndex: actor.monitorIndex, vignette: false,
        });
        if (lease.disposed) { manager.destroy(); return lease; }
        lease.manager = manager;
        // Keep native settings/source/cache, light/dark/URI/slideshow updates,
        // monitor-relative placement and crossfades. A cold image load or swap
        // must invalidate preferred size even before the next workspace input.
        const relayout = () => { if (!lease.disposed) lease.manager?.backgroundActor?.queue_relayout(); };
        for (const signal of ['loaded', 'changed']) lease.signals.push(manager.connect(signal, relayout));
        relayout();
        return lease;
    } catch (error) { dispose(); throw error; }
}
let MonitorOverview, MonitorLayout;
function monitorTypes(controls) {
    if (MonitorOverview) return;
    const NativeLayout = controls.layout_manager.constructor;
    MonitorLayout = GObject.registerClass(class OpenSpacesOverviewLayout extends NativeLayout {
        _init(...args) { try { super._init(...args); } catch (error) { this.disposeOwner(); throw error; } }
        disposeOwner() {
            if (this._openSpacesDisposed) return; this._openSpacesDisposed = true;
            // LayoutManager is NOT a SignalTracker-destroyable Actor. Native
            // ControlsManagerLayout uses itself as owner of these three leases.
            this._stateAdjustment?.disconnectObject(this);
            global.display.disconnectObject(this); Main.layoutManager.disconnectObject(this);
        }
        _updateWorkAreaBox() {
            if (this.monitorIndex === undefined) return super._updateWorkAreaBox();
            const m = Main.layoutManager.monitors[this.monitorIndex];
            if (!m) return;
            const a = Main.layoutManager.getWorkAreaForMonitor(this.monitorIndex);
            this._workAreaBox.set_origin(a.x - m.x, a.y - m.y);
            this._workAreaBox.set_size(a.width, a.height);
        }
    });
    MonitorOverview = GObject.registerClass(class OpenSpacesMonitorOverview extends WorkspacesView.SecondaryMonitorDisplay {
        _init(index, nativeControls, adjustment, fit, state) {
            super._init(index, nativeControls, adjustment, fit, state);
            this._openSpacesMonitorIndex = index;
            for (const constraint of this.get_constraints()) if ('workArea' in constraint) constraint.workArea = false;
            this._openSpacesDash = new NativeDash();
            this._openSpacesApps = new NativeAppGrid();
            this._openSpacesSearch = new St.Entry({style_class: 'search-entry', hint_text: nativeControls._searchEntry.hint_text,
                can_focus: false, reactive: false, track_hover: true});
            this._openSpacesSearch.set_primary_icon(new St.Icon({style_class: 'search-entry-icon', icon_name: 'edit-find-symbolic'}));
            this._openSpacesSearch.clutter_text.editable = false;
            this._openSpacesSearch.clutter_text.reactive = false;
            this._openSpacesSearchBin = new St.Bin({child: this._openSpacesSearch, reactive: true, can_focus: true, x_align: Clutter.ActorAlign.CENTER});
            this._openSpacesSearchPlaceholder = new St.Widget();
            // Native DND uses PickMode.ALL, not reactive-only picking. This
            // inert layout anchor must not shield real thumbnails/Workspace.
            Shell.util_set_hidden_from_pick(this._openSpacesSearchPlaceholder, true);
            for (const actor of [this._openSpacesSearchBin, this._openSpacesApps, this._openSpacesDash, this._openSpacesSearchPlaceholder]) this.add_child(actor);
            this._syncLayerOrder();
            // Search providers, overlay-key and keybindings have ONE canonical
            // owner. A local native entry transfers focus/text to that owner.
            const searchClick = new Clutter.ClickGesture();
            const focusEntry = () => {
                nativeControls._searchEntry.grab_key_focus();
                // A pointer click must show the caret here even before typing.
                this._openSpacesOwnedOverview?.controller.search?.focusEntry(this);
            };
            searchClick.connect('recognize', focusEntry);
            this._openSpacesSearchBin.add_action(searchClick);
            this._openSpacesSearchBin.connectObject('key-focus-in', focusEntry, this);
            this._openSpacesDash.showAppsButton.connectObject('notify::checked', () => {
                if (!this._openSpacesSyncApps) nativeControls.dash.showAppsButton.checked = this._openSpacesDash.showAppsButton.checked;
            }, this);
            nativeControls.dash.showAppsButton.connectObject('notify::checked', () => this._syncPage(), this);
            state.connectObject('notify::value', () => this._syncPage(), this);
            nativeControls._searchController.connectObject('notify::search-active', () => this._syncPage(), this);
            const layout = new MonitorLayout(this._openSpacesSearchBin, this._openSpacesApps, this._workspacesView,
                this._thumbnails, this._openSpacesSearchPlaceholder, this._openSpacesDash, state);
            this._openSpacesLayout = layout;
            this.connect('destroy', () => { layout.disposeOwner(); this._openSpacesDash.disposePresentation(); releaseThumbnailDrag(this._thumbnails); });
            this.layout_manager = layout;
            this.layout_manager.monitorIndex = index;
            this.layout_manager._updateWorkAreaBox();
            this._syncPage();
        }
        destroy() {
            this._openSpacesLayout?.disposeOwner(); this._openSpacesDash?.disposePresentation(); releaseThumbnailDrag(this._thumbnails);
            super.destroy();
        }
        _syncLayerOrder() {
            // Match native ControlsManager's painter order: the REAL expanding
            // workspace/background covers the opaque Dash. No fade/timing trick.
            for (const [index, actor] of [this._openSpacesSearchBin, this._openSpacesApps, this._openSpacesDash,
                this._openSpacesSearchPlaceholder, this._thumbnails, this._workspacesView].entries())
                this.set_child_at_index(actor, index);
        }
        _updateWorkspacesView() {
            super._updateWorkspacesView();
            if (!this._openSpacesLayout) return; // Native constructor runs first.
            this._openSpacesLayout._workspacesDisplay = this._workspacesView;
            this._syncLayerOrder();
        }
        _syncPage() {
            this._openSpacesSyncApps = true;
            this._openSpacesDash.showAppsButton.checked = this._controls.dash.showAppsButton.checked;
            this._openSpacesSyncApps = false;
            const {initialState, finalState} = this._overviewAdjustment.getStateTransitionParams();
            this._openSpacesApps.visible = Math.max(initialState, finalState) > 1 && !this._controls._searchController.searchActive;
            this._workspacesView.visible = !this._controls._searchController.searchActive;
        }
        vfunc_allocate(box) {
            this.set_allocation(box);
            const local = box.copy(); local.set_origin(0, 0);
            this.layout_manager.allocate(this, local);
        }
    });
}

// A single search controller and a single IM/keyboard path. Keep the two
// real Shell actors parented: unmapping SearchController calls reset().
let SearchAllocation;
function searchAllocation() {
    SearchAllocation ??= GObject.registerClass(class OpenSpacesSearchAllocation extends Clutter.Constraint {
        vfunc_update_allocation(_actor, box) {
            const {monitor, primary, top, view} = this.route;
            const x = monitor.x - primary.x, y = monitor.y - primary.y;
            // MonitorLayout allocates this inert slot with the local Dash,
            // spacing and work area. Never force a sibling layout from here.
            const slot = view._openSpacesSearchPlaceholder;
            if (this.results && slot?.has_allocation()) {
                const target = slot.get_allocation_box();
                box.init_rect(x + target.x1, y + target.y1, target.get_width(), target.get_height());
                return;
            }
            const offset = this.results ? box.y1 - this.route.primaryTop : 0;
            const bottom = this.results ? Math.max(0, primary.height - box.y2) : 0;
            const height = this.results ? Math.max(0, monitor.height - top - offset - bottom) : box.get_height();
            box.init_rect(x, y + top + offset, monitor.width, height);
        }
    });
    return new SearchAllocation();
}

class PointerSearch {
    constructor(controller, switcher) {
        this.controller = controller;
        this.switcher = switcher;
        this.controls = Main.overview._overview.controls;
        const search = this.controls._searchController;
        this.signals = [];
        const on = (actor, name, cb) => this.signals.push([actor, actor.connect(name, cb)]);
        try {
            on(search, 'notify::search-active', () => {
                if (search.searchActive) this.begin();
                else this.finish();
                this.armEscapeAfterSearch();
            });
            on(search, 'notify::visible', () => { if (!search.visible) this.finish(); });
            on(global.stage, 'captured-event', (_stage, event) => {
                this.captureOverviewKey(event);
                return this.controller.ui?.overview?.captureNavigationKey(event) ?? Clutter.EVENT_PROPAGATE;
            });
            // A raw press that completes capture may still be queued in the
            // input method even after physical key-up. Never race that queue.
            this.signals.push([global.stage, global.stage.connect_after('captured-event', (_stage, event) => {
                if (this._gridTap && event.type() === Clutter.EventType.KEY_PRESS &&
                    event.get_key_symbol() === Clutter.KEY_Escape && event.get_flags() === Clutter.EventFlags.NONE &&
                    this.sameGridPress(event)) this._gridTap.forwarded = true;
                return Clutter.EVENT_PROPAGATE;
            })]);
            on(global.stage, 'notify::key-focus', () => this.focusChanged());
            on(this.controls._stateAdjustment, 'notify::gesture-in-progress', () => this.clearPickerEscape());
            on(Main.overview, 'hiding', () => this.clearPickerEscape());
            on(global.display, 'workareas-changed', () => {
                if (this.route) this.updateArea();
            });
            for (const [object, signal] of [[Main.overview, 'hidden'], [Main.layoutManager, 'monitors-changed']])
                on(object, signal, () => { this.clearPickerEscape(); this.release(); });
            if (search.searchActive) this.begin();
        } catch (error) { this.destroy(); throw error; }
    }
    focusEntry(view) {
        const search = this.controls._searchController;
        if (search.searchActive || !search._entry.contains(global.stage.get_key_focus())) return;
        const monitor = Main.layoutManager.monitors[view._openSpacesMonitorIndex];
        if (monitor && this.controls._workspacesDisplay._workspacesViews[monitor.index] === view)
            this.begin(monitor);
    }
    updateArea() {
        const r = this.route;
        const top = m => Main.layoutManager.getWorkAreaForMonitor(m.index).y - m.y;
        if (Main.layoutManager.monitors[r.monitor.index] !== r.monitor || Main.layoutManager.primaryMonitor !== r.primary) {
            this.release();
            return;
        }
        r.top = top(r.monitor);
        r.primaryTop = top(r.primary);
        this.controls.queue_relayout();
    }
    begin(monitor = this.switcher.pointerMonitor()) {
        if (!Main.overview.visibleTarget || Main.sessionMode.isLocked) return;
        if (this.route?.monitor !== monitor) this.release();
        const primary = Main.layoutManager.primaryMonitor;
        if (!monitor || !primary || monitor === primary) return;
        const view = this.controls._workspacesDisplay._workspacesViews[monitor.index];
        if (!view || view.get_parent() !== Main.layoutManager.overviewGroup) return;
        const search = this.controls._searchController;
        try {
            if (!this.route) {
                const route = this.route = {monitor, primary, view, hidden: [], constraints: [], clip: this.controls.clip_to_allocation};
                route.destroy = view.connect('destroy', () => this.release(true));
                this.updateArea();
                if (route !== this.route) return;
                this.controls.clip_to_allocation = false;
                for (const actor of [this.controls._searchEntryBin, search]) {
                    const constraint = searchAllocation();
                    constraint.route = route;
                    constraint.results = actor === search;
                    actor.add_constraint(constraint);
                    route.constraints.push([actor, constraint]);
                }
            }
            // Overlapping secondary chrome must neither draw nor intercept
            // picks. A focused empty entry alone does not hide the thumbnails.
            const overlap = view._openSpacesSearchBin ? [view._openSpacesSearchBin, search.searchActive && view._thumbnails] : [view];
            for (const actor of overlap) {
                if (!actor?.visible || this.route.hidden.includes(actor)) continue;
                this.route.hidden.push(actor);
                actor.hide();
            }
        } catch (error) { this.release(); throw error; }
    }
    finish() {
        // Keep the results on the same display through the native fade-out.
        const search = this.controls._searchController;
        if (!search.searchActive && !search.visible) this.release();
    }
    release(retiring = false) {
        const route = this.route;
        if (!route) return;
        this.route = null;
        for (const [actor, constraint] of route.constraints) {
            if (constraint.get_actor() === actor) actor.remove_constraint(constraint);
            constraint.route = null;
        }
        if (route.clip && !this.controls.clip_to_allocation) this.controls.clip_to_allocation = true;
        if (!retiring) {
            route.view.disconnect(route.destroy);
            for (const actor of route.hidden) actor.show();
        }
    }
    destroy() {
        this.destroyed = true;
        for (const [object, id] of this.signals.splice(0)) object.disconnect(id);
        this.clearPickerEscape();
        this.release();
    }
    captureOverviewKey(event) {
        if (this.destroyed || (!this.controller.active && !this._escapeAfterSearch) || Main.actionMode !== Shell.ActionMode.OVERVIEW ||
            !Main.overview.visible || Main.overview.animationInProgress) return Clutter.EVENT_PROPAGATE;
        const type = event.type();
        if (type !== Clutter.EventType.KEY_PRESS && type !== Clutter.EventType.KEY_RELEASE) {
            if ((this._escapeAfterSearch || this._gridTap || this._leftGrid) && (type === Clutter.EventType.BUTTON_PRESS || type === Clutter.EventType.TOUCH_BEGIN ||
                type === Clutter.EventType.SCROLL)) this.clearPickerEscape();
            return Clutter.EVENT_PROPAGATE;
        }
        const key = event.get_key_symbol();
        if (key === Clutter.KEY_Escape) {
            if (this._gridTap || this._leftGrid || this.controls.dash.showAppsButton.checked)
                this.observeGridEscape(event, type);
            else if (this._escapeAfterSearch) this.observeEscapeAfterSearch(event, type);
            else if (this.controller.active && type === Clutter.EventType.KEY_PRESS) this.observePickerEscape(event);
            return Clutter.EVENT_PROPAGATE;
        }
        if (type !== Clutter.EventType.KEY_PRESS) return Clutter.EVENT_PROPAGATE;
        if (this._pickerEscape || this._pickerEscapeIdle || this._escapeAfterSearch || this._gridTap || this._leftGrid)
            this.clearPickerEscape();
        return Clutter.EVENT_PROPAGATE;
    }
    focusChanged() {
        // On search reset GNOME sets focus to null, then show-chrome can
        // immediately focus the returning preview under a stationary mouse.
        // Do not change focus or redirect keys from a menu, entry or dialog.
        const focus = global.stage.get_key_focus();
        if (this.route && (!focus || !this.controls._searchEntry.contains(focus))) this.finish();
        // ControlsManager transfers focus through itself to WorkspacesDisplay
        // at the end of the grid animation. Never follow it into a text field.
        if (this._gridTap || this._leftGrid) {
            if (focus !== null && focus !== this.controls && focus !== this.controls._appDisplay &&
                focus !== this.controls._workspacesDisplay && !this.pickerPreview(focus)) this.clearPickerEscape();
            return;
        }
        if (!this._escapeAfterSearch && !this._pickerEscape && !this._pickerEscapeIdle) return;
        const reset = this._escapeAfterSearch;
        if (!reset || this.escapeAfterSearchGrab() !== reset.grab) this.clearPickerEscape();
    }
    pickerPreview(focus) {
        if (!focus?.metaWindow || !focus.mapped) return false;
        const index = focus.metaWindow.get_monitor();
        const view = this.controls._workspacesDisplay._workspacesViews[index];
        // A stock ExtraWorkspaceView can own a Workspace(null, ...).
        // Ask the current display rather than inferring the slot from Meta.
        const workspace = view?.getActiveWorkspace();
        return workspace?.monitorIndex === index && workspace.contains(focus) && workspace._windows.includes(focus);
    }
    pickerEscapeGrab(focus = this.controls._workspacesDisplay, grid = false) {
        const overview = Main.overview, stage = global.stage, display = this.controls._workspacesDisplay;
        const search = this.controls._searchController, keyController = search._stageKeyController;
        if (this.destroyed || this.controller.frozen || Main.sessionMode.isLocked ||
            !overview.visible || !overview.visibleTarget || overview.animationInProgress ||
            this.controls._stateAdjustment.value !== (grid ? ControlsState.APP_GRID : ControlsState.WINDOW_PICKER) ||
            this.controls._stateAdjustment.getStateTransitionParams().transitioning ||
            overview._inItemDrag || overview._inWindowDrag || overview._inXdndDrag || display._gestureActive ||
            search.searchActive || this.controls.dash.showAppsButton.checked !== grid || search._text.has_preedit() ||
            !display.reactive || stage.get_key_focus() !== focus || keyController?.get_actor() !== stage || !keyController.enabled ||
            Main.actionMode !== Shell.ActionMode.OVERVIEW || Main.modalCount !== 1 || !overview._grab ||
            Main.modalActorFocusStack[0]?.grab !== overview._grab || stage.get_grab_actor() !== stage || global.display.is_grabbed())
            return null;
        return overview._grab;
    }
    gridEscapeGrab(grid) {
        const focus = global.stage.get_key_focus(), apps = this.controls._appDisplay;
        if (!this.controller.active || Main.inputMethod?.hasPreedit?.() || this.controls._searchController._entry.get_text() !== '') return null;
        if (grid) {
            if (!apps?.mapped || apps._displayingDialog || (focus !== apps && focus !== null)) return null;
            for (const view of this.controls._workspacesDisplay._workspacesViews ?? [])
                if (view?._openSpacesApps?._displayingDialog) return null;
        } else if (focus !== this.controls._workspacesDisplay && focus !== null && !this.pickerPreview(focus)) return null;
        return this.pickerEscapeGrab(focus, grid);
    }
    sameGridPress(event) {
        const tap = this._gridTap;
        return tap && tap.device === event.get_source_device() && tap.time === event.get_time_us() && tap.code === event.get_key_code();
    }
    observeGridEscape(event, type) {
        // Super+A uses AppDisplay, not the picker. Let Shell and any IM
        // finish the press first. A release must match this physical tap;
        // repeats and IM copies never start another step.
        const flags = event.get_flags(), device = event.get_source_device();
        const code = event.get_key_code(), time = event.get_time_us();
        if (!device || event.get_state() !== 0) { this.clearPickerEscape(); return; }
        const tap = this._gridTap;
        if (type === Clutter.EventType.KEY_PRESS) {
            if (this._pickerEscapeIdle) return;
            if (flags === Clutter.EventFlags.FLAG_INPUT_METHOD && this.sameGridPress(event)) {
                tap.replayed = true;
                if (tap.release) this.finishGridTap(tap);
                return;
            }
            if (flags !== Clutter.EventFlags.NONE) return;
            // A lost release cannot keep this path armed indefinitely.
            if (tap && GLib.get_monotonic_time() <= tap.deadline) return;
            const grid = this.controls.dash.showAppsButton.checked;
            const grab = this.gridEscapeGrab(grid), last = this._leftGrid;
            this.clearPickerEscape();
            if (!grab || (!grid && (!last || grab !== last.grab || device !== last.device ||
                code !== last.code || time <= last.time))) return;
            this._gridTap = {grid, grab, device, code, time, focus: global.stage.get_key_focus(),
                deadline: GLib.get_monotonic_time() + ESCAPE_REPLAY_MAX_US};
            return;
        }
        if (!tap || tap.device !== device || tap.code !== code || time <= tap.time || flags !== Clutter.EventFlags.NONE) return;
        tap.release = time;
        this.finishGridTap(tap);
    }
    finishGridTap(tap) {
        this._gridTap = null;
        if (tap.grab !== Main.overview._grab || GLib.get_monotonic_time() > tap.deadline) return;
        const button = this.controls.dash.showAppsButton;
        // A stock press already changed the button, possibly mid-animation.
        // Only a *new* tap in the resulting picker may close Overview.
        const next = {grab: tap.grab, device: tap.device, code: tap.code, time: tap.release};
        if (tap.grid && !button.checked) { this._leftGrid = next; return; }
        if (this.gridEscapeGrab(tap.grid) !== tap.grab || tap.focus !== global.stage.get_key_focus()) return;
        this._gridTap = tap;
        // A stopped raw event never reached the after-handler. Otherwise
        // only an exact unhandled IM replay can authorize this fallback.
        if (tap.forwarded && !tap.replayed) return;
        this._pickerEscapeIdle = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pickerEscapeIdle = 0;
            this._gridTap = null;
            if (GLib.get_monotonic_time() > tap.deadline || Clutter.get_current_event()) return;
            if (tap.grid && !button.checked && tap.grab === Main.overview._grab) {
                this._leftGrid = next;
                return;
            }
            if (this.gridEscapeGrab(tap.grid) !== tap.grab || tap.focus !== global.stage.get_key_focus()) return;
            if (tap.grid) {
                this._leftGrid = next;
                button.checked = false; // Native transition, shared by every display.
            } else Main.overview.hide();
        });
    }
    observePickerEscape(event) {
        const flags = event.get_flags();
        const grab = event.get_state() === 0 ? this.pickerEscapeGrab() : null;
        const device = grab && event.get_source_device();
        if (!device) { this.clearPickerEscape(); return; }
        const now = GLib.get_monotonic_time();
        const time = event.get_time_us(), code = event.get_key_code();
        if (flags === Clutter.EventFlags.NONE) {
            this.clearPickerEscape();
            this._pickerEscape = {grab, device, time, code, deadline: now + ESCAPE_REPLAY_MAX_US};
            return;
        }
        if (flags !== Clutter.EventFlags.FLAG_INPUT_METHOD) return;
        const original = this._pickerEscape;
        if (!original || original.grab !== grab || original.device !== device || original.time !== time ||
            original.code !== code || now > original.deadline) return;
        this._pickerEscape = null;
        // GNOME 51 can lose the unhandled IM replay between stage capture and
        // the native SearchController. Give the normal dispatch priority; if it
        // hides the overview, 'hiding' cancels this one-shot. The ordinary
        // WorkspacesDisplay path still requires a matched IM replay.
        this.deferPickerEscape(original.deadline, () => this.pickerEscapeGrab() === grab);
    }
    escapeAfterSearchGrab() {
        // SearchController.reset() clears focus to NULL (the stage receives
        // keys), not WorkspacesDisplay; text IM may no longer replay Esc.
        if (this.controls._searchController._entry.get_text() !== '') return null;
        const focus = global.stage.get_key_focus();
        if (focus !== null && !this.pickerPreview(focus)) return null;
        return this.pickerEscapeGrab(focus);
    }
    armEscapeAfterSearch() {
        this.clearPickerEscape();
        const search = this.controls._searchController, event = Clutter.get_current_event();
        if (search.searchActive || !event || event.type() !== Clutter.EventType.KEY_PRESS ||
            event.get_key_symbol() !== Clutter.KEY_Escape || event.get_state() !== 0) return;
        const flags = event.get_flags();
        if (flags !== Clutter.EventFlags.NONE && flags !== Clutter.EventFlags.FLAG_INPUT_METHOD) return;
        const grab = this.escapeAfterSearchGrab(), device = grab && event.get_source_device();
        if (device) this._escapeAfterSearch = {grab, device, code: event.get_key_code(), time: event.get_time_us(), released: false};
    }
    observeEscapeAfterSearch(event, type) {
        const reset = this._escapeAfterSearch;
        if (event.get_state() !== 0 || this.escapeAfterSearchGrab() !== reset.grab) { this.clearPickerEscape(); return; }
        if (event.get_source_device() !== reset.device || event.get_key_code() !== reset.code ||
            event.get_time_us() <= reset.time) return;
        if (type === Clutter.EventType.KEY_RELEASE) { reset.released = true; return; }
        // A distinct tap after a release, not the reset press, its IM copy or
        // holding the same key. Always let native dispatch have first chance.
        if (!reset.released || event.get_flags() !== Clutter.EventFlags.NONE || this._pickerEscapeIdle) return;
        this.deferPickerEscape(GLib.get_monotonic_time() + ESCAPE_REPLAY_MAX_US, () => {
            this._escapeAfterSearch = null;
            return this.escapeAfterSearchGrab() === reset.grab;
        });
    }
    deferPickerEscape(deadline, stillInPicker) {
        this._pickerEscapeIdle = GLib.idle_add_once(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._pickerEscapeIdle = 0;
            if (GLib.get_monotonic_time() <= deadline && !Clutter.get_current_event() && stillInPicker()) Main.overview.hide();
        });
    }
    clearPickerEscape() {
        this._gridTap = this._leftGrid = null;
        this._escapeAfterSearch = null;
        this._pickerEscape = null;
        if (this._pickerEscapeIdle) {
            GLib.Source.remove(this._pickerEscapeIdle);
            this._pickerEscapeIdle = 0;
        }
    }
}

export class NativeOverview {
    static followPointer(controller, switcher) { return new PointerSearch(controller, switcher); }
    constructor(controller, ui) {
        this.controller = controller; this.ui = ui;
        this.patches = new InjectionManager(); this.views = new Set(); this.thumbnails = new Set();
        this.indicators = new Map(); this.signals = []; this.appMenus = new Map(); this.folders = new Map();
        this.thumbnailSizes = new Map(); this.thumbnailSizeConflicts = new Set();
        this.thumbnailBirths = new WeakMap(); this.thumbnailTransactions = new WeakSet(); this.thumbnailBoxEpochs = new WeakMap();
        this.thumbnailBoxBindings = new WeakMap(); this.thumbnailFills = new WeakSet();
        this.controls = Main.overview._overview.controls;
        if (typeof this.controls.layout_manager.constructor.prototype._updateWorkAreaBox !== 'function' ||
            !this.controls._thumbnailsBox || !Main.panel.statusArea.activities.get_first_child()._workspacesAdjustment)
            throw new Error('Unsupported GNOME Shell overview or panel API.');
        monitorTypes(this.controls);
        // No visible old native membership transaction may outlive enable/disable.
        const wasVisible = Main.overview.visible;
        if (wasVisible) this.controls._workspacesDisplay.hide();
        try {
        this.install();
        this.connect(controller.settings, `changed::${THUMBNAIL_SCALE_KEY}`, () => this.updateThumbnailSizes());
        this.bindThumbnails(this.controls._thumbnailsBox, global.display.get_primary_monitor());
        this.bindActivities(Main.panel.statusArea.activities, global.display.get_primary_monitor(), true);
        if (wasVisible) this.controls._workspacesDisplay.prepareToEnterOverview();
        const reorder = global.workspace_manager.connect_after('workspaces-reordered', () => {
            for (const view of this.views) view._workspaces.sort((a, b) => a._openSpacesSlot - b._openSpacesSlot);
            for (const box of this.thumbnails) this.reconcileThumbnails(box);
            this.refresh();
        });
        this.signals.push([global.workspace_manager, reorder]);
        } catch (error) { this.destroy(); throw error; }
    }
    connect(object, signal, callback) { this.signals.push([object, object.connect(signal, callback)]); }
    alignPickerClock(adjustment, transition) {
        // GNOME 51 starts its shared timeline before the first paint. With
        // several new view trees that paint can consume much of the tween,
        // revealing a secondary Dash in one jump. Re-anchor the same running
        // timeline at frame zero once the initial scene has painted. Keeping
        // it installed and running during preparation preserves double-Super,
        // native cancellation and the original completion callback.
        this.clearPickerClock();
        const key = ({x, y, width, height}) => `${x}:${y}:${width}:${height}`;
        const layout = Main.layoutManager, stage = global.stage;
        const remaining = new Set(layout.monitors.map(key));
        const area = new Mtk.Rectangle();
        const entry = this.pickerClock = {stage, layout, paint: 0, topology: 0, timeout: 0};
        entry.paint = stage.connect('after-paint', (_stage, view) => {
            if (this.pickerClock !== entry) return;
            if (adjustment.get_transition('value') !== transition || !transition.is_playing() ||
                adjustment.value !== ControlsState.HIDDEN || transition.get_elapsed_time() !== 0) {
                this.clearPickerClock(entry);
                return;
            }
            if (!view) return;
            view.get_layout(area);
            if (!remaining.delete(key(area)) || remaining.size) return;
            this.clearPickerClock(entry);
            // pause/start resets Clutter's first-tick timestamp, not the
            // interval, duration or easing. It never removes the transition.
            transition.pause();
            if (adjustment.get_transition('value') === transition) transition.start();
        });
        entry.topology = layout.connect('monitors-changed', () => this.clearPickerClock(entry));
        // Undamaged/absent views must not keep an observer alive. The native
        // animation remains in charge if there is no matching zero frame.
        entry.timeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            entry.timeout = 0;
            this.clearPickerClock(entry);
            return GLib.SOURCE_REMOVE;
        });
    }
    clearPickerClock(entry = this.pickerClock) {
        if (!entry || this.pickerClock !== entry) return;
        this.pickerClock = null;
        entry.stage.disconnect(entry.paint);
        entry.layout.disconnect(entry.topology);
        if (entry.timeout) GLib.Source.remove(entry.timeout);
    }
    group(index) { return this.controller.groups.find(g => g.index === index); }
    count(index) { return this.controller.localCount(index); }
    keys(index) { const g = this.group(index); return this.controller.dynamic ? g?.slots ?? ['s0'] : Array.from({length: this.count(index)}, (_, i) => i); }
    actorSlot(actor) { return this.controller.dynamic ? this.group(actor.monitorIndex ?? actor._monitorIndex)?.slots.indexOf(actor._openSpacesSlotKey) ?? -1 : actor._openSpacesSlot; }
    projectionSpec(index) { return this._refreshSpecs?.get(index) ?? this.ui.monitorSpec(index); }
    selected(index) { return this.group(index)?.selected ?? 0; }
    adjustment(actor, index) {
        return new St.Adjustment({actor, lower: 0, upper: this.count(index), page_size: 1,
            step_increment: 1, page_increment: 1, value: this.selected(index)});
    }
    member(window, index, slot) {
        const c = this.controller, record = c.records.get(c.root(window));
        if (!record) return window.get_monitor() === index && window.located_on_workspace(this.meta(index, slot));
        const group = record.group.index >= 0 ? record.group : record.fallback;
        return group?.index === index && window.get_monitor() === index && (record.pinned || c.effectiveSlot(record) === slot);
    }
    bindActivities(activities, index, primary = false) {
        const indicators = activities.get_first_child();
        const original = indicators._workspacesAdjustment;
        if (!original || this.indicators.has(indicators)) return;
        original.disconnectObject(indicators);
        const local = this.adjustment(indicators, index);
        indicators._workspacesAdjustment = local;
        local.connectObject('notify::value', () => indicators._updateExpansion(),
            'notify::upper', () => indicators._recalculateDots(), indicators);
        this.indicators.set(indicators, {original, local, index, primary});
        if (!primary) indicators.connect('destroy', () => this.indicators.delete(indicators));
        indicators._recalculateDots();
    }
    bindThumbnails(box, index) {
        if (box._openSpacesOverview === this) { this.rebindThumbnails(box, index); return; }
        box._openSpacesOverview = this;
        box._openSpacesOriginalAdjustment = box._scrollAdjustment;
        box._scrollAdjustment.disconnectObject(box);
        box._scrollAdjustment = this.adjustment(box, index);
        box._scrollAdjustment.connectObject('notify::value', () => box._updateIndicator(), box);
        this.thumbnails.add(box);
        this.rebindThumbnails(box, index);
        this.updateThumbnailSize(box);
        const dispose = () => { this.thumbnails.delete(box); this.thumbnailSizes.delete(box); this.thumbnailSizeConflicts.delete(box); };
        if (box === this.controls._thumbnailsBox) this.connect(box, 'destroy', dispose);
        else box.connect('destroy', dispose);
        if (Main.overview.visible) { box._destroyThumbnails(); box._createThumbnails(); }
        box._updateShouldShow();
    }
    updateThumbnailSize(box) {
        const percent = Number.parseInt(thumbnailScale(this.controller.settings), 10);
        const lease = this.thumbnailSizes.get(box), current = Object.getOwnPropertyDescriptor(box, '_maxThumbnailScale');
        // A later extension write wins. Never fight it in allocation or overwrite
        // its value or descriptor on teardown.
        if (lease && (!current || current.value !== lease.value || current.get || current.set ||
            !current.writable || !current.configurable || current.enumerable !== lease.enumerable)) {
            this.thumbnailSizes.delete(box); this.thumbnailSizeConflicts.add(box);
        }
        if (this.thumbnailSizeConflicts.has(box)) return;
        let owned = this.thumbnailSizes.get(box);
        if (!owned) {
            if (current && !current.configurable) { this.thumbnailSizeConflicts.add(box); return; }
            owned = {descriptor: current, enumerable: current?.enumerable ?? true};
            this.thumbnailSizes.set(box, owned);
        }
        owned.value = (percent / 100) * Thumbnail.MAX_THUMBNAIL_SCALE;
        // Native requests/allocation/fit/indicator/click/DND all read this SAME
        // per-instance cap. Do not scale a rendered actor or copy native layout.
        Object.defineProperty(box, '_maxThumbnailScale', {value: owned.value, writable: true, configurable: true, enumerable: owned.enumerable});
        box.queue_relayout();
    }
    restoreThumbnailSize(box) {
        const lease = this.thumbnailSizes.get(box); if (!lease) return;
        this.thumbnailSizes.delete(box);
        const current = Object.getOwnPropertyDescriptor(box, '_maxThumbnailScale');
        if (!current || current.value !== lease.value || !current.writable || !current.configurable ||
            current.get || current.set || current.enumerable !== lease.enumerable) return;
        if (lease.descriptor) Object.defineProperty(box, '_maxThumbnailScale', lease.descriptor);
        else delete box._maxThumbnailScale;
        box.queue_relayout();
    }
    updateThumbnailSizes() { for (const box of this.thumbnails) this.updateThumbnailSize(box); }
    leaseOverviewSwipe() {
        const display = this.controls._workspacesDisplay, tracker = display._swipeTracker;
        this.swipeLeases = [];
        const originals = ['begin', 'update', 'end'].map(signal => {
            const original = GObject.signal_handler_find(tracker, {signalId: signal});
            if (!original) throw new Error('Native overview SwipeTracker handler missing: ' + signal);
            return {signal, original};
        });
        for (const {signal, original} of originals) {
            tracker.block_signal_handler(original);
            const callback = signal === 'begin' ? (_tracker, monitor) => this.beginSwipe(monitor)
                : signal === 'update' ? (_tracker, progress) => this.updateSwipe(progress)
                    : (_tracker, duration, progress) => this.finishSwipe(duration, progress);
            this.swipeLeases.push({tracker, original, own: tracker.connect(signal, callback)});
        }
    }
    beginSwipe(index) {
        this.cancelSwipe();
        const display = this.controls._workspacesDisplay, container = display._workspacesViews[index];
        const view = index === display._primaryIndex ? container : container?._workspacesView;
        const group = this.group(index), spec = this.ui.monitorSpec(index);
        if (!view || !group || !this.current(index, group, spec)) return;
        const adjustment = view._scrollAdjustment, tracker = display._swipeTracker;
        adjustment.remove_transition('value'); view._animating = false;
        const progress = adjustment.value / adjustment.page_size;
        this.swipe = {view, display, index, group, spec, adjustment, initialSelection: group.selected};
        display._gestureActive = true; view.startTouchGesture();
        const distance = tracker.orientation === Clutter.Orientation.VERTICAL ? view.height : view.width;
        tracker.confirmSwipe(distance, Array.from({length: this.count(index)}, (_, i) => i), progress, Math.round(progress));
    }
    updateSwipe(progress) {
        const swipe = this.swipe;
        if (swipe && this.current(swipe.index, swipe.group, swipe.spec)) swipe.adjustment.value = progress * swipe.adjustment.page_size;
    }
    finishSwipe(duration, progress) {
        const swipe = this.swipe;
        if (!swipe) return;
        const slot = Math.min(this.count(swipe.index) - 1, Math.max(0, Math.round(progress)));
        swipe.adjustment.ease(slot, {duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC, onComplete: () => {
            if (this.swipe !== swipe) return;
            if (this.current(swipe.index, swipe.group, swipe.spec)) this.controller.select(swipe.index, slot);
            this.cancelSwipe(); this.controller.queueDynamic();
        }});
    }
    cancelSwipe() {
        const swipe = this.swipe;
        if (!swipe) return;
        this.swipe = null;
        if (this.views.has(swipe.view)) {
            swipe.adjustment.remove_transition('value'); swipe.view.endTouchGesture();
        }
        swipe.display._gestureActive = false;
        if (!this.destroyed && this.controller._dynamicDeferred) this.controller.queueDynamic();
    }
    releaseOverviewSwipe() {
        this.cancelSwipe();
        const tracker = this.swipeLeases?.[0]?.tracker;
        // Native interruption emits end BEFORE reset. Drain local progress with
        // our handlers installed, not originals which expect a GLOBAL ordinal.
        if (tracker) { if (tracker._snapPoints.length) tracker._interrupt(); else tracker._reset(); }
        for (const {tracker: source, original, own} of this.swipeLeases ?? []) { source.disconnect(own); source.unblock_signal_handler(original); }
        this.swipeLeases = [];
    }
    reconcileView(view) {
        const index = view._monitorIndex, keys = this.keys(index), old = new Map(view._workspaces.map(ws => [ws._openSpacesSlotKey, ws]));
        const next = keys.map((key, slot) => {
            let workspace = old.get(key);
            if (workspace) old.delete(key);
            else { workspace = new Workspace.Workspace(this.meta(index, slot), index, view._overviewAdjustment); view.add_child(workspace); }
            this.projectWorkspace(workspace, index, slot, key); view.set_child_at_index(workspace, slot); return workspace;
        });
        for (const workspace of old.values()) workspace.destroy();
        const changed = next.length !== view._workspaces.length || next.some((ws, i) => ws !== view._workspaces[i]);
        view._workspaces = next;
        if (view._scrollAdjustment) view._scrollAdjustment.upper = keys.length;
        if (changed) { view._updateWorkspacesState(); view._updateVisibility(); view.queue_relayout(); }
        return changed;
    }
    rebindThumbnails(box, index = box._monitorIndex) {
        this.thumbnailBoxBindings ??= new WeakMap();
        const old = this.thumbnailBoxBindings.get(box), spec = this.projectionSpec(index);
        box._monitorIndex = index;
        if (old && old.index === index && JSON.stringify(old.spec) === JSON.stringify(spec)) return;
        this.thumbnailBoxBindings.set(box, {index, spec: spec ? [...spec] : null});
        if (!old) return;
        this.retireThumbnails(box);
        // The canonical box survives primary/index changes. Numeric fixed-mode
        // keys are not physical identity: rebuild leaves, never retag them.
        box._destroyThumbnails();
        if (Main.overview.visible && !this.thumbnailTransactions.has(box)) box._createThumbnails();
    }
    cleanupEmptyThumbnails(box, holder = box._transientSignalHolder) {
        if (box._thumbnails.length || !holder || box._transientSignalHolder !== holder) return;
        delete box._transientSignalHolder;
        holder.destroy(); box._unqueueUpdateStates(); box._indicator.hide();
    }
    reconcileThumbnails(box) {
        if (this.controller._resizing || this.thumbnailTransactions?.has(box)) return;
        this.rebindThumbnails(box);
        if (!box._thumbnails.length && Main.overview.visible && !Main.overview.closing &&
            box._openSpacesOverview === this && this.thumbnails.has(box) && !this.thumbnailFills?.has(box) &&
            this.current(box._monitorIndex, this.group(box._monitorIndex), this.projectionSpec(box._monitorIndex)))
            box._createThumbnails();
        if (!box._thumbnails.length) return;
        const index = box._monitorIndex, keys = this.keys(index), wanted = new Set(keys), oldOrder = [...box._thumbnails];
        const physical = this.projectionSpec(index), liveBirth = t => this.currentThumbnail(t, keys, physical);
        for (const thumbnail of [...box._thumbnails]) {
            if (thumbnail.state > Thumbnail.ThumbnailState.NORMAL) continue;
            const slot = keys.indexOf(thumbnail._openSpacesSlotKey);
            if (slot >= 0) this.projectThumbnail(thumbnail, index, slot, keys[slot]);
            if (slot >= 0 && liveBirth(thumbnail)) continue;
            const live = box._thumbnails.filter(t => t.state <= Thumbnail.ThumbnailState.NORMAL);
            box.removeThumbnails(live.indexOf(thumbnail), 1); thumbnail._openSpacesSlot = -1;
        }
        for (const [slot, key] of keys.entries()) {
            let thumbnail = box._thumbnails.find(t => t._openSpacesSlotKey === key && liveBirth(t));
            if (!thumbnail) {
                box.addThumbnails(slot, 1);
                // Only a ready factory-proven birth is a candidate. A foreign
                // factory inserting an old actor cannot manufacture provenance.
                thumbnail = box._thumbnails.find(t => t._openSpacesSlotKey === key && liveBirth(t));
            }
            if (thumbnail) this.projectThumbnail(thumbnail, index, slot, key);
        }
        const retiring = box._thumbnails.filter(t => t.state > Thumbnail.ThumbnailState.NORMAL), anchors = new Map();
        const active = new Map(box._thumbnails.filter(t => liveBirth(t)).map(t => [t._openSpacesSlotKey, t]));
        for (const thumbnail of retiring) {
            const following = oldOrder.slice(oldOrder.indexOf(thumbnail) + 1).find(t => liveBirth(t) && wanted.has(t._openSpacesSlotKey));
            const key = following?._openSpacesSlotKey ?? null;
            if (!anchors.has(key)) anchors.set(key, []); anchors.get(key).push(thumbnail);
        }
        // Keep an unknown/non-ready actor in native accounting, never adopt or
        // silently drop it from the native state machine.
        const unknown = box._thumbnails.filter(t => t.state <= Thumbnail.ThumbnailState.NORMAL && !liveBirth(t));
        box._thumbnails = keys.flatMap(key => [...(anchors.get(key) ?? []), active.get(key)]).filter(Boolean)
            .concat(anchors.get(null) ?? [], unknown);
        box._thumbnails.forEach((thumbnail, position) => box.set_child_at_index(thumbnail, position));
        box.set_child_above_sibling(box._indicator, null);
        box._scrollAdjustment.upper = keys.length; box._updateShouldShow(); box._queueUpdateStates(); box.queue_relayout();
    }
    installThumbnailFactory() {
        if (this.thumbnailFactory) return;
        const self = this, target = Thumbnail.ThumbnailsBox.prototype, original = target.addThumbnails;
        this.thumbnailFactory = thumbnailFactoryLease(target, function (start, count) {
            if (self.destroyed || this._openSpacesOverview !== self) return original.call(this, start, count);
            return self.addOwnedThumbnails(this, start, count);
        });
    }
    releaseThumbnailFactory() { revokeThumbnailFactory(this.thumbnailFactory); this.thumbnailFactory = null; }
    retireThumbnails(box) {
        this.thumbnailBoxEpochs.set(box, (this.thumbnailBoxEpochs.get(box) ?? 0) + 1);
        for (const actor of box._thumbnails) {
            const birth = this.thumbnailBirths.get(actor); if (birth) retireThumbnailBirth(birth);
        }
    }
    currentThumbnail(thumbnail, keys = null, physical = null) {
        if (this.destroyed) return false;
        const birth = this.thumbnailBirths?.get(thumbnail);
        if (!birth || !birth.ready || birth.retired || thumbnail._removed || thumbnail.state > Thumbnail.ThumbnailState.NORMAL) return false;
        const box = birth.box, index = thumbnail.monitorIndex, slot = this.actorSlot(thumbnail);
        if (!Number.isSafeInteger(slot) || slot < 0 || (keys ?? this.keys(index))[slot] !== thumbnail._openSpacesSlotKey) return false;
        return box._openSpacesOverview === this && this.thumbnails.has(box) && box._monitorIndex === index &&
            box._thumbnails.includes(thumbnail) && thumbnail.get_parent() === box &&
            JSON.stringify(birth.spec) === JSON.stringify(thumbnail._openSpacesSpec) &&
            JSON.stringify(thumbnail._openSpacesGroup?.spec) === JSON.stringify(birth.spec) &&
            Array.isArray(birth.spec) && birth.spec.length > 0 && Boolean(birth.spec[0]) &&
            this.group(index) === thumbnail._openSpacesGroup && thumbnail._openSpacesGroup.index === index &&
            JSON.stringify(physical ?? this.ui.monitorSpec(index)) === JSON.stringify(birth.spec);
    }
    addOwnedThumbnails(box, start, count) {
        if (this.destroyed || this.controller._resizing || !this.thumbnails.has(box) || box._openSpacesOverview !== this ||
            this.thumbnailTransactions.has(box) || !Number.isSafeInteger(start) || start < 0 ||
            !Number.isSafeInteger(count) || count <= 0) return;
        const index = box._monitorIndex, group = this.group(index), physical = this.ui.monitorSpec(index);
        if (!this.current(index, group, physical) || JSON.stringify(group.spec) !== JSON.stringify(physical)) return;
        const spec = [...physical], keys = [...this.keys(index)], epoch = this.thumbnailBoxEpochs.get(box) ?? 0;
        const array = box._thumbnails, counts = box._stateCounts;
        const length = Math.max(0, Math.min(count, keys.length - start));
        if (!length) return;
        const plan = Array.from({length}, (_, offset) => {
            const slot = start + offset; return {slot, key: keys[slot], meta: this.meta(index, slot)};
        });
        const valid = () => !this.destroyed && box._openSpacesOverview === this && this.thumbnails.has(box) &&
            box._monitorIndex === index && box._thumbnails === array && box._stateCounts === counts &&
            (this.thumbnailBoxEpochs.get(box) ?? 0) === epoch &&
            this.current(index, group, spec) && JSON.stringify(group.spec) === JSON.stringify(spec) &&
            JSON.stringify(this.keys(index)) === JSON.stringify(keys) &&
            plan.every(item => item.meta && this.meta(index, item.slot) === item.meta);
        if (!valid()) return;
        const staged = [], splice = box._spliceIndex;
        let complete = false;
        this.thumbnailTransactions.add(box);
        try {
            for (const item of plan) {
                if (!valid()) return;
                // This direct native new, not an array diff or an unknown
                // delegated factory, proves birth. Pass the mapped workspace
                // BEFORE native scans/clones/subscriptions. No _init override.
                const actor = new Thumbnail.WorkspaceThumbnail(item.meta, index);
                const birth = {box, spec: [...spec], ready: false, retired: false, pending: true};
                const entry = {actor, birth, item, counted: false, state: null}; staged.push(entry);
                actor.connect('destroy', retireThumbnailBirth.bind(null, birth));
                if (!valid() || actor.monitorIndex !== index || actor.metaWorkspace !== item.meta || actor._removed ||
                    this.thumbnailBirths.has(actor) ||
                    (actor._openSpacesGroup !== undefined && actor._openSpacesGroup !== group) ||
                    (actor._openSpacesSpec !== undefined && JSON.stringify(actor._openSpacesSpec) !== JSON.stringify(spec))) return;
            }
            if (!valid()) return;
            for (const {actor, birth, item} of staged) {
                this.thumbnailBirths.set(actor, birth); actor._openSpacesGroup = group; actor._openSpacesSpec = [...spec];
                this.projectThumbnail(actor, index, item.slot, item.key);
            }
            for (const entry of staged) {
                const {actor, birth} = entry;
                if (!valid() || birth.retired) return;
                actor.setPorthole(box._porthole.x, box._porthole.y, box._porthole.width, box._porthole.height);
                birth.wallpaper = thumbnailWallpaper(actor);
                if (!valid() || birth.retired) return;
                if (box._shouldShow && start > 0 && splice === -1) {
                    actor.state = Thumbnail.ThumbnailState.NEW; actor.slide_position = 1; actor.collapse_fraction = 1;
                } else actor.state = Thumbnail.ThumbnailState.NORMAL;
                // Account before child-added can reenter. Pending births cannot
                // run the native transition machine or accept input.
                entry.state = actor.state; counts[entry.state]++; entry.counted = true;
                array.push(actor); box.add_child(actor);
            }
            if (!valid() || staged.some(({actor, birth, item}) => birth.retired || actor._removed ||
                actor.monitorIndex !== index || actor.metaWorkspace !== item.meta || actor.get_parent() !== box ||
                actor._openSpacesGroup !== group || JSON.stringify(actor._openSpacesSpec) !== JSON.stringify(spec) ||
                !array.includes(actor))) return;
            box._queueUpdateStates(); box.set_child_above_sibling(box._indicator, null);
            if (!valid() || staged.some(({actor, birth, item}) => birth.retired || actor._removed ||
                actor.monitorIndex !== index || actor.metaWorkspace !== item.meta || actor.get_parent() !== box ||
                actor._openSpacesGroup !== group || JSON.stringify(actor._openSpacesSpec) !== JSON.stringify(spec) ||
                !array.includes(actor))) return;
            if (box._spliceIndex === splice) box._spliceIndex = -1;
            if (staged.some(({state}) => state === Thumbnail.ThumbnailState.NEW)) box._haveNewThumbnails = true;
            for (const {birth} of staged) { birth.ready = true; birth.pending = false; }
            complete = true;
        } finally {
            try {
                if (!complete) {
                    let cleanupError = null;
                    for (const {actor, birth, counted, state} of staged) {
                        const retired = birth.retired; retireThumbnailBirth(birth);
                        try {
                            // No staged transitions may retain a collapse callback
                            // that could later splice(-1) from an unrelated array.
                            actor.remove_all_transitions();
                            for (const items of new Set([array, box._thumbnails])) {
                                const position = items.indexOf(actor); if (position >= 0) items.splice(position, 1);
                            }
                            if (counted && box._stateCounts === counts) counts[state]--;
                            if (!retired || actor.get_parent()) actor.destroy();
                        } catch (error) { cleanupError ??= error; }
                    }
                    // Flags, splice and old queued transitions have not been
                    // touched by this uncommitted batch. Never restore snapshots.
                    if (cleanupError) throw cleanupError;
                }
            } finally { this.thumbnailTransactions.delete(box); }
        }
    }
    verticalPadding(layout, rowSpacing, colSpacing, containerBox, original) {
        if (!containerBox || global.workspace_manager.layout_rows !== -1)
            return original.call(layout, rowSpacing, colSpacing, containerBox);
        const container = layout._container, workspace = container?.get_parent(), view = workspace?.get_parent();
        if (!this.views.has(view)) return original.call(layout, rowSpacing, colSpacing, containerBox);
        // Native bottom chrome padding assumes a horizontally translated strip.
        // A vertical offscreen row must be fitted as if centered, not cropped
        // against a physical screen edge hundreds of pixels above its bottom.
        // Rebase only the calculation box; keep native chrome/spacing/layout,
        // real actors, transforms, visibility and the caller allocation intact.
        const scale = container.get_transformed_size()[1] / container.height;
        const viewScale = view.get_transformed_size()[1] / view.height;
        if (!(scale > 0) || !(viewScale > 0)) return original.call(layout, rowSpacing, colSpacing, containerBox);
        const shift = (workspace.y - (view.height - workspace.height) / 2) * viewScale / scale;
        const local = containerBox.copy(); local.set_origin(local.x1, local.y1 - shift);
        const result = original.call(layout, rowSpacing, colSpacing, local);
        result[2].set_origin(result[2].x1, result[2].y1 + shift); return result;
    }
    install() {
        const self = this, c = this.controller, p = this.patches;
        const patch = (klass, name, wrapper) => p.overrideMethod(klass.prototype, name, wrapper);
        patch(this.controls.constructor, 'animateToOverview', original => function (state, callback) {
            const result = original.call(this, state, callback);
            if (this === self.controls && !self.destroyed && state === ControlsState.WINDOW_PICKER &&
                this._workspacesDisplay._workspacesViews.some(view => view._openSpacesOwnedOverview === self)) {
                const adjustment = this._stateAdjustment, transition = adjustment.get_transition('value');
                if (transition?.is_playing() && !transition.delay && !adjustment.gestureInProgress &&
                    adjustment.value === ControlsState.HIDDEN)
                    self.alignPickerClock(adjustment, transition);
            }
            return result;
        });
        patch(WorkspacesView.WorkspacesView, '_init', original => function (index, controls, _scroll, fit, state) {
            // The native constructor calls _updateWorkspaces BEFORE returning.
            // Never lend it the canonical global adjustment while local upper
            // can differ from K; no local cardinality may mutate shared state.
            const constructing = self.adjustment(controls, index);
            original.call(this, index, controls, constructing, fit, state);
            constructing.disconnectObject(this);
            this._scrollAdjustment = self.adjustment(this, index);
            this._scrollAdjustment.connectObject('notify::value', () => this._onScrollAdjustmentChanged(), this);
            this._updateWorkspacesState(); this._updateVisibility();
            self.views.add(this); this.connect('destroy', () => { self.views.delete(this); if (self.swipe?.view === this) self.cancelSwipe(); });
        });
        patch(WorkspacesView.WorkspacesView, '_updateWorkspaces', _original => function () {
            if (c._resizing) return;
            // Structural reconciliation already publishes state/visibility.
            // Keep the native unchanged-array update, without doing entry twice.
            if (!self.reconcileView(this)) { this._updateWorkspacesState(); this._updateVisibility(); }
            this._raiseActiveWorkspace();
        });
        patch(Workspace.WorkspaceLayout, '_adjustSpacingAndPadding', original => function (row, col, box) {
            return self.verticalPadding(this, row, col, box, original);
        });
        patch(WorkspacesView.WorkspacesView, '_getFirstFitSingleWorkspaceBox', original => function (box, spacing, vertical) {
            const result = original.call(this, box, spacing, vertical);
            if (vertical && self.views.has(this) && this.text_direction === Clutter.TextDirection.RTL) {
                // Native allocation reverses actors for RTL even in a vertical
                // strip; align its selected logical actor with the centered box.
                const delta = (2 * this._scrollAdjustment.value - (this._workspaces.length - 1)) * (result.get_height() + spacing);
                result.set_origin(result.x1, result.y1 + delta);
            }
            return result;
        });
        patch(WorkspacesView.WorkspacesView, '_getFirstFitAllWorkspaceBox', _original => function (box, spacing, vertical) {
            // Same native preferred-size geometry, with LOCAL cardinality instead
            // of global padding capacity; no global WorkspaceManager spoofing.
            const count = Math.max(1, this._workspaces.length), [width, height] = box.get_size();
            const workspace = this._workspaces[0], result = new Clutter.ActorBox();
            if (vertical) {
                const available = Math.max(0, height - spacing * (count + 1));
                let h = available / count, y = spacing;
                if (workspace.get_preferred_width(h)[1] > width) {
                    h = workspace.get_preferred_height(width)[1]; y += Math.max((available - h * count) / 2, 0);
                }
                result.set_origin(box.x1, y); result.set_size(width, h);
            } else {
                const available = Math.max(0, width - spacing * (count + 1));
                let w = available / count, x = spacing;
                if (workspace.get_preferred_height(w)[1] > height) {
                    w = workspace.get_preferred_width(height)[1]; x += Math.max((available - w * count) / 2, 0);
                }
                result.set_origin(x, box.y1); result.set_size(w, height);
            }
            return result;
        });
        patch(WorkspacesView.WorkspacesView, 'getActiveWorkspace', _original => function () {
            return this._workspaces[self.selected(this._monitorIndex)];
        });
        patch(WorkspacesView.WorkspacesView, '_updateVisibility', _original => function () {
            const active = self.selected(this._monitorIndex);
            this._workspaces.forEach((w, i) => { w.visible = this._animating || this._gestureActive || this._fitModeAdjustment.value !== 0 || Math.abs(i - active) <= 1; });
        });
        patch(WorkspacesView.WorkspacesView, '_scrollToActive', _original => function () {
            const value = self.selected(this._monitorIndex), swipe = self.swipe;
            if (swipe?.view === this) {
                // Membership refresh also calls this method. Replacing the
                // finger/snap progress here drops the snap's onComplete and
                // strands both gesture flags. A changed selection or physical
                // target wins; endTouchGesture then scrolls to its current slot.
                if (value === swipe.initialSelection && self.current(swipe.index, swipe.group, swipe.spec)) return;
                self.cancelSwipe();
                return;
            }
            // A reversal before the first frame is already at its target, but
            // the outgoing transition can still publish the obsolete endpoint.
            const atTarget = this._scrollAdjustment.value === value;
            if (atTarget && !this._animating) return;
            this._animating = !atTarget; this._updateVisibility();
            this._scrollAdjustment.remove_transition('value');
            if (atTarget) {
                if (c._dynamicDeferred) c.queueDynamic();
                return;
            }
            this._scrollAdjustment.ease(value, {duration: 250, mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                onComplete: () => { this._animating = false; this._updateVisibility(); if (c._dynamicDeferred) c.queueDynamic(); }});
        });
        patch(WorkspacesView.WorkspacesView, '_onScrollAdjustmentChanged', _original => function () {
            const a = this._scrollAdjustment, value = Math.round(a.value);
            if (!self.syncing && !this._gestureActive && !a.get_transition('value') && value !== self.selected(this._monitorIndex))
                c.select(this._monitorIndex, value);
            this._updateWorkspacesState(); this.queue_relayout();
        });
        patch(Thumbnail.ThumbnailsBox, '_init', original => function (scroll, index) {
            original.call(this, scroll, index); self.bindThumbnails(this, index);
        });
        patch(Thumbnail.ThumbnailsBox, 'setMonitorIndex', original => function (index) {
            original.call(this, index);
            if (this._openSpacesOverview === self) self.rebindThumbnails(this, index);
        });
        patch(Thumbnail.ThumbnailsBox, '_createThumbnails', original => function (...args) {
            if (this._openSpacesOverview !== self) return original.apply(this, args);
            self.thumbnailFills ??= new WeakSet();
            if (self.thumbnailFills.has(this) || self.thumbnailTransactions.has(this)) return;
            self.thumbnailFills.add(this);
            try { return original.apply(this, args); }
            finally {
                self.thumbnailFills.delete(this);
                self.cleanupEmptyThumbnails(this);
            }
        });
        patch(Thumbnail.ThumbnailsBox, '_updateIndicator', original => function () {
            if (this._openSpacesOverview !== self) return original.call(this);
            this._animatingIndicator = Boolean(this._scrollAdjustment.get_transition('value'));
            if (!this._animatingIndicator) this._queueUpdateStates();
            this.queue_relayout();
        });
        patch(Thumbnail.WorkspaceThumbnail, '_windowRemoved', original => function (ws, window) {
            if (!c.mutating && !self.syncing) original.call(this, ws, window);
        });
        patch(Thumbnail.WorkspaceThumbnail, '_windowAdded', original => function (ws, window) {
            if (!c.mutating && !self.syncing) original.call(this, ws, window);
        });
        patch(Thumbnail.WorkspaceThumbnail, '_doAddWindow', original => function (window) {
            if (!self.thumbnailBirths?.has(this) || this._removed || !window.is_attached_dialog())
                return original.call(this, window);
            const source = window.get_compositor_private();
            if (!source || !this._isMyWindow(source) || this._isOverviewWindow(source))
                return original.call(this, window);
            const parent = attachedDialogParent(window);
            if (parent) {
                const root = this._windows.find(clone => clone.metaWindow === parent);
                if (!root?.get_children().some(child => child instanceof Clutter.Clone && child.source === source))
                    return original.call(this, window);
            }
            // Either the exact native child already represents this window, or
            // it is momentarily parentless. Keep the native minimized lease.
            if (!this._allWindows.includes(window)) {
                window.connectObject('notify::minimized', this._updateMinimized.bind(this), this);
                this._allWindows.push(window);
            }
        });
        patch(Thumbnail.WorkspaceThumbnail, '_doRemoveWindow', original => function (window) {
            if (self.thumbnailBirths?.has(this) && window.is_attached_dialog()) {
                for (const root of this._windows) for (const dialog of thumbnailDialogs(root))
                    if (dialog.window === window) detachThumbnailDialog(root, dialog);
            }
            return original.call(this, window);
        });
        this.installThumbnailFactory();
        patch(Thumbnail.ThumbnailsBox, '_workspacesChanged', original => function () {
            if (this._openSpacesOverview !== self) return original.call(this);
            if (!c._resizing) self.reconcileThumbnails(this);
        });
        patch(Thumbnail.ThumbnailsBox, '_setThumbnailState', original => function (thumbnail, state) {
            const pending = self.thumbnailBirths.get(thumbnail);
            if (pending?.pending) { retireThumbnailBirth(pending); return; }
            const result = original.call(this, thumbnail, state);
            if (state > Thumbnail.ThumbnailState.NORMAL) {
                const birth = self.thumbnailBirths.get(thumbnail); if (birth) retireThumbnailBirth(birth);
            }
            if (state === Thumbnail.ThumbnailState.NORMAL && c._dynamicDeferred && !c.dynamicBusy()) c.queueDynamic();
            return result;
        });
        patch(Thumbnail.ThumbnailsBox, '_updateStates', original => function (...args) {
            if (self.thumbnailTransactions.has(this)) return;
            const result = original.apply(this, args);
            if (c._dynamicDeferred && !c.dynamicBusy()) c.queueDynamic();
            return result;
        });
        patch(Thumbnail.ThumbnailsBox, '_updateShouldShow', original => function () {
            if (this._openSpacesOverview !== self) return original.call(this);
            const shouldShow = self.count(this._monitorIndex) > 1;
            if (this._shouldShow !== shouldShow) { this._shouldShow = shouldShow; this.notify('should-show'); }
        });
        patch(Thumbnail.WorkspaceThumbnail, 'activate', _original => function () {
            if (!self.currentThumbnail(this) || this.state > Thumbnail.ThumbnailState.NORMAL) return;
            const slot = self.actorSlot(this), group = self.group(this.monitorIndex);
            if (slot < 0) return;
            if (!self.current(this.monitorIndex, this._openSpacesGroup, this._openSpacesSpec)) return;
            if (slot === group.selected) {
                if (self.swipe?.group === group) self.cancelSwipe();
                if (c._pendingSelections?.has(group)) c.select(this.monitorIndex, slot);
                Main.overview.hide();
            } else c.select(this.monitorIndex, slot);
        });
        patch(Workspace.Workspace, '_doAddWindow', original => function (window) {
            // Native _windowAdded/_windowEnteredMonitor also skip closing:
            // prepareToLeaveOverview has frozen slots and removed its timer.
            // Direct reconciliation/late idle must not bypass that contract.
            if (this._openSpacesDestroyed || Main.overview.closing || window.is_override_redirect() || !Shell.WindowTracker.get_default().get_window_app(c.root(window))) return;
            return self.addWorkspaceWindow(this, window, () => original.call(this, window));
        });
        patch(Workspace.Workspace, '_doRemoveWindow', original => function (window) {
            const result = original.call(this, window);
            self.ensureNewPreviewLayout(this);
            return result;
        });
        patch(Workspace.Workspace, '_windowRemoved', original => function (ws, window) {
            if (!c.mutating && !self.syncing) original.call(this, ws, window);
        });
        patch(Workspace.Workspace, '_windowAdded', original => function (ws, window) {
            if (!c.mutating && !self.syncing) original.call(this, ws, window);
        });
        patch(Workspace.Workspace, '_init', original => function (ws, index, state) {
            original.call(this, ws, index, state);
            if (!ws) return;
            this.connect('destroy', () => {
                this._openSpacesDestroyed = true;
                // Native queued idle dynamically resolves this method AFTER global
                // patches are restored. Keep a dead-instance no-op at that boundary.
                this._doAddWindow = ignoreDestroyedWindow;
            });
            this._openSpacesGroup = self.group(index); this._openSpacesSpec = self.ui.monitorSpec(index);
            for (const action of this._container.get_actions()) this._container.remove_action(action);
            const gesture = new Clutter.ClickGesture({required_button: Clutter.BUTTON_PRIMARY});
            gesture.connect('recognize', () => {
                if (!self.current(index, this._openSpacesGroup, this._openSpacesSpec)) return;
                const slot = this._openSpacesSlot, current = this._openSpacesGroup.selected === slot;
                c.select(index, slot); if (current) Main.overview.hide();
            });
            this._container.add_action(gesture);
        });
        patch(Workspace.Workspace, '_onCloneSelected', original => function (preview, time) {
            return self.selectWindowPreview(this, preview, time, original);
        });
        patch(WorkspacesView.WorkspacesDisplay, '_updateWorkspacesViews', _original => function () {
            // One native factory pass: do not construct/destroy an entire extra
            // secondary Workspace/Background tree merely to replace its chrome.
            for (const view of this._workspacesViews) view.destroy();
            this._workspacesViews = []; this._primaryIndex = Main.layoutManager.primaryIndex;
            for (const monitor of Main.layoutManager.monitors) {
                const index = monitor.index; let view;
                if (index === this._primaryIndex) {
                    view = new WorkspacesView.WorkspacesView(index, this._controls, this._scrollAdjustment,
                        this._fitModeAdjustment, this._overviewAdjustment);
                    view.visible = this._primaryVisible;
                    this.bind_property('opacity', view, 'opacity', GObject.BindingFlags.SYNC_CREATE); this.add_child(view);
                } else {
                    view = new MonitorOverview(index, this._controls, self.adjustment(null, index), this._fitModeAdjustment, this._overviewAdjustment);
                    view._openSpacesGroup = self.group(index); view._openSpacesSpec = self.ui.monitorSpec(index); view._openSpacesOwnedOverview = self;
                    Main.layoutManager.overviewGroup.add_child(view);
                }
                this._workspacesViews.push(view);
            }
        });
        const workspaceKeys = WorkspacesView.WorkspacesDisplay.prototype;
        if (typeof workspaceKeys._onKeyPressEvent === 'function') {
            patch(WorkspacesView.WorkspacesDisplay, '_onKeyPressEvent', original => function (actor, event) {
                if (this._overviewAdjustment.value === 1 && this.reactive) {
                    const focus = global.stage.key_focus;
                    const index = focus ? self.indexForActor(focus) : self.ui.pointerMonitor();
                    if (self.navigateOverviewKey(index, event.get_key_symbol())) return Clutter.EVENT_STOP;
                }
                return original.call(this, actor, event);
            });
        }
        this.leaseOverviewSwipe();
        if (c.dynamic) {
            patch(WorkspaceSwitcherPopup.WorkspaceSwitcherPopup, 'display', original => function () {
                return original.call(this, global.workspace_manager.get_active_workspace_index());
            });
            patch(WorkspaceSwitcherPopup.MonitorWorkspaceSwitcherPopup, 'redisplay', _original => function () {
                const constraint = this.get_constraints()[0], index = constraint.primary ? c.primaryIndex() : constraint.index;
                this._list.destroy_all_children();
                for (let slot = 0; slot < self.count(index); slot++) {
                    const indicator = new St.Bin({style_class: 'ws-switcher-indicator'});
                    if (slot === self.selected(index)) indicator.add_style_pseudo_class('active');
                    this._list.add_child(indicator);
                }
            });
        }
        const baseGrid = Object.getPrototypeOf(AppDisplay.AppDisplay.prototype);
        p.overrideMethod(baseGrid, '_swipeBegin', _original => function (tracker, monitor) {
            if (monitor !== self.indexForActor(this)) return;
            const a = this._adjustment; a.remove_transition('value');
            const progress = a.value / a.page_size, pages = Array.from({length: this._grid.nPages}, (_, i) => i);
            const size = tracker.orientation === Clutter.Orientation.VERTICAL ? this._grid.height : this._grid.width;
            tracker.confirmSwipe(size, pages, progress, Math.round(progress));
        });
        patch(Workspace.Workspace, 'acceptDrop', _original => function (source) {
            if (self.destroyed || this._openSpacesDestroyed || !self.current(this.monitorIndex, this._openSpacesGroup, this._openSpacesSpec)) return false;
            const view = this.get_parent();
            return self.views.has(view) && view._workspaces.includes(this) && self.drop(this.monitorIndex, self.actorSlot(this), source);
        });
        patch(Thumbnail.WorkspaceThumbnail, 'acceptDropInternal', _original => function (source) {
            return self.currentThumbnail(this) && self.drop(this.monitorIndex, self.actorSlot(this), source);
        });
        patch(Thumbnail.WorkspaceThumbnail, 'handleDragOverInternal', original => function (source, actor, time) {
            if (source === Main.xdndHandler) { if (self.currentThumbnail(this)) c.select(this.monitorIndex, self.actorSlot(this)); return DND.DragMotionResult.CONTINUE; }
            return original.call(this, source, actor, time);
        });
        patch(Thumbnail.ThumbnailsBox, 'handleDragOver', original => function (...args) {
            if (this._openSpacesOverview !== self) return original.apply(this, args);
            const result = self.insertionHover(this, ...args);
            return result ?? original.apply(this, args);
        });
        patch(Thumbnail.ThumbnailsBox, 'acceptDrop', original => function (...args) {
            if (this._openSpacesOverview !== self) return original.apply(this, args);
            return self.acceptThumbnailDrop(this, original, ...args);
        });
        for (const method of ['_clearDragPlaceholder', '_destroyThumbnails']) {
            patch(Thumbnail.ThumbnailsBox, method, original => function (...args) {
                if (this._openSpacesOverview === self) {
                    delete this._openSpacesInsertDrop;
                    if (method === '_destroyThumbnails') {
                        self.retireThumbnails(this); self.cleanupEmptyThumbnails(this);
                    }
                }
                const result = original.apply(this, args);
                if (method === '_destroyThumbnails' && this._openSpacesOverview === self && !self.destroyed &&
                    !this._thumbnails.length && c._dynamicDeferred && !c.dynamicBusy()) c.queueDynamic();
                return result;
            });
        }
        // In Shell 51 the native app-grid bindings already run on the focused
        // AppDisplay instance; do not intercept paging outside the picker.
        if (typeof AppDisplay.AppDisplay.prototype._onKeyPressEvent === 'function')
            patch(AppDisplay.AppDisplay, '_onKeyPressEvent', original => function (actor, event) {
                const focused = global.stage.key_focus;
                const target = focused ? self.indexForActor(focused) : self.ui.pointerMonitor();
                if (self.indexForActor(this) !== target) return Clutter.EVENT_PROPAGATE;
                return original.call(this, actor, event);
            });
        patch(AppDisplay.FolderIcon, '_ensureFolderDialog', original => function (...args) {
            const folder = this._folder, descriptor = Object.getOwnPropertyDescriptor(folder, 'connect'), connect = folder.connect, leases = [];
            folder.connect = function (...signalArgs) { const id = connect.apply(this, signalArgs); leases.push(id); return id; };
            try { return original.apply(this, args); }
            finally {
                if (descriptor) Object.defineProperty(folder, 'connect', descriptor); else delete folder.connect;
                if (this._dialog && leases.length) this._dialog.connect('destroy', releaseFolderSignals.bind(null, folder, leases));
                if (this._dialog) self.bindFolderDialog(this._dialog, this._parentView);
            }
        });
        patch(AppDisplay.AppDisplay, 'addFolderDialog', original => function (dialog) {
            original.call(this, dialog);
            self.bindFolderDialog(dialog, this);
        });
        patch(AppDisplay.AppIcon, 'popupMenu', original => function (...args) {
            const result = original.apply(this, args), menu = this._menu;
            if (!menu || self.appMenus.has(this)) return result;
            self.leaseAppMenu(this, menu);
            return result;
        });
        for (const method of ['open_new_window', 'launch_action', 'launch']) {
            p.overrideMethod(Shell.App.prototype, method, original => function (...args) {
                const icon = self.dispatchingIcon;
                if (!icon || icon.app !== this) return original.apply(this, args);
                const context = self.contextForActor(icon); self.dispatchingIcon = null;
                if (!context) return false;
                return c.launch(this, context.index, context.spec, () => original.apply(this, args));
            });
        }
        // App icons stay genuine native Dash/AppDisplay controls. Only launch
        // location / selected home is dispatched locally, not first arbitrary app window.
        patch(AppDisplay.AppIcon, 'activate', original => function (button) {
            const context = self.contextForActor(this); if (!context) return;
            const {index, group, spec} = context;
            const {app} = this, {state} = app;
            self.lastDispatch = {index, appId: app.get_id()};
            // Shell.App activation while STARTING is deliberately not a new
            // launch. Stock AppIcon also limits middle/Ctrl to RUNNING.
            if (!group || state === Shell.AppState.STARTING) return original.call(this, button);
            const event = Clutter.get_current_event();
            const newWindow = state === Shell.AppState.RUNNING && app.can_open_new_window() &&
                (button === Clutter.BUTTON_MIDDLE || Boolean(event?.get_state() & Clutter.ModifierType.CONTROL_MASK));
            if (state === Shell.AppState.STOPPED || newWindow) {
                this.animateLaunch(); self.lastDispatch.launchAccepted = c.launch(app, index, spec); Main.overview.hide();
                return;
            }
            const candidates = app.get_windows().filter(w => self.member(w, index, c.records.has(c.root(w)) ? c.effectiveSlot(c.records.get(c.root(w))) : group.selected));
            const target = candidates.find(w => c.records.has(c.root(w)) && c.effectiveSlot(c.records.get(c.root(w))) === group.selected) ?? candidates[0];
            self.lastDispatch.target = target?.get_stable_sequence() ?? null;
            if (target && c.activateWindow(target)) return;
            // A running app may have only foreign-monitor or untracked
            // windows. Keep native activation (and its installed reveal hooks).
            return original.call(this, button);
        });
    }
    insertionBoxContext(box) {
        if (!this.insertionBoxOwned(box)) return null;
        const c = this.controller, target = c.dropTargetContext(box._monitorIndex);
        // GNOME50's gap helpers/placeholder remain the geometry and renderer.
        // There is no per-box native dynamic-policy hook. Do not lease a GLOBAL
        // Meta preference/getter even synchronously: unrelated actors own it.
        if (!target ||
            !Main.overview.visible || Main.overview.closing || Main.overview.animationInProgress ||
            ![1, 2].includes(this.controls._stateAdjustment.value) ||
            !box.has_allocation() || !box.get_paint_visibility() ||
            typeof box._getPlaceholderTarget !== 'function' || box._getPlaceholderTarget.length !== 3 ||
            typeof box._withinWorkspace !== 'function' || box._withinWorkspace.length !== 3 ||
            box._thumbnails.length !== target.group.slots.length ||
            box._thumbnails.some((thumbnail, slot) => thumbnail._removed || thumbnail.state !== Thumbnail.ThumbnailState.NORMAL ||
                !thumbnail.has_allocation() || thumbnail._openSpacesSlotKey !== target.group.slots[slot] ||
                !this.currentThumbnail(thumbnail)) ||
            [...this.views].some(view => view._animating || view._gestureActive)) return null;
        return target;
    }
    insertionCurrent(box, intent, source) {
        const c = this.controller, target = this.insertionBoxContext(box);
        if (!intent || !target || target.group !== intent.target.group || source !== intent.source ||
            !c.dropTargetCurrent(intent.target) ||
            c.localPolicy.gapIndex(target.group, intent.leftId, intent.rightId) !== intent.position ||
            box._thumbnails[intent.position] !== intent.right ||
            (box._thumbnails[intent.position - 1] ?? null) !== intent.left) return false;
        return intent.window ? source.metaWindow === intent.window.window && c.dropSourceCurrent(intent.window)
            : !source.metaWindow && source.app === intent.app && c.canDropApp(intent.app);
    }
    insertionHover(box, source, actor, x, y, time) {
        const c = this.controller, target = c.dynamic && this.insertionBoxContext(box);
        const window = target && source.metaWindow ? c.dropSourceContext(source.metaWindow) : null;
        const app = !source.metaWindow && source.app;
        if (!target || source === Main.xdndHandler || (source.metaWindow ? !window : !c.canDropApp(app))) {
            box._clearDragPlaceholder(); return null;
        }
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const spacing = box.get_theme_node().get_length('spacing'), length = box._thumbnails.length;
        // Match the native gap-before-body priority, RTL traversal and hit bounds;
        // ON-thumbnail/tail and XDND still delegate to native handleDragOver.
        for (let i = 0; i < length; i++) {
            const position = rtl ? length - i - 1 : i;
            const [start, end] = box._getPlaceholderTarget(position, spacing, rtl);
            if (x > start && x <= end) {
                const old = box._openSpacesInsertDrop;
                const intent = old?.source === source && old.position === position ? old : {
                    target, source, window, app, position,
                    leftId: target.group.slots[position - 1] ?? null, rightId: target.group.slots[position],
                    left: box._thumbnails[position - 1] ?? null, right: box._thumbnails[position],
                };
                if (!this.insertionCurrent(box, intent, source) ||
                    !c.localPolicy.canInsert(target.group)) {
                    box._clearDragPlaceholder(); box._dropWorkspace = -1; return DND.DragMotionResult.CONTINUE;
                }
                box._openSpacesInsertDrop = intent; box._dropWorkspace = -1;
                if (box._dropPlaceholderPos !== position) { box._dropPlaceholderPos = position; box.queue_relayout(); }
                return source.metaWindow ? DND.DragMotionResult.MOVE_DROP : DND.DragMotionResult.COPY_DROP;
            }
            if (box._withinWorkspace(x, position, rtl)) break;
        }
        box._clearDragPlaceholder(); return null;
    }
    insertionBoxOwned(box) {
        // Consult the owner registry BEFORE any potentially disposed actor.
        return !this.destroyed && this.thumbnails.has(box) && box._openSpacesOverview === this && !box._openSpacesDragDisposed;
    }
    insertionLeaseCurrent(box, intent, source) {
        return Boolean(intent && this.insertionBoxOwned(box) && box._openSpacesInsertDrop === intent &&
            box._dropPlaceholderPos === intent.position && this.insertionCurrent(box, intent, source));
    }
    insertionReleaseCurrent(box, intent, source, x) {
        if (!this.insertionLeaseCurrent(box, intent, source)) return false;
        const target = this.dropReleaseTarget(box, source, x);
        return Boolean(target?.gap && target.position === intent.position && target.thumbnail === intent.right);
    }
    clearInsertion(box, intent) {
        if (!this.insertionBoxOwned(box) || box._openSpacesInsertDrop !== intent) return;
        box._clearDragPlaceholder();
        if (this.insertionBoxOwned(box)) box._dropWorkspace = -1;
    }
    acceptInsertion(box, source, actor, x, y, time) {
        if (!this.insertionBoxOwned(box)) return false;
        const intent = box._openSpacesInsertDrop;
        if (!this.insertionReleaseCurrent(box, intent, source, x)) {
            this.clearInsertion(box, intent); return false;
        }
        let id;
        try {
            id = this.controller.insertDrop(intent.target, intent.leftId, intent.rightId, intent.window, intent.app, nativeIndex => {
                source.animateLaunchAtPos?.(actor.x, actor.y);
                intent.app.open_new_window(nativeIndex);
            }, () => this.insertionReleaseCurrent(box, intent, source, x));
        } finally { this.clearInsertion(box, intent); }
        if (!id) return false;
        // The move/launch is committed. Source preview destruction is expected:
        // never revalidate its old membership or reject and try another target.
        const current = () => this.insertionBoxOwned(box) && this.controller.dropTargetCurrent(intent.target);
        if (!current()) return true;
        // The keyed reconciler creates the inserted native actor. Use the SAME
        // splice/NEW/slide/collapse state machine as native acceptDrop, with its
        // untouched timers/easing; never animate the old right-hand identity.
        box._spliceIndex = intent.position;
        try { this.refresh(); } finally {
            if (this.insertionBoxOwned(box) && box._spliceIndex === intent.position) box._spliceIndex = -1;
        }
        if (!current()) return true;
        const thumbnail = box._thumbnails.find(t => t._openSpacesSlotKey === id);
        const liveThumbnail = () => current() && thumbnail && this.currentThumbnail(thumbnail) && thumbnail._openSpacesSlotKey === id;
        if (liveThumbnail()) {
            box._setThumbnailState(thumbnail, Thumbnail.ThumbnailState.NEW);
            if (liveThumbnail()) thumbnail.slide_position = 1;
            if (liveThumbnail()) thumbnail.collapse_fraction = 1;
            if (liveThumbnail()) box._queueUpdateStates();
        }
        return true;
    }
    dropReleaseTarget(box, source, x) {
        if (!this.insertionBoxOwned(box) || !this.controller.active || this.controller.frozen ||
            !Number.isFinite(x) || !box.has_allocation() || !box.get_paint_visibility()) return null;
        // Native DND queues hover at idle; release can precede it. Resolve BOTH
        // gap and body before choosing the operation, with native50 gap-before-
        // body priority, box-local geometry, RTL traversal and inclusive edges.
        // Do not call hover here: XDND must not activate, and release cannot mint
        // an insertion token. The picked box supplies vertical admission.
        const rtl = Clutter.get_default_text_direction() === Clutter.TextDirection.RTL;
        const gaps = this.controller.dynamic && source !== Main.xdndHandler;
        const spacing = gaps ? box.get_theme_node().get_length('spacing') : 0;
        for (let i = 0; i < box._thumbnails.length; i++) {
            const position = rtl ? box._thumbnails.length - i - 1 : i;
            const thumbnail = box._thumbnails[position];
            // Never read disposed/unproven geometry or skip an unsafe sibling.
            if (!this.currentThumbnail(thumbnail) || !thumbnail.has_allocation()) return null;
            if (gaps) {
                const [start, end] = box._getPlaceholderTarget(position, spacing, rtl);
                if (x > start && x <= end) return {gap: true, position, thumbnail};
            }
            if (box._withinWorkspace(x, position, rtl))
                return {gap: false, position, thumbnail, key: thumbnail._openSpacesSlotKey};
        }
        return null;
    }
    acceptThumbnailDrop(box, original, source, actor, x, y, time) {
        if (!this.insertionBoxOwned(box)) return false;
        const intent = box._openSpacesInsertDrop, target = this.dropReleaseTarget(box, source, x);
        if (target?.gap) return this.acceptInsertion(box, source, actor, x, y, time);
        // A body release supersedes an old gap hover, but creates no new intent.
        // Resolve first, then retire only that token; clearing can reenter native
        // layout/teardown, so recheck the exact captured leaf before dispatch.
        this.clearInsertion(box, intent);
        if (!target || !this.insertionBoxOwned(box) || box._openSpacesInsertDrop || box._dropPlaceholderPos >= 0 ||
            box._thumbnails[target.position] !== target.thumbnail || target.thumbnail._openSpacesSlotKey !== target.key ||
            !this.currentThumbnail(target.thumbnail)) return false;
        box._dropWorkspace = target.position;
        // The leaf adapter repeats private birth/key/physical admission.
        return original.call(box, source, actor, x, y, time);
    }
    isSameWindowDropTarget(window, group, slot) {
        const c = this.controller, root = c.root(window), record = c.records.get(root);
        if (!record) return false;
        const detached = record.group.index < 0;
        if ((detached ? record.fallback : record.group) !== group || root.get_monitor() !== group.index) return false;
        const currentSlot = c.effectiveSlot(record);
        if (c.dynamic) {
            const id = group.slots[slot];
            if (!id || group.slots[currentSlot] !== id || (detached && record.fallbackSlotId !== id)) return false;
        } else if (currentSlot !== slot) return false;
        // A pin is visible on every desk, but dropping onto a different local
        // ID still changes its home for unpin. For other windows, also prove
        // native arrival: a recorded destination can precede Mutter placement.
        const workspace = root.get_workspace(), pinned = root.is_on_all_workspaces();
        return Boolean(workspace && pinned === record.pinned && (pinned || workspace === this.meta(group.index, slot)));
    }
    drop(index, slot, source) {
        const c = this.controller, group = this.group(index);
        if (c.frozen || !group || !Number.isSafeInteger(slot) || slot < 0 || slot >= c.localCount(group)) return false;
        if (source.metaWindow) {
            // Same effective placement is not a move, even on a fallback.
            // Leave return-home and placement intents alone; false gives GNOME
            // its native snapback rather than restore-on-success.
            if (this.isSameWindowDropTarget(source.metaWindow, group, slot)) return false;
            // The controller owns accepted physical placement through asynchronous
            // monitor arrival. A delayed configure is not a new user destination.
            if (!c.assignWindowTarget(source.metaWindow, group, slot)) return false;
            this.refresh(); return true;
        }
        return source.app?.can_open_new_window() ? c.launch(source.app, index, this.ui.monitorSpec(index), null, slot) : false;
    }
    ensureNewPreviewLayout(workspace) {
        // A later removal in the SAME native membership transaction can freeze
        // layout after _doAddWindow has inserted a not-yet-allocated preview.
        // Native frozen slots then omit that child entirely, including its St
        // icon shadow. Recompute native slots for genuine new children; retain
        // the native hover/reposition freeze when all remaining children exist.
        if (!Main.overview.closing && workspace._layoutFrozenId && workspace._windows.some(preview => !preview.has_allocation())) {
            GLib.Source.remove(workspace._layoutFrozenId); workspace._layoutFrozenId = 0;
            workspace._container.layout_manager.layout_frozen = false;
        }
    }
    // Native _doAddWindow registers skip-taskbar even for transients without
    // previews. Repeated reconcile must not overwrite an undisconnected ID.
    addWorkspaceWindow(workspace, window, add) {
        // Only a prior lease can need releasing. A first add still goes
        // through the native compositor retry and duplicate check below.
        if (workspace._skipTaskbarSignals.has(window) && !workspace.containsMetaWindow(window))
            this.releaseWorkspaceWindow(workspace, window);
        return add();
    }
    releaseWorkspaceWindow(workspace, window) {
        const id = workspace._skipTaskbarSignals.get(window);
        if (id) { window.disconnect(id); workspace._skipTaskbarSignals.delete(window); }
    }
    bindFolderDialog(dialog, grid) {
        if (this.folders.has(dialog)) return;
        const primary = grid === this.controls._appDisplay, index = this.indexForActor(grid);
        const keys = ['_openSpacesCanonicalFolder', '_openSpacesMonitorIndex', '_openSpacesGroup', '_openSpacesSpec', '_openSpacesOwnedOverview'];
        const lease = {properties: keys.map(key => [key, Object.getOwnPropertyDescriptor(dialog, key)]), signals: [], constraints: []};
        this.folders.set(dialog, lease);
        if (primary) dialog._openSpacesCanonicalFolder = true; // Keep native primary-relative constraint.
        else {
            if (grid instanceof NativeAppGrid) guardFolderPaging(dialog._view);
            dialog._openSpacesOwnedOverview = this;
            dialog._openSpacesMonitorIndex = index; dialog._openSpacesGroup = this.group(index); dialog._openSpacesSpec = this.ui.monitorSpec(index);
            for (const constraint of dialog.get_constraints()) if ('index' in constraint) {
                lease.constraints.push([constraint, constraint.primary, constraint.index]); constraint.index = index;
            }
        }
        lease.signals.push(dialog.connect('destroy', () => this.releaseFolderDialog(dialog, true)));
        lease.signals.push(dialog.connect('open-state-changed', (_dialog, open) => {
            if (open) for (const [other] of this.folders) if (other !== dialog && other._isOpen) other.popdown();
        }));
    }
    releaseFolderDialog(dialog, destroyed = false) {
        const lease = this.folders.get(dialog); if (!lease) return;
        this.folders.delete(dialog);
        for (const id of lease.signals) dialog.disconnect(id);
        for (const [key, descriptor] of lease.properties) {
            if (descriptor) Object.defineProperty(dialog, key, descriptor); else delete dialog[key];
        }
        if (!destroyed) for (const [constraint, primary, index] of lease.constraints) {
            constraint.index = index; constraint.primary = primary;
        }
    }
    ownsActor(actor) {
        for (let parent = actor; parent; parent = parent.get_parent()) if (parent._openSpacesOwnedOverview === this) return true;
        return false;
    }
    leaseAppMenu(icon, menu) {
        const lease = {menu, disposable: this.ownsActor(icon), items: []};
        this.appMenus.set(icon, lease);
        for (const item of [menu._newWindowItem, menu._onGpuMenuItem, ...menu._actionSection._getMenuItems()].filter(Boolean)) {
            const descriptor = Object.getOwnPropertyDescriptor(item, 'activate'), activate = item.activate;
            const wrapper = (...args) => {
                this.dispatchingIcon = icon;
                try { return activate.apply(item, args); } finally { this.dispatchingIcon = null; }
            };
            lease.items.push({item, descriptor, wrapper}); item.activate = wrapper;
        }
        lease.signal = icon.connect('destroy', () => this.releaseAppMenu(icon, true));
    }
    releaseAppMenu(icon, destroyed = false) {
        const lease = this.appMenus.get(icon); if (!lease) return;
        const {menu} = lease; menu.close();
        // A native hiding callback belongs to the ICON and dereferences _menu.
        // Keep disposable menus alive until that icon really dies; preserve
        // canonical surviving menus entirely, restoring only our item wrappers.
        if (lease.disposable && !destroyed) return;
        this.appMenus.delete(icon); icon.disconnect(lease.signal);
        for (const {item, descriptor, wrapper} of lease.items) if (item.activate === wrapper) {
            if (descriptor) Object.defineProperty(item, 'activate', descriptor); else delete item.activate;
        }
        if (destroyed) {
            icon._menuManager.removeMenu(menu); menu.destroy();
            if (icon._menu === menu) icon._menu = null;
        }
    }
    closePopups() {
        for (const [icon] of this.appMenus) this.releaseAppMenu(icon);
        for (const [folder] of this.folders) if (folder._isOpen) folder.popdown();
    }
    meta(index, slot) {
        return this.controller.workspaceAt(nativeSlot(this.controller._global, slot, this.selected(index), this.controller.count));
    }
    projectWorkspace(workspace, index, slot, key = this.keys(index)[slot]) {
        if (JSON.stringify(workspace._openSpacesSpec) === JSON.stringify(this.projectionSpec(index))) workspace._openSpacesGroup = this.group(index);
        const meta = this.meta(index, slot); workspace._openSpacesSlot = slot; workspace._openSpacesSlotKey = key;
        if (workspace.metaWorkspace !== meta) {
            workspace.metaWorkspace?.disconnectObject(workspace);
            workspace.metaWorkspace = meta; workspace._container.layout_manager._metaWorkspace = meta;
            meta.connectObject('window-added', workspace._windowAdded.bind(workspace), GObject.ConnectFlags.AFTER,
                'window-removed', workspace._windowRemoved.bind(workspace), GObject.ConnectFlags.AFTER,
                'notify::active', () => workspace._container.layout_manager.syncOverlays(), workspace);
        }
    }
    projectThumbnail(thumbnail, index, slot, key = this.keys(index)[slot]) {
        const birth = this.thumbnailBirths?.get(thumbnail);
        if (!birth || birth.retired || birth.box._openSpacesOverview !== this || birth.box._monitorIndex !== index ||
            JSON.stringify(birth.spec) !== JSON.stringify(this.projectionSpec(index))) return;
        if (JSON.stringify(thumbnail._openSpacesSpec) === JSON.stringify(this.projectionSpec(index))) thumbnail._openSpacesGroup = this.group(index);
        const meta = this.meta(index, slot); thumbnail._openSpacesSlot = slot; thumbnail._openSpacesSlotKey = key;
        if (thumbnail.metaWorkspace !== meta) {
            thumbnail.metaWorkspace.disconnectObject(thumbnail); thumbnail.metaWorkspace = meta;
            meta.connectObject('window-added', thumbnail._windowAdded.bind(thumbnail),
                'window-removed', thumbnail._windowRemoved.bind(thumbnail), thumbnail);
        }
    }
    contextForActor(actor) {
        if (this.controller.frozen || this.destroyed) return null;
        const route = this.controller.search?.route;
        if (route && this.controls._searchController.contains(actor)) {
            const {view, monitor} = route, index = monitor.index;
            if (Main.layoutManager.monitors[index] !== monitor || !this.controls._searchController.searchActive ||
                !this.current(index, view._openSpacesGroup, view._openSpacesSpec)) return null;
            return {index, group: view._openSpacesGroup, spec: view._openSpacesSpec};
        }
        if (this.controls.contains(actor)) {
            const index = global.display.get_primary_monitor(); return {index, group: this.group(index), spec: this.ui.monitorSpec(index)};
        }
        for (let parent = actor; parent; parent = parent.get_parent()) {
            if (parent._openSpacesCanonicalFolder) {
                const index = global.display.get_primary_monitor(); return {index, group: this.group(index), spec: this.ui.monitorSpec(index)};
            }
            if (!parent._openSpacesGroup) continue;
            const index = parent._openSpacesMonitorIndex;
            return this.current(index, parent._openSpacesGroup, parent._openSpacesSpec) ? {index, group: parent._openSpacesGroup, spec: parent._openSpacesSpec} : null;
        }
        return null;
    }
    indexForActor(actor) {
        const route = this.controller.search?.route;
        if (route && (this.controls._searchController.contains(actor) || this.controls._searchEntry.contains(actor)))
            return route.monitor.index;
        if (this.controls.contains(actor)) return global.display.get_primary_monitor();
        for (let parent = actor; parent; parent = parent.get_parent()) {
            if (parent._openSpacesCanonicalFolder) return global.display.get_primary_monitor();
            if (Number.isSafeInteger(parent._openSpacesMonitorIndex)) return parent._openSpacesMonitorIndex;
        }
        return this.ui.pointerMonitor();
    }
    // Shell 51's secondary views are siblings of WorkspacesDisplay, not
    // descendants. Route only local navigation, never consume Escape.
    captureNavigationKey(event) {
        if (event.type() !== Clutter.EventType.KEY_PRESS || this.destroyed || !this.controller.active ||
            Main.actionMode !== Shell.ActionMode.OVERVIEW || !Main.overview.visible || Main.overview.animationInProgress)
            return Clutter.EVENT_PROPAGATE;
        const key = event.get_key_symbol();
        if (key !== Clutter.KEY_Home && key !== Clutter.KEY_End &&
            key !== Clutter.KEY_Page_Up && key !== Clutter.KEY_Page_Down) return Clutter.EVENT_PROPAGATE;
        const display = this.controls._workspacesDisplay;
        if (display._overviewAdjustment.value !== 1 || !display.reactive ||
            this.controls._searchController.searchActive) return Clutter.EVENT_PROPAGATE;
        const modifier = Clutter.ModifierType;
        const shortcuts = modifier.SHIFT_MASK | modifier.CONTROL_MASK | modifier.MOD1_MASK |
            modifier.MOD3_MASK | modifier.MOD4_MASK | modifier.MOD5_MASK | modifier.SUPER_MASK |
            modifier.META_MASK | modifier.HYPER_MASK;
        if (event.get_state() & shortcuts) return Clutter.EVENT_PROPAGATE;
        const focus = global.stage.key_focus;
        const index = focus && focus !== global.stage ? this.indexForActor(focus) : this.ui.pointerMonitor();
        if (focus && focus !== global.stage && focus !== display && focus !== this.controls &&
            !this.ownsScroll(focus, index)) return Clutter.EVENT_PROPAGATE;
        const group = this.group(index);
        if (this.current(index, group, group?.spec)) this.navigateOverviewKey(index, key);
        return Clutter.EVENT_STOP;
    }
    navigateOverviewKey(index, key) {
        const c = this.controller, group = this.group(index);
        if (!group) return false;
        if (key === Clutter.KEY_Home) c.select(index, 0);
        else if (key === Clutter.KEY_End) c.select(index, this.count(index) - 1);
        else if (key === Clutter.KEY_Page_Up || key === Clutter.KEY_Page_Down) {
            // Logical order stays the same in RTL and uses any accepted wheel
            // intent already queued for this physical monitor.
            const delta = key === Clutter.KEY_Page_Down ? 1 : -1;
            const previous = c._pendingSelections.get(group) ?? group.selected;
            const target = c.relativeSlot(group, previous, delta);
            if (target !== group.selected || c._pendingSelections.has(group)) c.select(index, target);
        } else return false;
        // Unlike a membership refresh, an explicit key also wins at the swipe's origin.
        if (this.swipe?.group === group) this.cancelSwipe();
        return true;
    }
    selectWindowPreview(workspace, preview, time, original) {
        const c = this.controller, window = preview.metaWindow;
        if (!c.records.has(c.root(window))) return original.call(workspace, preview, time);
        const index = workspace.monitorIndex, slot = this.actorSlot(workspace), group = this.group(index);
        if (!c.active || c.frozen || c._materializing || Main.overview.closing || slot < 0 ||
            !this.current(index, workspace._openSpacesGroup, workspace._openSpacesSpec) ||
            !this.views.has(workspace.get_parent()) || !workspace._windows.includes(preview)) return;

        // WindowPreview.addDialog can emit selected synchronously while a
        // workspace is being filled. The first signal must reach GNOME (the
        // application may be asking to save); only ignore a recursive echo
        // for the same window, including through a replaced preview.
        this._selectingWindows ??= new Set();
        if (this._selectingWindows.has(window)) return;
        this._selectingWindows.add(window);
        try {
            if (slot !== group.selected) return c.select(index, slot);
            const active = global.workspace_manager.get_active_workspace();
            const settled = Main.overview.visible && !Main.overview.animationInProgress &&
                this.controls._stateAdjustment.value === 1 && workspace.metaWorkspace === active &&
                window.located_on_workspace(active);
            if (!settled) return c.activateWindow(window, time);

            // Claim the already visible slot without repopulating it. Otherwise
            // a transient without its own preview re-enters addDialog before
            // the native handler gets a chance to focus the confirmation.
            if (this.swipe?.group === group) this.cancelSwipe();
            c.select(index, slot, null, {visiblePreview: window});
            return original.call(workspace, preview, time);
        } finally {
            this._selectingWindows.delete(window);
        }
    }
    current(index, group, spec) {
        return !this.destroyed && Array.isArray(spec) && spec.length > 0 && Boolean(spec[0]) &&
            this.group(index) === group && group?.index === index &&
            JSON.stringify(this.ui.monitorSpec(index)) === JSON.stringify(spec);
    }
    ownsScroll(source, index) {
        const display = this.controls._workspacesDisplay;
        const view = display._workspacesViews[index];
        const primary = index === global.display.get_primary_monitor();
        const workspace = primary ? view : view?._workspacesView;
        const box = primary ? this.controls._thumbnailsBox : view?._thumbnails;
        return source && [workspace, box].some(actor => actor && (source === actor || actor.contains(source)));
    }
    structuralBusy() {
        // The primary box survives hide; Shell resets its counts only on the next show.
        return [...this.thumbnails].some(box => box._thumbnails?.length !== 0 &&
            Object.entries(box._stateCounts ?? {}).some(([state, count]) =>
                Number(state) !== Thumbnail.ThumbnailState.NORMAL && count > 0));
    }
    refresh(index = null) {
        if (this.destroyed || this.controller._resizing) return;
        // A set addresses one synchronous dirty-output transaction. Input
        // dispatch still uses current() and a fresh physical monitorSpec.
        const includes = target => index === null || (typeof index === 'number' ? target === index : index.has(target));
        this.syncing = true;
        const windows = global.get_window_actors(), byMonitor = new Map();
        for (const actor of windows) {
            const monitor = actor.meta_window.get_monitor();
            if (!byMonitor.has(monitor)) byMonitor.set(monitor, []);
            byMonitor.get(monitor).push(actor);
        }
        this._refreshSpecs = new Map(this.controller.groups.filter(g => g.index >= 0 && includes(g.index))
            .map(g => [g.index, this.ui.monitorSpec(g.index)]));
        try {
            for (const [indicators, binding] of this.indicators) {
                if (binding.primary) binding.index = global.display.get_primary_monitor();
                if (!includes(binding.index)) continue;
                binding.local.upper = this.count(binding.index); binding.local.value = this.selected(binding.index);
                indicators._updateExpansion();
            }
            for (const view of this.views) {
                if (!includes(view._monitorIndex)) continue;
                const container = view.get_parent();
                if (container?._openSpacesSpec && JSON.stringify(container._openSpacesSpec) === JSON.stringify(this.projectionSpec(view._monitorIndex)))
                    container._openSpacesGroup = this.group(view._monitorIndex);
                this.reconcileView(view); view._scrollToActive(); view._raiseActiveWorkspace();
                for (const ws of view._workspaces) {
                    for (const preview of [...ws._windows]) if (!ws._isMyWindow(preview.metaWindow)) ws._doRemoveWindow(preview.metaWindow);
                    for (const window of ws._skipTaskbarSignals.keys()) if (!ws._isMyWindow(window)) this.releaseWorkspaceWindow(ws, window);
                    // Native add returns immediately for an existing preview.
                    // Snapshot identities AFTER removals: avoid its repeated
                    // linear lookup and root/app guards for unchanged members.
                    // No-preview roots/dialogs still take the native path so
                    // skip-taskbar leases and late parent attachment stay live.
                    // Native missing-compositor idles precede its duplicate guard.
                    const present = new Set(ws._windows.map(preview => preview.metaWindow));
                    for (const actor of byMonitor.get(view._monitorIndex) ?? []) {
                        const window = actor.meta_window;
                        if (!window.get_compositor_private() || (!present.has(window) && ws._isMyWindow(window)))
                            ws._doAddWindow(window);
                    }
                    ws._container.layout_manager.syncOverlays();
                }
            }
            for (const box of this.thumbnails) {
                if (box === this.controls._thumbnailsBox) this.rebindThumbnails(box, global.display.get_primary_monitor());
                if (!includes(box._monitorIndex)) continue;
                this.reconcileThumbnails(box);
                box._scrollAdjustment.upper = this.count(box._monitorIndex); box._scrollAdjustment.value = this.selected(box._monitorIndex);
                for (const thumbnail of box._thumbnails) {
                    if (thumbnail.state > Thumbnail.ThumbnailState.NORMAL) continue;
                    for (const clone of [...thumbnail._windows]) {
                        const actor = clone.metaWindow.get_compositor_private();
                        if (!actor || actor !== clone.realWindow || !thumbnail._isMyWindow(actor))
                            thumbnail._doRemoveWindow(clone.metaWindow);
                    }
                    for (const window of [...thumbnail._allWindows]) if (!window.get_compositor_private() || !thumbnail._isMyWindow(window.get_compositor_private())) {
                        window.disconnectObject(thumbnail); thumbnail._allWindows.splice(thumbnail._allWindows.indexOf(window), 1);
                    }
                    const present = new Set();
                    for (const root of thumbnail._windows) {
                        present.add(root.metaWindow);
                        for (const dialog of thumbnailDialogs(root)) {
                            const {source, window} = dialog;
                            if (source === window.get_compositor_private() && thumbnail._isMyWindow(source) &&
                                window.is_attached_dialog() && attachedDialogParent(window) === root.metaWindow)
                                present.add(window);
                            else detachThumbnailDialog(root, dialog);
                        }
                    }
                    // A missing child still takes the native path even if it
                    // is subscribed: its parent may have appeared only now.
                    const subscribed = new Set(thumbnail._allWindows);
                    for (const actor of byMonitor.get(box._monitorIndex) ?? []) {
                        const window = actor.meta_window;
                        if ((!present.has(window) || !subscribed.has(window)) && thumbnail._isMyWindow(actor))
                            thumbnail._doAddWindow(window);
                    }
                }
            }
        } finally { this._refreshSpecs = null; this.syncing = false; }
    }
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.clearPickerClock();
        this.releaseThumbnailFactory();
        // The canonical box survives disable; clear our local gap BEFORE
        // restoring native acceptDrop, which interprets ranks globally. Do not
        // end its surviving source drag or remove canonical/unrelated monitors.
        for (const box of this.thumbnails) if (box._openSpacesOverview === this && box._openSpacesInsertDrop) {
            delete box._openSpacesInsertDrop;
            if (!this.ui.shuttingDown) box._clearDragPlaceholder();
        }
        for (const box of this.thumbnailSizes.keys()) this.restoreThumbnailSize(box);
        this.thumbnailSizeConflicts.clear();
        if (!this.ui.shuttingDown) this.releaseOverviewSwipe();
        else { this.swipe = null; this.swipeLeases = []; }
        if (this.ui.shuttingDown) { this.patches.clear(); this.indicators.clear(); this.thumbnails.clear(); this.views.clear(); this.signals = []; return; }
        const wasVisible = Main.overview.visible && !Main.overview.closing;
        this.closePopups();
        for (const [dialog] of this.folders) this.releaseFolderDialog(dialog);
        this.controls._workspacesDisplay.hide();
        this.patches.clear();
        const box = this.controls._thumbnailsBox;
        box._destroyThumbnails();
        const originalAdjustment = box._openSpacesOriginalAdjustment;
        if (originalAdjustment) {
            box._scrollAdjustment.disconnectObject(box);
            box._scrollAdjustment = originalAdjustment;
            box._scrollAdjustment.connectObject('notify::value', () => box._updateIndicator(), box);
            delete box._openSpacesOverview; delete box._openSpacesOriginalAdjustment;
        }
        for (const [indicators, b] of this.indicators) if (b.primary) {
            b.local.disconnectObject(indicators); indicators._workspacesAdjustment = b.original;
            b.original.connectObject('notify::value', () => indicators._updateExpansion(),
                'notify::upper', () => indicators._recalculateDots(), indicators);
            indicators._recalculateDots();
        }
        this.indicators.clear(); this.thumbnails.clear(); this.views.clear();
        for (const [object, id] of this.signals) object.disconnect(id);
        this.signals = [];
        if (wasVisible && Main.overview.visible && !Main.overview.closing) {
            this.controls._workspacesDisplay.prepareToEnterOverview();
            // The canonical strip is a sibling of WorkspacesDisplay. Stock
            // showing (not prepareToEnterOverview) normally fills that box.
            if (originalAdjustment && Main.overview.visible && !Main.overview.closing)
                box._createThumbnails();
        }
    }
}
