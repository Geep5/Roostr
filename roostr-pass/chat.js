// The side panel chat's pieces that need no Chrome (sidepanel.js draws them;
// harness/src/pass-extension.test.ts tests them): Markdown basics for
// replies, @-mention typing as the app's composer does it, the "About this
// page" line, and the live progress line.

/** Inline Markdown: **bold**, *italic*, `code`, [text](url), bare links, and @Agent mentions of `names`. */
export function inline(text, names = []) {
  const out = [];
  const mention = names.length ? names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).sort((a, b) => b.length - a.length).join("|") : "";
  const pattern = new RegExp(
    [String.raw`\*\*([^*]+)\*\*`, String.raw`\*([^*\s][^*]*)\*`, "`([^`]+)`", String.raw`\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)`, String.raw`(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])`, ...(mention ? [`@(${mention})(?![\\w])`] : [])].join("|"),
    "gi",
  );
  let at = 0;
  for (const m of text.matchAll(pattern)) {
    if (m.index > at) out.push({ t: "text", text: text.slice(at, m.index) });
    if (m[1] !== undefined) out.push({ t: "b", text: m[1] });
    else if (m[2] !== undefined) out.push({ t: "i", text: m[2] });
    else if (m[3] !== undefined) out.push({ t: "code", text: m[3] });
    else if (m[4] !== undefined) out.push({ t: "link", text: m[4], href: m[5] });
    else if (m[6] !== undefined) out.push({ t: "link", text: m[6], href: m[6] });
    else out.push({ t: "mention", text: `@${m[7]}` });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push({ t: "text", text: text.slice(at) });
  return out;
}

/** A message as blocks: paragraphs, bullet and numbered lists, fenced code. */
export function blocks(text, names = []) {
  const out = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let para = [];
  const flush = () => {
    if (para.length) out.push({ type: "p", inline: inline(para.join("\n"), names) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith("```")) {
      flush();
      const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i]);
      out.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const item = /^\s*(?:([-*•])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const type = item[1] ? "ul" : "ol";
      const last = out[out.length - 1];
      const list = last?.type === type && last.open ? last : { type, open: true, items: [] };
      if (list !== last) out.push(list);
      list.items.push(inline(item[3], names));
      continue;
    }
    const last = out[out.length - 1];
    if (last && last.open) last.open = false;
    if (line.trim() === "") flush();
    else para.push(line);
  }
  flush();
  for (const b of out) delete b.open;
  return out;
}

/** The `@name` being typed at `caret`, as the app's composer finds it: from an @ at a word start, no newline after it. */
export function mentionQuery(text, caret) {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0 || (at > 0 && !/\s/.test(before[at - 1]))) return null;
  const query = before.slice(at + 1);
  if (query.includes("\n") || query.length > 40) return null;
  return { start: at, query };
}

/** The agents a typed `@query` may mean, best first, at most 8. */
export function matchAgents(agents, query) {
  const q = query.trim().toLowerCase();
  return agents
    .filter((a) => !q || a.name.toLowerCase().includes(q))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)))
    .slice(0, 8);
}

/** The draft with the `@query` at `start..caret` replaced by `@Name `, and where the caret goes. */
export function insertMention(text, start, caret, name) {
  const rest = text.slice(caret);
  const after = rest.startsWith(" ") ? rest : ` ${rest}`;
  const label = `@${name}`;
  return { text: `${text.slice(0, start)}${label}${after}`, caret: start + label.length + 1 };
}

/**
 * How a space's icon draws: its picture (a data: or https image), its emoji,
 * or its name's first letter on a tile - as the app's left rail does. A
 * picture is never written out as text.
 */
export function spaceIcon(space) {
  const icon = (space?.icon ?? "").trim();
  if (/^data:image\/[\w.+-]+;base64,/i.test(icon) || /^https:\/\//i.test(icon)) return { kind: "image", src: icon };
  if (icon && !/^[\w+/=:;.,-]{24,}$/.test(icon)) return { kind: "emoji", text: icon };
  const letter = [...(space?.name ?? "").trim()][0] ?? "?";
  return { kind: "letter", text: letter.toUpperCase() };
}

/** What "About this page" sends with a message, beside its words: the tab's title and address - never its content. "" for pages that aren't websites. */
export function aboutPage(tab) {
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) return "";
  const title = (tab.title || "").replace(/\s+/g, " ").trim();
  return `About this page: ${title ? `${title} - ` : ""}${tab.url}`;
}

/**
 * A person's message as the chat shows it: their words. Messages the side panel posted before
 * 1.3.3 carried their tag and page in the text ("@Agent (About this page: …)\nwords"): both
 * are left out here.
 */
export function displayText(text, agentName) {
  let out = text;
  if (agentName && out.startsWith(`@${agentName}`) && /^\s/.test(out.slice(agentName.length + 1) || " ")) out = out.slice(agentName.length + 1).trimStart();
  return out.replace(/^\(About this page: [^\n]*\)\n?/, "").trimStart();
}

/** Live progress per run, folded from the harness's live events; null removes the run (done or error). */
export function foldLive(runs, live) {
  const next = new Map(runs);
  if (live.kind === "done" || live.kind === "error") {
    next.delete(live.run);
    return next;
  }
  const run = next.get(live.run) ?? { agent: live.agent, step: "", thinking: false, writing: false };
  if (live.kind === "step") next.set(live.run, { ...run, step: live.text, thinking: false, writing: false });
  else if (live.kind === "thinking") next.set(live.run, { ...run, thinking: true });
  else if (live.kind === "text") next.set(live.run, { ...run, writing: true });
  return next;
}

/** One run's live line: "<Agent> - <what it is doing>". */
export function liveLine(run, name) {
  const doing = run.writing ? "writing…" : run.step ? `${run.step}…` : "thinking…";
  return `${name} - ${doing}`;
}
