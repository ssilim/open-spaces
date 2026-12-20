// Original fixed-count rotation model. No Shell/GI dependencies.
export const mod = (value, count) => ((value % count) + count) % count;
export const nativeSlot = (globalSlot, slot, selected, count) => mod(globalSlot + slot - selected, count);
export const logicalSlot = (globalSlot, native, selected, count) => mod(native - globalSlot + selected, count);

const slotIdValid = id => typeof id === 'string' && id.length > 0 && id.length <= 128;
const counterValid = value => Number.isSafeInteger(value) && value >= 0;
const slotIndexValid = (value, count) => Number.isInteger(value) && value >= 0 && value < count;
const slotIdsValid = (slots, limit) => Array.isArray(slots) && slots.length >= 1 && slots.length <= limit &&
    [...slots].every(slotIdValid) && new Set(slots).size === slots.length;

/**
 * Plan one monitor's local lifecycle without modifying any input. All ordinal
 * inputs refer to the original slots; callers atomically apply remap to their
 * roots/reservations after the complete plan succeeds. A new group starts with
 * one selected empty ID. Pins contribute only their retained home, and transient
 * children never contribute independent occupancy (both are caller policy).
 *
 * Selected/protected empty IDs survive. The last retained empty ID may itself
 * be the tail; otherwise reuse the first empty after the highest retained ID,
 * or allocate s<nextId>. prune=false preserves every existing ID during input
 * transactions, but still ensures an empty last slot. limit includes the tail.
 */
export function dynamicSlots(slots, selected, occupied, options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options))
        throw new Error('Invalid dynamic workspace settings.');
    const {protectedSlots = [], prune = true, limit = 36} = options;
    let {nextId = 0} = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 36 || !counterValid(nextId) ||
        typeof prune !== 'boolean' || !slotIdsValid(slots, limit) || !slotIndexValid(selected, slots.length) ||
        !Array.isArray(occupied) || !Array.isArray(protectedSlots) ||
        [...occupied, ...protectedSlots].some(index => !slotIndexValid(index, slots.length)))
        throw new Error('Invalid dynamic workspace settings.');

    const occupiedSet = new Set(occupied);
    const retained = new Set([selected, ...occupied, ...protectedSlots]);
    // Beyond the highest retained ordinal all existing slots are unoccupied.
    const highest = prune ? Math.max(...retained) : slots.length - 1;
    const tail = occupiedSet.has(highest) ? highest + 1 : highest;
    const remap = slots.map(() => -1);
    const result = [];
    for (let index = 0; index < slots.length; index++) {
        if (!prune || retained.has(index) || index === tail) {
            remap[index] = result.length;
            result.push(slots[index]);
        }
    }

    if (tail === slots.length) {
        // Preflight both capacity and the safe successor counter before return.
        if (result.length >= limit)
            throw new Error('Dynamic workspace limit reached (' + limit + '): an empty trailing workspace is required.');
        const existingIds = new Set(slots); // Do not reuse even a just-pruned ID.
        let id;
        do {
            if (nextId === Number.MAX_SAFE_INTEGER)
                throw new Error('No safe workspace identifiers remain.');
            id = 's' + nextId++;
        } while (existingIds.has(id));
        result.push(id);
    }
    return {slots: result, selected: remap[selected], remap, nextId,
        changed: result.length !== slots.length || result.some((id, index) => id !== slots[index])};
}

export function validateLogicalState(state) {
    if (state?.version === 2)
        return validateDynamicLogicalState(state);
    const spec = s => Array.isArray(s) && s.length === 4 && s.every(p => typeof p === 'string' && p.length <= 512);
    if (!state || state.version !== 1 || state.backend !== 'fixed-rotation' ||
        !Number.isInteger(state.count) || state.count < 2 || state.count > 36 ||
        !Array.isArray(state.monitors) || state.monitors.length > 32 ||
        !Array.isArray(state.windows) || state.windows.length > 4096)
        throw new Error('Invalid independent workspace model.');
    const slot = n => Number.isInteger(n) && n >= 0 && n < state.count;
    const monitors = new Set();
    for (const m of state.monitors) {
        const key = JSON.stringify(m?.spec);
        if (!spec(m?.spec) || !slot(m.selected) || monitors.has(key))
            throw new Error('Invalid monitor in the workspace model.');
        monitors.add(key);
    }
    const windows = new Set();
    for (const w of state.windows) {
        const key = JSON.stringify([w?.session, w?.sequence]);
        if (!w || typeof w.session !== 'string' || w.session.length > 128 ||
            !Number.isInteger(w.sequence) || w.sequence < 0 ||
            !spec(w.monitor) || !monitors.has(JSON.stringify(w.monitor)) || !slot(w.slot) || windows.has(key))
            throw new Error('Invalid window in the workspace model.');
        windows.add(key);
    }
    return state;
}

function validateDynamicLogicalState(state) {
    const spec = s => Array.isArray(s) && s.length === 4 && s.every(p => typeof p === 'string' && p.length <= 512);
    if (state.backend !== 'dynamic-rotation' || !Array.isArray(state.monitors) || state.monitors.length > 32 ||
        !Array.isArray(state.windows) || state.windows.length > 4096)
        throw new Error('Invalid independent workspace model.');
    const monitors = new Map();
    for (const monitor of state.monitors) {
        const key = JSON.stringify(monitor?.spec);
        if (!spec(monitor?.spec) || monitors.has(key) || !slotIdsValid(monitor.slots, 36) ||
            !slotIndexValid(monitor.selected, monitor.slots.length) || !counterValid(monitor.nextId))
            throw new Error('Invalid monitor in the workspace model.');
        monitors.set(key, monitor);
    }
    const windows = new Set();
    for (const window of state.windows) {
        const key = JSON.stringify([window?.session, window?.sequence]);
        const monitor = monitors.get(JSON.stringify(window?.monitor));
        if (!window || typeof window.session !== 'string' || window.session.length > 128 ||
            !Number.isInteger(window.sequence) || window.sequence < 0 || !spec(window.monitor) || !monitor ||
            !slotIndexValid(window.slot, monitor.slots.length) || windows.has(key) ||
            ('slotId' in window && window.slotId !== monitor.slots[window.slot]))
            throw new Error('Invalid window in the workspace model.');
        if ('fallbackLease' in window) {
            const lease = window.fallbackLease, fallback = monitors.get(JSON.stringify(lease?.monitor));
            if (!lease || !spec(lease.monitor) || !fallback || fallback === monitor || !fallback.slots.includes(lease.slotId))
                throw new Error('Invalid temporary workspace.');
        }
        windows.add(key);
    }
    return state;
}
