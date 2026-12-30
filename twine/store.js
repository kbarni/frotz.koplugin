// twine/store.js — what a story keeps between plays.
//
// A browser gives a story localStorage: Harlowe's (save-game:) slots and
// SugarCube's memorize()/recall() live there and outlast both a restart and
// the page being closed. Here it is one JSON file in the game's save folder.
// Without a path (tests) it only lasts as long as the process.

import * as std from "std";
import * as os from "os";
import { log } from "./protocol.js";

export class Store {
    constructor(path, ifid) {
        this.path = path || null;
        this.ifid = ifid || null;
        this.sections = {};      // "saves" | "memory" -> { key: value }
        this.dirty = false;
        if (this.path) this._load();
    }

    _load() {
        const text = std.loadFile(this.path);
        if (text === null) return;
        try {
            const d = JSON.parse(text);
            if (d.kind !== "twine-store" || (d.ifid || null) !== this.ifid) return;
            this.sections = d.sections || {};
        } catch (e) {
            log("can't read the story's store: " + e.message);
        }
    }

    section(name) { return this.sections[name] || {}; }

    get(section, key) {
        const s = this.section(section);
        return Object.prototype.hasOwnProperty.call(s, key) ? s[key] : undefined;
    }

    // Values must be JSON.
    set(section, key, value) {
        const s = this.sections[section] || (this.sections[section] = {});
        if (JSON.stringify(s[key]) === JSON.stringify(value)) return;
        s[key] = value;
        this.dirty = true;
    }

    delete(section, key) {
        if (this.get(section, key) === undefined) return;
        delete this.sections[section][key];
        this.dirty = true;
    }

    // Once per turn, however often the story wrote: some save on every passage.
    // Written beside and renamed, so a crash can't leave half a file.
    flush() {
        if (!this.dirty || !this.path) return;
        this.dirty = false;
        const tmp = this.path + ".part";
        const f = std.open(tmp, "w");
        if (!f) {
            log("can't write " + tmp);
            return;
        }
        f.puts(JSON.stringify({ kind: "twine-store", version: 1, ifid: this.ifid, sections: this.sections }));
        const bad = f.error();
        f.close();
        if (bad || os.rename(tmp, this.path) !== 0) log("can't write " + this.path);
    }
}
