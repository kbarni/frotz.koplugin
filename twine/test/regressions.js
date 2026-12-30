// twine/test/regressions.js — Twine 2 format bugs found on real stories.
//
//   qjs --std twine/test/regressions.js      (exit status 1 on a failure)

import * as std from "std";
import { loadEngineFromHtml, screenText, findLink } from "./harness.js";

// A Twine 2 story file; the first passage starts. A passage is its text, or
// [text, tags].
function storyHtml(format, version, passages, script = "") {
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const data = Object.entries(passages).map(([name, p], i) => {
        const [text, tags] = Array.isArray(p) ? p : [p, ""];
        return `<tw-passagedata pid="${i + 1}" name="${esc(name)}" tags="${esc(tags)}">${esc(text)}</tw-passagedata>`;
    }).join("");
    return `<html><body><tw-storydata name="Test" startnode="1" format="${format}" format-version="${version}" ifid="TEST">`
        + `<script role="script" id="twine-user-script" type="text/twine-javascript">${script}</script>${data}</tw-storydata></body></html>`;
}

let failures = 0;
function check(what, ok, got) {
    print((ok ? "ok    " : "FAIL  ") + what + (ok ? "" : `\n      got: ${JSON.stringify(got)}`));
    if (!ok) failures++;
}

function test(name, fn) {
    try {
        fn();
    } catch (e) {
        check(`${name}: ${e.message}`, false, e.stack);
    }
}

test("Harlowe hook starting with [[", () => {
    // Birdland: link text holds no "]", so `[[Verse]<v|` is a named hook in a hook.
    const e = loadEngineFromHtml(storyHtml("Harlowe", "3.3.8",
        { Start: "[[Verse one]<v1| and more]<verses|(click: ?v1)[(replace: ?verses)[Sung.]] [[Go->Two]]", Two: "" }));
    e.start();
    const { text, links } = screenText(e);
    check("Harlowe: `[[text]<name|` is a hook, `[[Go->Two]]` still a link",
        text === "[Verse one]{1} and more [Go]{2}" && links.length === 2, text);
});

test("Harlowe nesting stays fast", () => {
    let src = "x";
    for (let d = 0; d < 14; d++) src = `[[${src}]<h${d}| y]<g${d}|`;
    const e = loadEngineFromHtml(storyHtml("Harlowe", "3.3.8", { Start: src }));
    const t0 = Date.now();
    e.start();
    check("Harlowe: 14 nested `[[…]<name|` hooks render quickly", Date.now() - t0 < 1000, Date.now() - t0);
});

test("Harlowe 's after a call", () => {
    // Will Not Let Me Go, verses, Animalia, Tavern Crawler, Fabricationist.
    const cases = [
        ["(print: (passage:)'s name)", "Start"],
        [`(if: (passage:)'s tags contains "x")[tagged]`, "tagged"],
        ["(if: (passage:)'s tags's length > 0)[has tags]", "has tags"],
        ["(print: (a: 5, 6)'s 1st)", "5"],
        ["(set: $a to (a: (a: 7, 8)))(print: $a's 1st's last)", "8"],
        ["(set: $a to (a: 1, 2))(print: $a's length)", "2"],
    ];
    for (const [src, want] of cases) {
        const e = loadEngineFromHtml(storyHtml("Harlowe", "3.3.8", { Start: [src, "x"] }));
        e.start();
        check(`Harlowe: ${src}`, screenText(e).text === want, screenText(e).text);
    }
});

test("Harlowe (more:)", () => {
    // verses: the way on appears once the words to translate are all tapped.
    const e = loadEngineFromHtml(storyHtml("Harlowe", "3.3.8",
        { Start: `Tu ești.(click-replace: "Tu")[You](more:)[ [[Onward->Two]]]`, Two: "" }));
    e.start();
    check("Harlowe (more:): hidden while another link is on the page",
        screenText(e).links.length === 1 && findLink(e, "Onward") === undefined, screenText(e).text);
    e.activate(findLink(e, "Tu"));
    check("Harlowe (more:): shown when no link is left", findLink(e, "Onward") !== undefined, screenText(e).text);
});

test("SugarCube 2 with the Twine 1 revision library", () => {
    // Cozy Simulation 2999 ships the library; SugarCube 2 must keep its own <<cycle>>.
    const library = `(function(){var h=function(){};[{name:"cycle",flavour:"cycle",trigger:"revisemacro"},
        {name:"replace",flavour:"replace",trigger:"link"}].forEach(function(e){e.handler=h;macros[e.name]=e;});}());`;
    const e = loadEngineFromHtml(storyHtml("SugarCube", "2.36.1", {
        Start: `<<set $c to "a">>Pattern: <<cycle "$c" autoselect>><<option "a">><<option "b">><</cycle>>`,
    }, library));
    e.start();
    check("SugarCube 2: <<cycle>> is SugarCube's, not the library's", screenText(e).text === "Pattern: [a]{1}", screenText(e).text);
});

test("SugarCube `is not`", () => {
    const e = loadEngineFromHtml(storyHtml("SugarCube", "2.36.1",
        { Start: `<<if 1 is not 2>>differs<</if>><<if 1 is not 1>>same<</if>>` }));
    e.start();
    check("SugarCube: `is not` is !==", screenText(e).text === "differs", screenText(e).text);
});

// ── 4x4 Galaxy, Tavern Crawler, A Long Way to the Nearest Star, 16 Ways to
//    Kill a Vampire at McDonalds (2026-12-30) ─────────────────────────────────

function play(format, version, passages, script, styles) {
    let html = storyHtml(format, version, passages, script);
    if (styles) html = html.replace("</script>", `</script><style role="stylesheet">${styles}</style>`);
    const e = loadEngineFromHtml(html);
    e.start();
    return e;
}
const text = (e) => screenText(e).text;
const tap = (e, label) => e.activate(findLink(e, label));

test("SugarCube built-in methods", () => {
    const e = play("SugarCube", "2.28.2", {
        Start: `<<set $n to $a.random()>><<set $a.delete($n)>>$a.length <<= $a.contains($n)>> [[Go|$goal]]`,
        End: `<<= hasVisited("Start")>> <<= hasVisited("Start", "Nope")>> <<= lastVisited("Start", "Nope")>>`,
        StoryInit: `<<set $a to ["x", "y", "z"]>><<set $goal to ["End"].random()>>`,
    });
    check("SugarCube: array .random(), .delete(), .contains() in StoryInit and passages", text(e) === "2 false [End]{1}" || text(e) === "2 false [Go]{1}", text(e));
    tap(e, "#1");
    check("SugarCube: hasVisited() needs all, lastVisited() takes the least", text(e) === "true false -1", text(e));
});

test("SugarCube sidebar", () => {
    const e = play("SugarCube", "2.28.2", {
        Start: ["Title. [[Go|Two]]", "no-bar"], Two: "Page two. [[Bag]]", Bag: ["Bag.", "noreturn"],
        StoryInit: "<<set $hp to 3>><<set $kits to 1>>",
        StoryCaption: "HP $hp <<if $kits>>[[(heal)|$return][$hp += 5; $kits -= 1]]<<else>>\\<</if>>\\\nend",
    }, `predisplay["r"] = function () { if (!tags().contains("noreturn")) State.variables.return = passage(); };`,
    `/* x */ body[data-tags~="no-bar"] #ui-bar { display: none; }`);
    check("SugarCube: a tag's CSS hides the sidebar", text(e) === "Title. [Go]{1}", text(e));
    tap(e, "Go");
    check("SugarCube: StoryCaption follows the passage", text(e).startsWith("Page two. [Bag]{1}\n\n\u2014 \u2014 \u2014\nHP 3 [(heal)]"), text(e));
    tap(e, "Bag");
    tap(e, "heal");
    check("SugarCube: predisplay task feeds a sidebar link; `\\<</if>>` leaves no backslash",
        e.passageName === "Two" && text(e).endsWith("HP 8 end"), text(e));
});

test("SugarCube dialogs, widgets and capture", () => {
    const e = play("SugarCube", "2.36.1", {
        Start: `<<look "Lamp" "lamp">> <<for _i to 1; _i lte 2; _i++>><<capture _i>><<link "L" >><<set $got to _i>><<goto "Got">><</link>><</capture>><</for>>`,
        Got: "Got $got",
        W: [`<<widget look>><<link "Examine">><<script>>Dialog.setup(State.temporary.args[0]);`
            + `Dialog.wiki("About <<= _args[1]>>. <<button 'Close'>><<run Dialog.close()>><</button>>");Dialog.open();<</script>><</link>><</widget>>`, "widget"],
    });
    const page = text(e);
    tap(e, "Examine");
    check("SugarCube: a widget's link keeps _args; the dialog opens on the page",
        text(e).includes("Lamp") && text(e).includes("About lamp.") && (text(e).match(/Close/g) || []).length === 1, text(e));
    tap(e, "Close");
    check("SugarCube: closing the dialog restores the page", text(e) === page, text(e));
    tap(e, "#2");
    check("SugarCube: <<capture>> keeps the loop variable for the link", text(e) === "Got 1", text(e));
});

test("SugarCube link text and arguments", () => {
    const e = play("SugarCube", "2.36.1", {
        Start: `<<set $n to "Bo">>[['Tell ' + $n->A]] [["Hi"|A]] [[Clear|A][$l to []]] <<nobr>><<set $t to 'x\ny'>><</nobr>>$t\n`
            + `<<if $n.match(/^["']?Bo["']?$/)>>\\\nIt's him.<</if>> <<raw "<b>z</b>">> $nope`,
        A: "<<= $l.length>>",
        W: ["<<widget raw>><<set _contents to '<nowiki>' + _args[0] + '</nowiki>'>>_contents<</widget>>", "widget"],
    });
    check("SugarCube: evaluated labels, nobr on the source, quotes in a regular expression, wikified variables",
        text(e) === "[Tell Bo]{1} [Hi]{2} [Clear]{3} x y\nIt's him. <b>z</b> $nope", text(e));
    tap(e, "Clear");
    check("SugarCube: a link setter may end in []", text(e) === "0", text(e));
});

test("SugarCube classes and navigation override", () => {
    const e = play("SugarCube", "2.36.1", {
        Start: `<div id="d" class="hidden">Secret</div><<link "Show">><<removeclass "#d" "hidden">><</link>> [[Two]] @@#x;old@@<<link "New">><<replace "#x">>new<</replace>><</link>>`,
        Two: "two", Three: "three",
    }, `Config.navigation.override = function (d) { if (d === "Two") return "Three"; };`, ".hidden { display: none; }");
    check("SugarCube: a class the stylesheet hides", !text(e).includes("Secret"), text(e));
    tap(e, "Show");
    tap(e, "New");
    check("SugarCube: <<removeclass>> shows it; @@#id;text@@ can be replaced",
        text(e).includes("Secret") && text(e).includes("new") && !text(e).includes("old"), text(e));
    tap(e, "Two");
    check("SugarCube: Config.navigation.override", text(e) === "three", text(e));
});

test("What a story keeps between plays", () => {
    const sc = play("SugarCube", "2.36.1", { Start: `<<= recall("won", "no")>> <<link "Win">><<run memorize("won", ["yes"])>><</link>> <<link "Again">><<run UI.restart()>><</link>>` });
    tap(sc, "Win");
    tap(sc, "Again");
    tap(sc, "Restart");
    check("SugarCube: memorize() outlasts UI.restart()", text(sc).startsWith("yes "), text(sc));

    const h = play("Harlowe", "2.1.0", {
        Start: `(if: (saved-games:) contains "S")[Known (print: (saved-games:)'s "S"). (link: "Load")[(load-game: "S")]](else:)[New.] [[Play]]`,
        Play: `(set: $x to it + 1){(if: (save-game: "S", "here"))[Saved.]} $x [[Next]]`,
        Next: `Next. (link: "Reset")[(reload:)]`,
    });
    tap(h, "Play");
    tap(h, "Next");
    tap(h, "Reset");
    check("Harlowe: (reload:) starts over, (saved-games:) still knows the slot", text(h).startsWith("Known here. [Load]"), text(h));
    tap(h, "Load");
    check("Harlowe: (load-game:) returns to the saved passage", h.passageName === "Play" && text(h) === "Saved. 1 [Next]{1}", text(h));
});

test("Undo skips passages that only jump", () => {
    const e = play("Harlowe", "3.1.0", { Start: "[[Hub]]", Hub: `(go-to: "Room")`, Room: "room" });
    tap(e, "Hub");
    e.undo();
    check("Harlowe: undo from after a (go-to:) passage", text(e) === "[Hub]{1}", text(e));
});

test("Harlowe leniency", () => {
    const cases = [
        ["(set: $a to false)(if: !$a)[y]", "y"], ["(set: $a to 3)(if: $a > 1 and < 4)[y](else:)[n]", "y"],
        ["(set: $a to 3)(if: $a is < 3)[y](else:)[n]", "n"], ["(if: $a is null)[y](else:)[n]", "n"],
        [`(print: (a: "p", "q").join("-"))`, "p-q"],
        [`[<div style="display:none"><b>x]Seen.`, "Seen."], [`(open-url: "http://x.org")`, "http://x.org"],
    ];
    for (const [src, want] of cases) {
        const e = play("Harlowe", "2.1.0", { Start: src });
        check("Harlowe: " + src, text(e) === want, text(e));
    }
});

test("Harlowe sidebar and text field", () => {
    const e = play("Harlowe", "3.1.0", {
        Start: `<input type="text" data-varname="Who">[[Go]]`, Go: ["Hi $Who", "bare"],
        Side: [`(append: ?SideBar)[|s>[(link: "Stats")[(replace: ?s)[10 gold]]]]`, "footer"],
    }, "", "html.bare tw-sidebar { display: none; }");
    tap(e, "Stats");
    e.submitLine("Ann");
    check("Harlowe: ?SideBar follows the passage; an <input data-varname> takes typing",
        text(e) === "[Ann][Go]{1}\n\n\u2014 \u2014 \u2014\n10 gold", text(e));
    tap(e, "Go");
    check("Harlowe: the typed value; a tag's CSS hides the sidebar", text(e) === "Hi Ann", text(e));
});

test("Harlowe (click: ?page) and picture hooks", () => {
    const e = play("Harlowe", "3.3.9", { Start: `One.(click: ?page)[ Two.](click: ?page)[ Three. [[End]]]`, End: `(click-goto: ?page, "Start")End.` });
    check("Harlowe: (click: ?page) offers one piece at a time", text(e) === "One.[ [more]]{1}", text(e));
    tap(e, "more");
    check("Harlowe: …then the next", text(e).startsWith("One. Two.[ [more]]"), text(e));
    tap(e, "more");
    check("Harlowe: …until all is shown", text(e) === "One. Two. Three. [End]{1}", text(e));
    tap(e, "End");
    tap(e, "more");
    check("Harlowe: (click-goto: ?page)", e.passageName === "Start", text(e));
    const p = play("Harlowe", "2.0.0", { Start: `[<img src="http://x.org/a.png">]<t|(click: ?t)[(replace: ?t)[Menu]]` });
    const { links } = screenText(p);
    check("Harlowe: a hook holding only a picture can be clicked", links.length === 1, text(p));
    p.activate(links[0]);
    check("Harlowe: …and is replaced", text(p) === "Menu", text(p));
});

test("SugarCube Save API", () => {
    const e = play("SugarCube", "2.30.0", {
        Start: `<<if Save.autosave.has()>><<link "continue">><<script>>Save.autosave.load();<</script>><</link>> <<link "erase">><<script>>Save.autosave.delete(); history.go(0);<</script>><</link>><<else>>[[play|A]]<</if>>`,
        A: `<<set $x to 7>>[[B]]`,
        B: `x=$x <<link "slot">><<script>>Save.slots.save(0);<</script>><</link>> <<link "load">><<script>>if (Save.slots.has(0)) Save.slots.load(0);<</script>><</link>> <<link "again">><<run Engine.restart()>><</link>>`,
    }, `Config.saves.autosave = true; Config.saves.isAllowed = function () { return passage() !== "Start"; };`);
    check("SugarCube: no autosave yet", text(e) === "[play]{1}", text(e));
    tap(e, "play");
    tap(e, "B");
    tap(e, "slot");
    tap(e, "again");
    check("SugarCube: the autosave outlasts a restart; none on a passage isAllowed refuses", text(e).startsWith("[continue]"), text(e));
    tap(e, "continue");
    check("SugarCube: Save.autosave.load()", text(e).startsWith("x=7"), text(e));
    e.vars.x = 1;
    tap(e, "load");
    check("SugarCube: Save.slots.load()", text(e).startsWith("x=7"), text(e));
    tap(e, "again");
    tap(e, "erase");
    check("SugarCube: Save.autosave.delete() and history.go(0)", text(e) === "[play]{1}", text(e));
});

if (failures) {
    print(`\n${failures} failed`);
    std.exit(1);
}
print("\nall passed");
