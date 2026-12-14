import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import LogoEditor from "../components/LogoEditor";
import CardHead from "../components/CardHead";

export default function BrandingSettings() {
  const [logoData, setLogoData] = useState(null);
  const [companyName, setCompanyName] = useState("");
  const [savingName, setSavingName] = useState(false);
  const [company, setCompany] = useState({
    invoice_company_name: "",
    company_address: "",
    company_tin: "",
    company_phone: "",
    company_email: "",
    company_website: "",
    payment_instructions: "",
    payment_instructions_usd: "",
    swift_code: "",
    invoice_footer: "",
    invoice_email_subject: "",
    invoice_email_body: "",
  });
  const [emailDefaults, setEmailDefaults] = useState(null);
  const [savingCompany, setSavingCompany] = useState(false);
  const [invoiceLogo, setInvoiceLogo] = useState(null);
  const invoiceFileRef = useRef(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const fileInputRef = useRef(null);

  const load = () => {
    setLoading(true);
    api
      .get("/branding/company")
      .then((data) => {
        setLogoData(data.logo_data);
        setCompanyName(data.company_name || "");
        setInvoiceLogo(data.invoice_logo_data || null);
        setCompany({
          invoice_company_name: data.invoice_company_name || "",
          company_address: data.company_address || "",
          company_tin: data.company_tin || "",
          company_phone: data.company_phone || "",
          company_email: data.company_email || "",
          company_website: data.company_website || "",
          payment_instructions: data.payment_instructions || "",
          payment_instructions_usd: data.payment_instructions_usd || "",
          swift_code: data.swift_code || "",
          invoice_footer: data.invoice_footer || "",
          invoice_email_subject: data.invoice_email_subject || "",
          invoice_email_body: data.invoice_email_body || "",
        });
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  };

  useEffect(load, []);

  // The wording the app falls back to, and the fields a template may use, come
  // from the server so this page cannot describe something different.
  useEffect(() => {
    api.get("/branding/invoice-email-defaults").then(setEmailDefaults).catch(() => {});
  }, []);

  const save = async (newLogoData) => {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const data = await api.put("/branding", { logo_data: newLogoData, company_name: companyName });
      setLogoData(data.logo_data);
      setSaved(true);
      // Tell the sidebar header (Layout.jsx) to re-fetch so it swaps to the
      // new logo right away rather than after the next full page load.
      window.dispatchEvent(new Event("branding-updated"));
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  // Picking a file opens the editor rather than saving the file as it stands.
  // Nothing reaches the server until Save is pressed in there, so a wrong file
  // costs a Cancel instead of an upload and a Remove.
  //
  // { file, target } — which of the two logos is being replaced.
  const [editing, setEditing] = useState(null);

  const pickFor = (target) => (e) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    setEditing({ file, target });
  };

  const saveInvoiceLogo = async (dataUrl) => {
    setError("");
    try {
      const data = await api.put("/branding", {
        logo_data: logoData,
        invoice_logo_data: dataUrl,
        ...company,
      });
      setInvoiceLogo(data.invoice_logo_data || null);
      setSaved(true);
    } catch (err) {
      setError(err.message);
    }
  };

  const applyEdited = async (dataUrl) => {
    const target = editing?.target;
    setEditing(null);
    if (target === "invoice") await saveInvoiceLogo(dataUrl);
    else await save(dataUrl);
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Branding</h1>
          <p className="subtitle">
            Two identities: the one this application wears, and the company that issues your invoices
          </p>
        </div>
      </div>

      {error && <div className="error-banner">{error}</div>}
      {saved && <div className="success-banner">Saved.</div>}

      <div className="card">
        <CardHead
          icon="building"
          tone="violet"
          title="Company name"
          subtitle="Used wherever the application names the company — the sign-in screen, the sidebar, notification emails and the author field of every exported spreadsheet."
        />
        <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexWrap: "wrap" }}>
          <input
            value={companyName}
            onChange={(e) => setCompanyName(e.target.value)}
            placeholder="MARCA GROUP"
            style={{ flex: 1, minWidth: 220 }}
          />
          <button
            type="button"
            className="btn"
            disabled={savingName || !companyName.trim()}
            onClick={async () => {
              setSavingName(true);
              setError("");
              setSaved(false);
              try {
                // Sends the logo unchanged alongside it — the endpoint takes
                // both together, and omitting the logo would clear it.
                const data = await api.put("/branding", { logo_data: logoData, company_name: companyName.trim() });
                setCompanyName(data.company_name || "");
                setSaved(true);
                window.dispatchEvent(new Event("branding-updated"));
              } catch (err) {
                setError(err.message);
              } finally {
                setSavingName(false);
              }
            }}
          >
            {savingName ? "Saving…" : "Save name"}
          </button>
        </div>
      </div>

      <div className="card">
        {loading ? (
          <div className="page-loading">Loading…</div>
        ) : (
          <>
            <p className="subtitle" style={{ margin: "0 0 12px" }}>
              PNG, JPG or SVG. An SVG is redrawn at 2048px before it is cropped, so it stays as sharp as the
              vector was. Falls back to the default "M" mark when no logo is set.
            </p>
            <div style={{ display: "flex", alignItems: "center", gap: 20, marginBottom: 16 }}>
              <div
                style={{
                  width: 72,
                  height: 72,
                  borderRadius: 12,
                  border: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  overflow: "hidden",
                  background: "var(--surface-alt, var(--surface))",
                  flexShrink: 0,
                }}
              >
                {logoData ? (
                  <img src={logoData} alt="Current logo" style={{ maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }} />
                ) : (
                  <span className="brand-mark" style={{ width: 44, height: 44, fontSize: "calc(20px * var(--font-scale))" }}>M</span>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
                <button type="button" className="btn" disabled={saving} onClick={() => fileInputRef.current?.click()}>
                  {saving ? "Uploading…" : "Upload logo"}
                </button>
                {/* Re-crop what is already saved. Whoever wants the mark
                    straightened a year from now will not have the file it came
                    from, and re-uploading is not the same act as adjusting. */}
                {logoData && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={saving}
                    onClick={() => setEditing({ src: logoData, target: "app" })}
                  >
                    Adjust
                  </button>
                )}
                {logoData && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={saving}
                    // Saved on the click. The app falls back to its plain
                    // wordmark everywhere until a new file is uploaded, and
                    // the original is only on whoever uploaded it's machine.
                    onClick={() => {
                      if (!confirm("Remove the application logo? It disappears from every page until a new one is uploaded.")) return;
                      save(null);
                    }}
                  >
                    Remove logo
                  </button>
                )}
              </div>
              <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/svg+xml,.svg" onChange={pickFor("app")} style={{ display: "none" }} />
            </div>
          </>
        )}
      </div>

      <div className="card">
        <CardHead
          icon="receipt"
          tone="violet"
          title="Company details for invoices"
          subtitle={
            <>
              Customers are sent a <strong>Statement of Account</strong>, not a Sales Invoice — a system that is not
              BIR-accredited may not issue one. The identity your customers see. Nothing here is shown on the sign-in screen, which is reachable by anyone
              with the address — so the company that issues your invoices need not be the name on that page. Leave a field
              blank to keep it off the document.
            </>
          }
        />

        <div className="form-row">
          <label>Invoicing company name</label>
          <input
            value={company.invoice_company_name}
            placeholder={companyName || "Same as the application name"}
            onChange={(e) => setCompany({ ...company, invoice_company_name: e.target.value })}
          />
          <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
            Printed at the top of every Statement of Account and used to sign the emails that carry them. Leave blank to reuse the
            application name above.
          </span>
        </div>

        <div className="form-row">
          <label>Invoice logo</label>
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            <div
              style={{
                width: 110,
                height: 56,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                border: "1px solid var(--border)",
                borderRadius: 6,
                overflow: "hidden",
              }}
            >
              {invoiceLogo ? (
                <img src={invoiceLogo} alt="Invoice logo" style={{ maxWidth: "100%", maxHeight: "100%" }} />
              ) : (
                <span className="subtitle" style={{ fontSize: "max(12px, calc(11px * var(--font-scale)))", margin: 0, textAlign: "center" }}>
                  using the
                  <br />
                  app logo
                </span>
              )}
            </div>
            <button type="button" className="btn btn-sm" onClick={() => invoiceFileRef.current?.click()}>
              Upload invoice logo
            </button>
            {invoiceLogo && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => setEditing({ src: invoiceLogo, target: "invoice" })}
              >
                Adjust
              </button>
            )}
            {invoiceLogo && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={async () => {
                  // Saved the moment it is clicked, and the image itself is
                  // gone — the file it came from is on somebody's machine, not
                  // in the app. Statements raised afterwards fall back to the
                  // application logo, which is the thing this was set up to
                  // avoid, so it is worth a question.
                  if (
                    !confirm(
                      "Remove the invoice logo? Statements will fall back to the application logo until a new one is uploaded."
                    )
                  ) {
                    return;
                  }
                  setError("");
                  try {
                    const data = await api.put("/branding", {
                      logo_data: logoData,
                      invoice_logo_data: null,
                      ...company,
                    });
                    setInvoiceLogo(data.invoice_logo_data || null);
                  } catch (err) {
                    setError(err.message);
                  }
                }}
              >
                Remove
              </button>
            )}
          </div>
          <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
            PNG, JPG or SVG. Appears on the Statement of Account PDF only, which cannot draw a vector — so it is
            saved as a picture, and the Print size is the one to pick for it. Falls back to the application logo when
            none is set.
          </span>
          <input
            ref={invoiceFileRef}
            type="file"
            accept="image/png,image/jpeg,image/svg+xml,.svg"
            onChange={pickFor("invoice")}
            style={{ display: "none" }}
          />
        </div>

        <div className="form-row">
          <label>Registered address</label>
          <textarea
            rows={2}
            value={company.company_address}
            placeholder="Unit 1, Example Building, Taguig City, Metro Manila"
            onChange={(e) => setCompany({ ...company, company_address: e.target.value })}
          />
        </div>

        <div className="grid grid-2">
          <div className="form-row">
            <label>TIN</label>
            <input
              value={company.company_tin}
              placeholder="000-000-000-000"
              onChange={(e) => setCompany({ ...company, company_tin: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>Phone</label>
            <input
              value={company.company_phone}
              onChange={(e) => setCompany({ ...company, company_phone: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>Email</label>
            <input
              type="email"
              value={company.company_email}
              onChange={(e) => setCompany({ ...company, company_email: e.target.value })}
            />
          </div>
          <div className="form-row">
            <label>Website</label>
            <input
              value={company.company_website}
              onChange={(e) => setCompany({ ...company, company_website: e.target.value })}
            />
          </div>
        </div>

        <div className="form-row">
          <label>Peso account</label>
          <textarea
            rows={3}
            value={company.payment_instructions}
            placeholder="Bank / account name / account number"
            onChange={(e) => setCompany({ ...company, payment_instructions: e.target.value })}
          />
          <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))" }}>
            Printed on every statement so local customers know where to pay.
          </span>
        </div>

        <div className="form-row">
          <label>US dollar account (international clients)</label>
          <textarea
            rows={3}
            value={company.payment_instructions_usd}
            placeholder="Bank / account name / account number / correspondent bank"
            onChange={(e) => setCompany({ ...company, payment_instructions_usd: e.target.value })}
          />
        </div>

        <div className="form-row">
          <label>SWIFT / BIC code</label>
          <input
            value={company.swift_code}
            placeholder="BOPIPHMM"
            style={{ textTransform: "uppercase", maxWidth: 220 }}
            onChange={(e) => setCompany({ ...company, swift_code: e.target.value.toUpperCase() })}
          />
          <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
            Eight or eleven characters. Printed with the dollar account so an overseas client&apos;s bank can route the
            transfer.
          </span>
        </div>

        <div className="form-row">
          <label>Statement footer</label>
          <input
            value={company.invoice_footer}
            placeholder="Thank you for your business."
            onChange={(e) => setCompany({ ...company, invoice_footer: e.target.value })}
          />
        </div>


        <div className="form-row" style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
          <label>Statement email subject</label>
          <input
            value={company.invoice_email_subject}
            placeholder={emailDefaults?.subject || ""}
            onChange={(e) => setCompany({ ...company, invoice_email_subject: e.target.value })}
          />
        </div>

        <div className="form-row">
          <label>Statement email message</label>
          <textarea
            rows={14}
            value={company.invoice_email_body}
            placeholder={emailDefaults?.body || ""}
            style={{ fontFamily: "inherit", lineHeight: 1.5 }}
            onChange={(e) => setCompany({ ...company, invoice_email_body: e.target.value })}
          />
          <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block" }}>
            The covering note the statement PDF is attached to. Leave either field blank to use the standard wording shown
            in grey.
          </span>
        </div>

        {emailDefaults?.placeholders && (
          <div className="form-row">
            <span className="subtitle" style={{ fontSize: "calc(12px * var(--font-scale))", display: "block", marginBottom: 6 }}>
              These are replaced when the email is sent:
            </span>
            <div className="table-wrap"><table className="sticky-head">
              <tbody>
                {emailDefaults.placeholders.map(([token, meaning]) => (
                  <tr key={token}>
                    <td style={{ width: 160, fontFamily: "monospace" }}>{token}</td>
                    <td className="subtitle" style={{ margin: 0, whiteSpace: "normal", minWidth: 160 }}>{meaning}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </div>
        )}

        {company.invoice_email_body.trim() !== "" && emailDefaults?.body && (
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            style={{ marginBottom: 12 }}
            onClick={() => setCompany({ ...company, invoice_email_subject: "", invoice_email_body: "" })}
          >
            Reset to the standard wording
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={savingCompany}
          onClick={async () => {
            setSavingCompany(true);
            setError("");
            setSaved(false);
            try {
              // The logo goes along unchanged — the endpoint takes it on every
              // call and leaving it out would clear it.
              const data = await api.put("/branding", {
                logo_data: logoData,
                invoice_logo_data: invoiceLogo,
                ...company,
              });
              setInvoiceLogo(data.invoice_logo_data || null);
              setCompany({
                invoice_company_name: data.invoice_company_name || "",
                company_address: data.company_address || "",
                company_tin: data.company_tin || "",
                company_phone: data.company_phone || "",
                company_email: data.company_email || "",
                company_website: data.company_website || "",
                payment_instructions: data.payment_instructions || "",
                payment_instructions_usd: data.payment_instructions_usd || "",
                swift_code: data.swift_code || "",
                invoice_footer: data.invoice_footer || "",
          invoice_email_subject: data.invoice_email_subject || "",
          invoice_email_body: data.invoice_email_body || "",
              });
              setSaved(true);
            } catch (err) {
              setError(err.message);
            } finally {
              setSavingCompany(false);
            }
          }}
        >
          {savingCompany ? "Saving…" : "Save company details"}
        </button>
      </div>

      {/* The app mark is square everywhere it appears — the sidebar header and
          the sign-in card — while the invoice logo is drawn into a 110×55 box
          on the Statement of Account, so each opens on the shape it is going
          to live in. Either can be changed in the editor. */}
      {editing && (
        <LogoEditor
          file={editing.file}
          src={editing.src}
          title={editing.target === "invoice" ? "Adjust invoice logo" : "Adjust application logo"}
          initialAspect={editing.target === "invoice" ? 2 : 1}
          onCancel={() => setEditing(null)}
          onApply={applyEdited}
        />
      )}
    </div>
  );
}
