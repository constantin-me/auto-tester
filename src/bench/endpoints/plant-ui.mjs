/**
 * Bugs a developer could make in the markup of a page. Only the template and its HTML: an edit in a
 * page's own script would need a browser to prove, and this set keeps only what is proved.
 */
const BOUND = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };
const EQ = { "===": "!==", "!==": "===", "==": "!=", "!=": "==" };

/** Script, style and comments blanked out, with every position kept. */
const markup = (src) => src.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->|<%#[\s\S]*?%>/gi, (m) => m.replace(/[^\n]/g, " "));

function lineIn(src) {
  const ends = [...src.matchAll(/\n/g)].map((m) => m.index);
  return (p) => { let a = 0, b = ends.length; while (a < b) { const m = (a + b) >> 1; if (ends[m] < p) a = m + 1; else b = m; } return a + 1; };
}

export function sites(file, src) {
  const text = markup(src);
  const out = [];
  const line = lineIn(src);
  const add = (kind, start, end, to) => out.push({ file, kind, start, end, text: to, line: line(start), last: line(Math.max(start, end - 1)) });
  const each = (re, f) => { for (const m of text.matchAll(re)) f(m, m.index); };

  // the code between <% and %>
  each(/<%[-=_]?([\s\S]*?)[-_]?%>/g, (m, at) => {
    const code = m[0];
    for (const c of code.matchAll(/\s(===|!==|==|!=|<=|>=|<|>|&&|\|\|)\s/g)) {
      const p = at + c.index + 1, o = c[1];
      if (EQ[o] && !/^\s*(undefined|null|['"]undefined)/.test(src.slice(p + o.length))) add("condition reversed", p, p + o.length, EQ[o]);
      if (BOUND[o]) add("off by one", p, p + o.length, BOUND[o]);
      if (o === "&&" || (o === "||" && !/^\s*(['"[{0]|)$/.test(src.slice(p + 2, p + 4)))) add("and/or mixed up", p, p + 2, o === "&&" ? "||" : "&&");
    }
    for (const c of code.matchAll(/\bif \((!?)([\w.]+)\)/g)) {
      const p = at + c.index + 4;
      if (c[1]) add("condition reversed", p, p + 1, "");
      else add("condition reversed", p, p, "!");
    }
    for (const c of code.matchAll(/([\w.]+) \? ([^?:<>]{1,60}) : ([^?:<>%]{1,60}?)(?=\s*(?:%>|\)))/g)) add("branches mixed up", at + c.index, at + c.index + c[0].length, `${c[1]} ? ${c[3]} : ${c[2]}`);
    for (const c of code.matchAll(/(?<![\w.'"#-])(\d+)(?![\w.'"%-])/g)) add("wrong number", at + c.index, at + c.index + c[1].length, c[1] === "0" ? "1" : String(Number(c[1]) - 1));
  });
  // texts and values taken from the wrong place: another name used in the same file
  const swap = (kind, re) => {
    const found = [...text.matchAll(re)];
    const names = [...new Set(found.map((m) => m[2]))];
    for (const m of found) {
      const other = names[(names.indexOf(m[2]) + 1) % names.length];
      if (other !== m[2]) add(kind, m.index + m[1].length, m.index + m[1].length + m[2].length, other);
    }
  };
  swap("wrong text", /(\bt\(['"])([\w.]+)(?=['"])/g);
  swap("wrong value", /(<%[-=]\s*(?:item|album|user|member|u|m|c|col|collection|f|field|log|stats?)\.)(\w+)(?=\s*%>)/g);

  each(/\bhref="([^"#]*\/[^"]*)"/g, (m, at) => {
    const q = m[1].lastIndexOf("?"), a = m[1].lastIndexOf("/");
    if (/^https?:|\.css|\.png|\.ico/.test(m[1])) return;
    const cut = q > 0 && !m[1].slice(q).includes("%>") ? q : a;
    if (cut > 0 && (m[1].slice(0, cut).match(/<%/g) ?? []).length === (m[1].slice(0, cut).match(/%>/g) ?? []).length) add("wrong link", at + 6 + cut, at + 6 + m[1].length, "");
  });
  each(/<(?:input|select|textarea)\b[^>]*?\sname="([\w-]+)"/g, (m, at) => {
    const p = at + m[0].length - 1 - m[1].length;
    add("form field renamed", p, p + m[1].length, m[1].endsWith("s") ? m[1].slice(0, -1) : `${m[1]}s`);
  });
  each(/ (required|disabled|readonly|checked|multiple|maxlength="\d+"|min="\d+"|max="\d+"|method="POST"|enctype="[^"]+"|value="<%=[^%]*%>")(?=[\s>/])/gi, (m, at) => add("attribute lost", at, at + m[0].length, ""));
  // one whole line: a link, a button, a field, an included part
  each(/^[ \t]*(?:<(a|button|label|option|span|p|h\d|td|th|li)\b[^\n]*<\/\1>|<input\b[^\n]*>|<%-\s*include\([^\n]*%>)[ \t]*\n/gm, (m, at) => {
    const n = (re) => (m[0].match(re) ?? []).length;
    if (n(/<%/g) === n(/%>/g) && n(/\{\s*-?%>/g) === n(/<%-?\s*\}/g)) add("element lost", at, at + m[0].length, "");
  });
  return out;
}

/** The same page written another way. */
export function harmless(file, src) {
  const text = markup(src);
  const out = [];
  const line = lineIn(src);
  const add = (kind, start, end, to) => out.push({ file, kind, start, end, text: to, line: line(start) });
  for (const m of text.matchAll(/<%[-=]?\s*(?:if \()?([\w.]+) (===|!==) ('[^']*'|"[^"]*")/g)) {
    const p = m.index + m[0].length - `${m[1]} ${m[2]} ${m[3]}`.length;
    add("sides swapped", p, m.index + m[0].length, `${m[3]} ${m[2]} ${m[1]}`);
  }
  for (const m of text.matchAll(/<%= ([\w.]+) \? ('[^']*') : ('[^']*') %>/g)) add("branches swapped", m.index, m.index + m[0].length, `<%= !${m[1]} ? ${m[3]} : ${m[2]} %>`);
  return out;
}
