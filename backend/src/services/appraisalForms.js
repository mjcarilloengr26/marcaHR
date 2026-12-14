// Annual appraisal forms — one per role — and the scoring rules.
//
// The first four forms are copied from the company's Excel templates
// (Employee_Performance_Evaluation_All_Roles-v2.xlsx): the criteria, their
// order, their sections and their weights are the workbook's. The other five
// (office staff, driver, laborer, welder, construction worker) were written
// for the portal in the same style: three sections, eleven criteria, weights
// adding up to 100%. HR can change any of them in Annual Appraisal → Forms.
//
// Weights are kept as percentages (10 = 0.10 in the workbook) so a total is a
// plain sum that must come to 100. A rating is a whole number from 1 to 5, and
// the weighted score is Σ weight × rating — the workbook's column F, which is
// taken from the manager's rating. The self rating is scored the same way, for
// comparison only.
//
// An appraisal keeps a copy of its form, taken when it is started, so editing a
// form later never changes an appraisal already under way or finished.

const RATING_SCALE = [
  { value: 1, label: "Unsatisfactory" },
  { value: 2, label: "Needs Improvement" },
  { value: 3, label: "Meets Expectations" },
  { value: 4, label: "Exceeds Expectations" },
  { value: 5, label: "Outstanding" },
];

// The workbook's "Overall rating band interpretation" and the Summary
// Dashboard's IF() chain: >= 4.5, >= 3.5, >= 2.8, >= 2.0, otherwise.
const BANDS = [
  { min: 4.5, range: "4.50 – 5.00", label: "Outstanding", long: "Outstanding (Far Exceeds Expectations)", tone: "outstanding",
    meaning: "Consistently delivers exceptional business impact and technical excellence." },
  { min: 3.5, range: "3.50 – 4.49", label: "Exceeds Expectations", long: "Exceeds Expectations", tone: "exceeds",
    meaning: "Frequently surpasses role objectives and technical quality standards." },
  { min: 2.8, range: "2.80 – 3.49", label: "Meets Expectations", long: "Meets Expectations", tone: "meets",
    meaning: "Consistently fulfills role responsibilities cleanly and effectively." },
  { min: 2.0, range: "2.00 – 2.79", label: "Needs Improvement", long: "Needs Improvement", tone: "needs",
    meaning: "Inconsistent performance; targeted action plan required in specific areas." },
  { min: 0, range: "1.00 – 1.99", label: "Unsatisfactory", long: "Unsatisfactory", tone: "unsatisfactory",
    meaning: "Fails to meet minimum criteria; formal performance recovery plan mandated." },
];

const { EXTRA_FORMS } = require("./extraRoles");

function bandFor(score) {
  if (score === null || score === undefined || !Number.isFinite(Number(score))) return null;
  return BANDS.find((b) => Number(score) >= b.min - 1e-9) || BANDS[BANDS.length - 1];
}

const f = (title, subtitle, jobTitles, sections) => ({
  name: title,
  subtitle,
  job_titles: jobTitles,
  sections: sections.map(([sectionTitle, items]) => ({
    title: sectionTitle,
    items: items.map(([text, weight]) => ({ text, weight })),
  })),
});

const DEFAULT_FORMS = [
  f("Systems Engineer", "Performance Evaluation Framework & Rating Sheet for Systems Engineer", ["system engineer", "systems engineer"], [
    ["Core Technical Competencies", [
      ["System Architecture & Design Excellence", 10],
      ["Infrastructure Automation, IaC & Scripting (Python, Bash, Terraform)", 10],
      ["System Reliability, Uptime & High Availability Management", 10],
      ["Security Hardening, Compliance & Vulnerability Remediation", 8],
      ["Monitoring, Observability & Performance Tuning", 7],
    ]],
    ["Operational Execution & Problem Solving", [
      ["Incident Response, RCA (Root Cause Analysis) & Troubleshooting", 10],
      ["Change Management & Risk Mitigation during Deployments", 8],
      ["Technical Documentation, Diagrams & Standard Operating Procedures (SOPs)", 7],
    ]],
    ["Professional Competencies & Soft Skills", [
      ["Cross-functional Collaboration & Communication with Stakeholders", 10],
      ["Project Ownership, On-time Delivery & Task Prioritization", 10],
      ["Continuous Learning, Innovation & Technology Research", 10],
    ]],
  ]),
  f("Electrician", "Performance Evaluation Framework & Rating Sheet for Electrician", ["electrician"], [
    ["Electrical Safety & Regulatory Compliance", [
      ["Adherence to NEC / OSHA Standards & Lockout/Tagout (LOTO) Procedures", 15],
      ["Personal Protective Equipment (PPE) Usage & Workplace Safety Leadership", 10],
      ["Hazard Identification, Mitigation & Risk Prevention", 5],
    ]],
    ["Technical Skills & Quality of Work", [
      ["Electrical Conduit Bending, Wiring, Termination & Assembly Quality", 12],
      ["Blueprints, Schematics & Technical Diagram Reading Accuracy", 10],
      ["Diagnostic Troubleshooting & Electrical Fault Finding Efficiency", 10],
      ["Equipment Installation, Calibration & Preventive Maintenance Execution", 8],
    ]],
    ["Work Ethic, Collaboration & Operations", [
      ["Work Order Completion Rate & Time Management", 10],
      ["Tool, Instrument & Inventory Management", 5],
      ["Team Communication, Field Coordination & Apprenticeship Mentorship", 10],
      ["Documentation of Maintenance Logs & Inspection Reports", 5],
    ]],
  ]),
  f("Sales Engineer", "Performance Evaluation Framework & Rating Sheet for Sales Engineer", ["sales engineer"], [
    ["Sales Performance & Revenue Generation", [
      ["Quota Attainment & Revenue Target Achievement", 20],
      ["Pipeline Contribution, Technical Deal Qualification & Lead Conversion", 15],
      ["Proposal / RFP & Bid Technical Response Accuracy & Speed", 10],
    ]],
    ["Technical Solutioning & Client Engagement", [
      ["Solution Design & Alignment with Customer Technical Requirements", 15],
      ["Proof of Concept (POC) / Product Demonstration Success Rate", 15],
      ["Client Discovery & Technical Value Proposition Presentation", 10],
    ]],
    ["Cross-functional Alignment & Professional Skills", [
      ["Collaboration with Account Managers & Product Engineering Teams", 8],
      ["Industry Knowledge & Competitor Solution Analysis", 7],
    ]],
  ]),
  f("Project Engineer", "Performance Evaluation Framework & Rating Sheet for Project Engineer", ["project engineer"], [
    ["Project Execution & Delivery", [
      ["On-Time Project Milestone Completion & Scope Adherence", 20],
      ["Project Budget Control & Cost Variance Management", 15],
      ["Quality Assurance, Technical Inspection & Compliance Verification", 15],
    ]],
    ["Engineering Coordination & Risk Management", [
      ["Engineering Design Review, CAD/Submittal Verification & Approval", 10],
      ["Site/Vendor/Contractor Coordination & Resource Allocation", 10],
      ["Risk Assessment, Mitigation Planning & Change Order Management", 10],
    ]],
    ["Communication & Reporting", [
      ["Stakeholder Reporting, Status Updates & Client Communication", 10],
      ["Project Documentation, As-Builts & Commissioning Handover", 10],
    ]],
  ]),
  f("Project Manager", "Performance Evaluation Framework & Rating Sheet for Project Manager",
    ["project manager", "projects manager", "project management", "construction manager"], [
    ["Project Delivery & Commercial Results", [
      ["Projects Delivered on Time, Within Scope & to the Client's Acceptance", 15],
      ["Budget, Gross Margin & Cost Control Across the Project Portfolio", 15],
      ["Progress Billing, Variation Orders & Collection Support", 10],
    ]],
    ["Planning, Risk & Quality", [
      ["Project Planning, Scheduling & Resource Allocation Across Teams", 10],
      ["Risk, Issue & Change Management; Contract Compliance", 10],
      ["Quality, Safety & Statutory Compliance on All Sites", 10],
    ]],
    ["Leadership & Stakeholder Management", [
      ["Client Relationship, Reporting & Escalation Handling", 8],
      ["Leading, Coaching & Developing Project Engineers and Supervisors", 8],
      ["Coordination with Sales, Costing, Purchasing & Finance", 6],
      ["Subcontractor & Supplier Management", 4],
      ["Decision-making, Ownership & Integrity", 4],
    ]],
  ]),
  f("Project Supervisor", "Performance Evaluation Framework & Rating Sheet for Project Supervisor",
    ["project supervisor", "site supervisor", "construction supervisor", "electrical supervisor", "field supervisor", "site in charge"], [
    ["Site Safety & Control", [
      ["Site Safety Leadership: Toolbox Talks, PPE, Permits & Zero Accidents", 15],
      ["Daily Work Planning & Manpower Deployment", 10],
      ["Housekeeping, Material Control & Tool Accountability on Site", 8],
    ]],
    ["Work Execution & Quality", [
      ["Daily Progress Against the Schedule (Look-ahead Plan)", 12],
      ["Workmanship Quality: Done to Drawings, Specs & Code", 12],
      ["Inspection, Testing & Punch-list Close-out", 8],
      ["Accurate Daily Reports, Manpower Logs & Site Diaries", 8],
    ]],
    ["Leadership & Coordination", [
      ["Leading, Instructing & Disciplining the Crew Fairly", 10],
      ["Coordination with the Project Engineer, Client & Other Trades", 7],
      ["Problem Solving & Escalation of Site Issues", 5],
      ["Attendance, Punctuality & Being on Site", 5],
    ]],
  ]),
  f("Safety Officer", "Performance Evaluation Framework & Rating Sheet for Safety Officer",
    ["safety", "safety officer", "safety practitioner", "safety engineer", "hse", "ehs", "osh", "safety and health", "hse officer", "ehs officer", "osh officer"], [
    ["Safety Compliance & Programs", [
      ["Compliance with DOLE OSH Standards (RA 11058, DO 198) & the Construction Safety & Health Program", 15],
      ["Work Permits: Hot Work, Work at Heights, Confined Space & LOTO", 10],
      ["Site Safety Inspections, Audits & Closing Out Findings", 10],
    ]],
    ["Incident Prevention & Response", [
      ["Hazard Identification, Risk Assessment (HIRAC) & Controls", 12],
      ["Incident & Near-miss Reporting, Investigation & Corrective Action", 10],
      ["Emergency Preparedness, Drills, First Aid & Fire Safety", 8],
      ["Safety Statistics & Reports Submitted on Time (incl. DOLE reports)", 8],
    ]],
    ["Training & Influence", [
      ["Safety Orientation, Toolbox Talks & Training of Workers", 10],
      ["PPE Supply, Inspection & Correct Use", 6],
      ["Firmness & Fairness in Stopping Unsafe Work", 6],
      ["Coordination with Supervisors, Clients & Subcontractors", 5],
    ]],
  ]),
  f("AutoCAD Operator", "Performance Evaluation Framework & Rating Sheet for AutoCAD Operator",
    ["autocad", "cad operator", "cad drafter", "cad technician", "drafter", "draftsman", "draftsperson", "drafting"], [
    ["Drawing Quality & Accuracy", [
      ["Accuracy of Drawings Against Mark-ups, Site Data & Calculations", 15],
      ["Compliance with Drafting Standards, Layers, Title Blocks & Symbols", 10],
      ["Completeness: Dimensions, Notes, Schedules & Bill of Materials", 10],
    ]],
    ["Output & Document Control", [
      ["On-time Delivery of Shop Drawings, Layouts & As-builts", 12],
      ["Revision Control, File Naming & Drawing Register", 10],
      ["Proficiency with AutoCAD (and Revit / Other CAD Tools)", 10],
      ["Plotting, Printing & Transmittal of Drawings", 6],
    ]],
    ["Teamwork & Growth", [
      ["Taking Mark-ups and Instructions from Engineers Correctly", 9],
      ["Site Verification & Measurement When Required", 6],
      ["Learning Electrical / Mechanical Drawing Conventions", 6],
      ["Attendance, Punctuality & Professional Conduct", 6],
    ]],
  ]),
  f("Technical Design Engineer", "Performance Evaluation Framework & Rating Sheet for Technical Design Engineer",
    ["design engineer", "technical design", "electrical design", "design and estimate", "designer"], [
    ["Engineering Design Quality", [
      ["Correct Design Calculations: Load, Voltage Drop, Short Circuit & Protection Coordination", 15],
      ["Compliance with the PEC, Utility Rules & Client Specifications", 12],
      ["Equipment Sizing, Selection & Technical Specifications", 10],
    ]],
    ["Deliverables & Estimates", [
      ["Design Drawings, Single-line Diagrams & Layouts Issued on Time", 12],
      ["Bill of Quantities & Cost Estimates Accurate Enough to Win Without Losses", 10],
      ["Design Reviews, Checking & Approval of Submittals", 8],
      ["Design Change Control & As-built Updates", 6],
    ]],
    ["Collaboration & Development", [
      ["Technical Support to Sales, Projects & Site Teams", 10],
      ["Value Engineering & Practical, Buildable Designs", 7],
      ["Guidance of AutoCAD Operators & Junior Engineers", 5],
      ["Learning New Standards, Software & Technologies", 5],
    ]],
  ]),
  f("Office Staff / Admin", "Performance Evaluation Framework & Rating Sheet for Office Staff / Admin",
    ["office", "admin", "secretary", "clerk", "receptionist", "encoder", "assistant"], [
    ["Administrative Accuracy & Quality of Work", [
      ["Accuracy & Completeness of Records, Encoding & Filing", 12],
      ["Document Control: Contracts, Permits, Quotations & Correspondence", 10],
      ["On-time Reports & Government Submissions (BIR, SSS, PhilHealth, Pag-IBIG)", 10],
      ["Proficiency with Office Software, the HR Portal & Office Equipment", 8],
    ]],
    ["Office Operations & Support", [
      ["Scheduling, Calendar & Meeting Coordination", 8],
      ["Purchasing Support, Office Supplies & Petty Cash Handling", 10],
      ["Front Desk, Telephone & Client / Visitor Handling", 10],
    ]],
    ["Professional Conduct & Teamwork", [
      ["Confidentiality & Handling of Sensitive Company Information", 10],
      ["Responsiveness, Follow-through & Time Management", 8],
      ["Collaboration & Communication with Field Teams and Management", 8],
      ["Attendance, Punctuality & Professional Conduct", 6],
    ]],
  ]),
  // HR staff. The longer titles ("hr assistant", "hr admin", "payroll") beat
  // the Office Staff words ("assistant", "admin", "clerk") on length.
  f("HR Staff", "Performance Evaluation Framework & Rating Sheet for HR Staff",
    ["hr", "hrd", "human resource", "personnel", "recruit", "payroll", "timekeeper", "talent acquisition", "compensation", "hr officer",
     "hr assistant", "hr admin", "admin hr", "hr clerk", "hr secretary", "personnel assistant", "payroll assistant", "payroll clerk"], [
    ["HR Operations, Payroll & Compliance", [
      ["Payroll Accuracy, Timekeeping & On-time Salary Release", 12],
      ["Government Contributions & Remittances on Time (SSS, PhilHealth, Pag-IBIG, BIR)", 10],
      ["Compliance with the Labor Code, DOLE Rules & Company Policies", 10],
      ["201 Files, HR Records & Data Privacy (Data Privacy Act)", 8],
    ]],
    ["Talent & Employee Relations", [
      ["Recruitment, Selection & Onboarding: Time-to-Fill and Quality of Hire", 10],
      ["Employee Relations, Grievances & Discipline Cases Handled with Due Process", 10],
      ["Training, Development & Performance Appraisal Administration", 8],
      ["Leave, Benefits & Employee Requests Handled Accurately and Promptly", 8],
    ]],
    ["Professional Conduct & Teamwork", [
      ["Confidentiality, Fairness & Integrity in Dealing with Employees", 10],
      ["Communication & Coordination with Management and Field Teams", 8],
      ["Attendance, Punctuality & Professional Conduct", 6],
    ]],
  ]),
  // Finance staff. "finance assistant", "finance admin" beat the Office Staff
  // words on length; "accounting"/"billing" already do.
  f("Finance Staff", "Performance Evaluation Framework & Rating Sheet for Finance Staff",
    ["finance", "financial", "accounting", "accountant", "bookkeeper", "cashier", "treasury", "billing", "collection", "collector",
     "accounts payable", "accounts receivable", "audit", "ar clerk", "ap clerk", "ar assistant", "ap assistant", "finance assistant", "finance admin", "finance clerk", "finance secretary"], [
    ["Financial Accuracy & Reporting", [
      ["Accuracy of Journal Entries, Ledgers & Account Reconciliations", 12],
      ["Timely Month-end Closing & Financial Reports", 10],
      ["Tax Compliance & Filing on Time (BIR: VAT, Withholding & Income Tax)", 10],
      ["Accounting Software & Spreadsheets; Clean, Traceable Records", 8],
    ]],
    ["Cash, Billing & Controls", [
      ["Billing, Invoicing & Collection of Receivables", 10],
      ["Accounts Payable, Supplier Payments & Official Receipts", 10],
      ["Cash Handling, Petty Cash, Bank Deposits & Disbursement Controls", 10],
      ["Budget Monitoring, Project Costing Support & Cost Control", 6],
    ]],
    ["Professional Conduct & Teamwork", [
      ["Integrity, Confidentiality & Compliance with Internal Controls", 10],
      ["Coordination with Sales, Projects, Purchasing & Management", 8],
      ["Attendance, Punctuality & Professional Conduct", 6],
    ]],
  ]),
  f("Driver", "Performance Evaluation Framework & Rating Sheet for Driver", ["driver", "chauffeur"], [
    ["Road Safety & Compliance", [
      ["Safe Driving Record: Defensive Driving, No Accidents or Traffic Violations", 15],
      ["Compliance with LTO Rules, Valid License & Vehicle Documents (OR/CR, Insurance)", 10],
      ["Pre-trip Inspection & Daily Vehicle Safety Checks", 10],
    ]],
    ["Vehicle Care & Trip Execution", [
      ["Vehicle Maintenance Scheduling, Cleanliness & Reporting of Defects", 10],
      ["On-time Trips, Route Planning & Delivery Schedule Adherence", 12],
      ["Safe Loading, Securing & Delivery of Materials, Tools and Equipment", 10],
      ["Fuel Use Efficiency & Accuracy of Trip Logs and Fuel Receipts", 8],
    ]],
    ["Conduct & Coordination", [
      ["Courtesy & Care with Passengers, Clients and Site Personnel", 8],
      ["Coordination with Dispatch, Office and Site Teams", 7],
      ["Attendance, Punctuality & Availability for Assigned Trips", 5],
      ["Fitness for Duty: Sober, Rested & Alert When Driving", 5],
    ]],
  ]),
  f("Laborer", "Performance Evaluation Framework & Rating Sheet for Laborer", ["laborer", "labourer", "helper", "utility"], [
    ["Safety & Site Discipline", [
      ["Adherence to Site Safety Rules & Toolbox Talks (DOLE OSH Standards)", 15],
      ["Correct PPE Use: Hard Hat, Safety Shoes, Gloves & Harness", 10],
      ["Housekeeping, Site Cleanliness & Hazard Reporting", 10],
    ]],
    ["Work Output & Quality", [
      ["Work Output & Completion of Assigned Daily Tasks", 12],
      ["Proper Material Handling, Lifting Technique & Hauling", 10],
      ["Following Instructions from the Foreman & Skilled Workers", 10],
      ["Care and Return of Tools, Equipment & Materials", 8],
    ]],
    ["Work Ethic & Teamwork", [
      ["Attendance, Punctuality & Reliability", 10],
      ["Teamwork & Willingness to Help Across Crews", 6],
      ["Learning New Skills & Readiness for Skilled Work", 5],
      ["Conduct, Respect & Compliance with Company Policies", 4],
    ]],
  ]),
  f("Welder", "Performance Evaluation Framework & Rating Sheet for Welder", ["welder", "fabricator"], [
    ["Welding Safety & Compliance", [
      ["Hot Work Safety: Fire Watch, Ventilation & Permit Compliance", 12],
      ["Welding PPE: Helmet, Gloves, Apron & Eye / Respiratory Protection", 8],
      ["Safe Handling of Gas Cylinders, Welding Machines & Electrical Leads", 8],
    ]],
    ["Weld Quality & Technical Skill", [
      ["Weld Quality: Penetration, Fusion & Freedom from Defects (Visual / NDT Results)", 15],
      ["Reading Shop Drawings, Weld Symbols & WPS Requirements", 10],
      ["Fit-up, Alignment & Dimensional Accuracy of Fabricated Parts", 10],
      ["Process Skill (SMAW / GMAW / GTAW as Required) & Current Certification (TESDA / AWS)", 10],
    ]],
    ["Productivity & Work Habits", [
      ["Work Output & Completion of Fabrication Jobs on Schedule", 10],
      ["Use of Consumables (Electrodes, Wire & Gas) Without Waste", 5],
      ["Equipment Care, Grinding / Finishing & Workplace Housekeeping", 6],
      ["Teamwork, Communication & Attendance", 6],
    ]],
  ]),
  f("Construction Worker", "Performance Evaluation Framework & Rating Sheet for Construction Worker",
    ["construction", "mason", "carpenter", "steelman", "painter", "skilled worker"], [
    ["Construction Safety & Compliance", [
      ["Adherence to DOLE OSH Standards (RA 11058) & Site Safety Rules", 12],
      ["PPE Use & Fall Protection When Working at Heights", 10],
      ["Safe Use of Scaffolding, Ladders, Power Tools & Equipment", 8],
    ]],
    ["Workmanship & Quality", [
      ["Workmanship Quality: Masonry, Carpentry, Concrete or Steel Works", 15],
      ["Reading Plans, Measurements & Following Specifications", 10],
      ["Accuracy in Layout, Leveling & Alignment", 8],
      ["Avoiding Rework & Passing Inspections the First Time", 7],
    ]],
    ["Productivity & Teamwork", [
      ["Daily Output & Meeting Work Schedules", 10],
      ["Material Use, Waste Reduction & Care of Tools", 7],
      ["Teamwork & Coordination with the Foreman and Other Trades", 8],
      ["Attendance, Punctuality & Conduct on Site", 5],
    ]],
  ]),
  // Further roles of a construction and electrical contractor.
  ...EXTRA_FORMS,
];

const LIMITS = { name: 80, subtitle: 160, section: 120, item: 240, sections: 12, items: 40, jobTitle: 60, jobTitles: 20 };

// Ref IDs are the workbook's C-01, C-02, … numbered down the whole form.
function withRefs(sections) {
  let n = 0;
  return sections.map((s) => ({
    title: s.title,
    items: s.items.map((it) => ({ ref: `C-${String(++n).padStart(2, "0")}`, text: it.text, weight: Number(it.weight) })),
  }));
}

function allItems(form) {
  return (form?.sections || []).flatMap((s) => s.items);
}

function totalWeight(form) {
  return Math.round(allItems(form).reduce((sum, it) => sum + Number(it.weight || 0), 0) * 100) / 100;
}

// Cleans and checks a form sent by HR. Returns { form } or { error }.
function cleanForm(body) {
  const b = body || {};
  const name = String(b.name || "").trim();
  if (!name) return { error: "Give the form a name, such as the job title it is for." };
  if (name.length > LIMITS.name) return { error: `Keep the form name under ${LIMITS.name} characters.` };
  const subtitle = String(b.subtitle || "").trim().slice(0, LIMITS.subtitle) || `Performance Evaluation Framework & Rating Sheet for ${name}`;
  const jobTitles = [...new Set((Array.isArray(b.job_titles) ? b.job_titles : String(b.job_titles || "").split(","))
    .map((t) => String(t).trim().toLowerCase())
    .filter(Boolean)
    .map((t) => t.slice(0, LIMITS.jobTitle)))].slice(0, LIMITS.jobTitles);
  const rawSections = Array.isArray(b.sections) ? b.sections : [];
  if (rawSections.length === 0) return { error: "Add at least one section with criteria." };
  if (rawSections.length > LIMITS.sections) return { error: `A form can have up to ${LIMITS.sections} sections.` };
  const sections = [];
  let count = 0;
  for (const [si, s] of rawSections.entries()) {
    const title = String(s?.title || "").trim();
    if (!title) return { error: `Section ${si + 1} needs a title.` };
    if (title.length > LIMITS.section) return { error: `Keep section titles under ${LIMITS.section} characters.` };
    const items = [];
    for (const [ii, it] of (Array.isArray(s.items) ? s.items : []).entries()) {
      const text = String(it?.text || "").trim();
      if (!text) return { error: `Criterion ${ii + 1} in "${title}" is blank.` };
      if (text.length > LIMITS.item) return { error: `Keep each criterion under ${LIMITS.item} characters.` };
      const weight = Math.round(Number(it.weight) * 100) / 100;
      if (!Number.isFinite(weight) || weight <= 0 || weight > 100) {
        return { error: `Give "${text.slice(0, 50)}" a weight above 0%.` };
      }
      items.push({ text, weight });
    }
    if (items.length === 0) return { error: `Section "${title}" has no criteria.` };
    count += items.length;
    sections.push({ title, items });
  }
  if (count > LIMITS.items) return { error: `A form can have up to ${LIMITS.items} criteria.` };
  const total = totalWeight({ sections });
  if (Math.abs(total - 100) > 0.001) {
    return { error: `The weights add up to ${total}%. They must add up to exactly 100%.` };
  }
  return { form: { name, subtitle, job_titles: jobTitles, sections } };
}

// The form whose job-title word matches the employee's position. The longest
// match wins, so "Sales Engineer" picks Sales Engineer rather than a shorter
// word that also happens to appear in it.
// Words that say the person is still learning. When a job title has one, it
// decides the form over the trade.
const TRAINEE_WORDS = new Set(["trainee", "trainees", "intern", "interns", "ojt", "apprentice", "apprentices"]);

function matchForm(position, forms) {
  const p = ` ${String(position || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (!p.trim()) return null;
  let best = null;
  for (const form of forms) {
    if (form.active === false) continue;
    for (const word of form.job_titles || []) {
      const w = String(word).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!w) continue;
      let score;
      if (TRAINEE_WORDS.has(w)) {
        // A trainee word must be a whole word ("intern" is not "internal")
        // and it outranks the trade: "Electrician Trainee" is a trainee.
        if (!p.includes(` ${w} `)) continue;
        score = 1000 + w.length;
      } else {
        // Whole words only ("admin" must not match "badminton"), but a word may
        // be the start of a longer one ("electrician" in "electricians").
        if (!p.includes(` ${w}`)) continue;
        score = w.length;
      }
      if (!best || score > best.len) best = { form, len: score };
    }
  }
  return best ? best.form : null;
}

// Ratings: { "C-01": 4, … }. Returns { ratings, missing } keeping only valid
// whole numbers 1–5 for refs that exist on the form.
function cleanRatings(raw, form) {
  const out = {};
  const missing = [];
  const src = raw && typeof raw === "object" ? raw : {};
  for (const it of allItems(form)) {
    const v = Number(src[it.ref]);
    if (Number.isInteger(v) && v >= 1 && v <= 5) out[it.ref] = v;
    else missing.push(it.ref);
  }
  return { ratings: out, missing };
}

// Σ weight × rating, over 100 because weights are percentages. Null until
// every criterion is rated, so a half-done sheet never shows a low score.
function scoreOf(form, ratings) {
  const items = allItems(form);
  if (items.length === 0) return null;
  let sum = 0;
  for (const it of items) {
    const v = Number(ratings?.[it.ref]);
    if (!Number.isInteger(v) || v < 1 || v > 5) return null;
    sum += (it.weight / 100) * v;
  }
  return Math.round(sum * 100) / 100;
}

// The employee's certification at the bottom of the form. They tick it before
// sending the self-assessment; the exact words, with their name and the
// period filled in, are kept on the appraisal as a record of what they agreed to.
function certificationText({ name, periodStart, periodEnd }) {
  return (
    `I, ${name}, certify that I personally answered this self-assessment for the review period ` +
    `${periodStart} to ${periodEnd}. The ratings and notes are my own honest judgement of my work. ` +
    `No one else answered it for me, and I did not let anyone else use my portal account to do so. ` +
    `I understand that a false certification is a breach of company policy and may lead to disciplinary action.`
  );
}

module.exports = {
  certificationText,
  RATING_SCALE,
  BANDS,
  DEFAULT_FORMS,
  bandFor,
  withRefs,
  allItems,
  totalWeight,
  cleanForm,
  matchForm,
  cleanRatings,
  scoreOf,
};
