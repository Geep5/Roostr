// Roostr Pass inside a page an agent works in (control.js injects it into the
// extension's isolated world - the page's own scripts never see it). It reads
// what a person would see: the visible text and the controls, each numbered
// (`ref`) for the agent's next action; the numbers stay valid until the next
// snapshot. Password and card fields show only whether they are filled -
// their values never leave the page. A classic script so it can be injected
// as a file; `globalThis.__roostrPage` is its interface.

(() => {
  if (globalThis.__roostrPage) return;

  /** What can be clicked, typed into or chosen. */
  const CONTROLS = [
    "a[href]",
    "button",
    'input:not([type="hidden"])',
    "select",
    "textarea",
    "summary",
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[tabindex="0"]',
    ...["button", "link", "checkbox", "radio", "tab", "menuitem", "menuitemcheckbox", "option", "switch", "combobox", "textbox", "searchbox", "slider", "treeitem"].map((r) => `[role="${r}"]`),
  ].join(",");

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

  /** The first of `candidates` with words, whitespace collapsed, at most 100 characters. */
  function labelOf(candidates) {
    for (const c of candidates) {
      const text = typeof c === "string" ? c.replace(/\s+/g, " ").trim() : "";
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

  const refs = new Map();

  function visible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) !== 0 && !el.closest('[aria-hidden="true"]');
  }

  /** Every control on the page, open shadow roots included, in document order per root. */
  function controls(root, out) {
    for (const el of root.querySelectorAll(CONTROLS)) out.push(el);
    for (const host of root.querySelectorAll("*")) if (host.shadowRoot) controls(host.shadowRoot, out);
    return out;
  }

  function describe(el, ref) {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const editable = el.isContentEditable && tag !== "input" && tag !== "textarea";
    const role = roleOf(tag, type, el.getAttribute("role"), editable);
    const byId = (el.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .map((id) => (id ? el.getRootNode().getElementById?.(id)?.innerText ?? document.getElementById(id)?.innerText ?? "" : ""))
      .join(" ");
    const labels = el.labels ? [...el.labels].map((l) => l.innerText).join(" ") : "";
    const buttonValue = tag === "input" && ["submit", "button", "reset"].includes(type) ? el.value : "";
    const field = tag === "input" || tag === "textarea" || tag === "select";
    const label = labelOf([el.getAttribute("aria-label"), byId, labels, buttonValue, field ? "" : el.innerText, el.getAttribute("title"), el.getAttribute("placeholder"), el.getAttribute("alt"), el.querySelector?.("img[alt]")?.getAttribute("alt"), el.getAttribute("name")]);
    const out = { ref, role, label };
    if (tag === "select") out.value = labelOf([el.selectedOptions?.[0]?.text]);
    else if (tag === "textarea" || (tag === "input" && !INPUT_ROLES[type]) || role === "password") out.value = secretField(type, el.getAttribute("autocomplete")) ? (el.value ? "(filled)" : "") : labelOf([el.value]);
    else if (editable) out.value = labelOf([el.innerText]);
    if (tag === "a" && el.href && !el.href.startsWith("javascript:")) out.href = el.href;
    if (type === "checkbox" || type === "radio") out.checked = el.checked;
    else if (el.getAttribute("aria-checked")) out.checked = el.getAttribute("aria-checked") === "true";
    if (el.disabled || el.getAttribute("aria-disabled") === "true") out.disabled = true;
    return out;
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

    /** The page as the agent reads it; numbers its controls afresh. */
    snapshot(maxElements, maxText) {
      refs.clear();
      const elements = [];
      let more = 0;
      for (const el of controls(document, [])) {
        if (!visible(el)) continue;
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
      if (found.error) return found;
      found.el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      const rect = found.el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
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
