// Turns files picked, dropped or pasted into the chat box into something the backend can use:
// the text of a document or spreadsheet, or a picture shrunk to a size the vision model reads
// quickly. Everything is read in the browser; nothing is uploaded until the message is sent.
//
//   pictures        png, jpeg, webp, gif, bmp
//   text            txt, csv, tsv, md, json, log
//   Excel (.xlsx)   every sheet, with dates as dates
//   Word (.docx)    the text, paragraph by paragraph
//   PDF             its text; a scanned PDF (no text inside) is sent as pictures of its first pages

const MAX_TEXT = 8000; // characters of a file that are sent (the model reads about 55 tokens a second)
const MAX_PICTURE_SIDE = 1280; // pixels on the longer side
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const PDF_PAGES = 40; // pages of a PDF whose text is read
const SCANNED_PAGES = 2; // pages of a scanned PDF sent as pictures (the backend takes two pictures a message)
const TEXT_TYPES = /\.(txt|csv|tsv|md|json|log)$/i;
const PICTURE_TYPES = /^image\/(png|jpeg|webp|gif|bmp)$/;

export const ACCEPT = ".txt,.csv,.tsv,.md,.json,.log,.xlsx,.docx,.pdf,image/png,image/jpeg,image/webp,image/gif,image/bmp";

import { createLogger } from "./logger.js";

const log = createLogger("files"); // file names and contents are never logged, only what went wrong

const cut = (text) => ({ text: text.slice(0, MAX_TEXT), cut: text.length > MAX_TEXT });

// The part of a file's text that is sent. A long list does not fit, but its USNs (university seat
// numbers such as 1RVU22CSE001) do: then only those are kept, so the students can still be looked up.
function sized(text) {
  const usns = [...new Set((text.match(/\b\d[A-Z]{2,4}\d{2}[A-Z]{2,6}\d{2,4}\b/gi) || []).map((u) => u.toUpperCase()))];
  const listOnly = text.length > MAX_TEXT && usns.length > 0;
  return { ...cut(listOnly ? usns.slice(0, 1000).join("\n") : text), usns: usns.length, listOnly };
}

// ---------------------------------------------------------------- pictures

// Draws anything a canvas can draw onto a white page of at most MAX_PICTURE_SIDE and returns it as a JPEG.
function asPicture(source, width, height) {
  const scale = Math.min(1, MAX_PICTURE_SIDE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff"; // a see-through background would turn black as JPEG
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(source, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
  return { data: dataUrl.slice(dataUrl.indexOf(",") + 1), preview: dataUrl };
}

function loadPicture(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(asPicture(img, img.naturalWidth, img.naturalHeight));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("could not be opened as a picture"));
    };
    img.src = url;
  });
}

// ---------------------------------------------------------------- zip (Excel and Word files are zips of XML)

async function openZip(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("is not a readable file of its kind");
  const entries = {};
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0; n--) {
    const nameLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength));
    entries[name] = { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), offset: view.getUint32(at + 42, true) };
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return {
    names: Object.keys(entries),
    async xml(name) {
      const entry = entries[name];
      if (!entry) return null;
      const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
      const raw = bytes.subarray(start, start + entry.size);
      const text = entry.method === 0 ? new TextDecoder().decode(raw) : await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
      return new DOMParser().parseFromString(text, "application/xml");
    },
  };
}

// ---------------------------------------------------------------- Excel

// Excel stores a date as a number of days and marks the cell with a date format.
const DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const looksLikeDate = (code) => /[dmyhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
function dateText(serial) {
  const date = new Date(Math.round((serial - 25569) * 86400000)); // 25569 = 1 Jan 1970 in Excel's count
  if (Number.isNaN(date.getTime())) return String(serial);
  const iso = date.toISOString();
  if (serial < 1) return iso.slice(11, 16); // a time of day only
  return Number.isInteger(serial) ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

async function readXlsx(file) {
  const zip = await openZip(file);
  const shared = [];
  const sharedXml = await zip.xml("xl/sharedStrings.xml");
  if (sharedXml) for (const item of sharedXml.getElementsByTagName("si")) shared.push([...item.getElementsByTagName("t")].map((t) => t.textContent).join(""));

  // which cell styles are dates
  const dateStyle = [];
  const styles = await zip.xml("xl/styles.xml");
  if (styles) {
    const custom = new Map([...styles.getElementsByTagName("numFmt")].map((f) => [Number(f.getAttribute("numFmtId")), f.getAttribute("formatCode") || ""]));
    const cellXfs = styles.getElementsByTagName("cellXfs")[0];
    for (const xf of cellXfs ? cellXfs.getElementsByTagName("xf") : []) {
      const id = Number(xf.getAttribute("numFmtId"));
      dateStyle.push(DATE_FORMATS.has(id) || (custom.has(id) && looksLikeDate(custom.get(id))));
    }
  }

  const workbook = await zip.xml("xl/workbook.xml");
  const sheetNames = workbook ? [...workbook.getElementsByTagName("sheet")].map((s) => s.getAttribute("name")) : [];
  const sheets = zip.names.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  if (!sheets.length) throw new Error("has no sheets");
  const column = (ref) => [...ref.replace(/\d+/g, "")].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;

  const parts = [];
  let length = 0;
  for (const [index, sheetFile] of sheets.entries()) {
    const lines = [];
    for (const row of (await zip.xml(sheetFile)).getElementsByTagName("row")) {
      const cells = [];
      for (const c of row.getElementsByTagName("c")) {
        const kind = c.getAttribute("t");
        const value = c.getElementsByTagName("v")[0]?.textContent ?? "";
        let text = value;
        if (kind === "s") text = shared[Number(value)] ?? "";
        else if (kind === "inlineStr") text = c.getElementsByTagName("t")[0]?.textContent ?? "";
        else if (value && !kind && dateStyle[Number(c.getAttribute("s"))] && !Number.isNaN(Number(value))) text = dateText(Number(value));
        else if (/^\d+(\.\d+)?E\+?\d+$/i.test(value)) text = String(Number(value)); // a long number, e.g. a phone, written as 9.87E9
        cells[column(c.getAttribute("r") || "A1")] = text;
      }
      const line = Array.from(cells, (cell) => (cell ?? "").replace(/\s+/g, " ").trim())
        .map((cell) => (/[",]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell))
        .join(",");
      if (line.replace(/,/g, "")) lines.push(line);
      length += line.length + 1;
      if (length > 600000) break; // far more than is ever sent
    }
    if (lines.length) parts.push(sheets.length > 1 ? `## Sheet: ${sheetNames[index] || index + 1}\n${lines.join("\n")}` : lines.join("\n"));
    if (length > 600000) break;
  }
  return { text: parts.join("\n\n"), sheets: sheets.length };
}

// ---------------------------------------------------------------- Word

async function readDocx(file) {
  const zip = await openZip(file);
  const body = await zip.xml("word/document.xml");
  if (!body) throw new Error("is not a readable Word file");
  const lines = [];
  for (const paragraph of body.getElementsByTagName("w:p")) {
    let line = "";
    for (const node of paragraph.getElementsByTagName("*")) {
      if (node.tagName === "w:t") line += node.textContent;
      else if (node.tagName === "w:tab") line += "\t";
      else if (node.tagName === "w:br") line += "\n";
    }
    if (line.trim()) lines.push(line.trim());
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- PDF

// The PDF reader is large, so it is fetched only when a PDF is first attached.
let pdfReader = null;
async function loadPdfReader() {
  if (!pdfReader) {
    pdfReader = Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(([pdfjs, worker]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjs;
    });
  }
  return pdfReader;
}

async function readPdf(file) {
  const pdfjs = await loadPdfReader();
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const doc = await task.promise;
  try {
    const pages = [];
    for (let n = 1; n <= Math.min(doc.numPages, PDF_PAGES); n++) {
      const content = await (await doc.getPage(n)).getTextContent();
      let text = "";
      for (const item of content.items) text += item.str + (item.hasEOL ? "\n" : "");
      if (text.trim()) pages.push(text.replace(/[ \t]+\n/g, "\n").trim());
    }
    const text = pages.join("\n\n");
    if (text.replace(/\s/g, "").length >= 40) return { text, pages: doc.numPages };

    // No text inside: it is a scan. Its first pages go to the vision model as pictures.
    const pictures = [];
    for (let n = 1; n <= Math.min(doc.numPages, SCANNED_PAGES); n++) {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2.5, MAX_PICTURE_SIDE / Math.max(base.width, base.height)) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, canvasContext: canvas.getContext("2d"), viewport }).promise;
      pictures.push(asPicture(canvas, canvas.width, canvas.height));
    }
    return { pictures, pages: doc.numPages };
  } finally {
    await task.destroy?.(); // frees the reader's copy of the file
  }
}

// ---------------------------------------------------------------- one file in, attachments out

// Reads one file. Resolves to a list of attachments (a scanned PDF becomes one per page), or
// rejects with a message that names the file.
export async function readAttachment(file) {
  const name = file.name || "pasted picture";
  const fail = (why) => {
    throw new Error(`“${name}” ${why}.`);
  };
  const known = (e) => (/^(is|has|could) /.test(e.message) ? e.message : null);
  if (file.size > MAX_FILE_BYTES) fail("is larger than 25 MB");

  if (PICTURE_TYPES.test(file.type)) {
    const picture = await loadPicture(file).catch((e) => fail(e.message));
    return [{ name, kind: "image", ...picture }];
  }
  if (/\.xlsx$/i.test(name)) {
    const book = await readXlsx(file).catch((e) => fail(known(e) || "could not be read as an Excel file"));
    if (!book.text.trim()) fail("has no data in it");
    return [{ name, kind: "text", ...sized(book.text), note: book.sheets > 1 ? `${book.sheets} sheets` : "" }];
  }
  if (/\.docx$/i.test(name)) {
    const text = await readDocx(file).catch((e) => fail(known(e) || "could not be read as a Word file"));
    if (!text.trim()) fail("has no text in it");
    return [{ name, kind: "text", ...sized(text) }];
  }
  if (/\.pdf$/i.test(name) || file.type === "application/pdf") {
    const pdf = await readPdf(file).catch((e) => {
      log.warn("a PDF could not be read", { reason: `${e.name}: ${e.message}`.slice(0, 200) });
      return fail(e.name === "PasswordException" ? "is password-protected" : "could not be read as a PDF");
    });
    if (pdf.text) return [{ name, kind: "text", ...sized(pdf.text), note: pdf.pages > PDF_PAGES ? `first ${PDF_PAGES} of ${pdf.pages} pages` : `${pdf.pages} page${pdf.pages === 1 ? "" : "s"}` }];
    if (!pdf.pictures.length) fail("has no pages");
    return pdf.pictures.map((picture, i) => ({
      name: pdf.pictures.length > 1 ? `${name} (page ${i + 1})` : name,
      kind: "image",
      ...picture,
      note: `scanned page${pdf.pages > pdf.pictures.length ? `, ${i + 1} of ${pdf.pages}` : ""}`,
    }));
  }
  if (/\.(doc|xls|ppt|pptx)$/i.test(name)) fail("is in a format that cannot be read here. Save it as .docx, .xlsx or PDF and attach that");
  if (TEXT_TYPES.test(name) || file.type.startsWith("text/")) {
    const text = await file.text();
    if (!text.trim()) fail("is empty");
    return [{ name, kind: "text", ...sized(text) }];
  }
  return fail("cannot be read here. Pictures, PDF, Word (.docx), Excel (.xlsx), text and CSV files work");
}

// What to ask when files are sent without any words.
export function defaultQuestion(attachments) {
  if (attachments.some((a) => a.kind === "image")) return "What is in this picture? Read out any text in it.";
  if (attachments.some((a) => a.usns > 0)) return "Look up the students in this file.";
  return "What is in this file?";
}
