import {validateLogicalState} from './workspaceModel.js';

export const MAX_PROFILES = 64;
export const THUMBNAIL_SCALE_KEY = 'workspace-thumbnail-scale';
export const THUMBNAIL_SCALES = Object.freeze(['100%', '150%', '200%', '300%']);

// v30 stored integer multipliers. Keep supported choices until the user
// selects a new percentage. Neither reading nor upgrading rewrites profiles.
export function thumbnailScale(settings) {
    const scale = settings.get_string(THUMBNAIL_SCALE_KEY);
    if (settings.get_user_value(THUMBNAIL_SCALE_KEY) === null && settings.is_writable(THUMBNAIL_SCALE_KEY)) {
        const previous = settings.get_int('workspace-thumbnail-size');
        if (previous >= 1 && previous <= 3)
            return `${previous * 100}%`;
    }
    return scale;
}

const SCALE_TOLERANCE = 0.000001;

// Monitor identity and profile matching do not depend on GNOME Shell.
export function physicalKey(spec) {
    return JSON.stringify(spec.slice(1));
}

function hasSerial(spec) {
    const serial = spec[3]?.trim();
    return serial && !/^(?:0x0+|0+|unknown|none|n\/a)$/i.test(serial);
}

export function resolveMonitor(spec, monitors, knownMonitors = [], connectorRequired = false,
    {proofOnly = false} = {}) {
    const key = physicalKey(spec);
    const matches = monitors.filter(m => physicalKey(m.spec) === key);
    const exact = matches.find(m => m.spec[0] === spec[0]);
    if (exact)
        return exact;
    const knownPorts = new Set(knownMonitors.filter(m => physicalKey(m.spec) === key).map(m => m.spec[0]));
    if (matches.length === 1 && !connectorRequired && knownPorts.size <= 1 && (!proofOnly || hasSerial(spec)))
        return matches[0];
    // A mirror member probe needs positive evidence rather than a model-only
    // guess on a changed port. Absence and ambiguity both leave it unresolved.
    if (proofOnly) return null;
    if (matches.length)
        throw new Error(`Monitor “${spec[2]}” is ambiguous. Reconnect it to its original port.`);
    throw new Error(`Monitor “${spec[2]}” is not connected.`);
}

export function normalizeState([serial, rawMonitors, rawLogical, properties]) {
    const monitors = rawMonitors.map(([spec, modes, props]) => ({
        spec,
        name: props['display-name'] ?? spec[2],
        properties: props,
        modes: modes.map(([id, width, height, refresh, preferredScale, scales, flags]) => ({
            id, width, height, refresh, preferredScale, scales,
            refreshMode: flags['refresh-rate-mode'] ?? 'fixed',
            current: flags['is-current'] === true,
        })),
    }));
    const logical = rawLogical.map(([x, y, scale, transform, primary, specs]) => ({
        x, y, scale, transform, primary,
        monitors: specs.map(spec => {
            const monitor = resolveMonitor(spec, monitors);
            const mode = monitor.modes.find(m => m.current);
            if (!mode)
                throw new Error(`Could not find the current video mode for “${monitor.name}”.`);
            const options = {};
            if ('is-underscanning' in monitor.properties)
                options.underscanning = monitor.properties['is-underscanning'];
            if ('color-mode' in monitor.properties)
                options['color-mode'] = monitor.properties['color-mode'];
            const saved = {spec, mode: {
                id: mode.id, width: mode.width, height: mode.height,
                refresh: mode.refresh, refreshMode: mode.refreshMode,
            }, options};
            // The sibling may be connected but disabled: it will not appear in
            // the saved logical groups. Retain that its EDID was not unique.
            if (monitors.some(m => m !== monitor && physicalKey(m.spec) === physicalKey(spec)))
                saved.connectorRequired = true;
            return saved;
        }),
    }));
    return {serial, monitors, logical, properties, layoutMode: properties['layout-mode'] ?? 1};
}

export function saveLayout(state) {
    return {layoutMode: state.layoutMode, logical: state.logical};
}

function leasedSpecs(state) {
    return state.monitors.filter(m => m.properties['is-for-lease'] === true).map(m => m.spec);
}

export function buildConfig(layout, state) {
    if (!layout?.logical?.length)
        throw new Error('A profile must contain at least one enabled display.');
    if (layout.logical.filter(m => m.primary).length !== 1)
        throw new Error('A profile must have exactly one primary display.');
    if (layout.layoutMode !== state.layoutMode && !state.properties['supports-changing-layout-mode'])
        throw new Error('This session does not support the saved scaling mode.');
    const specs = new Map();
    const logical = layout.logical.map(group => {
        if (!Number.isFinite(group.scale) || group.scale <= 0 ||
            !Number.isInteger(group.x) || !Number.isInteger(group.y) ||
            !Number.isInteger(group.transform) || group.transform < 0 || group.transform > 7 ||
            !group.monitors?.length)
            throw new Error('The display configuration in this profile is invalid.');
        const monitors = group.monitors.map(saved => {
            const monitor = resolveMonitor(saved.spec, state.monitors, [], saved.connectorRequired);
            const connector = monitor.spec[0];
            if (specs.has(connector))
                throw new Error('A display appears more than once in this profile.');
            if (monitor.properties['is-for-lease'])
                throw new Error(`Display “${monitor.name}” is reserved by another application.`);
            specs.set(connector, [...monitor.spec]);
            const compatible = m => m.width === saved.mode.width && m.height === saved.mode.height &&
                Math.abs(m.refresh - saved.mode.refresh) < 0.02 &&
                m.refreshMode === (saved.mode.refreshMode ?? 'fixed');
            const mode = monitor.modes.find(m => m.id === saved.mode.id && compatible(m)) ??
                monitor.modes.find(compatible);
            if (!mode)
                throw new Error(`The saved video mode for “${monitor.name}” is not available.`);
            const scale = mode.scales.find(s => Math.abs(s - group.scale) < SCALE_TOLERANCE);
            if (scale === undefined)
                throw new Error(`The saved scale for “${monitor.name}” is not available.`);
            const options = {};
            if ('underscanning' in (saved.options ?? {})) {
                if ('is-underscanning' in monitor.properties)
                    options.underscanning = saved.options.underscanning;
                else if (saved.options.underscanning)
                    throw new Error(`Display “${monitor.name}” does not support the saved underscan setting.`);
            }
            if ('color-mode' in (saved.options ?? {})) {
                const color = saved.options['color-mode'];
                if (monitor.properties['supported-color-modes'] &&
                    !monitor.properties['supported-color-modes'].includes(color))
                    throw new Error(`The saved color mode for “${monitor.name}” is not available.`);
                options['color-mode'] = color;
            }
            return [connector, mode.id, options];
        });
        return [group.x, group.y, group.scale, group.transform, group.primary, monitors];
    });
    const properties = {};
    if (state.properties['supports-changing-layout-mode'])
        properties['layout-mode'] = layout.layoutMode;
    // Mutter treats an absent lease list as empty. Preserve live reservations,
    // not stale information from the saved profile.
    const leases = leasedSpecs(state);
    if (leases.length)
        properties['monitors-for-lease'] = leases.map(spec => [...spec]);
    return {logical, properties, layoutMode: layout.layoutMode, specs};
}

// Compare Mutter's current outputs with the request resolved by buildConfig.
// In particular, do not resolve a saved alias again against a later readback:
// another client or hotplug could have changed which output/mode it resolves to.
export function configMatchesState(config, state) {
    if (config.layoutMode !== state.layoutMode || config.logical.length !== state.logical.length)
        return false;
    const leaseKey = specs => JSON.stringify(specs.map(spec => JSON.stringify(spec)).sort());
    if (leaseKey(config.properties['monitors-for-lease'] ?? []) !== leaseKey(leasedSpecs(state)))
        return false;
    const matchesMonitor = ([connector, mode, options], m) => m.spec[0] === connector && m.mode.id === mode &&
        m.spec.every((part, i) => part === config.specs.get(connector)[i]) &&
        (m.options?.underscanning ?? false) === (options.underscanning ?? false) &&
        (m.options?.['color-mode'] ?? 0) === (options['color-mode'] ?? 0);
    return config.logical.every(([x, y, scale, transform, primary, monitors]) =>
        state.logical.some(group => group.x === x && group.y === y && group.transform === transform &&
            group.primary === primary && Math.abs(group.scale - scale) < SCALE_TOLERANCE &&
            group.monitors.length === monitors.length && monitors.every(m => group.monitors.some(live => matchesMonitor(m, live)))));
}

export function layoutKey(layout) {
    const specs = layout.logical.flatMap(group => group.monitors.map(m => m.spec));
    const key = spec => specs.filter(s => physicalKey(s) === physicalKey(spec)).length > 1
        ? JSON.stringify(spec) : physicalKey(spec);
    return JSON.stringify([layout.layoutMode, layout.logical.map(group => [
        group.x, group.y, Math.round(group.scale * 100000), group.transform, group.primary,
        group.monitors.map(m => [key(m.spec), m.mode.width, m.mode.height,
            Math.round(m.mode.refresh * 10), m.mode.refreshMode ?? 'fixed',
            m.options?.underscanning ?? false, m.options?.['color-mode'] ?? 0])
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]);
}

export function topologyKey(monitors) {
    const key = spec => monitors.filter(m => physicalKey(m.spec) === physicalKey(spec)).length > 1
        ? JSON.stringify(spec) : physicalKey(spec);
    return JSON.stringify(monitors.map(m => [key(m.spec), m.x, m.y, m.width,
        m.height, m.scale, m.primary]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
}

export function fitRect(rect, area) {
    const width = Math.max(1, Math.min(area.width, Math.round(rect.width * area.width)));
    const height = Math.max(1, Math.min(area.height, Math.round(rect.height * area.height)));
    return {
        x: Math.round(area.x + Math.max(0, Math.min(area.width - width, rect.x * area.width))),
        y: Math.round(area.y + Math.max(0, Math.min(area.height - height, rect.y * area.height))),
        width, height,
    };
}

// Match one to one. Stable IDs are only valid in the same shell session.
// Ambiguous windows of the same app are deliberately left where they are.
export const windowKey = row => JSON.stringify([row.session, row.sequence, row.appId]);

function liveWindows(rows) {
    const live = new Map();
    for (const row of rows) live.set(windowKey(row), row);
    return live;
}

function subgroup(index, key) {
    let group = index.get(key);
    if (!group) {
        group = new Map();
        index.set(key, group);
    }
    return group;
}

function directWindows(saved, current, remaining) {
    // Avoid an index if one side is tiny: at most ten scans of the larger side.
    if (Math.min(saved.length, current.length) <= 10) {
        return entry => current.find(w => remaining.has(w) && entry.session === w.session &&
            entry.sequence === w.sequence && entry.appId && entry.appId === w.appId);
    }
    // Direct matches consume distinct live rows in input order, even when
    // IDs collide. Replay, in contrast, keeps the last row for each key.
    const ids = new Map();
    let next;
    const rows = remaining.size === current.length ? current : [...remaining];
    for (let i = rows.length - 1; i >= 0; i--) {
        const row = rows[i];
        if (!row.appId) continue;
        const group = subgroup(subgroup(ids, row.session), row.appId);
        const other = group.get(row.sequence);
        if (other) (next ??= new Map()).set(row, other);
        group.set(row.sequence, row);
    }
    return entry => {
        const group = ids.get(entry.session)?.get(entry.appId);
        const exact = group?.get(entry.sequence);
        if (exact) group.set(entry.sequence, next?.get(exact));
        return exact;
    };
}

// A duplicate on either side makes the whole group ineligible. A successful
// match cannot change the uniqueness of another group within the same pass.
function uniqueWindows(rows, byTitle) {
    const index = new Map();
    for (const row of rows) {
        if (!row.appId || (byTitle && !row.title)) continue;
        const group = byTitle ? subgroup(subgroup(index, row.role ?? ''), row.appId) : index;
        const key = byTitle ? row.title : row.appId;
        group.set(key, group.has(key) ? null : row);
    }
    return row => byTitle
        ? index.get(row.role ?? '')?.get(row.appId)?.get(row.title)
        : index.get(row.appId);
}

export function matchWindows(saved, current, exactOnly = false, replay = null) {
    // One explicit operation, one decision. Native and logical rows are copies,
    // so key by the original identity, never by row order or mutable title.
    // Retain even an empty decision: a new root cannot inherit a closed one.
    if (replay?.bindings && !exactOnly) {
        const live = liveWindows(current);
        const result = [];
        for (const entry of saved) {
            const id = replay.bindings.get(windowKey(entry));
            if (!live.has(id)) continue;
            result.push([entry, live.get(id)]);
            live.delete(id);
        }
        return result;
    }
    const remaining = new Set(current);
    const pairs = [];
    const pending = [];
    const takeExact = directWindows(saved, current, remaining);
    for (const entry of saved) {
        const exact = takeExact(entry);
        if (exact) {
            pairs.push([entry, exact]);
            remaining.delete(exact);
        } else if (!exactOnly) {
            pending.push(entry);
        }
    }
    if (exactOnly) return pairs;
    // A previous visit resolved this very row to a still-live root. Its tab
    // title can change while another profile is active. Never reuse a sequence
    // alone or outrank direct matches in the original Shell session.
    if (pending.length && replay?.previous) {
        const live = liveWindows(remaining);
        let keep = 0;
        for (const entry of pending) {
            const id = replay.previous.get(windowKey(entry));
            if (!id) {
                pending[keep++] = entry;
                continue;
            }
            // Retire missing bindings too: resolving one survivor must not
            // promote an unrelated replacement to a singleton match.
            const w = live.get(id);
            if (!w || !remaining.has(w) || !entry.appId || entry.appId !== w.appId) continue;
            pairs.push([entry, w]);
            remaining.delete(w);
        }
        pending.length = keep;
    }
    // Explicit profiles may match a different Shell session. Automatic hotplug
    // obligations never adopt a newly-created same-app/title replacement.
    // Match titles before considering a single remaining application window.
    for (const byTitle of [true, false]) {
        if (!pending.length || !remaining.size) break;
        const unique = uniqueWindows(pending, byTitle);
        const candidate = uniqueWindows(remaining, byTitle);
        let keep = 0;
        for (const entry of pending) {
            const w = unique(entry) && candidate(entry);
            if (w) {
                pairs.push([entry, w]);
                remaining.delete(w);
            } else {
                pending[keep++] = entry;
            }
        }
        pending.length = keep;
    }
    if (replay) {
        const bindings = new Map();
        for (const [entry, w] of pairs) bindings.set(windowKey(entry), windowKey(w));
        replay.bindings = bindings;
    }
    return pairs;
}

export function readProfiles(text) {
    const profiles = JSON.parse(text);
    if (!Array.isArray(profiles) || profiles.length > MAX_PROFILES)
        throw new Error('Invalid profile list.');
    const ids = new Set();
    for (const profile of profiles) {
        if (profile.version !== 1 || typeof profile.id !== 'string' || !profile.id || ids.has(profile.id) ||
            typeof profile.name !== 'string' || !profile.name.trim() || profile.name.length > 64 ||
            !Array.isArray(profile.layout?.logical) || !profile.layout.logical.length ||
            !Array.isArray(profile.windows?.windows))
            throw new Error('Invalid saved profile format.');
        const specValid = spec => Array.isArray(spec) && spec.length === 4 &&
            spec.every(part => typeof part === 'string');
        const layout = profile.layout;
        if (![1, 2].includes(layout.layoutMode) || layout.logical.length > 32 ||
            layout.logical.filter(m => m?.primary === true).length !== 1)
            throw new Error('Invalid display configuration in the profile.');
        for (const group of layout.logical) {
            if (!group || !Number.isInteger(group.x) || !Number.isInteger(group.y) ||
                !Number.isFinite(group.scale) || group.scale <= 0 ||
                !Number.isInteger(group.transform) || group.transform < 0 || group.transform > 7 ||
                typeof group.primary !== 'boolean' || !Array.isArray(group.monitors) ||
                !group.monitors.length || group.monitors.length > 32)
                throw new Error('Invalid display configuration in the profile.');
            for (const monitor of group.monitors) {
                if (!specValid(monitor?.spec) ||
                    (monitor.connectorRequired !== undefined && typeof monitor.connectorRequired !== 'boolean') ||
                    typeof monitor.mode?.id !== 'string' ||
                    !Number.isInteger(monitor.mode.width) || monitor.mode.width <= 0 ||
                    !Number.isInteger(monitor.mode.height) || monitor.mode.height <= 0 ||
                    !Number.isFinite(monitor.mode.refresh) || monitor.mode.refresh <= 0)
                    throw new Error('Invalid video mode in the profile.');
            }
        }
        if (profile.windows.windows.length > 4096 ||
            !Number.isInteger(profile.windows.activeWorkspace ?? 0) ||
            (profile.windows.activeWorkspace ?? 0) < 0 || (profile.windows.activeWorkspace ?? 0) > 35)
            throw new Error('Invalid workspaces in the profile.');
        if (profile.windows.workspaceStateVersion !== undefined &&
            profile.windows.workspaceStateVersion !== 2)
            throw new Error('Unknown workspace state version.');
        if (profile.windows.logicalWorkspaces !== undefined) {
            try {
                validateLogicalState(profile.windows.logicalWorkspaces);
            } catch (error) {
                throw new Error('Invalid independent workspace data in the profile.', {cause: error});
            }
        }
        for (const window of profile.windows.windows) {
            if (profile.windows.workspaceStateVersion === 2 &&
                (typeof window?.workspaceKnown !== 'boolean' ||
                 ![true, false, null].includes(window.sticky)))
                throw new Error('Invalid workspace state.');
            if (!window || typeof window.appId !== 'string' || typeof window.title !== 'string' ||
                typeof window.session !== 'string' || !Number.isInteger(window.sequence) ||
                !Number.isInteger(window.workspace) || window.workspace < 0 || window.workspace > 35 ||
                !specValid(window.monitor) || !window.rect ||
                !['x', 'y', 'width', 'height'].every(key => Number.isFinite(window.rect[key])) ||
                window.rect.width <= 0 || window.rect.height <= 0 ||
                !Number.isInteger(window.maximized) || window.maximized < 0 || window.maximized > 3)
                throw new Error('Invalid window placement in the profile.');
        }
        ids.add(profile.id);
    }
    return profiles;
}
