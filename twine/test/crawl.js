// twine/test/crawl.js — random-walk stories and report what breaks.
//
//   qjs twine/test/crawl.js [--steps N] [--walks N] [--explore] story.html…
// --images=DIR: decode data: pictures there, as the plugin does; a picture can be a link.
// --explore: instead of any link, take the one used least so far and leave
// restarts and saved games alone, to get deep into games with a menu on every page.
// For each story: several seeded walks of N steps (links, typed lines, timer
// ticks, the odd undo). Counts screens showing "[Error", dead ends, and
// passages reached; unsupported features are logged on stderr by the engine.

import { loadEngine, screenText } from "./harness.js";

let steps = 60, walks = 4, explore = false, images = null;
const files = [];
const argv = scriptArgs.slice(1);
for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--steps") steps = parseInt(argv[++i], 10);
    else if (argv[i] === "--walks") walks = parseInt(argv[++i], 10);
    else if (argv[i] === "--explore") explore = true;
    else if (argv[i].startsWith("--images=")) images = argv[i].slice(9);
    else files.push(argv[i]);
}

for (const file of files) {
    const name = file.split("/").pop();
    const seen = new Set();
    const errors = new Map();
    const ends = new Map();
    const used = new Map();
    // The link used least in this passage, by its text; ties at random.
    const leastUsed = (passage, runs, links) => {
        const text = new Map();
        for (const r of runs) if (r.link) text.set(r.link, (text.get(r.link) || "") + r.text);
        const key = (id) => passage + "\n" + text.get(id);
        const open = links.filter((id) => !/restart|main menu|exit to|load|saved?\b/i.test(text.get(id)));
        let best = [], min = Infinity;
        for (const id of open.length ? open : links) {
            const n = used.get(key(id)) || 0;
            if (n < min) { min = n; best = []; }
            if (n === min) best.push(id);
        }
        const id = best[Math.floor(Math.random() * best.length)];
        used.set(key(id), min + 1);
        return id;
    };
    let deadEnds = 0, crashed = null;
    let total = 0;
    try {
        for (let walk = 0; walk < walks; walk++) {
            const engine = loadEngine(file, { seed: 1000 + walk, answers: ["Alex", "yes", "42"], images });
            engine.start();
            let typed = null;
            for (let s = 0; s < steps; s++) {
                seen.add(engine.passageName);
                const { text, links, runs } = screenText(engine);
                // Errors are drawn bold ("alert"); their text can itself hold "]".
                for (const m of text.matchAll(/<alert>\[(?:Error: )?(.*?)\]<\/>/g)) {
                    const msg = `${m[1].slice(0, 120)}  (in ${engine.passageName})`;
                    errors.set(msg, (errors.get(msg) || 0) + 1);
                }
                // Type once per visit, then use the page's links, if it has any.
                if (engine.lineRequest && (typed !== engine.current || !links.length)) {
                    typed = engine.current;
                    engine.submitLine("Alex");
                    continue;
                }
                if (!links.length) {
                    if (engine.nextTimerDelay() !== null) {
                        engine.fireTimers();
                        continue;
                    }
                    deadEnds++;
                    ends.set(engine.passageName, (ends.get(engine.passageName) || 0) + 1);
                    if (!engine.undo()) break;
                    continue;
                }
                const pick = explore ? leastUsed(engine.passageName, runs, links)
                    : links[Math.floor(Math.random() * links.length)];
                engine.activate(pick);
                total++;
            }
        }
    } catch (e) {
        crashed = (e && e.message) + "\n" + (e && e.stack);
    }
    print(`\n## ${name}: ${seen.size} passages, ${total} clicks, ${deadEnds} dead ends`);
    if (ends.size) print("   ends in: " + [...ends].map(([n, k]) => `${n} (${k})`).slice(0, 15).join(", "));
    if (crashed) print("   CRASH: " + crashed);
    for (const [msg, n] of [...errors].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
        print(`   ${n}x ${msg}`);
    }
}
