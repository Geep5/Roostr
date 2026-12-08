// Roostr Pass inside a page an agent works in (control.js injects it into the
// extension's isolated world - the page's own scripts never see it). It reads
// what a person would see: the visible text and everything that can be
// clicked, typed into or chosen, each numbered (`ref`) for the agent's next
// action; the numbers stay valid until the next snapshot. Besides real
// controls that is anything a person would take for clickable: an onclick or
// a tabindex, a pointer cursor, or a click listener control.js found through
// Chrome's debugger (marked `data-roostr-click` just before the snapshot).
// Password and card fields show only whether they are filled - their values
// never leave the page. A classic script so it can be injected as a file;
// `globalThis.__roostrPage` is its interface.

(() => {
  if (globalThis.__roostrPage) return;

  const ROLES = ["button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "switch", "combobox", "textbox", "searchbox", "slider", "treeitem"];
  /** Real controls: listed as what they are. */
  const NATIVE = ["a[href]", "button", 'input:not([type="hidden"])', "select", "textarea", "summary", '[contenteditable=""]', '[contenteditable="true"]', ...ROLES.map((r) => `[role="${r}"]`)].join(",");
  /** Marked clickable by the page itself, or by control.js (a click listener). */
  const MARKED = '[onclick],[tabindex]:not([tabindex="-1"]),[data-roostr-click]';
  const MARK = "data-roostr-click";

  const INPUT_ROLES = { checkbox: "checkbox", radio: "radio", submit: "button", button: "button", reset: "button", image: "button", range: "slider", password: "password" };

  /** An element's role as the agent reads it: its ARIA role, else what its tag means. */
  function roleOf(tag, type, role, editable) {
    if (role) return role.split(/\s+/)[0];
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea" || editable) return "textbox";
    if (tag === "input") return INPUT_ROLES[type] ?? "textbox";
    return "clickable";
  }

  /** Whitespace collapsed. */
  function norm(text) {
    return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
  }

  /** The first of `candidates` with words, whitespace collapsed, at most 100 characters. */
  function labelOf(candidates) {
    for (const c of candidates) {
      const text = norm(c);
      if (text) return text.length > 100 ? `${text.slice(0, 99)}…` : text;
    }
    return "";
  }

  /** A field whose value is a secret: shown only as filled or empty. */
  function secretField(type, autocomplete) {
    return type === "password" || /\b(cc-number|cc-csc|cc-exp|one-time-code|current-password|new-password)\b/.test(autocomplete || "");
  }

  /** Page text for the agent: lines trimmed, runs of blank lines collapsed, at most `limit` characters. */
  function tidyText(text, limit) {
    const out = (text || "")
      .split("\n")
      .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return out.length > limit ? out.slice(0, limit) : out;
  }

  /**
   * Whether an element that is no real control counts as one: marked (onclick, tabindex, a
   * click listener) or showing a pointer cursor - unless a real control around it is what gets
   * listed, or it only carries on its parent's pointer (cursor is inherited): the outermost of a
   * pointer chain stands for it when it reads the same, or the child has no words of its own.
   */
  function clickable({ marked, pointer, insideControl, parentPointer, sameTextAsParent, hasLabel }) {
    if (insideControl) return false;
    if (marked) return true;
    if (!pointer) return false;
    return !(parentPointer && (sameTextAsParent || !hasLabel));
  }

  const refs = new Map();

  function shown(el, style) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) !== 0 && !el.closest('[aria-hidden="true"]');
  }

  /** Every element under `root`, open shadow roots included. */
  function everything(root, out) {
    for (const el of root.querySelectorAll("*")) {
      out.push(el);
      if (el.shadowRoot) everything(el.shadowRoot, out);
    }
    return out;
  }

  function nameOf(el) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const byId = (el.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => (id ? el.getRootNode().getElementById?.(id)?.innerText ?? document.getElementById(id)?.innerText ?? "" : ""))
      .join(" ");
    const labels = el.labels ? [...el.labels].map((l) => l.innerText).join(" ") : "";
    const buttonValue = tag === "input" && ["submit", "button", "reset"].includes(type) ? el.value : "";
    const field = tag === "input" || tag === "textarea" || tag === "select";
    return labelOf([el.getAttribute("aria-label"), byId, labels, buttonValue, field ? "" : el.innerText, el.getAttribute("title"), el.getAttribute("placeholder"), el.getAttribute("alt"), el.querySelector?.("img[alt]")?.getAttribute("alt"), el.getAttribute("name")]);
  }

  function describe(el, ref) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const editable = el.isContentEditable && tag !== "input" && tag !== "textarea";
    const role = roleOf(tag, type, el.getAttribute("role"), editable);
    const out = { ref, role, label: nameOf(el) };
    if (tag === "select") out.value = labelOf([el.selectedOptions?.[0]?.text]);
    else if (tag === "textarea" || (tag === "input" && !INPUT_ROLES[type]) || role === "password") out.value = secretField(type, el.getAttribute("autocomplete")) ? (el.value ? "(filled)" : "") : labelOf([el.value]);
    else if (editable) out.value = labelOf([el.innerText]);
    if (tag === "a" && el.href && !el.href.startsWith("javascript:")) out.href = el.href;
    if (type === "checkbox" || type === "radio") out.checked = el.checked;
    else if (el.getAttribute("aria-checked")) out.checked = el.getAttribute("aria-checked") === "true";
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.disabled = true;
    return out;
  }

  /** Everything clickable on the page, visible, in document order; the click marks are cleared. */
  function clickables() {
    const out = [];
    for (const el of everything(document, [])) {
      const marked = el.hasAttribute(MARK);
      if (marked) el.removeAttribute(MARK);
      const style = getComputedStyle(el);
      if (!shown(el, style)) continue;
      if (el.matches(NATIVE)) {
        out.push(el);
        continue;
      }
      const pointer = style.cursor === "pointer";
      if (!pointer && !marked && !el.matches(MARKED)) continue;
      const parent = el.parentElement;
      const parentPointer = !!parent && getComputedStyle(parent).cursor === "pointer";
      const ok = clickable({
        marked: marked || el.matches(MARKED),
        pointer,
        insideControl: !!parent?.closest(NATIVE),
        parentPointer,
        sameTextAsParent: parentPointer && norm(parent.innerText) === norm(el.innerText),
        hasLabel: !!nameOf(el),
      });
      if (ok) out.push(el);
    }
    return out;
  }

  /** What a person would click to act on `el`: the nearest clickable around it (or itself). */
  function target(el, listed) {
    for (let at = el; at; at = at.parentElement) if (listed.has(at)) return at;
    return el;
  }

  /** The middle of `el`, scrolled into view. */
  function middle(el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
  }

  /** Whether `el` is what a click at its middle reaches (nothing covers it), when it is in view. */
  function onTop(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
    const hit = document.elementFromPoint(x, y);
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  }

  /**
   * Which of `labels` (each an element's words) `query` means: the exact ones, else the ones
   * equal but for case, else the ones containing it (any case). Indexes into `labels`.
   */
  function textMatches(labels, query) {
    const q = norm(query);
    const lower = q.toLowerCase();
    if (!q) return [];
    for (const test of [(l) => l === q, (l) => l.toLowerCase() === lower, (l) => l.toLowerCase().includes(lower)]) {
      const hits = labels.flatMap((l, i) => (l && test(l) ? [i] : []));
      if (hits.length) return hits;
    }
    return [];
  }

  function element(ref) {
    const el = refs.get(ref);
    if (!el || !el.isConnected) return { error: `Element ${ref} isn't on the page any more - take a snapshot and use its numbers.`, code: "gone" };
    return { el };
  }

  globalThis.__roostrPage = {
    roleOf,
    labelOf,
    secretField,
    tidyText,
    clickable,
    textMatches,

    /** The page as the agent reads it; numbers its controls afresh. */
    snapshot(maxElements, maxText) {
      refs.clear();
      const elements = [];
      let more = 0;
      for (const el of clickables()) {
        if (elements.length >= maxElements) {
          more++;
          continue;
        }
        const ref = elements.length + 1;
        refs.set(ref, el);
        elements.push(describe(el, ref));
      }
      return { title: document.title, url: location.href, text: tidyText(document.body?.innerText ?? "", maxText), elements, more };
    },

    /** The middle of element `ref` in the viewport, scrolled into view: where a click lands. */
    point(ref) {
      const found = element(ref);
      return found.error ? found : middle(found.el);
    },

    /**
     * Where a click on the visible thing reading `query` lands: exact words first, then the same
     * words in any case, then words containing it; what covers others (an open dialog) wins.
     * More than one: the candidates, to pick by ref or coordinates.
     */
    findText(query) {
      const listed = new Set(clickables());
      const all = everything(document, []).filter((el) => {
        // A big container's words are its children's: the child that reads so is the match.
        if (el.textContent.length > 400 && !el.getAttribute("aria-label")) return false;
        return shown(el, getComputedStyle(el));
      });
      const hits = textMatches(
        all.map((el) => nameOf(el)),
        query,
      ).map((i) => target(all[i], listed));
      // One per thing to click: outer matches holding an inner one give way to it.
      let found = [...new Set(hits)];
      found = found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
      const top = found.filter((el) => onTop(el) === true);
      const pick = top.length ? top : found.filter((el) => onTop(el) === null);
      if (pick.length === 1) return { ...middle(pick[0]), label: nameOf(pick[0]) };
      if (pick.length === 0) return { error: `Nothing visible reads "${norm(query)}" - take a snapshot or a screenshot.`, code: "gone" };
      const listing = pick.slice(0, 8).map((el) => {
        const r = el.getBoundingClientRect();
        return `"${nameOf(el)}" (${describe(el, 0).role} at x ${Math.round(r.left + r.width / 2)}, y ${Math.round(r.top + r.height / 2)})`;
      });
      return { error: `${pick.length} things read "${norm(query)}": ${listing.join("; ")}. Click one by its ref from a snapshot, or by x and y.` };
    },

    /** What is at viewport point (x, y): its role and words. */
    at(x, y) {
      const hit = document.elementFromPoint(x, y);
      if (!hit) return { label: "", role: "" };
      const listed = new Set(clickables());
      const el = target(hit, listed);
      return { label: nameOf(el), role: describe(el, 0).role };
    },

    /** Whether the page shows `text` (any case). */
    hasText(text) {
      return norm(document.body?.innerText ?? "").toLowerCase().includes(norm(text).toLowerCase());
    },

    /** The viewport's size in CSS pixels: what screenshots are scaled to, so their x and y are click's. */
    viewport() {
      return { width: innerWidth, height: innerHeight };
    },

    /** Focus element `ref` with its contents selected, so typed text replaces them. */
    focus(ref) {
      const found = element(ref);
      if (found.error) return found;
      const el = found.el;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      el.focus();
      if (typeof el.select === "function") el.select();
      else if (el.isContentEditable) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return { ok: true };
    },

    /** Choose the option of select `ref` whose text or value is `value`. */
    choose(ref, value) {
      const found = element(ref);
      if (found.error) return found;
      const el = found.el;
      if (el.tagName.toLowerCase() !== "select") return { error: `Element ${ref} isn't a list to select from - click it instead.` };
      const want = String(value).trim().toLowerCase();
      const option = [...el.options].find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want);
      if (!option) return { error: `No option "${value}" - the options are: ${[...el.options].map((o) => o.text.trim()).join(", ").slice(0, 500)}` };
      el.value = option.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    },

    /** Scroll to element `ref`, or a screen up or down. */
    scroll(direction, ref) {
      if (ref !== undefined) {
        const found = element(ref);
        if (found.error) return found;
        found.el.scrollIntoView({ block: "center", behavior: "instant" });
      } else window.scrollBy({ top: (direction === "up" ? -0.8 : 0.8) * innerHeight, behavior: "instant" });
      return { ok: true };
    },
  };
})();
