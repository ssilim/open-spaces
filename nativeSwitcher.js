import {SwitcherAnimation} from './switcherAnimation.js';
import * as AltTab from 'resource:///org/gnome/shell/ui/altTab.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SwitcherPopup from 'resource:///org/gnome/shell/ui/switcherPopup.js';
import {InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

// GNOME50's native allocators (including app thumbnails and icon sizing) read
// primaryMonitor directly. Keep those exact native renderers/input/timings and
// lend them pointer geometry ONLY during synchronous allocation/size calls.
// In particular, never lend it around show(): fast Alt release can activate a
// window synchronously there, and activation must see the REAL primary monitor.
export class NativeSwitcher {
    constructor(controller = null) {
        this.enabled = true;
        this.installed = false;
        this.popups = new Map();
        this.signals = [];
        this.showLease = null;
        this.methodLeases = [];
        this.animation = controller ? new SwitcherAnimation(controller) : null;
        this.patches = new InjectionManager();
        const base = SwitcherPopup.SwitcherPopup?.prototype;
        const prototypes = [AltTab.AppSwitcherPopup?.prototype, AltTab.WindowSwitcherPopup?.prototype];
        const show = base && Object.getOwnPropertyDescriptor(base, 'show');
        if (!show || !('value' in show) || typeof show.value !== 'function' || !show.writable || !show.configurable ||
            prototypes.some(p => typeof p?.vfunc_allocate !== 'function') ||
            !this.primaryDescriptor()) {
            console.warn('Open Spaces: unsupported native switcher placement seam; keeping stock placement.');
            return;
        }
        try {
            const owner = this;
            const wrapper = function (...args) {
                if (owner.enabled && (this instanceof AltTab.AppSwitcherPopup || this instanceof AltTab.WindowSwitcherPopup))
                    owner.capture(this);
                return show.value.apply(this, args);
            };
            this.showLease = {base, descriptor: show, wrapper};
            Object.defineProperty(base, 'show', {...show, value: wrapper});
            for (const prototype of prototypes) {
                // InjectionManager hooks the actual C vfunc on GNOME50. A plain
                // prototype assignment would leave Clutter's cached dispatch intact.
                this.patches.overrideMethod(prototype, 'vfunc_allocate', original => function (...args) {
                    return owner.withMonitor(this, () => original.apply(this, args));
                });
            }
            if (this.animation) {
                const app = AltTab.AppSwitcherPopup.prototype, window = AltTab.WindowSwitcherPopup.prototype;
                const selected = popup => popup._items[popup._selectedIndex];
                this.leaseCommit(app, '_finish', popup => { const item = selected(popup);
                    return item?.cachedWindows[popup._currentWindow < 0 ? 0 : popup._currentWindow]; });
                this.leaseCommit(window, '_finish', popup => selected(popup)?.window);
                this.leaseCommit(app, '_windowActivated', (popup, _list, n) => selected(popup)?.cachedWindows[n]);
            }
            this.signals.push([Main.layoutManager, Main.layoutManager.connect('monitors-changed', () => this.close())]);
            this.installed = true;
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    leaseCommit(prototype, name, target) {
        const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
        if (!descriptor || typeof descriptor.value !== 'function' || !descriptor.configurable || !descriptor.writable) return;
        const owner = this, wrapper = function (...args) {
            const invoke = () => descriptor.value.apply(this, args);
            if (!owner.enabled || !owner.popups.has(this)) return invoke();
            const window = target(this, ...args);
            // AppSwitcher snapshots cachedWindows. A closed window may still
            // have a thumbnail item but no workspace: Main.activateWindow
            // would throw before the native popup releases its modal grab.
            if (window?.get_workspace?.() === null) return this.fadeAndDestroy();
            return owner.animation.run(window, invoke);
        };
        this.methodLeases.push({prototype, name, descriptor, wrapper});
        Object.defineProperty(prototype, name, {...descriptor, value: wrapper});
    }

    primaryDescriptor() {
        const d = Object.getOwnPropertyDescriptor(Main.layoutManager, 'primaryMonitor');
        // Do not replace another extension's accessor, readonly or sealed field.
        return d && 'value' in d && d.writable && d.configurable ? d : null;
    }

    pointerMonitor() {
        const [x, y] = global.get_pointer();
        const monitors = Main.layoutManager.monitors.filter(m =>
            [m.x, m.y, m.width, m.height].every(Number.isFinite) && m.width > 0 && m.height > 0);
        return monitors.find(m => Number.isFinite(x) && Number.isFinite(y) &&
            x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) ??
            monitors.find(m => m === Main.layoutManager.primaryMonitor) ?? monitors[0] ?? null;
    }

    capture(popup) {
        // One monitor per native popup lifetime: moving the pointer over its
        // thumbnails must not make the whole list jump to another display.
        if (this.popups.has(popup)) return;
        this.animation?.cancel();
        const monitor = this.pointerMonitor();
        if (!monitor) return;
        const record = {monitor, list: popup._switcherList, size: null, destroy: 0};
        this.popups.set(popup, record);
        record.destroy = popup.connect('destroy', () => this.release(popup, true));
        const list = record.list;
        // AppSwitcher is module-private, but this optional native JS size seam
        // belongs to the exact live list. It can run outside parent allocation.
        if (typeof list?._setIconSize === 'function') {
            const descriptor = Object.getOwnPropertyDescriptor(list, '_setIconSize');
            if (!descriptor || (descriptor.configurable && 'value' in descriptor && descriptor.writable)) {
                const original = list._setIconSize, owner = this;
                const wrapper = function (...args) {
                    return owner.withMonitor(popup, () => original.apply(this, args));
                };
                record.size = {descriptor, wrapper};
                Object.defineProperty(list, '_setIconSize', {value: wrapper, configurable: true,
                    writable: true, enumerable: descriptor?.enumerable ?? false});
            }
        }
    }

    withMonitor(popup, callback) {
        const record = this.enabled ? this.popups.get(popup) : null;
        // No native monitor index survives a topology change. These are only
        // JS geometry objects, and the native layout signal retires the popup.
        if (!record || !Main.layoutManager.monitors.includes(record.monitor)) return callback();
        const descriptor = this.primaryDescriptor();
        if (!descriptor || descriptor.value === record.monitor) return callback();
        const lease = {...descriptor, value: record.monitor};
        Object.defineProperty(Main.layoutManager, 'primaryMonitor', lease);
        try { return callback(); }
        finally {
            const current = Object.getOwnPropertyDescriptor(Main.layoutManager, 'primaryMonitor');
            // Preserve observable later writers/reentrant topology changes.
            if (current && 'value' in current && current.value === lease.value &&
                current.writable === lease.writable && current.configurable === lease.configurable &&
                current.enumerable === lease.enumerable)
                Object.defineProperty(Main.layoutManager, 'primaryMonitor', descriptor);
        }
    }

    release(popup, destroyed = false) {
        const record = this.popups.get(popup);
        if (!record) return;
        this.popups.delete(popup);
        // Native _onDestroy runs first and can already have disposed the list.
        // Never call into it from the later popup destroy notification.
        if (destroyed) return;
        popup.disconnect(record.destroy);
        const current = record.size && Object.getOwnPropertyDescriptor(record.list, '_setIconSize');
        if (record.size && current?.value === record.size.wrapper && current.configurable && current.writable &&
            current.enumerable === (record.size.descriptor?.enumerable ?? false)) {
            if (record.size.descriptor) Object.defineProperty(record.list, '_setIconSize', record.size.descriptor);
            else delete record.list._setIconSize;
        }
    }

    close() {
        this.animation?.cancel(false); // topology/teardown owns pending input disposition
        for (const popup of [...this.popups.keys()]) {
            try { this.release(popup); } // release before native destroy can reenter
            finally { popup.destroy(); } // native grab/timers must retire even if a lease release fails
        }
    }

    destroy() {
        this.enabled = false;
        for (const [object, id] of this.signals) object.disconnect(id);
        this.signals = [];
        this.close();
        this.animation?.destroy();
        for (const {prototype, name, descriptor, wrapper} of this.methodLeases) {
            const current = Object.getOwnPropertyDescriptor(prototype, name);
            if (current?.value === wrapper && ['writable', 'configurable', 'enumerable'].every(k => current[k] === descriptor[k]))
                Object.defineProperty(prototype, name, descriptor);
        }
        this.methodLeases = [];
        const lease = this.showLease; this.showLease = null;
        const current = lease && Object.getOwnPropertyDescriptor(lease.base, 'show');
        if (lease && current?.value === lease.wrapper &&
            ['writable', 'configurable', 'enumerable'].every(k => current[k] === lease.descriptor[k]))
            Object.defineProperty(lease.base, 'show', lease.descriptor);
        this.patches.clear();
        this.installed = false;
    }
}
