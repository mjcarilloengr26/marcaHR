// Fills [bracketed] placeholders in a Word template and hands back a new
// .docx, still fully editable. Used for award certificates
// (templates/award-certificate.docx).
//
// A .docx is a ZIP of XML files. Reading one needs only the central directory
// and zlib's raw inflate; writing reuses zipStream's writer (stored entries,
// which Word opens like any other). No package needed.

const zlib = require("zlib");
const { createZipStream } = require("./zipStream");

function readZip(buf) {
  // End of central directory: the last 0x06054b50 within the final 64 KB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a ZIP file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Damaged ZIP directory");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const at = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
    const raw = buf.subarray(start, start + compSize);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? zlib.inflateRawSync(raw) : null;
    if (!data) throw new Error(`Unsupported compression in ${name}`);
    entries.push({ name, data });
  }
  return entries;
}

async function writeZip(entries) {
  const chunks = [];
  const sink = { destroyed: false, write: (b) => (chunks.push(Buffer.from(b)), true), once() {}, end: (cb) => cb && cb() };
  const zip = createZipStream(sink);
  // [Content_Types].xml first, as Word itself writes it.
  const ordered = [...entries].sort((a, b) => (a.name === "[Content_Types].xml" ? -1 : b.name === "[Content_Types].xml" ? 1 : 0));
  for (const e of ordered) await zip.add(e.name, e.data);
  await zip.finish();
  return Buffer.concat(chunks);
}

const xmlEscape = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// values: { "[Employee Name]": "Ian Delima", ... }. Each placeholder must sit
// whole inside one run of text, as the generated template has them.
async function fillDocx(templateBuf, values) {
  const entries = readZip(templateBuf);
  const doc = entries.find((e) => e.name === "word/document.xml");
  if (!doc) throw new Error("Not a Word document");
  let xml = doc.data.toString("utf8");
  for (const [key, value] of Object.entries(values)) {
    xml = xml.split(xmlEscape(key)).join(xmlEscape(value));
  }
  doc.data = Buffer.from(xml, "utf8");
  return writeZip(entries);
}

module.exports = { fillDocx, readZip, writeZip };
