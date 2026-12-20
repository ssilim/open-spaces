// Bounded per-monitor scroll recognition, independent of Clutter.
export class ScrollAccumulator {
    constructor() { this.states = new Map(); }
    consume(monitor, direction, dx, dy, time) {
        if (!Number.isSafeInteger(monitor) || monitor < 0 || ![-1, 0, 1].includes(direction) ||
            !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(time) || time < 0) return 0;
        let state = this.states.get(monitor);
        if (!state || time - state.time > 300 || time < state.time)
            state = {sum: 0, last: -Infinity, time};
        state.time = time;
        const delta = direction || (Math.abs(dy) >= Math.abs(dx) ? dy : dx);
        if (!Number.isFinite(delta) || !delta) return 0;
        if (direction) {
            state.sum = 0;
            this.states.set(monitor, state);
            if (time - state.last < 90) return 0;
            state.last = time;
            return Math.sign(delta);
        }
        if (state.sum && Math.sign(state.sum) !== Math.sign(delta)) state.sum = 0;
        state.sum = Math.max(-2, Math.min(2, state.sum + delta));
        this.states.set(monitor, state);
        if (Math.abs(state.sum) < 1 || time - state.last < 120) return 0;
        state.sum = 0; state.last = time;
        return Math.sign(delta);
    }
    clear() { this.states.clear(); }
}
