// twine/formats/sugarcube.js — SugarCube 2 (and Twine 1 / SugarCube 1) subset.
//
// SugarCube's expressions are JavaScript with a little sugar ($var, `to`, `eq`,
// `is`…), so after desugaring they run as real JS under QuickJS. The markup is
// parsed into nodes; container macros (<<if>>…<</if>>) carry their clauses.
// The DOM and jQuery do not exist: author scripts get inert stand-ins, and
// macros that only style or animate the page do nothing.

import { parseLink, parseDuration, hiddenSelectors, hiddenClasses, sidebarHidden } from "./common.js";
import { GotoSignal } from "../engine.js";
import { clone, serialize, deserialize } from "../state.js";
import { Writer, visibleRuns } from "../writer.js";
import { Revisions } from "./revision.js";
import { installExtensions } from "./sugarext.js";

// ── markup parser ────────────────────────────────────────────────────────────

// Container macros and the clause tags that split their bodies.
const CONTAINERS = {
    if: ["elseif", "else"], for: [], switch: ["case", "default"], link: [], button: [],
    linkappend: [], linkprepend: [], linkreplace: [], nobr: [], silently: [], capture: [],
    script: [], widget: [], timed: ["next"], repeat: [], type: [], done: [], append: [],
    prepend: [], replace: [], cycle: ["option", "optionsfrom"], listbox: ["option", "optionsfrom"],
    click: [], createaudiogroup: ["track"], createplaylist: ["track"], do: [], choice: [],
    message: [], linkrevealgoto: [],
    // The popular third-party "replace/revise" macro set, done natively because
    // its own implementation is DOM manipulation.
    replacelink: ["becomes", "gains"], cyclinglink: ["becomes", "gains"],
};
// Twine 1 closers.
const LEGACY_CLOSE = { endif: "if", endfor: "for", endnobr: "nobr", endsilently: "silently",
    endclick: "click", endlink: "link", endbutton: "button", endwidget: "widget" };
// Macros whose body is raw text, not markup.
const RAW_BODY = new Set(["script"]);

const MACRO_RE = /<<(\/?)([A-Za-z][\w-]*|=|-)/y;
const NAKED_VAR_RE = /[$_][A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[(?:\d+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[$_][A-Za-z_$][\w$]*)\])*/y;
const TAG_RE = /<\/?[A-Za-z][\w-]*(?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*\s*\/?>/y;

function at(re, s, i) {
    re.lastIndex = i;
    return re.exec(s);
}

// Index just past the string opening at i, or -1 when that quote opens none:
// as in SugarCube, a string can't hold a backslash at a line's end, and a quote
// without a partner is an ordinary character (`$name.match(/^["']/)`).
function stringEnd(s, i) {
    for (let j = i + 1; j < s.length; j++) {
        if (s[j] === s[i]) return j + 1;
        if (s[j] === "\\" && s[++j] === "\n") return -1;
    }
    return -1;
}

// Index of the "]]" ending the [[link]] opened at i, or -1. A setter may hold
// brackets of its own: [[Clear|notes][$notes to []]].
function linkClose(s, i) {
    let e = s.indexOf("]]", i + 2);
    if (e < 0) return -1;
    // [[Go|$args[0]]]: the first "]" closes the index.
    if (s[e + 2] === "]" && /\[[^\]]*$/.test(s.slice(i + 2, e))) e++;
    const split = s.indexOf("][", i + 2);
    if (split < 0 || split > e) return e;
    let depth = 0;
    for (let j = split + 2; j < s.length && s[j] !== "\n"; j++) {
        if (s[j] === '"' || s[j] === "'") {
            const q = stringEnd(s, j);
            if (q > 0) j = q - 1;
        } else if (s[j] === "[") depth++;
        else if (s[j] === "]" && depth-- === 0) return s[j + 1] === "]" ? j : e;
    }
    return e;
}

// End of a macro's arguments: index of the ">>" that closes it.
function argsEnd(s, i) {
    while (i < s.length) {
        const c = s[i];
        if (c === '"' || c === "'" || c === "`") {
            const e = stringEnd(s, i);
            i = e < 0 ? i + 1 : e;
            continue;
        }
        if (c === "[" && s[i + 1] === "[") {
            const e = linkClose(s, i);
            if (e >= 0) { i = e + 2; continue; }
        }
        if (c === ">" && s[i + 1] === ">") return i;
        i++;
    }
    return -1;
}

class Parser {
    // customContainers: Map of author macros with a body — widgets and Macro.add
    // tags (null), Twine 1 library macros ({ clauses, legacyEnd,
    // bodylessWithArgs }, see revision.js).
    constructor(src, customContainers) {
        this.s = src;
        this.i = 0;
        this.custom = customContainers;
    }

    parse() {
        return this.seq(null).nodes;
    }

    isContainer(name) {
        if (name in CONTAINERS || this.custom.has(name)) return true;
        // An unknown macro with a matching closing tag later on is a container.
        return this.s.indexOf("<</" + name + ">>", this.i) >= 0;
    }

    // Read a macro tag at i: { close, name, args, end } or null.
    tagAt(i) {
        const m = at(MACRO_RE, this.s, i);
        if (!m) return null;
        const e = argsEnd(this.s, i + m[0].length);
        if (e < 0) return null;
        let name = m[2];
        let args = this.s.slice(i + m[0].length, e).trim();
        let close = !!m[1];
        if (LEGACY_CLOSE[name]) { close = true; name = LEGACY_CLOSE[name]; }
        else if (!close && name.startsWith("end")) {
            // <<endreplace>>: the closer of a Twine 1 library macro.
            const c = this.custom.get(name.slice(3));
            if (c && c.legacyEnd) { close = true; name = name.slice(3); }
        }
        if (name === "else" && /^if\b/.test(args)) { name = "elseif"; args = args.slice(2).trim(); }
        return { close, name, args, end: e + 2 };
    }

    // ctx: { name, clauses } of the container being filled, or null.
    seq(ctx) {
        const s = this.s;
        const begin = this.i;
        const nodes = [];
        let text = "";
        const flush = () => {
            if (text !== "") { nodes.push({ t: "text", v: text }); text = ""; }
        };
        const push = (n) => { flush(); nodes.push(n); };

        while (this.i < s.length) {
            const i = this.i, c = s[i];
            const lineStart = i === 0 || s[i - 1] === "\n";

            if (c === "<" && s[i + 1] === "<") {
                const tag = this.tagAt(i);
                if (tag) {
                    if (ctx && tag.close && tag.name === ctx.name) {
                        flush();
                        this.i = tag.end;
                        return { nodes, end: "close" };
                    }
                    if (ctx && !tag.close && ctx.clauses.includes(tag.name)) {
                        flush();
                        this.i = tag.end;
                        return { nodes, end: "clause", clause: tag };
                    }
                    if (tag.close) {                 // stray closer: ignore it
                        this.i = tag.end;
                        continue;
                    }
                    this.i = tag.end;
                    push(this.macroNode(tag));
                    continue;
                }
            }
            // Line continuation: a backslash ending a line (trailing spaces
            // allowed) or starting the next one joins the two lines.
            if (c === "\\") {
                const m = at(/\\[ \t]*\n[ \t]*\\?/y, s, i);
                if (m) { this.i += m[0].length; continue; }
                // Also at either edge of the passage or of a macro's body:
                // <<else>>\<</if>>.
                if (lineStart || i === begin) { this.i++; continue; }
                const edge = at(/\\[ \t]*/y, s, i)[0].length + i;
                const tag = ctx && s[edge] === "<" ? this.tagAt(edge) : null;
                if (edge >= s.length || (tag && (tag.close ? tag.name === ctx.name : ctx.clauses.includes(tag.name)))) {
                    this.i = edge;
                    continue;
                }
            }
            if (c === "\n") {
                const m = at(/\n[ \t]*\\/y, s, i);
                if (m) { this.i += m[0].length; continue; }
                push({ t: "br" });
                this.i++;
                continue;
            }
            if (c === "/" && (s[i + 1] === "*" || s[i + 1] === "%")) {
                const closer = s[i + 1] === "*" ? "*/" : "%/";
                const e = s.indexOf(closer, i + 2);
                if (e >= 0) { this.i = e + 2; continue; }
            }
            if (c === "<") {
                if (s.startsWith("<!--", i)) {
                    const e = s.indexOf("-->", i + 4);
                    this.i = e < 0 ? s.length : e + 3;
                    continue;
                }
                if (s.startsWith("<nowiki>", i)) {
                    const e = s.indexOf("</nowiki>", i);
                    if (e >= 0) { push({ t: "verbatim", v: s.slice(i + 8, e) }); this.i = e + 9; continue; }
                }
                // <style>/<script> bodies are not markup (CSS braces would
                // read as hooks): hand the whole element to the writer.
                const rawTag = at(/<(style|script)\b[^>]*>/iy, s, i);
                if (rawTag) {
                    const close = s.toLowerCase().indexOf("</" + rawTag[1].toLowerCase(), i + rawTag[0].length);
                    const gt = close < 0 ? -1 : s.indexOf(">", close);
                    const end = gt < 0 ? s.length : gt + 1;
                    text += s.slice(i, end);
                    this.i = end;
                    continue;
                }
                const m = at(TAG_RE, s, i);
                if (m) { text += m[0]; this.i += m[0].length; continue; }
            }
            if (s.startsWith('"""', i)) {
                const e = s.indexOf('"""', i + 3);
                if (e >= 0) { push({ t: "verbatim", v: s.slice(i + 3, e) }); this.i = e + 3; continue; }
            }
            if (s.startsWith("{{{", i)) {
                const e = s.indexOf("}}}", i + 3);
                if (e >= 0) { push({ t: "code", v: s.slice(i + 3, e) }); this.i = e + 3; continue; }
            }
            if (lineStart) {
                let m;
                if ((m = at(/(!{1,6})[ \t]*/y, s, i))) { push({ t: "heading", level: m[1].length }); this.i += m[0].length; continue; }
                if ((m = at(/-{4,}[ \t]*(?=\n|$)/y, s, i))) { push({ t: "hr" }); this.i += m[0].length; continue; }
                if ((m = at(/([*#]+)[ \t]+/y, s, i))) { push({ t: "bullet", depth: m[1].length, numbered: m[1][0] === "#" }); this.i += m[0].length; continue; }
            }
            if (c === "[" && (s[i + 1] === "[" || s.startsWith("[img[", i))) {
                const link = this.linkAt(i);
                if (link) { push(link.node); this.i = link.end; continue; }
            }
            if (c === "@" && s[i + 1] === "@") {
                const e = s.indexOf("@@", i + 2);
                if (e >= 0) {
                    const inner = s.slice(i + 2, e);
                    // @@#id;.class;color:red;text@@ — ids and classes name the
                    // element for <<replace "#id">>; styles are dropped.
                    const names = [];
                    let from = 0, m;
                    while ((m = at(/\s*((?:[#.][\w-]+)+)\s*;/y, inner, from))) {
                        names.push(...m[1].match(/[#.][\w-]+/g));
                        from += m[0].length;
                    }
                    while ((m = at(/\s*[\w-]+\s*:[^;\n]*;/y, inner, from))) from += m[0].length;
                    const semi = from || names.length ? -1 : inner.indexOf(";");
                    const body = inner.slice(semi >= 0 ? semi + 1 : from);
                    push({ t: "inline", names, nodes: new Parser(body, this.custom).parse() });
                    this.i = e + 2;
                    continue;
                }
            }
            if (c === "$" || (c === "_" && !/[\w$]/.test(s[i - 1] || ""))) {
                const m = at(NAKED_VAR_RE, s, i);
                if (m && m[0].length > 1 && !(c === "$" && s[i + 1] === "$")) {
                    push({ t: "naked", expr: m[0] });
                    this.i += m[0].length;
                    continue;
                }
                if (c === "$" && s[i + 1] === "$") { text += "$"; this.i += 2; continue; }
            }
            const pairs = { "''": "bold", "//": "italic", "__": "underline", "==": "strike", "^^": "sup", "~~": "sub" };
            const two = s.slice(i, i + 2);
            if (pairs[two] && !(two === "//" && s[i - 1] === ":")) {
                push({ t: "toggle", k: pairs[two], raw: two });
                this.i += 2;
                continue;
            }
            text += c;
            this.i++;
        }
        flush();
        return { nodes, end: "eof" };
    }

    // [[text|target][setter]] and [img[title|src][target][setter]]
    linkAt(i) {
        const s = this.s;
        if (s.startsWith("[img[", i)) {
            const m = at(/\[img\[((?:[^\]]|\](?!\]))*?)\](?:\[((?:[^\]])*)\])?(?:\[((?:[^\]])*)\])?\]/y, s, i);
            if (!m) return null;
            const pipe = m[1].indexOf("|");
            const title = pipe >= 0 ? m[1].slice(0, pipe) : "";
            const src = pipe >= 0 ? m[1].slice(pipe + 1) : m[1];
            return { node: { t: "image", title, src, target: m[2], setter: m[3] }, end: i + m[0].length };
        }
        const e = linkClose(s, i);
        if (e < 0) return null;
        const inner = s.slice(i + 2, e);
        const split = inner.indexOf("][");
        const body = split >= 0 ? inner.slice(0, split) : inner;
        const setter = split >= 0 ? inner.slice(split + 2) : null;
        const { label, target } = parseLink(body, true);
        return { node: { t: "link", label, target: target.trim(), setter }, end: e + 2 };
    }

    macroNode(tag) {
        const node = { t: "macro", name: tag.name, args: tag.args, sections: null };
        const custom = this.custom.get(tag.name);
        // Twine 1 <<continue "More">> has no body: the rest of the passage is its text.
        if (custom && custom.bodylessWithArgs && tag.args) return node;
        if (!this.isContainer(tag.name)) return node;
        const clauses = (custom && custom.clauses) || CONTAINERS[tag.name] || [];
        const sections = [{ name: tag.name, args: tag.args }];
        if (RAW_BODY.has(tag.name)) {
            const closer = "<</" + tag.name + ">>";
            const e = this.s.indexOf(closer, this.i);
            const end = e < 0 ? this.s.length : e;
            sections[0].raw = this.s.slice(this.i, end);
            sections[0].nodes = [];
            this.i = e < 0 ? end : end + closer.length;
            node.sections = sections;
            return node;
        }
        for (;;) {
            const start = this.i;
            const r = this.seq({ name: tag.name, clauses });
            const cur = sections[sections.length - 1];
            cur.nodes = r.nodes;
            cur.raw = this.s.slice(start, r.end === "eof" ? this.i : this.s.lastIndexOf("<<", this.i - 1));
            if (r.end === "clause") {
                sections.push({ name: r.clause.name, args: r.clause.args });
                continue;
            }
            break;
        }
        node.sections = sections;
        return node;
    }
}

// ── expressions ──────────────────────────────────────────────────────────────

const SUGAR = { to: "=", eq: "==", neq: "!=", is: "===", isnot: "!==", gt: ">", gte: ">=",
    lt: "<", lte: "<=", and: "&&", or: "||", not: "!",
    def: '"undefined" !== typeof', ndef: '"undefined" === typeof' };
// Twine 1.4 reads its operator words in any case (`OR`, `And`).
const LEGACY_OPS = new Set(["and", "or", "not", "is", "eq", "neq", "gt", "gte", "lt", "lte"]);

// SugarCube's TwineScript → JavaScript, respecting strings and property names.
// opts.twine1: Twine 1.4's rules (its Wikifier.parse) — operator words in any
// case, `is` a loose ==, and the names of the $variables used collected into
// opts.vars. SugarCube (1 and 2) matches the words exactly and reads `is not` as !==.
export function desugar(src, opts = {}) {
    let out = "";
    let i = 0;
    const s = src;
    while (i < s.length) {
        const c = s[i];
        if (c === '"' || c === "'" || c === "`") {
            let e = stringEnd(s, i);
            if (e < 0) e = i + 1;
            out += s.slice(i, e);
            i = e;
            continue;
        }
        if (c === "$" && /[A-Za-z_]/.test(s[i + 1] || "") && !/[\w$.]/.test(s[i - 1] || "")) {
            const m = at(/\$([A-Za-z_$][\w$]*)/y, s, i);
            if (opts.vars && !opts.vars.includes(m[1])) opts.vars.push(m[1]);
            out += "State.variables." + m[1];
            i += m[0].length;
            continue;
        }
        if (c === "_" && /[A-Za-z]/.test(s[i + 1] || "") && !/[\w$.]/.test(s[i - 1] || "")) {
            const m = at(/_([A-Za-z_$][\w$]*)/y, s, i);
            out += "State.temporary." + m[1];
            i += m[0].length;
            continue;
        }
        if (/[A-Za-z]/.test(c) && !/[\w$.]/.test(s[i - 1] || "")) {
            const m = at(/[A-Za-z_$][\w$]*/y, s, i);
            const w = m[0];
            const key = opts.twine1 && LEGACY_OPS.has(w.toLowerCase()) ? w.toLowerCase() : w;
            const isNot = key === "is" && !opts.twine1 && at(/\s+not\b/y, s, i + w.length);
            if (isNot) {                        // SugarCube: `is not` is !==
                out += "!==";
                i += w.length + isNot[0].length;
                continue;
            }
            if (opts.twine1 && key === "is") out += "==";
            else out += Object.prototype.hasOwnProperty.call(SUGAR, key) ? SUGAR[key] : w;
            i += w.length;
            continue;
        }
        out += c;
        i++;
    }
    return out;
}

class LoopSignal {
    constructor(kind) { this.kind = kind; }
}

// A walk over the page's nodes ends where a real DOM ends it: at null. Without
// this `while (node) node = node.nextSibling` never stops (Twine 1's sound
// macros do that when they load). Parents stay inert: `el.parentNode.removeChild(el)`
// is common in top-level author code.
const DOM_WALK = new Set(["firstChild", "lastChild", "nextSibling", "previousSibling",
    "firstElementChild", "lastElementChild", "nextElementSibling", "previousElementSibling"]);

// Something that swallows any use: jQuery calls, document lookups, UI APIs.
// over: members that do something after all; onCall: what calling it returns.
function inert(over, onCall) {
    const fn = function () { return proxy; };
    const proxy = new Proxy(fn, {
        get(_t, prop) {
            if (over && Object.prototype.hasOwnProperty.call(over, prop)) return over[prop];
            if (prop === "length") return 0;
            if (DOM_WALK.has(prop)) return null;
            if (prop === Symbol.toPrimitive) return () => "";
            if (prop === "then" || prop === Symbol.iterator) return undefined;
            if (prop === "toString" || prop === "valueOf") return () => "";
            return proxy;
        },
        set() { return true; },
        apply(_t, _self, args) { return (onCall && onCall(...args)) || proxy; },
        construct() { return proxy; },
    });
    return proxy;
}

// ── the format ───────────────────────────────────────────────────────────────

export class SugarCube {
    constructor(engine, opts) {
        this.engine = engine;
        this.legacy = !!(opts && opts.legacy);
        this.twine1 = !!(opts && opts.twine1);   // Twine 1.4's Sugarcane/Jonah runtime
        this.temps = {};
        this.cache = new Map();
        this.fnCache = new Map();
        this.widgets = new Map();       // name -> { nodes, container }
        this.custom = new Map();        // Macro.add definitions
        this.depth = 0;
        this.outputs = [];              // writer stack for custom macros' output
        this.done = [];
        this.revision = null;           // Twine 1 revision macros (revision.js)
        this.timedGoto = null;
        this.shadow = new Set();        // variables a <<capture>> or widget lends to later actions
        this.events = [];               // $(document).on(":passagestart", …)
        this.dialog = { title: "", parts: [], open: false };
        this.regions = {};              // this page's "bar" and "dialog" regions
        this.bar = true;                // false once the story destroys its UI bar
        installExtensions();
        // Older SugarCubes left their Util in reach; a story's own one wins.
        if (globalThis.Util === undefined) {
            globalThis.Util = {
                slugify: (t) => String(t).trim().replace(/[^\w\s\u2013\u2014-]+/g, "")
                    .replace(/[_\s\u2013\u2014-]+/g, "-").toLowerCase(),
                escape: (t) => String(t).replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`),
            };
        }
        this.hides = this.twine1 ? [] : hiddenSelectors(engine.story.styles);
        engine.hiddenClasses = this.twine1 ? null : hiddenClasses(this.hides);
        this.buildEnv();
    }

    buildEnv() {
        const self = this, engine = this.engine;
        const story = engine.story;
        const passageObj = (p) => p && ({ title: p.name, name: p.name, text: p.text, tags: p.tags.slice(),
            description() { return p.text.slice(0, 100); }, processText() { return p.text; } });
        const State = {
            get variables() { return engine.vars; },
            get temporary() { return self.temps; },
            get passage() { return engine.passageName; },
            get turns() { return engine.history.length; },
            get length() { return engine.history.length; },
            get size() { return engine.history.length; },
            get active() { return { title: engine.passageName, variables: engine.vars }; },
            hasPlayed(name) { return (engine.visits[name] || 0) > 0; },
            getVar(name) { return self.evaluate(name); },
            setVar(name, value) { self.run(`${name} = __value`, { __value: value }); return true; },
            random() { return engine.rng.next(); },
            prng: { get isEnabled() { return true; }, get pull() { return 0; }, get seed() { return 0; } },
            metadata: new Map(),
            restart() { engine.warn("State.restart()"); },
        };
        State.metadata.get = State.metadata.get.bind(State.metadata);
        const passageNamed = (name) => passageObj(engine.passage(name));
        this.env = {
            State,
            setup: {},
            settings: {},
            Setting: null,          // needs env.settings, see below
            // What a story reads back must be what it set; sections it only
            // writes to exist, everything else is undefined as in SugarCube.
            Config: {
                debug: false, history: { controls: true, maxStates: 40 }, macros: {},
                navigation: {}, passages: { nobr: false }, saves: {}, ui: {}, audio: {},
            },
            Story: {
                get title() { return story.name; },
                get ifId() { return story.ifid; },
                has: (name) => engine.passage(name) !== undefined,
                get: passageNamed,
                lookup: (prop, value) => [...story.passages.values()]
                    .filter((p) => (prop === "tags" ? p.tags.includes(value) : p[prop] === value)).map(passageObj),
                lookupWith: (fn) => [...story.passages.values()].map(passageObj).filter(fn),
                filter: (fn) => [...story.passages.values()].map(passageObj).filter(fn),
            },
            Engine: {
                play: (name) => engine.requestGoto(name),
                show: () => {},
                backward: () => engine.warn("Engine.backward()"),
                forward: () => {},
                restart: () => engine.requestRestart(),
                get state() { return "idle"; },
                isIdle: () => true,
            },
            // SugarCube 1's macro registry; libraries probe it before Macro.add.
            macros: new Proxy({}, {
                set: (t, k, v) => {
                    t[k] = v;
                    if (v && typeof v.handler === "function") self.custom.set(String(k), v);
                    return true;
                },
            }),
            Macro: {
                add(names, def) {
                    for (const n of [].concat(names)) self.custom.set(n, def);
                },
                has: (n) => self.custom.has(n) || n in CONTAINERS,
                tags: { register() {}, unregister() {}, get: () => null, has: () => false },
                get: (n) => self.custom.get(n),
                delete: (n) => self.custom.delete(n),
            },
            random: (a, b) => {
                if (b === undefined) { b = a; a = 0; }
                return engine.rng.int(Math.floor(a), Math.floor(b));
            },
            randomFloat: (a, b) => {
                if (b === undefined) { b = a; a = 0; }
                return a + engine.rng.next() * (b - a);
            },
            either: (...v) => {
                const flat = v.flat();
                return flat[engine.rng.int(0, flat.length - 1)];
            },
            visited: (...names) => {
                if (!names.length) names = [engine.passageName];
                return Math.min(...names.flat().map((n) => engine.visits[n] || 0));
            },
            hasVisited: (...names) => names.flat().every((n) => (engine.visits[n] || 0) > 0),
            visitedTags: (...tags) => engine.history.filter((n) => {
                const p = engine.passage(n);
                return p && tags.flat().every((t) => p.tags.includes(t));
            }).length,
            lastVisited: (...names) => {
                const h = engine.history;
                return Math.min(...names.flat().map((n) => {
                    const i = h.lastIndexOf(n);
                    return i < 0 ? -1 : h.length - 1 - i;
                }));
            },
            previous: () => {
                const h = engine.history;
                for (let i = h.length - 2; i >= 0; i--) if (h[i] !== engine.passageName) return h[i];
                return "";
            },
            passage: () => engine.passageName,
            tags: (name) => (engine.passage(name || engine.passageName) || { tags: [] }).tags.slice(),
            turns: () => engine.history.length,
            time: () => engine.clock,
            // Kept between plays (achievements, endings seen), see store.js.
            memorize: (k, v) => { engine.store.set("memory", String(k), JSON.parse(serialize(v ?? null))); },
            recall: (k, d) => {
                const v = engine.store.get("memory", String(k));
                return v === undefined ? d : deserialize(JSON.stringify(v));
            },
            forget: (k) => engine.store.delete("memory", String(k)),
            clone: (v) => clone(v),
            UI: this.buildUI(), Dialog: this.buildDialog(), Save: this.buildSave(), SimpleAudio: inert(),
            UIBar: inert({
                destroy: () => { self.bar = false; },
                update: () => self.engine.fillRegion(self.regions.bar, (w) => self.sidebarText(w), "replace"),
            }),
            setPageElement: () => null,
            LoadScreen: inert(), L10n: inert(), l10nStrings: {},
            Wikifier: function (_dest, text) { self.wikiIntoCurrent(String(text)); },
            importScripts: () => Promise.resolve(), importStyles: () => Promise.resolve(),
            $: null, jQuery: null, document: inert(), window: globalThis,
            prehistory: {}, predisplay: {}, prerender: {}, postdisplay: {}, postrender: {},
            // Author scripts and macro libraries check this before loading.
            version: {
                title: "SugarCube", major: 2, minor: 36, patch: 1, prerelease: null, build: 0,
                extensions: {},
                short() { return "2.36.1"; }, long() { return "SugarCube v2.36.1"; },
                toString() { return "2.36.1"; },
            },
        };
        // history.go(0) and location.reload(): how a story starts itself over.
        const reload = () => engine.requestRestart();
        globalThis.history = { go: (n) => { if (!n) reload(); }, back() {}, forward() {}, pushState() {}, replaceState() {} };
        globalThis.location = { href: "", hash: "", search: "", hostname: "", protocol: "file:", reload };
        this.env.$ = this.env.jQuery = this.buildJQuery();
        this.env.Setting = this.buildSetting(this.env.settings);
        if (this.legacy) this.env.config = this.env.Config;     // SugarCube 1's name for it
        this.env.SugarCube = { UI: this.env.UI, UIBar: this.env.UIBar, Dialog: this.env.Dialog,
            settings: this.env.settings,
            version: this.env.version, Config: this.env.Config, Engine: this.env.Engine,
            Macro: this.env.Macro, State: State, Story: this.env.Story, setup: this.env.setup };
        this.env.V = State.variables;
        this.env.T = this.temps;
        this.env.Wikifier.wikifyEval = (text) => { self.wikiIntoCurrent(String(text)); return inert(); };
        this.env.Wikifier.formatters = [];      // Twine 1 scripts add markup rules to it
        this.envNames = Object.keys(this.env);
    }

    // Setting.addToggle(…) & co: nobody can change them here, but story code
    // reads the defaults.
    buildSetting(settings) {
        const defs = new Map();
        const run = (name, fn) => {
            if (typeof fn !== "function") return;
            try { fn.call({ name }); } catch (e) { this.engine.warn(`setting "${name}": ${e && e.message}`); }
        };
        const add = (fallback) => (name, def = {}) => {
            defs.set(name, def);
            settings[name] = def.default ?? fallback(def);
            run(name, def.onInit);
        };
        return {
            addHeader() {}, addToggle: add(() => false), addList: add((d) => (d.list || [])[0]),
            addRange: add((d) => d.max), addValue: add(() => undefined),
            load() {}, save() {}, isEmpty: () => !defs.size, has: (n) => defs.has(n), get: (n) => defs.get(n),
            delete: (n) => { defs.delete(n); delete settings[n]; },
            reset: (n) => { if (defs.has(n)) settings[n] = defs.get(n).default; },
            setValue: (n, v) => { settings[n] = v; run(n, (defs.get(n) || {}).onChange); },
            getValue: (n) => settings[n],
        };
    }

    // The dialog box. There are no windows here: an open dialog is written at
    // the end of the page, and closing it takes it away again.
    buildDialog() {
        const show = (part) => { this.dialog.parts.push(part); this.drawDialog(); return dialog; };
        const wiki = (text) => show((w) => this.renderText(String(text), w));
        const dialog = {
            create: (title) => { this.dialog = { title: String(title ?? ""), parts: [], open: false }; return dialog; },
            setup: (title) => { dialog.create(title); return body; },
            wiki, append: (html) => show((w) => w.markup(String(html))),
            wikiPassage: (name) => show((w) => MACROS.include.call(this, { args: JSON.stringify(String(name)) }, w)),
            empty: () => { this.dialog.parts = []; this.drawDialog(); return dialog; },
            open: () => { this.dialog.open = true; this.drawDialog(); return dialog; },
            close: () => { this.dialog.open = false; this.drawDialog(); return dialog; },
            isOpen: () => this.dialog.open, resize: () => dialog, body: () => body,
        };
        // $(Dialog.setup("Title")).wiki("text"), the older way to fill it.
        const body = inert({ wiki, append: dialog.append, empty: dialog.empty });
        this.dialogBody = body;
        return dialog;
    }

    drawDialog() {
        const d = this.dialog;
        // Asked for while the page is drawn: render() shows it at the end.
        if (!this.regions.dialog) return;
        this.engine.fillRegion(this.regions.dialog, (w) => {
            if (!d.open) return;
            w.text("\n\n\u2014 \u2014 \u2014\n");
            if (d.title) {
                w.beginStyle("sub");
                w.text(d.title);
                w.endStyle("sub");
                w.text("\n\n");
            }
            for (const part of d.parts) part(w);
            const closes = (r) => r.link && /^\s*(close|cancel|ok)\s*$/i.test(r.text);
            if (w.runs.some(closes)) return;
            w.text("\n\n");
            this.addLink(w, "Close", () => this.env.Dialog.close());
        }, "replace");
    }

    // Save.autosave and Save.slots: the story's own saved games, in the store
    // (the plugin's save slots are a different thing). Callbacks and exports
    // stay inert.
    buildSave() {
        const engine = this.engine;     // its store is set after this runs
        const allowed = () => {
            const fn = this.env.Config.saves && this.env.Config.saves.isAllowed;
            return typeof fn !== "function" || !!this.hook("saves.isAllowed", fn, null);
        };
        const has = (key) => engine.store.get("sugarcube", key) !== undefined;
        const save = (key, title, metadata) => {
            if (!allowed()) return false;
            if (!this.engine.replaying) {
                engine.store.set("sugarcube", key, { title: String(title ?? this.engine.passageName), date: Date.now(),
                    metadata: JSON.parse(serialize(metadata ?? null)), data: this.engine.saveData() });
            }
            return true;
        };
        const load = (key) => {
            const s = engine.store.get("sugarcube", key);
            if (!s) return false;
            return this.engine.requestLoad(s.data);
        };
        const get = (key) => {
            const s = engine.store.get("sugarcube", key);
            return s ? { title: s.title, date: s.date, metadata: s.metadata } : null;
        };
        const drop = (key) => { const had = has(key); engine.store.delete("sugarcube", key); return had; };
        const slot = (n) => "slot" + n;
        const count = () => Object.keys(engine.store.section("sugarcube")).filter((k) => k.startsWith("slot")).length;
        const autosave = inert({ ok: () => true, has: () => has("auto"), get: () => get("auto"),
            load: () => load("auto"), save: (title, meta) => save("auto", title, meta), delete: () => drop("auto") });
        const slots = inert({ ok: () => true, length: 8, count, isEmpty: () => count() === 0,
            has: (n) => has(slot(n)), get: (n) => get(slot(n)), load: (n) => load(slot(n)),
            save: (n, title, meta) => save(slot(n), title, meta), delete: (n) => drop(slot(n)) });
        return inert({ autosave, slots, ok: () => true,
            clear: () => { for (const k of Object.keys(engine.store.section("sugarcube"))) engine.store.delete("sugarcube", k); return true; } });
    }

    // Config.saves.autosave: true, a list of passage tags, or a function.
    autosave(passage) {
        const when = this.env.Config.saves && this.env.Config.saves.autosave;
        const now = typeof when === "function" ? this.hook("saves.autosave", when, null)
            : Array.isArray(when) ? when.some((t) => passage.tags.includes(t)) : when === true;
        if (now) this.env.Save.autosave.save();
    }

    // The windows SugarCube opens itself. Saving belongs to the plugin's menu.
    buildUI() {
        const say = (title, ...parts) => {
            this.dialog = { title, parts, open: true };
            this.drawDialog();
        };
        const saves = () => say("Saves", (w) =>
            w.text("Use \u201cSave game\u201d and \u201cRestore game\u201d in this game\u2019s menu."));
        return inert({
            alert: (msg) => say("", (w) => w.text(String(msg))),
            saves, save: saves, load: saves,
            // Losing the game to a stray tap can't be undone, so ask, as SugarCube does.
            restart: () => say("Restart", (w) => {
                w.text("Start over? Unsaved progress will be lost.\n\n");
                this.addLink(w, "Restart", () => this.engine.requestRestart());
                w.text("    ");
                this.addLink(w, "Cancel", () => this.env.Dialog.close());
            }),
        });
    }

    // jQuery, as far as it makes sense without a page: SugarCube's events on
    // the document, and showing, hiding and filling elements by id or class.
    buildJQuery() {
        const on = (once) => (names, a, b) => {
            const fn = typeof b === "function" ? b : a;
            for (const n of String(names).split(/\s+/)) {
                if (n[0] === ":" && typeof fn === "function") this.events.push({ name: n.replace(/(.)\..*$/, "$1"), fn, once });
            }
            return page;
        };
        const page = inert({
            on: on(false), one: on(true),
            off: (names) => {
                this.events = this.events.filter((e) => !String(names).split(/\s+/).includes(e.name));
                return page;
            },
        });
        const select = (selector) => {
            const each = (fn) => (...args) => {
                for (const id of this.selectorRegions(selector)) fn(id, ...args);
                return found;
            };
            const classes = (mode) => each((id, names) =>
                this.engine.setClasses(id, String(names ?? "").split(/\s+/).filter(Boolean), mode));
            const found = inert({
                addClass: classes("add"), removeClass: classes("remove"), toggleClass: classes("toggle"),
                show: each((id) => this.engine.hideRegion(id, false)),
                hide: each((id) => this.engine.hideRegion(id, true)),
                empty: each((id) => this.engine.fillRegion(id, () => {}, "replace")),
                wiki: each((id, text) => this.engine.fillRegion(id, (w) => this.renderText(String(text), w), "append")),
            });
            return found;
        };
        return inert({ wiki: (text) => this.silently(String(text)) }, (what) => {
            if (what === this.env.document) return page;
            if (what === this.dialogBody) return what;
            return typeof what === "string" && /^\s*[#.][\w-]+(\s*,\s*[#.][\w-]+)*\s*$/.test(what) ? select(what) : null;
        });
    }

    fire(name) {
        for (const e of this.events.filter((x) => x.name === name)) {
            if (e.once) this.events = this.events.filter((x) => x !== e);
            this.hook(name, e.fn, this.env.document, { type: name, passage: this.env.Story.get(this.engine.passageName), content: inert() });
        }
    }

    // predisplay["name"] = function (task) {…} and its four siblings.
    tasks(kind, ...args) {
        for (const [name, fn] of Object.entries(this.env[kind])) {
            if (typeof fn === "function") this.hook(kind, fn, this.env.Story.get(this.engine.passageName), ...args, name);
        }
    }

    // Author code run around a passage: its failure must not take the page along.
    hook(what, fn, self, ...args) {
        try {
            return fn.apply(self, args);
        } catch (e) {
            if (e instanceof GotoSignal) throw e;
            this.engine.warn(`${what} code: ${e && e.message}`);
            return undefined;
        }
    }

    // Config.navigation.override: called by the engine before every passage.
    redirect(name) {
        const fn = this.env.Config.navigation && this.env.Config.navigation.override;
        if (typeof fn !== "function") return name;
        const to = this.hook("navigation override", fn, null, name);
        return typeof to === "string" && this.engine.passage(to) ? to : name;
    }

    // ── variables kept for later ───────────────────────────────────────────

    varStore(name) { return name[0] === "$" ? this.engine.vars : this.temps; }

    // Set these variables while fn runs, then put the old values back.
    withVars(vars, fn) {
        const old = vars.map(([name]) => [name, this.varStore(name)[name.slice(1)]]);
        const put = (list) => {
            for (const [name, v] of list) {
                if (v === undefined) delete this.varStore(name)[name.slice(1)];
                else this.varStore(name)[name.slice(1)] = v;
            }
        };
        const shadow = this.shadow;
        this.shadow = new Set([...shadow, ...vars.map(([name]) => name)]);
        put(vars);
        try {
            return fn();
        } finally {
            put(old);
            this.shadow = shadow;
        }
    }

    // An action for later (a link, a timer) that must see the <<capture>>d
    // variables and the widget's _args as they are now.
    defer(fn) {
        if (!this.shadow.size) return fn;
        const vars = [...this.shadow].map((name) => [name, this.varStore(name)[name.slice(1)]]);
        return (...args) => this.withVars(vars, () => fn(...args));
    }

    addLink(w, label, action) { return this.engine.addLink(w, label, this.defer(action)); }

    after(ms, fn, repeat) { return this.engine.after(ms, this.defer(fn), repeat); }

    envValues() {
        this.env.V = this.engine.vars;
        this.env.T = this.temps;
        return this.envNames.map((n) => this.env[n]);
    }

    compile(body) {
        let fn = this.fnCache.get(body);
        if (!fn) {
            fn = new Function(...this.envNames, "__locals", body);
            this.fnCache.set(body, fn);
        }
        return fn;
    }

    // TwineScript → JavaScript under this story's runtime rules. `pre` gives
    // the $variables an expression uses the value 0 when they have none yet,
    // as Twine 1.4 does (its parse prepends `$v == null && ($v = 0)`).
    translate(code) {
        const vars = this.twine1 ? [] : null;
        const js = desugar(code, { legacy: this.legacy, twine1: this.twine1, vars });
        const pre = vars ? vars.map((v) => `State.variables.${v} == null && (State.variables.${v} = 0);`).join("") : "";
        return { js, pre };
    }

    evaluate(expr, locals) {
        const { js, pre } = this.translate(expr);
        return this.compile("with (__locals || {}) { " + pre + "return (" + js + "\n); }")(...this.envValues(), locals);
    }

    run(code, locals) {
        const { js, pre } = this.translate(code);
        return this.compile("with (__locals || {}) {" + pre + js + "\n}")(...this.envValues(), locals);
    }

    runScript(code) {
        return this.compile(code)(...this.envValues(), null);
    }

    parsed(src) {
        let nodes = this.cache.get(src);
        if (!nodes) {
            nodes = new Parser(src, this.containerWidgets()).parse();
            if (this.cache.size > 500) this.cache.clear();
            this.cache.set(src, nodes);
        }
        return nodes;
    }

    // Author macros with a body, for the parser (see Parser).
    containerWidgets() {
        const map = new Map();
        for (const [n, w] of this.widgets) if (w.container) map.set(n, null);
        for (const [n, d] of this.custom) if (d && d.tags) map.set(n, null);
        if (this.revision) for (const [n, c] of this.revision.containers) map.set(n, c);
        return map;
    }

    // ── lifecycle ──────────────────────────────────────────────────────────

    init() {
        const engine = this.engine;
        for (const script of engine.story.scripts) {
            try {
                this.runScript(script);
            } catch (e) {
                engine.warn("author script error: " + (e && e.message));
            }
        }
        // Only Twine 1 / SugarCube 1 register macros through `macros`: a SugarCube 2
        // story can ship a copy of the library whose table would shadow built-ins
        // (<<cycle>>, <<replace>>) although it never took effect there.
        this.revision = this.legacy ? Revisions.detect(this, this.custom) : null;
        for (const p of engine.story.passages.values()) {
            if (p.tags.includes("widget")) this.silently(p.text);
        }
        const init = engine.passage("StoryInit");
        if (init) this.silently(init.text);
    }

    // Variables set by StoryInit live in the first moment's snapshot, but
    // `setup` and widgets live here: they're rebuilt by init, not saved.
    render(passage, w) {
        this.temps = {};
        this.done = [];
        this.depth = 0;
        this.shadow = new Set();
        this.regions = {};
        this.dialog = { title: "", parts: [], open: false };
        if (this.revision) this.revision.reset();
        const engine = this.engine;
        const special = (name) => engine.passage(name);
        this.tasks("prehistory");
        this.fire(":passageinit");
        this.tasks("predisplay");
        if (special("PassageReady")) this.silently(special("PassageReady").text);
        this.fire(":passagestart");
        this.tasks("prerender", inert());
        if (special("PassageHeader")) this.renderText(special("PassageHeader").text, w);
        this.renderPassage(passage, w);
        if (special("PassageFooter")) this.renderText(special("PassageFooter").text, w);
        this.fire(":passagerender");
        this.tasks("postrender", inert());
        if (special("PassageDone")) this.silently(special("PassageDone").text);
        for (const fn of this.done) fn(w);
        if (this.revision) this.revision.afterRender();
        this.tasks("postdisplay");
        this.renderSidebar(passage, w);
        this.regions.dialog = w.openRegion(["#ui-dialog"]);
        w.closeRegion(this.regions.dialog);
        if (this.dialog.open) this.drawDialog();
        this.fire(":passagedisplay");
        if (engine.history.length === 1) this.fire(":storyready");
        this.fire(":passageend");
        this.autosave(passage);
    }

    // SugarCube's side bar: the story's status (StoryCaption) and menu
    // (StoryMenu), redrawn with every passage. Many games keep health, money
    // and usable items only there, so it follows the passage under a rule.
    renderSidebar(passage, w) {
        if (this.twine1 || !this.bar) return;
        const bar = new Writer(this.engine);
        this.sidebarText(bar);              // also when hidden: its code counts
        bar.finish();
        if (sidebarHidden(this.hides, "#ui-bar", passage.tags)) return;
        if (!visibleRuns(bar.runs, this.engine.regions).length) return;
        w.finish();
        w.text("\n\n\u2014 \u2014 \u2014\n");
        this.regions.bar = w.openRegion(["#ui-bar"]);
        w.runs.push(...bar.runs);
        w.closeRegion(this.regions.bar);
    }

    sidebarText(w) {
        for (const name of ["StoryCaption", "StoryMenu"]) {
            const p = this.engine.passage(name);
            if (!p) continue;
            w.paragraph();
            this.guard(w, name, () => this.renderPassage(p, w));
        }
    }

    renderPassage(p, w) {
        const { nobr: all, onProcess } = this.env.Config.passages || {};
        const nobr = p.tags.includes("nobr") || all === true;
        let text = p.text;
        if (typeof onProcess === "function") {
            text = this.hook("onProcess", onProcess, null, { title: p.name, name: p.name, tags: p.tags.slice(), text }) ?? text;
        }
        text = String(text);
        if (nobr) w.beginStyle("collapse");
        this.renderText(nobr ? unbroken(text) : text, w);
        if (nobr) w.endStyle("collapse");
    }

    renderText(src, w) {
        if (++this.depth > 60) {
            this.depth--;
            throw new Error("too much nesting (does a passage include itself?)");
        }
        try {
            this.renderNodes(this.parsed(src), w);
        } finally {
            this.depth--;
        }
    }

    silently(src) {
        const w = new Writer(this.engine);
        w.beginStyle("hidden");
        this.renderText(src, w);
    }

    wikiIntoCurrent(text) {
        const w = this.outputs[this.outputs.length - 1];
        if (w) this.renderText(text, w);
    }

    onHtmlLink(_target, attrs) {
        if (attrs["data-setter"]) this.run(attrs["data-setter"]);
    }

    // ── rendering ──────────────────────────────────────────────────────────

    renderNodes(nodes, w) {
        const toggles = {};
        let heading = null;
        for (let i = 0; i < nodes.length; i++) {
            const n = nodes[i];
            switch (n.t) {
                case "text": w.markup(n.v); break;
                case "verbatim": w.text(n.v); break;
                case "code": w.beginStyle("pre"); w.text(n.v); w.endStyle("pre"); break;
                case "br":
                    if (heading) { w.endStyle(heading); heading = null; }
                    w.newline();
                    break;
                case "toggle":
                    if (n.k === "bold" || n.k === "italic") {
                        if (toggles[n.k]) { w.endStyle(n.k); toggles[n.k] = false; }
                        else { w.beginStyle(n.k); toggles[n.k] = true; }
                    }
                    break;
                case "heading":
                    heading = n.level <= 3 ? "header" : "sub";
                    w.beginStyle(heading);
                    break;
                case "bullet": w.text("\u00a0\u00a0".repeat(n.depth - 1) + "\u2022\u00a0"); break;
                case "hr": w.text("\u2014 \u2014 \u2014"); break;
                case "inline": {
                    const rid = n.names.length ? w.openRegion(n.names) : 0;
                    this.renderNodes(n.nodes, w);
                    if (rid) w.closeRegion(rid);
                    break;
                }
                case "link": this.renderLinkNode(n, w); break;
                case "image": {
                    // [img[$var]]: a source that is a variable is looked up.
                    const draw = (iw) => this.guard(iw, "[img[" + n.src + "]]", () => {
                        const src = /^[$_][\w$.]*$/.test(n.src.trim()) ? this.evaluate(n.src.trim()) : n.src;
                        this.engine.image(iw, { src, alt: n.title });
                    });
                    if (n.target) {
                        this.addLink(w, draw, () => {
                            if (n.setter) this.run(n.setter);
                            this.engine.goto(n.target);
                        });
                    } else {
                        draw(w);
                    }
                    break;
                }
                case "naked": this.guard(w, n.expr, () => {
                    const v = this.evaluate(n.expr);
                    if (v === undefined || v === null) w.text(this.legacy ? "" : n.expr);
                    else this.printValue(v, w, !this.legacy);
                }); break;
                case "macro":
                    if (this.revision && this.revision.takesRest(n)) {
                        // Twine 1 <<continue>>: what follows here is its last version.
                        this.guard(w, "<<" + n.name + ">>", () => this.macro(n, w, nodes.slice(i + 1)));
                        i = nodes.length;
                        break;
                    }
                    this.guard(w, "<<" + n.name + ">>", () => this.macro(n, w));
                    break;
            }
        }
        if (heading) w.endStyle(heading);
        for (const k in toggles) if (toggles[k]) w.endStyle(k);
    }

    guard(w, what, fn) {
        try {
            fn();
        } catch (e) {
            if (e instanceof GotoSignal || e instanceof LoopSignal) throw e;
            w.error(`${what}: ${e && e.message}`);
        }
    }

    renderLinkNode(n, w) {
        let target = n.target;
        // [[My site|http://example.com]]: a web address is an external link in
        // Twine 1 and SugarCube. Nothing can open it here, so the label is plain text.
        if (/^[a-z][\w+.-]*:\/\//i.test(target) && !this.engine.passage(target)) {
            this.renderText(n.label, w);
            return;
        }
        // [[Go|$destination]], Twine 1's [[Back|previous()]]: a target that names
        // no passage but reads as a variable or a call is evaluated.
        if (/^[$_][A-Za-z]|\)\s*$/.test(target) && !this.engine.passage(target)) {
            try { target = String(this.evaluate(target)); } catch (_) { /* keep literal */ }
        } else if (!this.legacy && !this.engine.passage(target)) {
            target = this.evalText(target);
        }
        // ['Give it to ' + $name->give]: a label of its own can be an expression.
        const label = this.legacy || n.label === n.target ? n.label : this.evalText(n.label);
        this.addLink(w, (lw) => this.renderText(label, lw), () => {
            if (n.setter) this.run(n.setter);
            this.engine.goto(target);
        });
    }

    // SugarCube's rule for link text: what it evaluates to when that is a
    // string or a number, else the text itself.
    evalText(text) {
        if (!/["'`$_\d(]/.test(text)) return text;      // plain words: nothing to evaluate
        let v;
        try { v = this.evaluate(text); } catch (_) { return text; }
        if (typeof v === "number") return String(v);
        return typeof v === "string" && v.trim() !== "" ? v : text;
    }

    printValue(v, w, wiki) {
        if (v === undefined || v === null) return;
        const text = typeof v === "object" ? (Array.isArray(v) ? v.join(", ") : JSON.stringify(v)) : String(v);
        if (wiki) this.renderText(text, w);
        else w.text(text);
    }

    // SugarCube's macro argument syntax: space separated strings, [[links]],
    // `expressions`, $variables, numbers and bare words.
    parseArgs(raw) {
        const out = [];
        let i = 0;
        const s = raw;
        while (i < s.length) {
            const c = s[i];
            if (/\s/.test(c)) { i++; continue; }
            if (c === '"' || c === "'") {
                let j = i + 1, v = "";
                while (j < s.length && s[j] !== c) {
                    if (s[j] === "\\") { v += s[j + 1]; j += 2; } else v += s[j++];
                }
                out.push(v);
                i = j + 1;
                continue;
            }
            if (c === "`") {
                const e = s.indexOf("`", i + 1);
                out.push(this.evaluate(s.slice(i + 1, e < 0 ? s.length : e)));
                i = e < 0 ? s.length : e + 1;
                continue;
            }
            if (c === "[" && (s[i + 1] === "[" || s.startsWith("[img[", i))) {
                const e = linkClose(s, i);
                const inner = s.slice(i + 2, e < 0 ? s.length : e);
                const split = inner.indexOf("][");
                const { label, target } = parseLink(split >= 0 ? inner.slice(0, split) : inner, true);
                out.push({ isLink: true, text: label, link: target.trim(), setter: split >= 0 ? inner.slice(split + 2) : null });
                i = e < 0 ? s.length : e + 2;
                continue;
            }
            const m = at(/[^\s]+/y, s, i);
            const word = m[0];
            i += word.length;
            if (/^[$_][A-Za-z]/.test(word) || /^(setup|settings)\./.test(word)) out.push(this.evaluate(word));
            else if (word === "true" || word === "false") out.push(word === "true");
            else if (word === "null") out.push(null);
            else if (word === "undefined") out.push(undefined);
            else if (word === "NaN") out.push(NaN);
            else if (/^-?\d+(\.\d+)?$/.test(word)) out.push(Number(word));
            else out.push(word);
        }
        return out;
    }

    // A passage name from a macro argument (string or [[link]]).
    passageArg(v) {
        return v && v.isLink ? v.link : String(v);
    }

    renderSection(section, w) {
        this.renderNodes(section.nodes || [], w);
    }

    silentSection(section) {
        const w = new Writer(this.engine);
        w.beginStyle("hidden");
        this.renderSection(section, w);
    }

    // rest: the nodes after this one (Twine 1 <<continue>> takes them).
    macro(n, w, rest) {
        if (this.revision && this.revision.handles(n.name)) return this.revision.macro(n, w, rest);
        // Twine 1's sound macro library: its handlers expect a browser. No sound here.
        if (this.legacy && LEGACY_SOUND.has(n.name)) return;
        const impl = MACROS[n.name];
        if (impl) return impl.call(this, n, w);
        if (this.widgets.has(n.name)) return this.callWidget(n, w);
        if (this.custom.has(n.name)) return this.callCustom(n, w);
        if (SILENT.has(n.name)) return;
        this.engine.warn(`SugarCube <<${n.name}>>`);
    }

    callWidget(n, w) {
        const widget = this.widgets.get(n.name);
        const args = this.parseArgs(n.args);
        args.raw = n.args;
        args.full = n.args;
        // `_args` (`$args` in older versions) and a container's `_contents`
        // belong to this call, also in the links it leaves on the page.
        const vars = [["_args", args], ["$args", args]];
        if (n.sections) vars.push(["_contents", n.sections[0].raw || ""]);
        this.withVars(vars, () => this.renderNodes(widget.nodes, w));
    }

    callCustom(n, w) {
        const def = this.custom.get(n.name);
        const args = this.parseArgs(n.args);
        args.raw = n.args;
        args.full = desugar(n.args);
        const self = this;
        const output = inert({ wiki(text) { self.renderText(String(text), w); return output; } });
        const ctx = {
            name: n.name, args, self: def, output,
            payload: (n.sections || [{ name: n.name, args: n.args, raw: "" }]).map((s) => ({
                name: s.name, args: this.parseArgs(s.args || ""), contents: s.raw || "",
            })),
            error: (msg) => { w.error(`<<${n.name}>>: ${msg}`); return false; },
            addShadow() {}, createShadowWrapper: (fn) => fn, createDebugView() {},
            parser: inert(), parent: null, contextHas: () => false, contextSelect: () => null,
        };
        this.outputs.push(w);
        try {
            def.handler.call(ctx);
        } finally {
            this.outputs.pop();
        }
    }

    // A region target of <<replace>>/<<append>>/<<remove>>: "#id", ".class".
    selectorRegions(selector) {
        const ids = [];
        for (const part of String(selector).split(",")) {
            const sel = part.trim();
            if (sel.startsWith("#") || sel.startsWith(".")) ids.push(...this.engine.regionsNamed(sel));
            else if (sel) this.engine.warn(`SugarCube selector "${sel}"`);
        }
        return ids;
    }
}

// Macros that only affect presentation, sound or the browser.
// (<<addclass>> & co are in MACROS: a class can hide an element.)
const SILENT = new Set(["audio", "cacheaudio", "createaudiogroup", "createplaylist", "masteraudio",
    "playlist", "removeaudiogroup", "removeplaylist", "waitforaudio", "track", "copy", "redo", "stopallaudio", "unsetaudio", "css", "addstyle",
    "savesettings", "loadsettings", "bookmark", "saves", "restart", "theme"]);
// Leon Arnott's Twine 1 sound macros (registered by author script, so they must
// be skipped before custom macros run).
const LEGACY_SOUND = new Set(["playsound", "loopsound", "pausesound", "unloopsound", "stopsound",
    "fadeinsound", "fadeoutsound", "stopallsound"]);

// nobr works on the source, before it is parsed: a string in a macro may then
// run over several lines.
function unbroken(text) {
    return text.replace(/\\[ \t]*\n[ \t]*/g, "").replace(/^\n+|\n+$/g, "").replace(/\n+/g, " ");
}

function linkLabelAndTarget(self, args) {
    const first = args[0];
    if (first && first.isLink) return { label: first.text, target: first.link, setter: first.setter };
    return { label: String(first ?? ""), target: args.length > 1 ? self.passageArg(args[1]) : null };
}

function loopGuard(fn) {
    try {
        fn();
        return "ok";
    } catch (e) {
        if (e instanceof LoopSignal) return e.kind;
        throw e;
    }
}

const MACROS = {
    if(n, w) {
        for (const s of n.sections) {
            if (s.name === "else" || this.evaluate(s.args)) {
                this.renderSection(s, w);
                return;
            }
        }
    },
    set(n) { this.run(n.args); },
    run(n) { this.run(n.args); },
    remember(n) { this.run(n.args); },
    unset(n) {
        for (const name of n.args.split(/[\s,]+/)) {
            if (name.startsWith("$")) delete this.engine.vars[name.slice(1)];
            else if (name.startsWith("_")) delete this.temps[name.slice(1)];
        }
    },
    print(n, w) { this.printValue(this.evaluate(n.args), w, true); },
    "="(n, w) { this.printValue(this.evaluate(n.args), w, true); },
    "-"(n, w) { this.printValue(this.evaluate(n.args), w, false); },
    include(n, w) {
        const args = this.parseArgs(n.args);
        const p = this.engine.passage(this.passageArg(args[0]));
        if (!p) throw new Error(`there is no passage named "${this.passageArg(args[0])}"`);
        this.renderPassage(p, w);
    },
    display(n, w) { MACROS.include.call(this, n, w); },
    nobr(n, w) {
        w.beginStyle("collapse");
        this.renderText(unbroken(n.sections[0].raw), w);
        w.endStyle("collapse");
    },
    silently(n) { this.silentSection(n.sections[0]); },
    capture(n, w) {
        const names = n.args.match(/[$_][A-Za-z_$][\w$]*/g) || [];
        this.withVars(names.map((name) => [name, this.varStore(name)[name.slice(1)]]),
            () => this.renderSection(n.sections[0], w));
    },
    type(n, w) { this.renderSection(n.sections[0], w); },
    do(n, w) { this.renderSection(n.sections[0], w); },
    done(n) {
        const section = n.sections[0];
        this.done.push(this.defer(() => this.silentSection(section)));
    },
    script(n) { this.runScript(n.sections[0].raw || ""); },
    widget(n) {
        const args = this.parseArgs(n.args);
        this.widgets.set(String(args[0]), { nodes: n.sections[0].nodes, container: args.includes("container") });
    },
    goto(n) {
        const args = this.parseArgs(n.args);
        this.engine.goto(this.passageArg(args[0]));
    },
    // Twine 1's timedgoto snippet: <<timedgoto "passage" 2s>> jumps when the
    // time is up; a later one on the page replaces it.
    timedgoto(n) {
        const m = /\s+(\S+)\s*$/.exec(n.args);
        const ms = m ? parseDuration(m[1]) : null;
        if (ms === null) throw new Error("no time given");
        const target = String(this.evaluate(n.args.slice(0, m.index)) ?? "");
        if (!target) return;
        if (this.timedGoto) this.engine.stopTimer(this.timedGoto);
        this.timedGoto = this.after(ms, () => this.engine.goto(target));
    },
    back(n, w) {
        const args = this.parseArgs(n.args);
        const label = args[0] && args[0].isLink ? args[0].text : (args[0] ?? (this.legacy ? "Back" : "Back"));
        if (!this.engine.canUndo()) return;
        this.addLink(w, String(label), () => this.engine.undo());
    },
    return(n, w) {
        const args = this.parseArgs(n.args);
        const label = args[0] && args[0].isLink ? args[0].text : (args[0] ?? "Return");
        const prev = this.env.previous();
        if (!prev) return;
        this.addLink(w, String(label), () => this.engine.goto(prev));
    },
    link(n, w) {
        const args = this.parseArgs(n.args);
        const { label, target, setter } = linkLabelAndTarget(this, args);
        const section = n.sections ? n.sections[0] : null;
        this.addLink(w, (lw) => this.renderText(label, lw), () => {
            if (setter) this.run(setter);
            if (section) this.silentSection(section);
            if (target) this.engine.goto(target);
        });
    },
    button(n, w) { MACROS.link.call(this, n, w); },
    click(n, w) { MACROS.link.call(this, n, w); },
    choice(n, w) {
        const args = this.parseArgs(n.args);
        const { label, target } = args[0] && args[0].isLink
            ? { label: args[0].text, target: args[0].link }
            : { label: String(args[1] ?? args[0]), target: String(args[0]) };
        this.addLink(w, (lw) => this.renderText(label, lw), () => this.engine.goto(target));
    },
    actions(n, w) {
        for (const a of this.parseArgs(n.args)) {
            const target = this.passageArg(a);
            if (this.engine.visits[target]) continue;
            w.text("\u2022 ");
            this.addLink(w, a && a.isLink ? a.text : target, () => this.engine.goto(target));
            w.newline();
        }
    },
    linkreplace(n, w) {
        const label = String(this.parseArgs(n.args)[0] ?? "");
        const section = n.sections[0];
        const rid = w.openRegion([]);
        this.addLink(w, (lw) => this.renderText(label, lw), () =>
            this.engine.fillRegion(rid, (bw) => this.renderSection(section, bw), "replace"));
        w.closeRegion(rid);
    },
    linkappend(n, w) { linkAdd(this, n, w, false); },
    linkprepend(n, w) { linkAdd(this, n, w, true); },
    message(n, w) { linkAdd(this, n, w, false); },
    textbox(n, w) { textField(this, n, w, false); },
    textarea(n, w) { textField(this, n, w, false); },
    numberfield(n, w) { textField(this, n, w, true); },
    textinput(n, w) { textField(this, n, w, false); },
    cycle(n, w) { cycleMacro(this, n, w); },
    listbox(n, w) { cycleMacro(this, n, w); },
    checkbox(n, w) {
        const [name, off, on, ...rest] = this.parseArgs(n.args);
        const get = () => this.evaluate(String(name));
        if (rest.includes("checked") && get() === undefined) this.run(`${name} = __v`, { __v: on });
        const rid = w.openRegion([]);
        const draw = (bw) => {
            const checked = get() === on;
            this.addLink(bw, (checked ? "[x] " : "[ ] ") + (rest.find((x) => typeof x === "string" && x !== "checked") || ""), () => {
                this.run(`${name} = __v`, { __v: checked ? off : on });
                this.engine.fillRegion(rid, draw, "replace");
            });
        };
        draw(w);
        w.closeRegion(rid);
    },
    radiobutton(n, w) {
        const [name, value] = this.parseArgs(n.args);
        this.addLink(w, "( ) " + String(value), () => this.run(`${name} = __v`, { __v: value }));
    },
    timed(n, w) {
        let delay = 0;
        for (const s of n.sections) {
            delay += parseDuration(this.parseArgs(s.args || "")[0] ?? "0s") || 0;
            const rid = w.openRegion([]);
            w.closeRegion(rid);
            this.after(delay, () => this.engine.fillRegion(rid, (bw) => this.renderSection(s, bw), "replace"));
        }
    },
    repeat(n, w) {
        const ms = parseDuration(this.parseArgs(n.args)[0] ?? "1s") || 1000;
        const rid = w.openRegion([]);
        w.closeRegion(rid);
        const section = n.sections[0];
        this.after(Math.max(ms, 250), () => this.engine.fillRegion(rid, (bw) => this.renderSection(section, bw), "append"), true);
    },
    stop() { this.engine.stopTimer(); },
    switch(n, w) {
        const value = this.evaluate(n.sections[0].args);
        for (const s of n.sections.slice(1)) {
            if (s.name === "default" || this.parseArgs(s.args).some((v) => v === value)) {
                this.renderSection(s, w);
                return;
            }
        }
    },
    for(n, w) {
        const section = n.sections[0];
        const head = n.args.trim();
        let count = 0;
        const body = () => {
            if (++count > 10000) throw new Error("the loop ran too long");
            return loopGuard(() => this.renderSection(section, w));
        };
        const range = /^(?:([$_][\w$]+)\s*,\s*)?([$_][\w$]+)\s+range\s+([\s\S]+)$/.exec(head);
        if (range) {
            const collection = this.evaluate(range[3]);
            const entries = collection instanceof Map ? [...collection.entries()]
                : collection instanceof Set ? [...collection].map((v, i) => [i, v])
                : typeof collection === "number" ? Array.from({ length: collection }, (_, i) => [i, i])
                : Array.isArray(collection) || typeof collection === "string" ? [...collection].map((v, i) => [i, v])
                : Object.entries(collection || {});
            for (const [k, v] of entries) {
                if (range[1]) this.run(`${range[1]} = __k`, { __k: k });
                this.run(`${range[2]} = __v`, { __v: v });
                if (body() === "break") break;
            }
            return;
        }
        const parts = head.split(";");
        if (parts.length === 3) {
            if (parts[0].trim()) this.run(parts[0]);
            while (!parts[1].trim() || this.evaluate(parts[1])) {
                if (body() === "break") break;
                if (parts[2].trim()) this.run(parts[2]);
            }
            return;
        }
        while (!head || this.evaluate(head)) {
            if (body() === "break") break;
        }
    },
    break() { throw new LoopSignal("break"); },
    continue() { throw new LoopSignal("continue"); },
    replace(n) { targetMacro(this, n, "replace"); },
    append(n) { targetMacro(this, n, "append"); },
    prepend(n) { targetMacro(this, n, "prepend"); },
    addclass(n) { classMacro(this, n, "add"); },
    removeclass(n) { classMacro(this, n, "remove"); },
    toggleclass(n) { classMacro(this, n, "toggle"); },
    replacelink(n, w) { revisionLink(this, n, w, false); },
    cyclinglink(n, w) { revisionLink(this, n, w, true); },
    remove(n) {
        for (const id of this.selectorRegions(this.parseArgs(n.args)[0])) {
            this.engine.fillRegion(id, () => {}, "replace");
        }
    },
};

function classMacro(self, n, mode) {
    const [selector, names] = self.parseArgs(n.args);
    if (!/^\s*[#.][\w-]+\s*$/.test(String(selector))) return;   // styling of the whole page
    for (const id of self.selectorRegions(selector)) {
        self.engine.setClasses(id, String(names ?? "").split(/\s+/).filter(Boolean), mode);
    }
}

function linkAdd(self, n, w, prepend) {
    const label = String(self.parseArgs(n.args)[0] ?? "");
    const section = n.sections ? n.sections[0] : null;
    const rid = w.openRegion([]);
    self.addLink(w, (lw) => self.renderText(label, lw), () =>
        self.engine.fillRegion(rid, (bw) => {
            if (prepend && section) self.renderSection(section, bw);
            self.renderText(label, bw);
            if (!prepend && section) self.renderSection(section, bw);
        }, "replace"));
    w.closeRegion(rid);
}

// <<textbox "$name" "default" ["Passage"]>>: the plugin's command line fills it.
function textField(self, n, w, numeric) {
    const args = self.parseArgs(n.args);
    const name = String(args[0]);
    const initial = args[1];
    const passage = args.slice(2).find((a) => (a && a.isLink) || (typeof a === "string" && self.engine.passage(a)));
    if (initial !== undefined) self.run(`${name} = __v`, { __v: initial });
    const rid = w.openRegion([]);
    const draw = (bw) => {
        let v;
        try { v = self.evaluate(name); } catch (_) { v = ""; }
        bw.text("[" + (v === undefined || v === "" ? "\u2026" : String(v)) + "]");
    };
    draw(w);
    w.closeRegion(rid);
    self.engine.requestLine(self.defer((value) => {
        self.run(`${name} = __v`, { __v: numeric ? Number(value) : value });
        self.engine.fillRegion(rid, draw, "replace");
        if (passage) self.engine.goto(self.passageArg(passage));
    }));
}

// <<cycle "$var">><<option "Label" value>>…<</cycle>>
function cycleMacro(self, n, w) {
    const name = String(self.parseArgs(n.args)[0]);
    const options = [];
    for (const s of n.sections.slice(1)) {
        if (s.name === "option") {
            const a = self.parseArgs(s.args);
            options.push({ label: String(a[0]), value: a.length > 1 ? a[1] : a[0], selected: a.includes("selected") });
        } else if (s.name === "optionsfrom") {
            const src = self.evaluate(s.args);
            const entries = src instanceof Map ? [...src.entries()]
                : Array.isArray(src) ? src.map((v) => [v, v]) : Object.entries(src || {});
            for (const [k, v] of entries) options.push({ label: String(k), value: v });
        }
    }
    if (!options.length) return;
    let current;
    try { current = self.evaluate(name); } catch (_) { current = undefined; }
    let index = Math.max(0, options.findIndex((o) => o.value === current));
    const sel = options.findIndex((o) => o.selected);
    if (current === undefined && sel >= 0) index = sel;
    self.run(`${name} = __v`, { __v: options[index].value });
    const rid = w.openRegion([]);
    const draw = (bw) => {
        self.addLink(bw, options[index].label, () => {
            index = (index + 1) % options.length;
            self.run(`${name} = __v`, { __v: options[index].value });
            self.engine.fillRegion(rid, draw, "replace");
        });
    };
    draw(w);
    w.closeRegion(rid);
}

function targetMacro(self, n, mode) {
    const section = n.sections ? n.sections[0] : { nodes: [] };
    for (const id of self.selectorRegions(self.parseArgs(n.args)[0])) {
        self.engine.fillRegion(id, (bw) => self.renderSection(section, bw), mode);
    }
}

// <<replacelink>>A<<becomes>>B<<gains>>C<</replacelink>>: each tap shows the
// next section in place (<<gains>> keeps what came before); <<cyclinglink>>
// wraps around instead of settling on the last one.
function revisionLink(self, n, w, cycle) {
    const sections = n.sections;
    let index = 0;
    const rid = w.openRegion([]);
    const draw = (bw) => {
        let from = index;
        while (from > 0 && sections[from].name === "gains") from--;
        for (let k = from; k < index; k++) self.renderSection(sections[k], bw);
        const last = index === sections.length - 1;
        if (last && !cycle) {
            self.renderSection(sections[index], bw);
            return;
        }
        self.addLink(bw, (lw) => self.renderSection(sections[index], lw), () => {
            index = (index + 1) % sections.length;
            self.engine.fillRegion(rid, draw, "replace");
        });
    };
    draw(w);
    w.closeRegion(rid);
}

export const _internal = { Parser };
