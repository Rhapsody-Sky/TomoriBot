window.TomoriDialogue = (escapeHtml, spoilerLabel) => {
  const tags = { "**": "strong", "*": "em", _: "em", __: "u", "~~": "s" };
  const markers = new RegExp(
    [
      /\\[\\*_`~|#>[\]()\-+.!]/,
      /``([^\n]+?)``|`([^`\n]+)`/,
      /\[([^\]\n[]+)\]\((https?:\/\/(?:[^\s()<>]|\([^\s()<>]*\))+)\)/,
      /<(https?:\/\/[^\s<>]+)>|https?:\/\/[^\s<>|*`]+/,
      /\*{1,3}|_{1,3}|~~|\|\|/,
    ]
      .map((pattern) => pattern.source)
      .join("|"),
    "gi",
  );

  function link(raw, label) {
    try {
      const url = new URL(raw);
      if (url.username || url.password || !["https:", "http:"].includes(url.protocol)) return null;
      const href = escapeHtml(url.href);
      return `<a href="${href}" title="${href}" target="_blank" rel="noopener noreferrer nofollow">${label}</a>`;
    } catch {
      return null;
    }
  }

  function inline(text, inLink = false) {
    const parts = [];
    const open = [];
    let cursor = 0;
    for (const match of text.matchAll(markers)) {
      const [token, doubleCode, code, label, href, enclosed] = match;
      parts.push(escapeHtml(text.slice(cursor, match.index)));
      cursor = match.index + token.length;
      if (token.startsWith("\\")) parts.push(escapeHtml(token.slice(1)));
      else if (doubleCode || code) parts.push(`<code>${escapeHtml(doubleCode || code)}</code>`);
      else if (href || enclosed || /^https?:/i.test(token)) {
        const raw = href || enclosed || token.replace(/[.,!?:;]+$/, "");
        const tail = href || enclosed ? "" : escapeHtml(token.slice(raw.length));
        const anchor = !inLink && link(raw, label ? inline(label, true) : escapeHtml(raw));
        parts.push(anchor ? anchor + tail : escapeHtml(token));
      } else {
        const previous = text[match.index - 1] || " ";
        const next = text[cursor] || " ";
        if (
          (token.startsWith("_") && /[\p{L}\p{N}]/u.test(previous) && /[\p{L}\p{N}]/u.test(next)) ||
          (token === "||" && inLink)
        ) {
          parts.push(token);
          continue;
        }
        let rest = token;
        while (rest) {
          const last = open.at(-1);
          if (last && rest.startsWith(last.mark) && (last.mark === "||" || /\S/.test(previous))) {
            open.pop();
            if (last.mark === "||") {
              parts[last.index] = "<span data-dialogue-spoiler><span inert>";
              parts.push(`</span><button type="button" aria-label="${escapeHtml(spoilerLabel)}"></button></span>`);
            } else {
              parts[last.index] = `<${tags[last.mark]}>`;
              parts.push(`</${tags[last.mark]}>`);
            }
            rest = rest.slice(last.mark.length);
          } else {
            const mark = rest.slice(0, 2);
            if (mark === "||" || /\S/.test(next)) open.push({ mark, index: parts.length });
            parts.push(mark);
            rest = rest.slice(mark.length);
          }
        }
      }
    }
    parts.push(escapeHtml(text.slice(cursor)));
    return parts.join("");
  }

  const item = /^( {0,12})(?:[-*]|(\d{1,9})\.)[ \t]+(.+)$/;
  function blocks(text, quoted = false) {
    const lines = text.split("\n");
    const parts = [];
    let i = 0;
    function list(first) {
      const indent = first[1].length;
      const type = first[2] ? "ol" : "ul";
      const start = first[2] && first[2] !== "1" ? ` start="${first[2]}"` : "";
      let html = `<${type}${start}>`;
      while (i < lines.length) {
        const entry = lines[i].match(item);
        if (!entry || entry[1].length !== indent || Boolean(entry[2]) !== Boolean(first[2])) break;
        i++;
        html += `<li>${inline(entry[3])}`;
        let child = lines[i]?.match(item);
        while (child && child[1].length >= indent + 2) {
          html += list(child);
          child = lines[i]?.match(item);
        }
        html += "</li>";
      }
      return `${html}</${type}>`;
    }

    while (i < lines.length) {
      const line = lines[i];
      const heading = line.match(/^(#{1,3}|-#)[ \t]+(.+)$/);
      const entry = line.match(item);
      if (heading) {
        const tag = heading[1] === "-#" ? "small" : `h${heading[1].length}`;
        parts.push(`<${tag}>${inline(heading[2])}</${tag}>`);
        i++;
      } else if (entry) {
        parts.push(list(entry));
      } else if (!quoted && /^>{3}[ \t]/.test(line)) {
        parts.push(`<blockquote>${blocks(lines.slice(i).join("\n").slice(4), true)}</blockquote>`);
        break;
      } else if (!quoted && /^>[ \t]/.test(line)) {
        const quote = [];
        while (i < lines.length && /^>[ \t]/.test(lines[i])) quote.push(lines[i++].slice(2));
        parts.push(`<blockquote>${blocks(quote.join("\n"), true)}</blockquote>`);
      } else {
        const start = i++;
        while (i < lines.length && !item.test(lines[i]) && !/^(?:#{1,3}|-#|>|>>>)[ \t]/.test(lines[i])) i++;
        parts.push(inline(lines.slice(start, i).join("\n")));
      }
    }
    return parts.join("");
  }

  return (text) => {
    const content = text.replaceAll("\r\n", "\n");
    let html = "";
    let cursor = 0;
    for (const match of content.matchAll(/(?<!\\)```(?:[\w+-]*\n)?([\s\S]*?)```/g)) {
      html += blocks(content.slice(cursor, match.index).replace(/\n$/, ""));
      html += `<pre><code>${escapeHtml(match[1].replace(/\n$/, ""))}</code></pre>`;
      cursor = match.index + match[0].length;
      if (content[cursor] === "\n") cursor++;
    }
    return html + blocks(content.slice(cursor));
  };
};
