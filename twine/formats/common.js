// twine/formats/common.js — pieces several formats share.

// Split the inside of [[...]] into { label, target }.
//   [[label->target]]  rightmost ->        [[target<-label]]  leftmost <-
//   [[label|target]]   (SugarCube, Chapbook; Harlowe tolerates it too)
//   [[target]]
export function parseLink(body, pipeFirst) {
    const r = splitLink(body, pipeFirst);
    // [[->Start]]: an empty label would make an invisible link.
    if (r.label.trim() === "") r.label = r.target;
    return r;
}

function splitLink(body, pipeFirst) {
    let i;
    if (pipeFirst && (i = body.indexOf("|")) >= 0) {
        return { label: body.slice(0, i), target: body.slice(i + 1) };
    }
    if ((i = body.lastIndexOf("->")) >= 0) {
        return { label: body.slice(0, i), target: body.slice(i + 2) };
    }
    if ((i = body.indexOf("<-")) >= 0) {
        return { label: body.slice(i + 2), target: body.slice(0, i) };
    }
    if (!pipeFirst && (i = body.lastIndexOf("|")) >= 0) {
        return { label: body.slice(0, i), target: body.slice(i + 1) };
    }
    return { label: body, target: body };
}

// Index just past the "]]" closing a link opened at `start` ("[["), or -1.
export function linkEnd(text, start) {
    const end = text.indexOf("]]", start + 2);
    return end < 0 ? -1 : end + 2;
}

export function stripHtmlComments(text) {
    return text.replace(/<!--[\s\S]*?-->/g, "");
}

// Parse a duration like "2s", "500ms", "1.5 s" → milliseconds (or null).
export function parseDuration(v) {
    if (typeof v === "number") return v;
    const m = /^\s*([\d.]+)\s*(ms|s)?\s*$/i.exec(String(v));
    if (!m) return null;
    const n = parseFloat(m[1]);
    return (m[2] || "s").toLowerCase() === "ms" ? n : n * 1000;
}

// Render text that holds only [[links]] and HTML (no macros).
export function renderLinksAndHtml(engine, w, text) {
    const re = /\[\[([\s\S]*?)\]\]/g;
    let last = 0, m;
    while ((m = re.exec(text)) !== null) {
        w.markup(text.slice(last, m.index));
        const { label, target } = parseLink(m[1], true);
        engine.addLink(w, (lw) => lw.markup(label), () => engine.goto(target.trim()));
        last = re.lastIndex;
    }
    w.markup(text.slice(last));
}

// ── author CSS ───────────────────────────────────────────────────────────────
// Looks don't matter here, but what a stylesheet hides does.

// Selectors of the rules that hide what they match. @media blocks are left out:
// they describe other screens.
export function hiddenSelectors(styles) {
    const css = styles.join("\n").replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
    const out = [];
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (!/display\s*:\s*none/i.test(m[2])) continue;
        out.push(...m[1].split(",").map((s) => s.trim()).filter(Boolean));
    }
    return out;
}

// Class names a plain `.name { display: none }` rule hides.
export function hiddenClasses(selectors) {
    return new Set(selectors.filter((s) => /^\.[\w-]+$/.test(s)).map((s) => s.slice(1)));
}

// Is the format's sidebar (`bar`: "#ui-bar", "tw-sidebar") hidden on a passage
// with these tags? Formats put the tags on the page as classes or data-tags:
//   tw-sidebar {…}   html.no-sidebar tw-sidebar {…}   body[data-tags~="x"] #ui-bar {…}
export function sidebarHidden(selectors, bar, tags) {
    return selectors.some((s) => {
        if (s !== bar && !s.endsWith(" " + bar)) return false;
        const need = [...s.slice(0, -bar.length).matchAll(/\.([\w-]+)|\[(?:data-)?tags~?=["']?([\w-]+)["']?\]/g)]
            .map((m) => m[1] || m[2]);
        return need.every((t) => tags.includes(t));
    });
}
