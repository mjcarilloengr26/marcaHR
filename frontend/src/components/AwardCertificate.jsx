import { api } from "../api/client";
import { certificateBackgroundSvg } from "./certificateBackground";

// Printable certificates for published awards (Leaderboard → Awards, HR and
// admin only): one award, or every award of the year at once (Print all), one
// certificate per page. Same design as the Word template HR can export
// (backend/templates/award-certificate.docx): Letter landscape, the designed
// background from certificateBackground.js, signed by the President-CEO.
//
// Opens in a new tab and brings up the print dialog; "Save as PDF" as the
// printer exports a PDF. The tab is opened inside the click, before anything
// is fetched, so pop-up blockers let it through.

export const CERT_COMPANY = "MARCA Eastwood Industria Corporation";
const SIGNATORY = { name: "Mark John Carillo", title: "President-CEO" };
// The President-CEO's thank-you, printed above his signature when the award
// has no citation of HR's own (empty, or only the pre-filled score summary).
// Same words as the Word template and the Word export (backend).
export const CEO_MESSAGE = `Thank you for your dedication, your hard work and the excellence you bring to ${CERT_COMPANY}. Your commitment inspires all of us, and we are proud to have you on our team.`;

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function ordinal(n) {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

// "19th" and "December 2026": HR's certificate date for the year when set
// (award.cert_date, YYYY-MM-DD), else when the award was published (stored in
// UTC), read in the company's timezone.
function givenOn(publishedAt, timezone, certDate) {
  const set = /^\d{4}-\d{2}-\d{2}$/.test(certDate || "");
  const d = set ? new Date(`${certDate}T12:00:00Z`) : publishedAt ? new Date(`${String(publishedAt).replace(" ", "T")}Z`) : new Date();
  const when = Number.isNaN(d.getTime()) ? new Date() : d;
  const tz = set ? "UTC" : timezone || "Asia/Manila";
  const day = Number(when.toLocaleDateString("en-US", { day: "numeric", timeZone: tz }));
  const monthYear = when.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: tz });
  return { day: ordinal(day), monthYear };
}

// Long names step down in size so they stay on one line.
function nameSize(name) {
  const n = String(name || "").length;
  if (n <= 18) return 44;
  if (n <= 24) return 38;
  if (n <= 30) return 32;
  return 27;
}

// The score summaries the portal pre-fills as a citation when HR publishes a
// suggested winner (services/leaderboard.js suggest(), and the award
// nominations). Certificates leave these out and print the standard line
// instead; a citation HR wrote in their own words still prints. Keep in step
// with the other copy (backend routes/leaderboard.routes.js).
const RESULT_TEXT = [
  /^Overall \d/i,
  /^Performance \d/i,
  /^\d+ of \d+ days present/i,
  /^\d+(\.\d+)?% on time/i,
  /^\d+(\.\d+)? extended hours/i,
  /^Manager's assessment [\d.]+ of 5/i,
  /^Hired \d{4}-\d{2}-\d{2}; overall/i,
  /^[^:]{1,80}: overall [\d.]+$/i,
  /^[\d.]+ of 5 on \d+ criteria/i,
];
const isResultText = (s) => RESULT_TEXT.some((re) => re.test(String(s || "").trim()));

const awardTitle = (a) => `${a.title}${a.label ? ` — ${a.label}` : ""} ${a.year}`;

function sheet(award, { logo, timezone }) {
  const own = award.citation?.trim();
  const citation = (own && !isResultText(own) ? own : "") || CEO_MESSAGE;
  const { day, monthYear } = givenOn(award.published_at, timezone, award.cert_date);
  return `<section class="sheet">
    <div class="bg">${certificateBackgroundSvg({ logo, company: CERT_COMPANY })}</div>
    <div class="text">
      ${logo ? `<img class="logo" src="${esc(logo)}" alt="">` : ""}
      <div class="company">${esc(CERT_COMPANY.toUpperCase())}</div>
      <h1>CERTIFICATE</h1>
      <div class="of">OF RECOGNITION</div>
      <div class="orn">————— ◆ —————</div>
      <div class="lead">This certificate is proudly presented to</div>
      <div class="name" style="font-size:${nameSize(award.name)}pt">${esc(award.name)}</div>
      <div class="lead">as the recipient of the</div>
      <div class="award">${esc(awardTitle(award))}</div>
      <div class="cite">${esc(citation).split(esc(CERT_COMPANY)).join(`<span class="nb">${esc(CERT_COMPANY)}</span>`)}</div>
      <div class="given">Given this <b>${esc(day)}</b> day of <b>${esc(monthYear)}</b>.</div>
      <div class="sign"><b>${esc(SIGNATORY.name.toUpperCase())}</b><i>${esc(SIGNATORY.title)}</i></div>
    </div>
  </section>`;
}

export function certificatesHtml({ awards, logo, timezone }) {
  const many = awards.length > 1;
  const title = many ? `Certificates — ${awards.length} awards ${awards[0]?.year ?? ""}` : `Certificate — ${awards[0]?.name} — ${awards[0] ? awardTitle(awards[0]) : ""}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>${esc(title)}</title>
<style>
  @page { size: letter landscape; margin: 0; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #d1d5db; }
  body { font-family: Georgia, "Times New Roman", serif; color: #2b2b2b; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { width: 11in; height: 8.5in; margin: 0.3in auto; background: #fff; position: relative; overflow: hidden; box-shadow: 0 6px 24px rgba(0,0,0,.18); page-break-after: always; break-after: page; }
  .sheet:last-of-type { page-break-after: auto; break-after: auto; }
  .bg, .bg svg { position: absolute; inset: 0; width: 11in; height: 8.5in; display: block; }
  .text { position: absolute; left: 0.85in; right: 0.85in; top: 0.7in; bottom: 0.7in; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .logo { width: 0.88in; height: 0.88in; object-fit: contain; margin-bottom: 0.03in; }
  .company { font-weight: 700; font-size: 11pt; letter-spacing: 0.22em; color: #0b1f5c; margin-bottom: 0.09in; }
  h1 { margin: 0; font-size: 42pt; letter-spacing: 0.16em; color: #0b1f5c; line-height: 1.05; }
  .of { font-size: 14pt; letter-spacing: 0.55em; color: #b08d3c; margin-top: 0.02in; }
  .orn { color: #b08d3c; font-size: 10pt; margin: 0.04in 0 0.12in; }
  .lead { font-style: italic; color: #5b6170; font-size: 13pt; }
  .name { font-weight: 700; font-style: italic; color: #0b1f5c; line-height: 1.15; margin: 0.05in 0 0.12in; padding: 0 0.3in 0.04in; border-bottom: 1px solid #b08d3c; min-width: 6.4in; white-space: nowrap; }
  .award { font-weight: 700; font-size: 22pt; color: #1414d8; margin: 0.03in 0 0.07in; }
  .cite { font-style: italic; font-size: 11.5pt; max-width: 6in; line-height: 1.45; margin-bottom: 0.1in; }
  .nb { white-space: nowrap; }
  .given { font-size: 12pt; }
  .sign { align-self: flex-end; margin: 0.42in 0.25in 0 0; width: 3.2in; border-top: 1px solid #2b2b2b; padding-top: 0.05in; }
  .sign b { display: block; font-size: 13pt; letter-spacing: 0.08em; color: #0b1f5c; }
  .sign i { font-size: 11pt; color: #5b6170; }
  .bar { position: sticky; top: 0; z-index: 2; text-align: center; font-family: system-ui, sans-serif; font-size: 13px; color: #374151; padding: 10px; background: #f3f4f6; border-bottom: 1px solid #d1d5db; }
  .bar button { font: inherit; padding: 6px 14px; margin-left: 8px; cursor: pointer; }
  @media print {
    html, body { background: #fff; }
    .sheet { margin: 0; box-shadow: none; }
    .bar { display: none; }
  }
</style></head>
<body>
  <div class="bar">${many ? `${awards.length} certificates, one per page. ` : ""}Letter paper, landscape. In the print dialog turn on "Background graphics", turn off "Headers and footers" and keep scale at 100%. To export a PDF, pick "Save as PDF" as the printer. <button onclick="print()">Print / Save as PDF</button></div>
  ${awards.map((a) => sheet(a, { logo, timezone })).join("\n")}
  <script>
    // Print once the pictures have loaded, so they are on the page.
    window.addEventListener("load", function () { setTimeout(function () { window.print(); }, 300); });
  </script>
</body></html>`;
}

// One award, or several (Print all).
export async function printCertificates(awards, { timezone } = {}) {
  const list = (Array.isArray(awards) ? awards : [awards]).filter(Boolean);
  if (!list.length) return;
  const win = window.open("", "_blank");
  if (!win) {
    window.alert("Your browser blocked the certificate tab. Allow pop-ups for this site, then try again.");
    return;
  }
  win.document.write('<p style="font-family:system-ui;padding:24px">Preparing the certificate' + (list.length > 1 ? "s" : "") + "…</p>");
  let logo = `${window.location.origin}/favicon.png`;
  try {
    const b = await api.get("/branding");
    if (b?.logo_data) logo = b.logo_data;
  } catch {
    /* the built-in mark will do */
  }
  win.document.open();
  win.document.write(certificatesHtml({ awards: list, logo, timezone }));
  win.document.close();
}

export const printCertificate = (award, opts) => printCertificates([award], opts);
