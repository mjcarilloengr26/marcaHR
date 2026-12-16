// The browser-tab icon follows the logo set under Administration > Branding.
// index.html starts with /favicon.png (the MARCA mark), so the tab is right
// before any script runs; once /branding answers, the uploaded logo takes over.
// No logo uploaded (reset to the default) → back to the built-in mark.

const DEFAULT_ICON = "/favicon.png";

export function setFavicon(logoData) {
  const href = typeof logoData === "string" && logoData.startsWith("data:image/") ? logoData : DEFAULT_ICON;
  let link = document.querySelector('link[rel="icon"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") === href) return;
  link.removeAttribute("type");
  link.setAttribute("href", href);
}
