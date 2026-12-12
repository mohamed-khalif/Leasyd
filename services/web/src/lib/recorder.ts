// Browser check steps from a recording (the Leasyd Recorder extension, extensions/recorder) or from a
// Playwright script (`npx playwright codegen`, JavaScript/TypeScript or Python). Both end up as the same
// BrowserStep list the editor and the runner (services/synthetics/browser.py) use.
import type { BrowserStep } from "../api";

export const MAX_STEPS = 10;   // services/synthetics/synthetics.py MAX_STEPS

// What the extension records, in order. A password field's value never leaves the page: it arrives
// as secret: true with no value, and the step types {<name>} from a secret the user fills in.
export type RecordedEvent =
  | { kind: "navigate"; url: string }
  | { kind: "click"; selector: string; label?: string }
  | { kind: "type"; selector: string; label?: string; value?: string; secret?: boolean }
  | { kind: "select"; selector: string; label?: string; value: string }
  | { kind: "press"; key: string; selector?: string; label?: string }
  | { kind: "assert_text"; text: string; selector?: string }
  | { kind: "assert_element"; selector: string; label?: string };

export type Converted = {
  steps: BrowserStep[];
  secrets: string[];        // secret names the steps use, for the user to fill in
  dropped: number;          // steps past MAX_STEPS, not kept
  skipped: string[];        // script lines that aren't a step Leasyd can run
};

const short = (s: string, n = 40) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const nameOf = (label: string | undefined, selector: string) => short(label?.trim() || selector, 40);

function finish(steps: BrowserStep[], secrets: string[], skipped: string[]): Converted {
  const named = steps.map((s) => ({ ...s, name: short(s.name, 80) }));
  return { steps: named.slice(0, MAX_STEPS), secrets, dropped: Math.max(0, named.length - MAX_STEPS), skipped };
}

// ------------------------------------------------------------------ recordings

export function fromRecording(events: RecordedEvent[]): Converted {
  const steps: BrowserStep[] = [], secrets: string[] = [];
  const secretFor = (selector: string, label?: string) => {
    const base = ((label || selector).toLowerCase().match(/[a-z0-9]+/g) ?? []).join("_").replace(/^(\d)/, "_$1").slice(0, 30) || "password";
    const name = /pass|pwd|pin|secret|token/.test(base) ? base : "password";
    let n = name, i = 2;
    while (secrets.includes(n)) n = `${name}_${i++}`;
    secrets.push(n);
    return n;
  };
  for (const e of events) {
    const last = steps[steps.length - 1];
    switch (e.kind) {
      case "navigate":
        if (last?.action === "navigate") steps.pop();                     // a redirect or a retyped address: the last one counts
        steps.push({ name: `Open ${hostOf(e.url)}`, action: "navigate", url: e.url });
        break;
      case "click":
        steps.push({ name: `Click ${nameOf(e.label, e.selector)}`, action: "click", selector: e.selector });
        break;
      case "type": {
        if (last?.action === "type" && last.selector === e.selector) steps.pop();   // typed again into the same field
        const text = e.secret ? `{${secretFor(e.selector, e.label)}}` : (e.value ?? "");
        if (!text) break;                                                  // a field left empty types nothing
        steps.push({ name: `Type into ${nameOf(e.label, e.selector)}`, action: "type", selector: e.selector, text });
        break;
      }
      case "select":
        steps.push({ name: `Choose ${short(e.value, 30)} in ${nameOf(e.label, e.selector)}`, action: "select", selector: e.selector, value: e.value });
        break;
      case "press":
        steps.push({ name: `Press ${e.key}`, action: "press", key: e.key, ...(e.selector ? { selector: e.selector } : {}) });
        break;
      case "assert_text":
        steps.push({ name: `Check "${short(e.text, 30)}" is shown`, action: "assert_text", text: e.text, ...(e.selector ? { selector: e.selector } : {}) });
        break;
      case "assert_element":
        steps.push({ name: `Check ${nameOf(e.label, e.selector)} is shown`, action: "assert_element", selector: e.selector });
        break;
    }
  }
  // A check starts by opening a page; a recording always does, but keep the rule whatever arrives.
  if (steps.length && steps[0].action !== "navigate") steps.length = 0;
  return finish(steps, secrets, []);
}

// ------------------------------------------------------------------ Playwright scripts

type Arg = { s?: string; n?: number; re?: string; o?: Record<string, Arg>; b?: boolean; x?: Call[] };
type Call = { name: string; args: Arg[]; kw: Record<string, Arg> };

// Reads one call chain such as `page.getByRole('button', { name: 'Sign in' }).click()` or
// `expect(page.get_by_text("Hi")).to_be_visible()`; null if the line is anything else.
function parseChain(src: string): Call[] | null {
  let i = 0;
  const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
  const ident = () => { const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i)); if (!m) return null; i += m[0].length; return m[0]; };
  const str = (): string | null => {
    const q = src[i];
    if (q !== "'" && q !== '"' && q !== "`") return null;
    let out = ""; i++;
    while (i < src.length && src[i] !== q) {
      if (src[i] === "\\" && i + 1 < src.length) { const c = src[++i]; out += c === "n" ? "\n" : c === "t" ? "\t" : c; i++; }
      else if (q === "`" && src[i] === "$" && src[i + 1] === "{") return null;   // a template with values: not a fixed string
      else out += src[i++];
    }
    if (src[i] !== q) return null;
    i++;
    return out;
  };
  const value = (): Arg | null => {
    ws();
    if (src[i] === "r" && (src[i + 1] === '"' || src[i + 1] === "'")) { i++; const s = str(); return s === null ? null : { s }; }   // Python r"..."
    const s = str(); if (s !== null) return { s };
    if (src[i] === "/") {                                   // a JavaScript regex literal
      const m = /^\/((?:\\.|[^/\\\n])+)\/[a-z]*/.exec(src.slice(i)); if (!m) return null; i += m[0].length; return { re: m[1] };
    }
    const num = /^-?\d+(?:\.\d+)?/.exec(src.slice(i)); if (num) { i += num[0].length; return { n: Number(num[0]) }; }
    if (src[i] === "{") {
      i++; const o: Record<string, Arg> = {};
      for (;;) {
        ws(); if (src[i] === "}") { i++; return { o }; }
        const k = ident() ?? str(); if (k === null) return null;
        ws(); if (src[i] !== ":") return null; i++;
        const v = value(); if (!v) return null; o[k] = v;
        ws(); if (src[i] === ",") i++;
      }
    }
    const save = i, word = ident();
    if (word === "true" || word === "True") return { b: true };
    if (word === "false" || word === "False") return { b: false };
    if (word === "re" && src.startsWith(".compile(", i)) { i += 9; ws(); const s = value(); ws(); if (src[i] === ")") i++; return s?.s !== undefined ? { re: s.s } : null; }
    i = save;
    const chain = calls(); return chain ? { x: chain } : null;   // a locator inside expect(...) or .filter(has=...)
  };
  const argsOf = (): { args: Arg[]; kw: Record<string, Arg> } | null => {
    const args: Arg[] = [], kw: Record<string, Arg> = {};
    i++;   // (
    for (;;) {
      ws(); if (src[i] === ")") { i++; return { args, kw }; }
      const m = /^([A-Za-z_]\w*)\s*=(?!=)/.exec(src.slice(i));   // Python keyword argument
      if (m) { i += m[0].length; const v = value(); if (!v) return null; kw[m[1]] = v; }
      else { const v = value(); if (!v) return null; args.push(v); }
      ws(); if (src[i] === ",") i++;
    }
  };
  function calls(): Call[] | null {
    const out: Call[] = [];
    ws();
    const head = ident(); if (!head) return null;
    ws();
    if (src[i] === "(") { const a = argsOf(); if (!a) return null; out.push({ name: head, ...a }); }
    else out.push({ name: head, args: [], kw: {} });
    for (;;) {
      ws();
      if (src[i] !== ".") return out;
      i++; ws();
      const name = ident(); if (!name) return null;
      ws();
      if (src[i] === "(") { const a = argsOf(); if (!a) return null; out.push({ name, ...a }); }
      else out.push({ name, args: [], kw: {} });
    }
  }
  const chain = calls();
  ws();
  if (src[i] === ";") i++;
  ws();
  return chain && i >= src.length ? chain : null;
}

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const opt = (c: Call, key: string): Arg | undefined => c.kw[key] ?? c.args.find((a) => a.o)?.o?.[camel(key)] ?? c.args.find((a) => a.o)?.o?.[key];
const attr = (name: string, v: string) => `[${name}=${quote(v)}]`;

// A locator call as a Playwright selector string the runner's page.click(selector) understands.
function selectorOf(c: Call): string | null {
  const first = c.args[0]?.s, exact = opt(c, "exact")?.b === true;
  switch (camel(c.name)) {
    case "locator": return first ?? null;
    case "getByRole": {
      if (!first) return null;
      const name = opt(c, "name");
      if (name?.re !== undefined) return `role=${first}[name=/${name.re}/]`;
      return name?.s !== undefined ? `role=${first}[name=${quote(name.s)}${exact ? "s" : "i"}]` : `role=${first}`;
    }
    case "getByText": return first !== undefined ? `text=${exact ? quote(first) : first}` : null;
    case "getByLabel": return first !== undefined ? `internal:label=${quote(first)}${exact ? "s" : "i"}` : null;
    case "getByPlaceholder": return first !== undefined ? attr("placeholder", first) : null;
    case "getByTestId": return first !== undefined ? attr("data-testid", first) : null;
    case "getByAltText": return first !== undefined ? attr("alt", first) : null;
    case "getByTitle": return first !== undefined ? attr("title", first) : null;
    case "first": return "nth=0";
    case "last": return "nth=-1";
    case "nth": return c.args[0]?.n !== undefined ? `nth=${c.args[0].n}` : null;
    default: return null;
  }
}

// A selector as words for a step's name: role=button[name="Pay"i] -> Pay, [placeholder="Email"] -> Email.
function friendly(sel: string): string {
  const last = sel.split(" >> ").filter((p) => !p.startsWith("nth=")).pop() ?? sel;
  const m = /\[name=("(?:[^"\\]|\\.)*")[is]?\]$/.exec(last) ?? /^internal:label=("(?:[^"\\]|\\.)*")[is]?$/.exec(last)
    ?? /\[(?:placeholder|data-testid|alt|title|aria-label)=("(?:[^"\\]|\\.)*")\]$/.exec(last) ?? /^text=("(?:[^"\\]|\\.)*")$/.exec(last);
  if (m) { try { return short(JSON.parse(m[1])); } catch { /* not JSON-quoted */ } }
  const t = /^text=(.+)$/.exec(last);
  return short(t ? t[1] : last);
}

const ACTIONS = new Set(["click", "dblclick", "fill", "type", "pressSequentially", "press", "selectOption", "check", "uncheck", "hover", "setChecked"]);

// A chain such as page.getByRole(...).nth(1) -> its selector parts (page., frame. heads dropped).
function locatorOf(chain: Call[]): string | null {
  const parts: string[] = [];
  for (const c of chain) {
    if (c.name === "page" || c.name === "frame" || camel(c.name) === "mainFrame") continue;
    const s = selectorOf(c);
    if (s === null) return null;
    parts.push(s);
  }
  return parts.length ? parts.join(" >> ") : null;
}

function stepOf(chain: Call[]): BrowserStep | BrowserStep[] | null {
  const head = chain[0]?.name;
  // expect(locator).toBeVisible() / toHaveText(...) / toContainText(...), expect(page).toHaveURL(...)
  if (head === "expect") {
    const target = chain[0].args[0]?.x, check = chain[chain.length - 1];
    if (!target || chain.length < 2) return null;
    const m = camel(check.name), arg = check.args[0];
    if (target.length === 1 && target[0].name === "page") {
      if (m.toLowerCase() === "tohaveurl" && arg?.s) return { name: `Check the URL has ${short(arg.s, 30)}`, action: "assert_url", value: arg.s };
      const plain = arg?.re?.replace(/\\([./?=&-])/g, "$1");
      if (m.toLowerCase() === "tohaveurl" && plain && /^[\w\-./:?=&]+$/.test(plain)) {
        const v = plain;
        return { name: `Check the URL has ${short(v, 30)}`, action: "assert_url", value: v };
      }
      if (m === "toHaveTitle") return null;
      return null;
    }
    const sel = locatorOf(target);
    if (!sel) return null;
    if (m === "toBeVisible") {
      const t = /^text=("?)(.*)\1$/.exec(sel);
      return t ? { name: `Check "${short(t[2], 30)}" is shown`, action: "assert_text", text: t[2] } : { name: `Check ${friendly(sel)} is shown`, action: "assert_element", selector: sel };
    }
    if ((m === "toHaveText" || m === "toContainText") && arg?.s) return { name: `Check "${short(arg.s, 30)}" is shown`, action: "assert_text", text: arg.s, selector: sel };
    return null;
  }
  // page.goto(url)
  if (head === "page" && chain.length === 2 && chain[1].name === "goto" && chain[1].args[0]?.s)
    return { name: `Open ${hostOf(chain[1].args[0].s)}`, action: "navigate", url: chain[1].args[0].s };
  // page.keyboard.press(key)
  if (head === "page" && chain[1]?.name === "keyboard" && camel(chain[2]?.name ?? "") === "press" && chain[2].args[0]?.s)
    return { name: `Press ${chain[2].args[0].s}`, action: "press", key: chain[2].args[0].s };
  if (head === "page" && chain[1]?.name === "waitForTimeout" && chain[1].args[0]?.n) {
    const ms = Math.min(10_000, Math.max(1, Math.round(chain[1].args[0].n)));
    return { name: `Wait ${ms} ms`, action: "wait", ms };
  }
  // page.<locator>.<action>(...)
  const act = chain[chain.length - 1], verb = camel(act.name);
  if (head !== "page" || !ACTIONS.has(verb)) return null;
  const sel = locatorOf(chain.slice(0, -1));
  if (!sel) return null;
  const label = friendly(sel);
  const v = act.args[0];
  switch (verb) {
    case "click": case "dblclick": case "check": case "uncheck": case "setChecked":
      return { name: `Click ${label}`, action: "click", selector: sel };
    case "hover": return { name: `Hover ${label}`, action: "hover", selector: sel };
    case "fill": case "type": case "pressSequentially":
      return v?.s !== undefined ? { name: `Type into ${label}`, action: "type", selector: sel, text: v.s } : null;
    case "press": return v?.s ? { name: `Press ${v.s}`, action: "press", key: v.s, selector: sel } : null;
    case "selectOption": {
      const val = v?.s ?? v?.o?.value?.s ?? v?.o?.label?.s;
      return val ? { name: `Choose ${short(val, 30)} in ${label}`, action: "select", selector: sel, value: val } : null;
    }
  }
  return null;
}

// Lines that set things up rather than act (imports, test(...) wrappers, browser launch, closing braces).
const SETUP = /^(?:import\b|from\b|const\s*\{|test\(|test\.|\}\);?$|\}\)$|\}$|def\b|with\b|async\s+def\b|browser\b|context\b|page\s*=|const\s+(?:browser|context|page)\b|await\s+(?:browser|context)\.|(?:browser|context)\.|run\(|if\s+__name__|\(async\s*\(\)|\}\)\(\);?$|#|\/\/|playwright\b|return\b|$)/;

export function fromPlaywright(script: string): Converted {
  const steps: BrowserStep[] = [], skipped: string[] = [];
  for (const raw of script.split(/\r?\n/)) {
    const line = raw.trim().replace(/^await\s+/, "");
    if (SETUP.test(line)) continue;
    const chain = parseChain(line);
    const step = chain ? stepOf(chain) : null;
    if (!step) { skipped.push(raw.trim()); continue; }
    steps.push(...(Array.isArray(step) ? step : [step]));
  }
  if (steps.length && steps[0].action !== "navigate") skipped.unshift("(the script doesn't start with page.goto: add a first step that opens a page)");
  return finish(steps, [], skipped);
}
