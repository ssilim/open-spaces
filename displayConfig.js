import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {buildConfig, normalizeState} from './core.js';

const BUS = 'org.gnome.Mutter.DisplayConfig';
const PATH = '/org/gnome/Mutter/DisplayConfig';

export class DisplayConfig {
    constructor() {
        this._cancellable = new Gio.Cancellable();
    }

    _call(method, parameters = null) {
        return new Promise((resolve, reject) => {
            Gio.DBus.session.call(BUS, PATH, BUS, method, parameters, null,
                Gio.DBusCallFlags.NONE, 5000, this._cancellable, (connection, result) => {
                    try {
                        resolve(connection.call_finish(result)?.recursiveUnpack());
                    } catch (error) {
                        reject(error);
                    }
                });
        });
    }

    async current() {
        return normalizeState(await this._call('GetCurrentState'));
    }

    apply(layout, state, method = 2, config = buildConfig(layout, state)) {
        const logical = config.logical.map(([x, y, scale, transform, primary, monitors]) => [
            x, y, scale, transform, primary,
            monitors.map(([connector, mode, options]) => [connector, mode,
                Object.fromEntries(Object.entries(options).map(([key, value]) =>
                    [key, new GLib.Variant(key === 'underscanning' ? 'b' : 'u', value)]))]),
        ]);
        const properties = Object.fromEntries(Object.entries(config.properties)
            .map(([key, value]) => [key, new GLib.Variant(key === 'monitors-for-lease' ? 'a(ssss)' : 'u', value)]));
        // Method 2 requests persistent settings; the caller handles confirmation.
        return this._call('ApplyMonitorsConfig',
            new GLib.Variant('(uua(iiduba(ssa{sv}))a{sv})',
                [state.serial, method, logical, properties]));
    }

    destroy() {
        this._cancellable.cancel();
    }
}
