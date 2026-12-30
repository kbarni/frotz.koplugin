// twine/formats/sugarext.js — the methods SugarCube adds to JavaScript's own types.
//
// Stories use them everywhere (`$deck.random()`, `$notes.pushUnique(…)`), so
// they are installed on the real prototypes, non-enumerable, and never over a
// method the engine already has. Random picks go through Math.random, which the
// player routes to the engine's seeded generator, so undo replays them.

const same = (a, b) => a === b || (a !== a && b !== b);
const has = (arr, v) => arr.some((x) => same(x, v));
const pick = (n) => Math.floor(Math.random() * n);
const upperFirst = (s) => { const c = [...s]; return c.length ? c[0].toUpperCase() + c.slice(1).join("") : ""; };

function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = pick(i + 1);
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// Remove the elements at these positions; returns them in the order asked for.
function removeAt(arr, positions) {
    const idx = positions.map((i) => (i < 0 ? arr.length + i : i)).filter((i) => i in arr);
    const out = idx.map((i) => arr[i]);
    for (const i of [...new Set(idx)].sort((a, b) => b - a)) arr.splice(i, 1);
    return out;
}

const ARRAY = {
    random() { return this.length ? this[pick(this.length)] : undefined; },
    randomMany(n) { return shuffle(this.slice()).slice(0, n); },
    pluck() { return this.length ? this.splice(pick(this.length), 1)[0] : undefined; },
    pluckMany(n) {
        const out = [];
        while (out.length < n && this.length) out.push(this.pluck());
        return out;
    },
    shuffle() { return shuffle(this); },
    toShuffled() { return shuffle(this.slice()); },
    first() { return this[0]; },
    last() { return this[this.length - 1]; },
    contains(v, from) { return this.includes(v, from); },
    includesAll(...v) { return v.flat().every((x) => has(this, x)); },
    includesAny(...v) { return v.flat().some((x) => has(this, x)); },
    containsAll(...v) { return this.includesAll(...v); },
    containsAny(...v) { return this.includesAny(...v); },
    count(v, from = 0) { return this.slice(from).filter((x) => same(x, v)).length; },
    countWith(fn, self) { return this.filter(fn, self).length; },
    delete(...v) {
        const gone = v.flat();
        return removeAt(this, [...this.keys()].filter((i) => has(gone, this[i])));
    },
    deleteAll(...v) { return this.delete(...v); },
    deleteFirst(v) { const i = this.indexOf(v); return i < 0 ? undefined : this.splice(i, 1)[0]; },
    deleteLast(v) { const i = this.lastIndexOf(v); return i < 0 ? undefined : this.splice(i, 1)[0]; },
    deleteAt(...i) { return removeAt(this, i.flat()); },
    deleteWith(fn, self) {
        return removeAt(this, [...this.keys()].filter((i) => fn.call(self, this[i], i, this)));
    },
    pushUnique(...v) { for (const x of v) if (!has(this, x)) this.push(x); return this.length; },
    unshiftUnique(...v) { for (const x of v) if (!has(this, x)) this.unshift(x); return this.length; },
    concatUnique(...v) { return [...new Set(this.concat(...v))]; },
    flatten() { return this.flat(Infinity); },
};

const STRING = {
    contains(v, from) { return this.includes(v, from); },
    count(v, from = 0) { return v === "" ? 0 : this.slice(from).split(v).length - 1; },
    first() { return [...this][0] ?? ""; },
    last() { const c = [...this]; return c[c.length - 1] ?? ""; },
    toUpperFirst() { return upperFirst(String(this)); },
    toLocaleUpperFirst() { return upperFirst(String(this)); },
    splice(start, n, text = "") {
        const s = String(this), at = start < 0 ? Math.max(0, s.length + start) : start;
        return s.slice(0, at) + text + s.slice(at + (n ?? s.length));
    },
};

const clamp = (n, lo, hi) => Math.min(Math.max(Number(n), lo), hi);

function add(target, methods) {
    for (const [name, value] of Object.entries(methods)) {
        if (name in target) continue;
        Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
    }
}

export function installExtensions() {
    add(Array.prototype, ARRAY);
    add(Array, { random: (arr) => Array.from(arr).random() });
    add(String.prototype, STRING);
    add(String, {
        format: (text, ...args) => String(text).replace(/\{(\d+)\}/g, (m, i) => {
            const v = Array.isArray(args[0]) ? args[0][i] : args[i];
            return v === undefined ? m : String(v);
        }),
    });
    add(Number.prototype, { clamp(lo, hi) { return clamp(this, lo, hi); } });
    add(Math, { clamp });
    add(RegExp, { escape: (s) => String(s).replace(/[\\^$*+?.()|[\]{}]/g, "\\$&") });
}
