import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { translate, LOCALE_BY_LANGUAGE } from "../i18n/translations";

const AppSettingsContext = createContext(null);

const DEFAULTS = { currency_code: "PHP", language: "en", timezone: "Asia/Manila" };

// App-wide currency and language, set by an admin at Administration >
// Localization. Loaded from a public endpoint so the sign-in screen is
// already localized before anyone has a token.
export function AppSettingsProvider({ children }) {
  const [settings, setSettings] = useState(DEFAULTS);

  const load = useCallback(() => {
    api
      .get("/app-settings")
      .then((d) =>
        setSettings({
          currency_code: d.currency_code,
          language: d.language,
          timezone: d.timezone || DEFAULTS.timezone,
        })
      )
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    // The Localization page fires this after saving so the change is visible
    // immediately rather than only after a reload.
    window.addEventListener("app-settings-updated", load);
    return () => window.removeEventListener("app-settings-updated", load);
  }, [load]);

  const value = useMemo(() => {
    const locale = LOCALE_BY_LANGUAGE[settings.language] || "en-US";
    const timezone = settings.timezone || DEFAULTS.timezone;
    const currency = settings.currency_code || "PHP";

    // Built once per settings change rather than per call — constructing an
    // Intl.NumberFormat is comparatively expensive and these run inside table
    // and chart render loops.
    let fmt;
    try {
      fmt = new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    } catch {
      fmt = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "PHP",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }

    // Headline tiles read better without centavos: a KPI is a magnitude, and
    // ₱12,550,200 is quicker to take in than ₱12,550,200.00. Tables and line
    // items keep the exact figure, because those are what get reconciled.
    let fmtWhole;
    try {
      fmtWhole = new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: 0 });
    } catch {
      fmtWhole = new Intl.NumberFormat("en-US", { style: "currency", currency: "PHP", maximumFractionDigits: 0 });
    }

    let fmt2;
    try {
      fmt2 = new Intl.NumberFormat(locale, {
        style: "currency",
        currency,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    } catch {
      fmt2 = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "PHP",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }

    // Centavos when there are centavos, and not otherwise. Rounding everything
    // to whole pesos made an invoice for 1,234.56 read as 1,235; forcing two
    // decimals on everything made a clean 500,000 read as 500,000.00. Neither
    // is what the figure actually is.
    //
    // A part-peso amount always shows both places, so 1,234.5 is 1,234.50
    // rather than the 1,234.5 a plain min-0/max-2 format would produce.
    const money = (n) => {
      const v = Number(n || 0);
      // Rounded before the test, or 0.1 + 0.2 style drift would make a whole
      // amount look fractional and sprout decimals it does not have.
      const rounded = Math.round(v * 100) / 100;
      return Number.isInteger(rounded) ? fmtWhole.format(rounded) : fmt2.format(rounded);
    };
    // The liquidation screens ask for this by name. It follows the same rule as
    // money(): a figure reconciled to the centavo shows its centavos, and one
    // that has none does not need .00 to prove it.
    const moneyPrecise = money;
    // For KPI tiles only. Anywhere a figure is added up or checked against a
    // document, use money().
    const moneyWhole = (n) => fmtWhole.format(Number(n || 0));

    // Short forms — ₱12.50K, ₱48.30M, ₱2.10B, ₱3.40T — from the browser's own
    // compact notation, so the unit steps up correctly (999,950 is ₱999.95K,
    // 1,000,000 is ₱1.00M), negatives keep their sign, and another currency or
    // language gets its own symbol. Always two decimals once shortened, so
    // every short figure across the portal reads to the same precision.
    const SHORT_DIGITS = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    let fmtCompact;
    let numCompact;
    try {
      fmtCompact = new Intl.NumberFormat(locale, { style: "currency", currency, notation: "compact", ...SHORT_DIGITS });
      numCompact = new Intl.NumberFormat(locale, { notation: "compact", ...SHORT_DIGITS });
    } catch {
      fmtCompact = new Intl.NumberFormat("en-US", { style: "currency", currency: "PHP", notation: "compact", ...SHORT_DIGITS });
      numCompact = new Intl.NumberFormat("en-US", { notation: "compact", ...SHORT_DIGITS });
    }
    const numPlain = new Intl.NumberFormat(locale);

    // Chart axes and bar labels, where a full figure would crowd the ticks.
    // Below a thousand there is nothing to shorten.
    const moneyCompact = (n) => {
      const v = Number(n || 0);
      return Math.abs(v) < 1_000 ? fmtWhole.format(v) : fmtCompact.format(v);
    };

    // Headline figures. Under ten thousand the exact amount is short enough
    // to read and is often what someone is checking (₱2,000 handed back, ₱8
    // owed), so it stays exact; from ten thousand up it becomes K, M, B, T.
    // Never use this where a figure is added up or matched to a document.
    const SHORT_FROM = 10_000;
    const moneyShort = (n) => {
      const v = Number(n || 0);
      return Math.abs(v) < SHORT_FROM ? money(v) : fmtCompact.format(v);
    };
    const numberShort = (n) => {
      const v = Number(n || 0);
      return Math.abs(v) < SHORT_FROM ? numPlain.format(v) : numCompact.format(v);
    };

    // Reads back a figure this file formatted — "₱48,302,848", "-₱1,234.50",
    // "12,345" — so a tile handed a ready-made string can still shorten it.
    // Anything with other text in it ("90%", "12d", "₱48.3M", "—") is not a
    // plain figure and comes back null, which leaves it exactly as given.
    const parts = numPlain.formatToParts(-12345.6);
    const group = parts.find((p) => p.type === "group")?.value || ",";
    const decimal = parts.find((p) => p.type === "decimal")?.value || ".";
    const symbol = money(0).replace(/[\d.,\s  ]/g, "");
    const parseFigure = (text) => {
      if (typeof text === "number") return Number.isFinite(text) ? { value: text, isMoney: false } : null;
      if (typeof text !== "string") return null;
      let s = text.replace(/[\s  ]/g, "");
      const isMoney = Boolean(symbol) && s.includes(symbol);
      if (isMoney) s = s.replace(symbol, "");
      const negative = /^[-−]|^\(.*\)$/.test(s);
      s = s.replace(/^[-−(]|\)$/g, "");
      const esc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const shape = new RegExp(`^\\d{1,3}(${esc(group)}\\d{3})*(${esc(decimal)}\\d+)?$|^\\d+(${esc(decimal)}\\d+)?$`);
      if (!shape.test(s)) return null;
      const value = Number(s.split(group).join("").replace(decimal, "."));
      return Number.isFinite(value) ? { value: negative ? -value : value, isMoney } : null;
    };

    // Every screen showing a stored timestamp had its own hardcoded
    // Asia/Manila call. Centralising it means changing the setting moves all
    // of them together, rather than leaving stragglers behind in some corner.
    const formatDateTime = (dbTimestamp) => {
      if (!dbTimestamp) return "—";
      const raw = String(dbTimestamp);
      const iso = `${raw.replace(" ", "T")}${raw.endsWith("Z") ? "" : "Z"}`;
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return raw;
      return d.toLocaleString(locale, { timeZone: timezone, dateStyle: "medium", timeStyle: "short" });
    };

    return {
      ...settings,
      locale,
      timezone,
      formatDateTime,
      // Bare symbol, for labelling amount inputs so a form field reads in the
      // same currency the tables around it display.
      currencySymbol: money(0).replace(/[\d.,\s]/g, ""),
      money,
      moneyPrecise,
      moneyWhole,
      moneyCompact,
      moneyShort,
      numberShort,
      parseFigure,
      t: (text) => translate(text, settings.language),
      refresh: load,
    };
  }, [settings, load]);

  return <AppSettingsContext.Provider value={value}>{children}</AppSettingsContext.Provider>;
}

export function useAppSettings() {
  const ctx = useContext(AppSettingsContext);
  if (!ctx) throw new Error("useAppSettings must be used within AppSettingsProvider");
  return ctx;
}
