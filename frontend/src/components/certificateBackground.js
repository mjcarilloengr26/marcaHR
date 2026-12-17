// The award certificate's background, as SVG: Letter landscape (11 × 8.5 in),
// one unit = 0.01 in. Used as-is by the printable certificate
// (AwardCertificate.jsx); the Word template (backend/templates/
// award-certificate.docx) carries a high-resolution PNG made from this same
// drawing, so the two match.
//
// Layers, back to front: ivory paper; a guilloche band between the gold and
// navy frames; corner ornaments; a faint rosette and logo watermark in the
// middle; a gold seal with ribbons, bottom left (the signature sits bottom
// right). The paper tone runs to the edge of the sheet; the frame sits
// 0.2 in in, about as close as most printers reach. Earlier it sat at 0.3 in
// with white paper outside it, which printed as a white strip round the page.

const W = 1100;
const H = 850;
const NAVY = "#0b1f5c";
const BLUE = "#1414d8";
const GOLD = "#b08d3c";
const GOLD_LIGHT = "#d9c08a";

const f = (n) => Math.round(n * 100) / 100;

// A spirograph rosette (hypotrochoid), the classic banknote pattern.
function rosette(cx, cy, R, r, d, turns, steps) {
  let p = "";
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2 * turns;
    const x = cx + (R - r) * Math.cos(t) + d * Math.cos(((R - r) / r) * t);
    const y = cy + (R - r) * Math.sin(t) - d * Math.sin(((R - r) / r) * t);
    p += `${i ? "L" : "M"}${f(x)} ${f(y)}`;
  }
  return p + "Z";
}

// Interlaced sine waves running round the frame band.
function bandWaves(inset, depth, waves, amp, phase) {
  const x0 = inset + depth / 2;
  const y0 = inset + depth / 2;
  const x1 = W - inset - depth / 2;
  const y1 = H - inset - depth / 2;
  const per = (x1 - x0 + y1 - y0) * 2;
  const pts = [];
  const N = 1400;
  for (let i = 0; i <= N; i++) {
    const s = (i / N) * per;
    let x;
    let y;
    let nx;
    let ny;
    if (s < x1 - x0) [x, y, nx, ny] = [x0 + s, y0, 0, -1];
    else if (s < x1 - x0 + (y1 - y0)) [x, y, nx, ny] = [x1, y0 + (s - (x1 - x0)), 1, 0];
    else if (s < 2 * (x1 - x0) + (y1 - y0)) [x, y, nx, ny] = [x1 - (s - (x1 - x0) - (y1 - y0)), y1, 0, 1];
    else [x, y, nx, ny] = [x0, y1 - (s - 2 * (x1 - x0) - (y1 - y0)), -1, 0];
    const o = amp * Math.sin((s / per) * Math.PI * 2 * waves + phase);
    pts.push(`${i ? "L" : "M"}${f(x + nx * o)} ${f(y + ny * o)}`);
  }
  return pts.join("") + "Z";
}

function corner(x, y, sx, sy) {
  // An L of two gold rules with a diamond at the angle.
  const L = 70;
  return `<g transform="translate(${x} ${y}) scale(${sx} ${sy})" fill="none" stroke="${GOLD}">
    <path d="M0 ${L}V0H${L}" stroke-width="2"/>
    <path d="M8 ${L - 14}V8H${L - 14}" stroke-width="0.8"/>
    <path d="M0 0L14 14" stroke-width="0.8"/>
    <rect x="10" y="10" width="10" height="10" transform="rotate(45 15 15)" fill="${GOLD}" stroke="none"/>
  </g>`;
}

function seal(cx, cy, company) {
  const R = 62;
  // 36-point starburst
  let star = "";
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2 - Math.PI / 2;
    const rr = i % 2 ? R - 7 : R;
    star += `${i ? "L" : "M"}${f(cx + rr * Math.cos(a))} ${f(cy + rr * Math.sin(a))}`;
  }
  const ring = `M${cx - 40} ${cy}a40 40 0 1 1 80 0a40 40 0 1 1 -80 0`;
  const words = `${company.toUpperCase()} • EXCELLENCE •`;
  return `<g>
    <path d="M${cx - 30} ${cy + 30}L${cx - 52} ${cy + 118}L${cx - 34} ${cy + 104}L${cx - 22} ${cy + 124}L${cx - 6} ${cy + 40}Z" fill="${NAVY}"/>
    <path d="M${cx + 30} ${cy + 30}L${cx + 52} ${cy + 118}L${cx + 34} ${cy + 104}L${cx + 22} ${cy + 124}L${cx + 6} ${cy + 40}Z" fill="${BLUE}"/>
    <path d="${star}Z" fill="url(#sealGold)" stroke="#8a6a24" stroke-width="0.8"/>
    <circle cx="${cx}" cy="${cy}" r="${R - 13}" fill="none" stroke="#fff8e6" stroke-width="1.2"/>
    <circle cx="${cx}" cy="${cy}" r="${R - 16}" fill="url(#sealInner)" stroke="#8a6a24" stroke-width="0.6"/>
    <path id="sealRing" d="${ring}" fill="none"/>
    <text font-family="Georgia, serif" font-size="5.6" font-weight="700" fill="#fff8e6">
      <textPath href="#sealRing" startOffset="0" textLength="247" lengthAdjust="spacing">${words}</textPath>
    </text>
    <circle cx="${cx}" cy="${cy}" r="27" fill="none" stroke="#fff8e6" stroke-width="0.8"/>
    <text x="${cx}" y="${cy - 5}" text-anchor="middle" font-family="Georgia, serif" font-size="9" fill="#fff8e6">★ ★ ★</text>
    <text x="${cx}" y="${cy + 9}" text-anchor="middle" font-family="Georgia, serif" font-size="10" font-weight="700" fill="#fff8e6" letter-spacing="1">AWARD</text>
  </g>`;
}

// logo: an image URL or data URL for the watermark, or null for none.
export function certificateBackgroundSvg({ logo = null, company = "MARCA Eastwood Industria Corporation" } = {}) {
  const outer = 20; // navy rule, 0.2 in from the edge
  const band = 30; // guilloche band depth
  const inner = outer + band + 8;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 ${W} ${H}" width="11in" height="8.5in">
  <defs>
    <radialGradient id="paper" cx="50%" cy="48%" r="70%">
      <stop offset="0" stop-color="#fffefa"/><stop offset="0.7" stop-color="#fcf7ea"/><stop offset="1" stop-color="#f3e8cf"/>
    </radialGradient>
    <linearGradient id="bandFill" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#f6edd6"/><stop offset="0.5" stop-color="#fbf5e6"/><stop offset="1" stop-color="#f3e6c6"/>
    </linearGradient>
    <radialGradient id="sealGold" cx="40%" cy="35%" r="75%">
      <stop offset="0" stop-color="#f7e3a3"/><stop offset="0.55" stop-color="#d4ad55"/><stop offset="1" stop-color="#a27a26"/>
    </radialGradient>
    <radialGradient id="sealInner" cx="45%" cy="40%" r="70%">
      <stop offset="0" stop-color="#d9b866"/><stop offset="1" stop-color="#9f7724"/>
    </radialGradient>
    <clipPath id="bandClip"><path clip-rule="evenodd" d="M${outer} ${outer}H${W - outer}V${H - outer}H${outer}Z M${outer + band} ${outer + band}V${H - outer - band}H${W - outer - band}V${outer + band}Z"/></clipPath>
  </defs>

  <rect width="${W}" height="${H}" fill="url(#paper)"/>

  <g clip-path="url(#bandClip)">
    <rect x="${outer}" y="${outer}" width="${W - 2 * outer}" height="${H - 2 * outer}" fill="url(#bandFill)"/>
    <g fill="none" stroke-width="0.55">
      ${[0, 1, 2, 3, 4, 5].map((k) => `<path d="${bandWaves(outer, band, 180, 11, (k * Math.PI) / 3)}" stroke="${k % 2 ? GOLD : NAVY}" opacity="${k % 2 ? 0.55 : 0.28}"/>`).join("\n      ")}
    </g>
  </g>

  <g fill="none">
    <rect x="${outer}" y="${outer}" width="${W - 2 * outer}" height="${H - 2 * outer}" stroke="${NAVY}" stroke-width="3"/>
    <rect x="${outer + 5}" y="${outer + 5}" width="${W - 2 * outer - 10}" height="${H - 2 * outer - 10}" stroke="${GOLD}" stroke-width="0.8"/>
    <rect x="${outer + band}" y="${outer + band}" width="${W - 2 * (outer + band)}" height="${H - 2 * (outer + band)}" stroke="${GOLD}" stroke-width="1.6"/>
    <rect x="${inner}" y="${inner}" width="${W - 2 * inner}" height="${H - 2 * inner}" stroke="${NAVY}" stroke-width="0.7"/>
  </g>

  ${corner(inner + 6, inner + 6, 1, 1)}
  ${corner(W - inner - 6, inner + 6, -1, 1)}
  ${corner(inner + 6, H - inner - 6, 1, -1)}
  ${corner(W - inner - 6, H - inner - 6, -1, -1)}

  <g fill="none" stroke="${GOLD_LIGHT}" stroke-width="0.4" opacity="0.38">
    <path d="${rosette(W / 2, H / 2 + 5, 230, 37, 120, 37, 2600)}"/>
    <path d="${rosette(W / 2, H / 2 + 5, 170, 29, 70, 29, 2000)}"/>
  </g>
  ${logo ? `<image href="${esc(logo)}" xlink:href="${esc(logo)}" x="${W / 2 - 150}" y="${H / 2 - 145}" width="300" height="300" opacity="0.05" preserveAspectRatio="xMidYMid meet"/>` : ""}

  ${seal(178, 662, company)}
</svg>`;
}
