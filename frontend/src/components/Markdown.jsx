import { useState } from "react";

// Turns the model's Markdown into page elements: headings, lists, tables,
// highlights, code, and SQL shown as its own "Query" card.

export function CopyButton({ text, label = "Copy" }) {
  const [done, setDone] = useState(false);
  const copy = (e) => {
    e.preventDefault(); // inside a <summary>, do not fold the card
    navigator.clipboard?.writeText(text).then(() => {
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    });
  };
  return (
    <button type="button" className="mini" onClick={copy}>
      {done ? "Copied" : label}
    </button>
  );
}

// ---------------------------------------------------------------- SQL colours

const SQL_KEYWORDS = new Set(
  (
    "select from where and or not in is null like between as join left right inner outer full cross on " +
    "group by order having limit offset insert into values update set delete distinct case when then else end " +
    "union all exists asc desc create table with returning collate escape"
  ).split(" ")
);

function highlightSql(sql) {
  const out = [];
  const re = /(--[^\n]*)|('(?:[^']|'')*'?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_]\w*)/g;
  let last = 0;
  let m;
  while ((m = re.exec(sql))) {
    if (m.index > last) out.push(sql.slice(last, m.index));
    const key = m.index;
    if (m[1]) out.push(<span key={key} className="sql-com">{m[1]}</span>);
    else if (m[2]) out.push(<span key={key} className="sql-str">{m[2]}</span>);
    else if (m[3]) out.push(<span key={key} className="sql-num">{m[3]}</span>);
    else if (SQL_KEYWORDS.has(m[4].toLowerCase())) out.push(<span key={key} className="sql-kw">{m[4]}</span>);
    else if (/^\s*\(/.test(sql.slice(re.lastIndex))) out.push(<span key={key} className="sql-fn">{m[4]}</span>);
    else out.push(m[4]);
    last = re.lastIndex;
  }
  if (last < sql.length) out.push(sql.slice(last));
  return out;
}

// A database query, shown apart from the answer. Blue reads data, amber changes it.
export function QueryBlock({ sql, meta, closed = false }) {
  const firstWord = sql.replace(/--[^\n]*\n?/g, "").trim().split(/\s+/)[0]?.toLowerCase();
  const writes = ["insert", "update", "delete"].includes(firstWord);
  return (
    <details className={writes ? "query write" : "query read"} open={!closed}>
      <summary>
        <span className="caret">▸</span>
        <span className="query-title">Query</span>
        <span className={writes ? "badge write" : "badge current"}>{writes ? "Changes data" : "Reads data"}</span>
        {meta && <span className="muted">{meta}</span>}
        <span className="spacer" />
        <CopyButton text={sql} />
      </summary>
      <pre>
        <code>{highlightSql(sql)}</code>
      </pre>
    </details>
  );
}

function CodeBlock({ lang, code }) {
  return (
    <div className="code">
      <div className="code-head">
        <span>{lang || "text"}</span>
        <CopyButton text={code} />
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------- inline text

// `code`, **bold**, ==highlight==, [link](https://...), *italic*
const INLINE =
  /(`[^`\n]+`)|(\*\*(?=\S)[^\n]+?(?<=\S)\*\*)|(==(?=\S)[^=\n]+?==)|(\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\))|(\*(?=\S)[^*\n]+?(?<=\S)\*)/g;

export function inline(text, keyBase = "") {
  const out = [];
  const re = new RegExp(INLINE.source, "g");
  let last = 0;
  let n = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const key = `${keyBase}${n++}`;
    if (m[1]) out.push(<code key={key}>{tok.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={key}>{inline(tok.slice(2, -2), `${key}-`)}</strong>);
    else if (m[3]) out.push(<mark key={key}>{inline(tok.slice(2, -2), `${key}-`)}</mark>);
    else if (m[4])
      out.push(
        <a key={key} href={m[5]} target="_blank" rel="noreferrer">
          {tok.slice(1, tok.indexOf("]("))}
        </a>
      );
    else out.push(<em key={key}>{inline(tok.slice(1, -1), `${key}-`)}</em>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---------------------------------------------------------------- tables

const STATUS_BADGES = ["graduated", "current", "unknown"];

// Values straight from the database are shown as they are (`plain`): a name containing "*" must
// not turn into formatting. Only web addresses are made clickable.
const asIs = (value) =>
  /^https?:\/\/\S+$/.test(value) ? (
    <a href={value} target="_blank" rel="noreferrer">
      {value.replace(/^https?:\/\/(www\.)?/, "")}
    </a>
  ) : (
    value
  );

export function DataTable({ columns, rows, plain = false }) {
  return (
    <div className="table-wrap md-table">
      <table>
        <thead>
          <tr>
            {columns.map((c, i) => (
              <th key={i}>{plain ? c : inline(c)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => {
                const value = String(cell);
                return (
                  <td key={c}>
                    {STATUS_BADGES.includes(value.toLowerCase()) ? (
                      <span className={`badge ${value.toLowerCase()}`}>{value}</span>
                    ) : (
                      plain ? asIs(value) : inline(value)
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- blocks

// A numbered item has a short number: "2024. was a good year" is a sentence, not item 2024.
const LIST_ITEM = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const isFence = (l) => /^\s*```/.test(l);
const isHeading = (l) => /^#{1,4}\s+\S/.test(l);
const isRule = (l) => /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l);
const isQuote = (l) => /^\s*>/.test(l);
const splitRow = (l) =>
  l
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

function parseBlocks(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const isTable = (i) => lines[i].includes("|") && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
  const startsBlock = (i) =>
    isFence(lines[i]) || isHeading(lines[i]) || isRule(lines[i]) || isQuote(lines[i]) || LIST_ITEM.test(lines[i]) || isTable(i);

  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (isFence(line)) {
      const lang = line.trim().slice(3).trim().toLowerCase();
      const body = [];
      i++;
      while (i < lines.length && !isFence(lines[i])) body.push(lines[i++]);
      i++; // the closing fence (may not have arrived yet while the reply is still being written)
      blocks.push({ type: "code", lang, code: body.join("\n") });
    } else if (isHeading(line)) {
      const level = line.match(/^#+/)[0].length;
      blocks.push({ type: "heading", level, text: line.slice(level).trim() });
      i++;
    } else if (isRule(line)) {
      blocks.push({ type: "rule" });
      i++;
    } else if (isTable(i)) {
      const columns = splitRow(line);
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(splitRow(lines[i++]));
      blocks.push({ type: "table", columns, rows });
    } else if (isQuote(line)) {
      const body = [];
      while (i < lines.length && isQuote(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ""));
      blocks.push({ type: "quote", text: body.join("\n") });
    } else if (LIST_ITEM.test(line)) {
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_ITEM);
        if (m) {
          items.push({ indent: m[1].length, ordered: /\d/.test(m[2]), number: parseInt(m[2], 10), text: m[3] });
        } else if (lines[i].trim() && /^\s/.test(lines[i]) && !isFence(lines[i])) {
          items[items.length - 1].text += `\n${lines[i].trim()}`; // a wrapped line of the same item
        } else if (!lines[i].trim() && i + 1 < lines.length && LIST_ITEM.test(lines[i + 1])) {
          // a blank line between two items
        } else {
          break;
        }
        i++;
      }
      blocks.push({ type: "list", items });
    } else {
      const body = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !startsBlock(i)) body.push(lines[i++]);
      blocks.push({ type: "paragraph", text: body.join("\n") });
    }
  }
  return blocks;
}

function renderList(items, key) {
  let pos = 0;
  const build = () => {
    const first = items[pos];
    const lis = [];
    while (pos < items.length && items[pos].indent >= first.indent) {
      const item = items[pos++];
      const nested = [];
      while (pos < items.length && items[pos].indent > first.indent) nested.push(build());
      lis.push(
        <li key={lis.length}>
          {inline(item.text)}
          {nested}
        </li>
      );
    }
    return first.ordered ? (
      <ol key={`${key}-${pos}`} start={first.number}>
        {lis}
      </ol>
    ) : (
      <ul key={`${key}-${pos}`}>{lis}</ul>
    );
  };
  const lists = [];
  while (pos < items.length) lists.push(build());
  return lists;
}

function renderBlocks(blocks) {
  return blocks.map((b, i) => {
    if (b.type === "code") {
      return b.lang === "sql" ? <QueryBlock key={i} sql={b.code} /> : <CodeBlock key={i} lang={b.lang} code={b.code} />;
    }
    if (b.type === "heading") {
      const Tag = `h${b.level}`;
      return <Tag key={i}>{inline(b.text)}</Tag>;
    }
    if (b.type === "rule") return <hr key={i} />;
    if (b.type === "table") return <DataTable key={i} columns={b.columns} rows={b.rows} />;
    if (b.type === "quote") {
      return (
        <blockquote key={i} className="callout">
          {renderBlocks(parseBlocks(b.text))}
        </blockquote>
      );
    }
    if (b.type === "list") return renderList(b.items, i);
    return <p key={i}>{inline(b.text)}</p>;
  });
}

export default function Markdown({ text }) {
  return <div className="md">{renderBlocks(parseBlocks(text))}</div>;
}
