// Default job descriptions, one per role form (keyed by the form's name).
// They are filled into a form only while its description is still empty, so
// whatever HR writes in "Forms by role" is never overwritten.
//
// Shape: { summary, duties: [..], qualifications: [..] }

const LIMITS = { summary: 800, line: 240, duties: 20, qualifications: 12 };

const DEFAULT_JOB_DESCRIPTIONS = {
  "Systems Engineer": {
    summary:
      "Designs, builds and keeps running the control, automation and IT systems the company delivers and uses, so that they are reliable, secure and well documented.",
    duties: [
      "Design system architecture for projects: SCADA, PLC / RTU networks, servers and communication links",
      "Configure, program and test systems before and during commissioning (FAT / SAT)",
      "Automate routine work with scripts and infrastructure-as-code; keep configurations under version control",
      "Monitor system health, uptime and performance; tune and patch on schedule",
      "Lead incident response and root-cause analysis; write the corrective action",
      "Harden systems: access control, backups, updates and vulnerability fixes",
      "Prepare technical documents: diagrams, IP plans, SOPs and as-built records",
      "Support Sales and Project Engineers with technical proposals and site surveys",
    ],
    qualifications: [
      "Bachelor's degree in Electronics, Electrical, Computer Engineering or Computer Science",
      "Experience with industrial control or IT infrastructure (networking, Windows / Linux servers)",
      "Scripting skill (Python, PowerShell or Bash) is an advantage",
      "Willing to travel to project sites",
    ],
  },
  Electrician: {
    summary:
      "Installs, maintains and troubleshoots electrical systems and equipment on project sites and in the shop, safely and to code.",
    duties: [
      "Install conduits, cable trays, wiring, panels and terminations according to approved drawings",
      "Read and follow blueprints, single-line diagrams and schematics",
      "Test, troubleshoot and repair electrical faults using proper instruments",
      "Carry out preventive maintenance and calibration of electrical equipment",
      "Follow the Philippine Electrical Code (PEC), OSH standards and lockout / tagout (LOTO) at all times",
      "Keep tools, instruments and materials in good order and accounted for",
      "Fill in job reports, maintenance logs and inspection checklists accurately",
      "Guide apprentices and helpers on the job",
    ],
    qualifications: [
      "TESDA Electrical Installation & Maintenance NC II, or Registered Master Electrician (RME) for senior roles",
      "Experience in industrial or commercial electrical work",
      "Knows the PEC and basic electrical safety",
      "Physically fit; willing to work at heights and on site",
    ],
  },
  "Sales Engineer": {
    summary:
      "Wins and grows business by matching the company's products and engineering services to each customer's technical needs.",
    duties: [
      "Find and qualify leads; build and keep the sales pipeline up to date",
      "Visit customers, understand their requirements and propose the right solution",
      "Prepare technical proposals, quotations and bid / RFQ responses on time",
      "Give product presentations, demonstrations and proofs of concept",
      "Work with Costing, Projects and Engineering on scope, price and delivery",
      "Follow up quotations, negotiate and close orders; hand over won jobs to Projects",
      "Track competitors, prices and market trends",
      "Meet the monthly and annual sales targets",
    ],
    qualifications: [
      "Bachelor's degree in Electrical, Electronics or Mechanical Engineering",
      "Experience in technical or industrial sales is an advantage",
      "Clear speaker and writer in English and Filipino",
      "Has a driver's license and is willing to travel",
    ],
  },
  "Project Engineer": {
    summary:
      "Plans and runs projects from award to handover, on time, within budget and to the required quality and safety standards.",
    duties: [
      "Plan the project schedule, manpower, materials and equipment",
      "Supervise site work, subcontractors and suppliers; hold coordination meetings",
      "Review and submit drawings, materials submittals and method statements for approval",
      "Control the project budget; prepare progress billings and change orders",
      "Inspect work quality, run tests and commissioning, and close punch lists",
      "Enforce site safety rules and permits together with the safety officer",
      "Report progress to management and the client; keep minutes and records",
      "Prepare as-built drawings and turnover documents at handover",
    ],
    qualifications: [
      "Licensed Electrical or Mechanical Engineer (PRC) preferred",
      "Experience running construction or installation projects",
      "Knows scheduling tools (MS Project, Primavera or similar) and AutoCAD",
      "Basic Occupational Safety & Health (BOSH) training is an advantage",
    ],
  },
  "Project Manager": {
    summary:
      "Leads the company's projects from contract award to turnover, answering for schedule, cost, quality, safety and the client relationship.",
    duties: [
      "Plan and approve project schedules, budgets and resource plans with the Project Engineers",
      "Monitor progress, cost and gross margin of every project; act early on delays and overruns",
      "Be the main contact of the client; hold progress meetings and send reports",
      "Approve variation orders, progress billings and subcontractor payments",
      "Manage contracts, risks and claims; make sure the work meets the contract",
      "Make sure every site follows the safety program and quality plan",
      "Lead, coach and evaluate Project Engineers, Supervisors and site staff",
      "Close out projects: turnover documents, acceptance and final billing",
    ],
    qualifications: [
      "Licensed Electrical, Mechanical or Civil Engineer (PRC)",
      "Several years managing construction or electrical / mechanical installation projects",
      "Strong in scheduling, cost control and contract administration",
      "Leader who communicates clearly with clients and crews",
    ],
  },
  "Project Supervisor": {
    summary:
      "Runs the work on site every day: leads the crew, keeps them safe and makes sure the work is done right and on schedule.",
    duties: [
      "Plan the day's work and assign the crew, tools and materials",
      "Lead toolbox talks; enforce PPE, permits and site safety rules",
      "Supervise installation so it follows the drawings, specifications and code",
      "Check work quality, take part in inspections and close punch-list items",
      "Keep daily reports, manpower logs and the site diary",
      "Control materials and tools on site and report shortages early",
      "Coordinate with the Project Engineer, the client's representative and other trades",
      "Train, guide and fairly discipline crew members",
    ],
    qualifications: [
      "Graduate of an engineering or technical course, or long experience as a lead tradesman",
      "Several years of site experience in electrical or construction work",
      "Can read drawings and plan work",
      "Basic Occupational Safety & Health (BOSH) training is an advantage",
    ],
  },
  "Safety Officer": {
    summary:
      "Keeps people safe at work by running the company's occupational safety and health program on every site, in line with DOLE rules.",
    duties: [
      "Carry out the Construction Safety & Health Program in line with RA 11058 and DOLE D.O. 198",
      "Inspect sites daily; stop unsafe work and make sure findings are fixed",
      "Issue and check work permits: hot work, work at heights, confined space, LOTO",
      "Lead hazard identification and risk assessment (HIRAC) before work starts",
      "Investigate accidents and near misses; report them and follow up corrective actions",
      "Give safety orientation, toolbox talks and trainings; keep training records",
      "Make sure PPE, first-aid kits and fire extinguishers are available and in good condition",
      "Prepare safety reports and statistics, including reports required by DOLE",
    ],
    qualifications: [
      "DOLE-accredited Safety Officer (SO2 or SO3 for construction sites)",
      "BOSH / COSH training certificate",
      "Experience in construction or industrial safety",
      "Firm but approachable; good at teaching workers",
    ],
  },
  "AutoCAD Operator": {
    summary:
      "Turns engineers' designs, mark-ups and site data into clear, accurate drawings for approval, construction and turnover.",
    duties: [
      "Prepare shop drawings, layouts, single-line diagrams and details in AutoCAD",
      "Update drawings from engineers' mark-ups and site measurements",
      "Follow the company's drafting standards: layers, title blocks, symbols and scales",
      "Prepare as-built drawings at the end of projects",
      "Keep the drawing register, revisions and file names in order",
      "Plot, print and send drawings with transmittals",
      "Go to site to measure and verify when needed",
    ],
    qualifications: [
      "Graduate of drafting technology, an engineering course or a TESDA drafting course",
      "Skilled in AutoCAD; Revit or other CAD software is an advantage",
      "Can read electrical, mechanical and architectural drawings",
      "Careful and accurate, with an eye for detail",
    ],
  },
  "Technical Design Engineer": {
    summary:
      "Designs the electrical and technical solutions the company sells and builds, with sound calculations, compliant drawings and accurate estimates.",
    duties: [
      "Do design calculations: load schedules, voltage drop, short circuit and protection coordination",
      "Select and size equipment and write technical specifications",
      "Prepare and check design drawings and single-line diagrams with the AutoCAD team",
      "Prepare bills of quantities and cost estimates for proposals",
      "Make sure designs follow the PEC, utility rules and the client's specifications",
      "Review submittals and handle design changes during the project",
      "Support Sales, Projects and the site with technical answers",
      "Propose value engineering that saves cost without lowering quality",
    ],
    qualifications: [
      "Licensed Electrical Engineer (PRC); Professional Electrical Engineer is an advantage",
      "Experience in electrical design for industrial or commercial projects",
      "Skilled in AutoCAD and design / calculation software (e.g. ETAP, Excel)",
      "Knows the Philippine Electrical Code and utility requirements",
    ],
  },
  "Office Staff / Admin": {
    summary:
      "Keeps the office running: records, documents, schedules, supplies and front-desk work, so that management and field teams can focus on their jobs.",
    duties: [
      "Encode, file and keep company records and documents complete and in order",
      "Prepare and track contracts, permits, quotations and correspondence",
      "Prepare reports and government submissions on time",
      "Manage calendars, meetings and travel arrangements",
      "Handle office supplies, purchase requests and petty cash",
      "Answer calls, receive visitors and route messages and deliveries",
      "Keep company information confidential",
    ],
    qualifications: [
      "Bachelor's degree in Business Administration, Office Administration or a related course",
      "Good with MS Office / Google Workspace and the HR portal",
      "Organized, accurate and discreet",
      "Good written and spoken English and Filipino",
    ],
  },
  "HR Staff": {
    summary:
      "Runs the people side of the company: hiring, records, payroll, benefits, employee relations and compliance with labor law.",
    duties: [
      "Prepare payroll from approved timekeeping, leave and overtime; release salaries on time",
      "File and remit SSS, PhilHealth, Pag-IBIG and BIR withholding on time",
      "Recruit, screen, interview and onboard new employees; prepare employment contracts",
      "Keep 201 files and HR records complete, current and private under the Data Privacy Act",
      "Handle leave, benefits, loans and employee requests",
      "Handle grievances and discipline cases with due process (notice to explain, hearing, decision)",
      "Coordinate trainings and run the annual performance appraisal",
      "Keep company policies in line with the Labor Code and DOLE rules",
    ],
    qualifications: [
      "Bachelor's degree in Psychology, Human Resource Management or a related course",
      "Knows the Labor Code, DOLE rules and government contributions",
      "Experience with payroll and HR systems",
      "Trustworthy with confidential information; fair and approachable",
    ],
  },
  "Finance Staff": {
    summary:
      "Keeps the company's books accurate and its cash under control: billing, collections, payments, taxes and financial reports.",
    duties: [
      "Record transactions, keep the ledgers and reconcile bank and other accounts",
      "Prepare invoices and progress billings; follow up and record collections",
      "Process supplier payments with complete, approved documents; issue official receipts",
      "Handle petty cash, bank deposits and disbursements under internal controls",
      "Prepare and file BIR returns on time (VAT, withholding and income tax)",
      "Help close the books every month and prepare financial reports",
      "Monitor budgets and support project costing",
      "Keep records ready for internal and external audit",
    ],
    qualifications: [
      "Bachelor's degree in Accountancy, Accounting Technology or Finance (CPA an advantage)",
      "Knows Philippine tax rules and BIR filing",
      "Experience with accounting software and Excel",
      "Honest, careful and good with deadlines",
    ],
  },
  Driver: {
    summary:
      "Drives company vehicles to move people, materials, tools and equipment safely and on time.",
    duties: [
      "Drive safely and defensively; obey LTO and local traffic rules",
      "Check the vehicle before every trip (tires, oil, brakes, lights) and report defects",
      "Keep the vehicle clean and its documents (OR/CR, insurance) with it and current",
      "Load, secure and deliver materials and equipment without damage",
      "Plan routes and keep to the trip and delivery schedule",
      "Keep accurate trip logs and fuel receipts",
      "Coordinate with dispatch, the office and site teams",
    ],
    qualifications: [
      "Valid professional driver's license with the right restriction codes",
      "Clean driving record; knows Metro Manila and nearby provinces",
      "Basic vehicle troubleshooting",
      "Fit to drive, sober and well rested on duty",
    ],
  },
  Laborer: {
    summary:
      "Supports the site crew with manual work: hauling, cleaning, digging and helping skilled workers finish the job safely.",
    duties: [
      "Carry, load and unload materials, tools and equipment using proper lifting technique",
      "Help electricians, welders and other skilled workers as assigned by the foreman",
      "Dig, clean up and prepare work areas",
      "Keep the site tidy and report hazards right away",
      "Wear the right PPE and follow site safety rules and toolbox talks",
      "Take care of and return tools and materials after use",
    ],
    qualifications: [
      "At least high-school level",
      "Physically fit for heavy and outdoor work",
      "Willing to learn and to be assigned to different sites",
      "Follows instructions and safety rules",
    ],
  },
  Welder: {
    summary:
      "Cuts, fits and welds metal parts and structures to the drawings, with sound welds and safe hot work.",
    duties: [
      "Read fabrication drawings and welding procedure specifications (WPS)",
      "Cut, fit up and weld steel parts using SMAW, GMAW / MIG or GTAW / TIG as required",
      "Check welds for defects and repair as needed",
      "Follow hot-work permits, fire watch and ventilation rules",
      "Handle gas cylinders, welding machines and leads safely",
      "Keep the work area clean and the equipment in good condition",
      "Use materials efficiently and report rework and scrap",
    ],
    qualifications: [
      "TESDA Shielded Metal Arc Welding (SMAW) NC I / NC II or equivalent",
      "Experience in structural or pipe welding",
      "Welder qualification test results are an advantage",
      "Physically fit; willing to work at heights and on site",
    ],
  },
  "Construction Worker": {
    summary:
      "Builds and finishes civil and structural work on site, such as masonry, carpentry, rebar and painting, to the drawings and quality standards.",
    duties: [
      "Do masonry, carpentry, steel / rebar or painting work as assigned",
      "Read basic drawings and follow the foreman's instructions",
      "Measure, level and finish work to the required quality",
      "Use and maintain hand and power tools safely",
      "Wear the right PPE and follow site safety rules, including work at heights",
      "Keep the work area clean and materials in order",
      "Report progress, problems and hazards to the foreman",
    ],
    qualifications: [
      "TESDA NC II in the trade (Masonry, Carpentry, Rebar Installation or Painting) is an advantage",
      "Experience in construction work",
      "Physically fit for outdoor and heavy work",
      "Safe worker; follows instructions",
    ],
  },
};

const clip = (v, n) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

// Accepts the object, or lines of text for the two lists. Returns a clean
// description, or null when it is entirely empty.
function cleanJobDescription(raw) {
  if (!raw || typeof raw !== "object") return null;
  const list = (v, max) =>
    (Array.isArray(v) ? v : String(v ?? "").split("\n"))
      .map((x) => clip(String(x).replace(/^\s*[-•*]\s*/, ""), LIMITS.line))
      .filter(Boolean)
      .slice(0, max);
  const out = {
    summary: clip(raw.summary, LIMITS.summary),
    duties: list(raw.duties, LIMITS.duties),
    qualifications: list(raw.qualifications, LIMITS.qualifications),
  };
  return out.summary || out.duties.length || out.qualifications.length ? out : null;
}

function parseJobDescription(text) {
  if (!text) return null;
  try {
    return cleanJobDescription(JSON.parse(text));
  } catch {
    return null;
  }
}

Object.assign(DEFAULT_JOB_DESCRIPTIONS, require("./extraRoles").EXTRA_JOB_DESCRIPTIONS);

module.exports = { DEFAULT_JOB_DESCRIPTIONS, cleanJobDescription, parseJobDescription, LIMITS };
