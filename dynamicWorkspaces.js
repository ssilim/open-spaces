// GI-free local lifecycle. Native backing capacity is owned separately by the
// controller; it is NEVER the user-visible number of workspaces on a monitor.
import {dynamicSlots} from './workspaceModel.js';
export class DynamicWorkspacePolicy {
    constructor(controller) { this.controller = controller; this.fallbacks = new Map(); }
    initialize(group, count = 1) {
        if (group.slots) return;
        const seed = this.controller.newSlotSeed?.() ?? 0, length = Math.max(1, count);
        if (!Number.isSafeInteger(seed) || seed < 0 || seed + length >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid initial workspace counter.');
        group.slots = Array.from({length}, (_, i) => 's' + (seed + i));
        group.nextId = seed + length; group.slotEpoch = 0;
        group.selected = Math.min(group.selected ?? 0, group.slots.length - 1);
    }
    append(state) {
        if (state.slots.length >= 36) throw new Error('The 36-workspace limit leaves no room for an empty trailing workspace.');
        let id;
        do {
            if (!Number.isSafeInteger(state.nextId) || state.nextId >= Number.MAX_SAFE_INTEGER) throw new Error('No safe local workspace identifiers remain.');
            id = 's' + state.nextId++;
        } while (state.slots.includes(id));
        state.slots.push(id); return id;
    }
    ensureSlot(group, slot) {
        if (!Number.isSafeInteger(slot) || slot < 0 || slot >= 36) throw new Error('Invalid workspace assignment for a window.');
        this.initialize(group);
        if (slot < group.slots.length) return;
        const next = {slots: [...group.slots], nextId: group.nextId};
        while (next.slots.length <= slot) this.append(next);
        group.slots = next.slots; group.nextId = next.nextId;
    }
    effective(record) {
        return record.group.index >= 0 ? {group: record.group, slot: record.slot}
            : {group: record.fallback, slot: record.fallbackSlot ?? record.slot};
    }
    gapIndex(group, leftId, rightId) {
        // Native gaps are BEFORE a thumbnail (including before the first), not
        // an ordinal to reuse after a profile, reorder or removal.
        const slot = group.slots.indexOf(rightId);
        return slot >= 0 && (group.slots[slot - 1] ?? null) === leftId ? slot : -1;
    }
    canInsert(group) {
        const c = this.controller, length = group.slots.length;
        if (!c.dynamic || !c.groups.includes(group) || length >= 36) return false;
        let nextId = group.nextId;
        if (!Number.isSafeInteger(nextId) || nextId < 0) return false;
        while (nextId < Number.MAX_SAFE_INTEGER && group.slots.includes('s' + nextId)) nextId++;
        if (nextId >= Number.MAX_SAFE_INTEGER) return false;
        let successor = nextId + 1;
        while (successor < Number.MAX_SAFE_INTEGER && group.slots.includes('s' + successor)) successor++;
        // Normal hover is bounded by L, not every root/launch/reference. Only
        // at a capacity/ID boundary must we check for a second required tail.
        if (length < 35 && successor < Number.MAX_SAFE_INTEGER) return true;
        for (const record of c.records.values()) if ((record.group === group && record.slot === length - 1) ||
            (record.returnHome?.group === group && record.returnHome.slotId === group.slots[length - 1]) ||
            (record.fallback === group && record.fallbackSlot === length - 1)) return false;
        for (const launch of c._launches.values()) if (launch.group === group && launch.slot === length - 1) return false;
        return true;
    }
    planInsertion(group, leftId, rightId) {
        const c = this.controller, slot = this.gapIndex(group, leftId, rightId);
        if (slot < 0 || !this.canInsert(group)) return null;
        const before = group.slots, state = {slots: [...before], nextId: group.nextId};
        const id = this.append(state); state.slots.pop(); state.slots.splice(slot, 0, id);
        const resolve = old => {
            if (!Number.isSafeInteger(old) || !before[old]) throw new Error('Workspace insertion lost a previous slot reference.');
            return state.slots.indexOf(before[old]);
        };
        const selected = resolve(group.selected), occupied = [slot], records = new Map(), launches = new Map();
        for (const record of c.records.values()) {
            const update = {};
            if (record.returnHome?.group === group) {
                const home = state.slots.indexOf(record.returnHome.slotId);
                if (home < 0) throw new Error('Workspace insertion lost a pending monitor return.');
                occupied.push(home);
            }
            if (record.group === group) { update.slot = resolve(record.slot); occupied.push(update.slot); }
            if (record.fallback === group) {
                if (before[record.fallbackSlot] !== record.fallbackSlotId) throw new Error('Workspace insertion lost the fallback slot.');
                update.fallbackSlot = resolve(record.fallbackSlot); occupied.push(update.fallbackSlot);
            }
            if (Object.keys(update).length) records.set(record, update);
        }
        for (const launch of c._launches.values()) if (launch.group === group) {
            const next = resolve(launch.slot); launches.set(launch, next); occupied.push(next);
        }
        const pending = c._pendingSelections.has(group) ? resolve(c._pendingSelections.get(group)) : null;
        // A window can have occupied the old tail during this drag. Reserve its
        // successor too, without pruning ANY captured source/selected/pending ID.
        if (occupied.includes(state.slots.length - 1) && state.slots.length >= 36) return null;
        const next = dynamicSlots(state.slots, selected, occupied, {prune: false, nextId: state.nextId, limit: 36});
        return {group, before, slot, id, next, records, launches, pending,
            capacity: Math.max(2, next.slots.length, ...c.groups.filter(g => g !== group).map(g => g.slots.length))};
    }
    commitInsertion(plan) {
        const {group, before, next, records, launches, pending} = plan;
        if (group.slots !== before) throw new Error('This workspace insertion plan is out of date.');
        // Plain JS publication: all references were resolved before any write.
        group.slots = next.slots; group.selected = next.selected; group.nextId = next.nextId;
        group.slotEpoch = (group.slotEpoch ?? 0) + 1;
        for (const [record, update] of records) Object.assign(record, update);
        for (const [launch, slot] of launches) launch.slot = slot;
        if (pending !== null) this.controller._pendingSelections.set(group, pending);
        // fallback maps and desktop intents already store stable IDs, not ranks.
    }
    canFit(change) {
        try { this.planReconciliation(true, change); return true; }
        catch { return false; }
    }
    planReconciliation(prune, {record: source, placement, launch: extraLaunch} = {}) {
        const c = this.controller;
        const states = new Map(c.groups.map(group => [group, {slots: [...group.slots], selected: group.selected, nextId: group.nextId}]));
        const records = [...c.records.values()].map(record => record === source ? placement : record);
        const launches = [...c._launches.values()];
        if (extraLaunch) launches.push(extraLaunch);
        const occupied = new Map(c.groups.map(group => [group, new Set()]));
        const homeIds = new Map(), fallbackUpdates = new Map(), nextFallbacks = new Map();
        for (const record of records) {
            const state = states.get(record.group), id = state?.slots[record.slot];
            if (!id) throw new Error('An open window refers to a missing workspace.');
            homeIds.set(record, id);
            // A pin retains ONE home, not occupancy in every visible clone.
            occupied.get(record.group).add(id);
            if (record.returnHome) {
                const home = record.returnHome, state = states.get(home.group);
                if (!state?.slots.includes(home.slotId)) throw new Error('A pending monitor return lost its workspace.');
                occupied.get(home.group).add(home.slotId);
            }
        }
        for (const launch of launches) {
            const state = states.get(launch.group), id = state?.slots[launch.slot];
            if (!id) throw new Error('A pending launch lost its workspace.');
            occupied.get(launch.group).add(id);
        }
        const primary = c.groups.find(g => g.index === c.primaryIndex()) ?? c.groups.find(g => g.index >= 0);
        const fallbackFor = group => group.index < 0 ? c.mirrors.get(group) ?? primary : null;
        // A mirrored member leases on its shared viewport, a missing output on
        // primary. Reserve existing leases on each BEFORE allocating new ones.
        for (const record of records) {
            const fallback = fallbackFor(record.group);
            if (!fallback) continue;
            if (!nextFallbacks.has(fallback)) nextFallbacks.set(fallback, new Map());
            const state = states.get(fallback), homes = nextFallbacks.get(fallback);
            const homeId = homeIds.get(record);
            const id = record.fallback === fallback && state.slots[record.fallbackSlot] === record.fallbackSlotId
                ? record.fallbackSlotId : this.fallbacks.get(fallback)?.get(record.group)?.get(homeId);
            if (!state.slots.includes(id)) continue;
            if (!homes.has(record.group)) homes.set(record.group, new Map());
            homes.get(record.group).set(homeId, id); occupied.get(fallback).add(id);
        }
        for (const record of records) {
            const fallback = fallbackFor(record.group);
            if (!fallback) { fallbackUpdates.set(record, null); continue; }
            const state = states.get(fallback), homeId = homeIds.get(record);
            const homes = nextFallbacks.get(fallback);
            let slots = homes.get(record.group);
            if (!slots) { slots = new Map(); homes.set(record.group, slots); }
            let id = slots.get(homeId);
            if (!id) {
                if (record.slot === record.group.selected) id = state.slots[state.selected];
                else {
                    // A new output may still have K seeded IDs before its first
                    // prune. Reuse unclaimed desks before growing; neither the
                    // current nor the accepted next selection is a hiding place.
                    const selected = state.slots[state.selected];
                    const pending = state.slots[c._pendingSelections.get(fallback)];
                    id = state.slots.find(slot => slot !== selected && slot !== pending &&
                        !occupied.get(fallback).has(slot)) ?? this.append(state);
                }
            }
            slots.set(homeId, id); occupied.get(fallback).add(id);
            fallbackUpdates.set(record, {group: fallback, id});
        }
        const plans = new Map();
        for (const [group, state] of states) {
            const protectedSlots = c._pendingSelections.has(group) ? [c._pendingSelections.get(group)] : [];
            plans.set(group, dynamicSlots(state.slots, state.selected,
                [...occupied.get(group)].map(id => state.slots.indexOf(id)),
                {protectedSlots, prune, nextId: state.nextId, limit: 36}));
        }
        // Compute every reference BEFORE publishing anything. Invalid/overflow
        // plans leave the previous groups, records and queued intents intact.
        const recordUpdates = new Map();
        for (const [record, homeId] of homeIds) {
            const slot = plans.get(record.group).slots.indexOf(homeId), lease = fallbackUpdates.get(record);
            const fallbackSlot = lease ? plans.get(lease.group).slots.indexOf(lease.id) : null;
            if (slot < 0 || (lease && fallbackSlot < 0)) throw new Error('The dynamic workspace plan lost an open window assignment.');
            recordUpdates.set(record, {slot, fallback: lease?.group ?? null, fallbackSlot, fallbackSlotId: lease?.id ?? null});
        }
        const launchUpdates = new Map();
        for (const launch of launches) {
            const old = states.get(launch.group).slots[launch.slot], slot = plans.get(launch.group).slots.indexOf(old);
            if (slot < 0) throw new Error('The workspace plan lost a pending launch.'); launchUpdates.set(launch, slot);
        }
        const pending = new Map();
        for (const [group, slot] of c._pendingSelections) {
            const id = states.get(group).slots[slot], next = plans.get(group).slots.indexOf(id);
            if (next < 0) throw new Error('The workspace plan lost a queued input target.'); pending.set(group, next);
        }
        return {plans, recordUpdates, launchUpdates, pending, nextFallbacks};
    }
    reconcile(prune = true) {
        const c = this.controller;
        for (const group of c.groups) this.initialize(group);
        const {plans, recordUpdates, launchUpdates, pending, nextFallbacks} = this.planReconciliation(prune);
        const changed = new Set();
        for (const [group, plan] of plans) {
            if (group.slots.length !== plan.slots.length || group.slots.some((id, i) => id !== plan.slots[i])) changed.add(group);
            group.slots = plan.slots; group.selected = plan.selected; group.nextId = plan.nextId;
            if (changed.has(group)) group.slotEpoch = (group.slotEpoch ?? 0) + 1;
        }
        for (const [record, update] of recordUpdates) Object.assign(record, update);
        for (const [launch, slot] of launchUpdates) launch.slot = slot;
        for (const [group, slot] of pending) c._pendingSelections.set(group, slot);
        this.fallbacks = nextFallbacks;
        return {changed, capacity: Math.max(2, ...c.groups.map(g => g.slots.length))};
    }
}
