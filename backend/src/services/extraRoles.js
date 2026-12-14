// More roles for a construction and electrical contractor. Each one is an
// appraisal form (3 sections, 11 criteria, weights adding up to 100%) plus a
// default job description, written in the same style as the forms in
// appraisalForms.js. They are kept here to keep that file readable.
//
// Every role uses the same weights, by position:
//   section 1: 15, 10, 10   section 2: 12, 10, 10, 8   section 3: 8, 7, 5, 5

const W = [
  [15, 10, 10],
  [12, 10, 10, 8],
  [8, 7, 5, 5],
];

const role = (name, jobTitles, sections, jd) => ({ name, jobTitles, sections, jd });

const ROLES = [
  // --- management -----------------------------------------------------------
  role(
    "Operations Manager",
    ["operations manager", "general manager", "engineering manager", "technical manager", "department head", "department manager", "site manager", "plant manager"],
    [
      ["Business Results", [
        "Revenue, Gross Margin & Cost Targets of the Department Met",
        "Projects and Work Orders Delivered on Time Across the Department",
        "Customer Satisfaction, Repeat Business & Handling of Escalations",
      ]],
      ["Operations Management", [
        "Planning, Resource Allocation & Utilization of People and Equipment",
        "Safety, Quality & Statutory Compliance Across All Operations",
        "Budgeting, Purchasing Approvals & Control of Expenses",
        "Systems, Procedures & Continuous Improvement",
      ]],
      ["Leadership", [
        "Leading, Coaching & Appraising Engineers, Supervisors and Staff",
        "Coordination with Sales, Finance, HR & Top Management",
        "Decision-making, Ownership & Integrity",
        "Succession Planning & Developing Future Leaders",
      ]],
    ],
    {
      summary:
        "Runs the company's engineering and field operations so that projects and services are delivered safely, profitably and to the customer's satisfaction.",
      duties: [
        "Set operational targets, plans and budgets with top management",
        "Oversee all projects, services and work orders; step in on delays, overruns and complaints",
        "Assign engineers, supervisors, crews and equipment where they are needed most",
        "Approve purchases, subcontracts and expenses within the authority given",
        "Make sure operations follow safety rules, quality standards and permits",
        "Lead, coach and appraise the department heads and engineers",
        "Improve systems, procedures and productivity",
        "Report results and risks to management regularly",
      ],
      qualifications: [
        "Licensed Engineer (PRC), preferably Electrical or Mechanical",
        "Many years in construction or electrical contracting, including management roles",
        "Strong in planning, cost control and people management",
        "Business-minded leader with good judgement",
      ],
    }
  ),
  role(
    "Sales Manager",
    ["sales manager", "sales head", "business development manager", "business development head", "head of sales", "account manager", "key account"],
    [
      ["Sales Results", [
        "Team Sales Quota & Revenue Target Achievement",
        "Gross Margin of Orders Won & Pricing Discipline",
        "New Accounts Won & Growth of Key Accounts",
      ]],
      ["Sales Management", [
        "Pipeline Management, Forecast Accuracy & Sales Reports",
        "Quality and Speed of Proposals, Quotations & Bids",
        "Customer Relationship, Visits & Handling of Complaints",
        "Market Intelligence, Competitor Tracking & Pricing Strategy",
      ]],
      ["Leadership & Coordination", [
        "Coaching, Targets & Appraisal of Sales Engineers and Staff",
        "Hand-over of Won Jobs to Projects; Coordination with Costing & Finance",
        "Collection Support & Credit Discipline with Customers",
        "Integrity & Compliance with Company Policies",
      ]],
    ],
    {
      summary:
        "Leads the sales team to win profitable orders and grow long-term customer accounts.",
      duties: [
        "Set sales targets, plans and territories for the team",
        "Lead the team in finding, qualifying and closing opportunities",
        "Review and approve quotations, pricing and bid strategies",
        "Build relationships with key customers, consultants and contractors",
        "Track the pipeline and forecast sales accurately",
        "Coach and appraise Sales Engineers and sales staff",
        "Work with Projects, Costing and Finance on hand-over, margins and collections",
        "Watch the market and competitors; recommend new products and services",
      ],
      qualifications: [
        "Bachelor's degree in Engineering (Electrical preferred) or Business",
        "Several years of technical or industrial sales, including leading a team",
        "Strong negotiator and presenter",
        "Has a wide network in industry and construction",
      ],
    }
  ),
  // --- engineering -----------------------------------------------------------
  role(
    "Electrical Engineer",
    ["electrical engineer", "electrical engineering", "junior engineer", "engineer trainee"],
    [
      ["Technical Competence", [
        "Correct Application of the Philippine Electrical Code & Standards",
        "Electrical Calculations, Load Schedules & Equipment Selection",
        "Testing, Troubleshooting & Root-cause Analysis of Electrical Systems",
      ]],
      ["Work Execution", [
        "On-time Completion of Assigned Projects, Designs or Service Jobs",
        "Quality of Installation Supervision & Inspection",
        "Technical Reports, Test Reports & Documentation",
        "Coordination with Clients, Utilities (e.g. Meralco) & Inspectors",
      ]],
      ["Professional Conduct", [
        "Electrical Safety Leadership: LOTO, PPE & Permits",
        "Teamwork with Technicians, Electricians & Other Engineers",
        "Learning, Licenses & Professional Growth",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Applies electrical engineering to the company's projects and services: designs, supervises installation, tests and troubleshoots electrical systems.",
      duties: [
        "Prepare or check electrical designs, load schedules and equipment sizing",
        "Supervise electrical installation and make sure it follows the drawings and the PEC",
        "Test, commission and troubleshoot electrical systems and equipment",
        "Prepare technical reports, test reports and as-built documents",
        "Coordinate with clients, Meralco or other utilities, and government inspectors",
        "Enforce electrical safety: LOTO, PPE and permits",
        "Guide technicians and electricians on the job",
      ],
      qualifications: [
        "Licensed Electrical Engineer (PRC)",
        "Experience in industrial, commercial or utility electrical work (fresh graduates for junior roles)",
        "Knows the Philippine Electrical Code and utility requirements",
        "Willing to travel to project sites",
      ],
    }
  ),
  role(
    "Mechanical / MEPF Engineer",
    ["mechanical engineer", "mepf", "mechanical engineering", "hvac engineer", "plumbing engineer", "fire protection engineer", "sanitary engineer"],
    [
      ["Technical Competence", [
        "Correct Design & Sizing of HVAC, Plumbing & Fire Protection Systems",
        "Compliance with the Mechanical Code, Plumbing Code, Fire Code & Specifications",
        "Testing, Balancing & Commissioning of Mechanical Systems",
      ]],
      ["Work Execution", [
        "On-time Completion of Assigned Projects and Deliverables",
        "Supervision & Inspection of Mechanical Installation Quality",
        "Coordination of MEPF Trades and Clash-free Layouts",
        "Technical Submittals, Reports & As-built Documents",
      ]],
      ["Professional Conduct", [
        "Safety Leadership on Site",
        "Teamwork with Electrical, Civil & Project Teams",
        "Learning, Licenses & Professional Growth",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Designs and oversees the mechanical, plumbing and fire-protection (MEPF) work in the company's projects.",
      duties: [
        "Design and size HVAC, ventilation, plumbing and fire protection systems",
        "Prepare and check mechanical drawings, specifications and bills of quantities",
        "Supervise mechanical installation and coordinate with the other trades",
        "Test, balance and commission mechanical systems",
        "Make sure work follows the Mechanical, Plumbing and Fire Codes",
        "Prepare submittals, reports and as-built documents",
      ],
      qualifications: [
        "Licensed Mechanical Engineer (PRC); Sanitary or Fire Protection background is an advantage",
        "Experience in MEPF design or installation",
        "Knows the Philippine Mechanical, Plumbing and Fire Codes",
        "Skilled in AutoCAD",
      ],
    }
  ),
  role(
    "Civil / Structural Engineer",
    ["civil engineer", "structural engineer", "civil engineering", "site engineer"],
    [
      ["Technical Competence", [
        "Correct Structural Checks & Civil Design for Foundations, Supports and Buildings",
        "Compliance with the National Building Code, NSCP & Specifications",
        "Quantity Take-off & Materials Planning for Civil Works",
      ]],
      ["Work Execution", [
        "On-time Completion of Civil Works Against the Schedule",
        "Supervision & Inspection of Concrete, Rebar, Formwork and Masonry Quality",
        "Materials Testing & Quality Records (Slump, Cylinder Tests, etc.)",
        "Coordination with Electrical / Mechanical Teams, Clients & Building Officials",
      ]],
      ["Professional Conduct", [
        "Site Safety Leadership",
        "Teamwork with Foremen and Crews",
        "Learning, Licenses & Professional Growth",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Handles the civil and structural side of the company's projects: foundations, equipment supports, buildings and site works.",
      duties: [
        "Check structural designs and prepare civil drawings for foundations, pads and supports",
        "Do quantity take-offs and plan materials for civil works",
        "Supervise concrete, rebar, formwork and masonry work on site",
        "Arrange materials testing and keep quality records",
        "Secure building and excavation permits with the liaison team",
        "Coordinate civil works with the electrical and mechanical teams",
      ],
      qualifications: [
        "Licensed Civil Engineer (PRC)",
        "Experience in building or industrial construction",
        "Knows the National Building Code and NSCP",
        "Skilled in AutoCAD; structural software is an advantage",
      ],
    }
  ),
  role(
    "Testing & Commissioning Engineer",
    ["commissioning", "testing engineer", "test engineer", "protection engineer", "relay engineer", "field service engineer", "testing and commissioning"],
    [
      ["Testing Competence", [
        "Correct Testing of Protective Relays, Transformers, Switchgear & Cables",
        "Correct Use, Care & Calibration of Test Equipment",
        "Analysis of Test Results & Sound Recommendations",
      ]],
      ["Work Execution", [
        "On-time Completion of Testing & Commissioning Jobs",
        "Complete, Accurate Test Reports Submitted Promptly",
        "Relay Settings, Protection Coordination & Configuration Accuracy",
        "Client Coordination & Professional Conduct on Site",
      ]],
      ["Safety & Growth", [
        "Electrical Safety: Switching Procedures, LOTO, Grounding & PPE",
        "Teamwork & Guidance of Technicians",
        "Learning New Equipment, Software & Standards",
        "Readiness for Field Assignments & Emergency Call-outs",
      ]],
    ],
    {
      summary:
        "Tests and commissions electrical power equipment, such as relays, transformers, switchgear and cables, so it is safe and ready to energize.",
      duties: [
        "Plan and carry out tests on protective relays, transformers, breakers, switchgear and cables",
        "Set, test and check protection relay settings and coordination",
        "Commission new installations and support energization",
        "Analyze test results and recommend repairs or replacements",
        "Prepare complete test and commissioning reports on time",
        "Take care of and keep calibrated the test equipment",
        "Follow strict switching, LOTO and grounding procedures",
      ],
      qualifications: [
        "Licensed Electrical Engineer (PRC)",
        "Experience in testing and commissioning of substation or industrial equipment",
        "Familiar with relay test sets (e.g. Omicron) and relay software",
        "Willing to travel and to take emergency call-outs",
      ],
    }
  ),
  role(
    "QA/QC Engineer",
    ["qa", "qc", "quality", "qa qc", "quality control", "quality assurance", "inspector"],
    [
      ["Quality System", [
        "Project Quality Plans & Inspection and Test Plans (ITP) Prepared and Followed",
        "Inspection of Materials on Delivery Against Approved Submittals",
        "Inspection of Work in Progress Against Drawings, Specs & Codes",
      ]],
      ["Control & Records", [
        "Non-conformance Reports Raised, Followed Up & Closed",
        "Complete Quality Records, Test Certificates & Inspection Reports",
        "Witnessing of Tests with the Client & Third Parties",
        "Turnover Quality Documents Ready on Time",
      ]],
      ["Conduct & Improvement", [
        "Independence & Firmness in Rejecting Poor Work",
        "Coordination with Project Engineers, Supervisors & Suppliers",
        "Lessons Learned & Quality Improvement Suggestions",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Makes sure materials and workmanship meet the drawings, specifications and codes, and that the quality records prove it.",
      duties: [
        "Prepare project quality plans and inspection and test plans (ITP)",
        "Inspect materials on delivery against approved submittals",
        "Inspect work in progress and at completion; reject work that does not comply",
        "Raise non-conformance reports and follow them until closed",
        "Witness tests with the client and third-party inspectors",
        "Keep quality records, test certificates and inspection reports",
        "Prepare quality documents for turnover",
      ],
      qualifications: [
        "Engineering graduate (Electrical, Mechanical or Civil)",
        "Experience in QA/QC for construction or electrical projects",
        "Knows the relevant codes and inspection methods",
        "Independent, careful and firm",
      ],
    }
  ),
  role(
    "Quantity Surveyor",
    ["quantity surveyor", "qs", "quantity surveying", "cost engineer", "cost controller", "cost control"],
    [
      ["Measurement & Quantities", [
        "Accurate Quantity Take-offs and Bills of Quantities from Drawings",
        "Measurement of Work Done On Site for Progress Billing",
        "Reconciliation of Materials Delivered, Used and Left Over",
      ]],
      ["Contract & Cost Control", [
        "Variation Orders Priced, Supported and Submitted Promptly",
        "Progress Billings and Final Accounts Prepared Correctly and on Time",
        "Project Cost Monitoring, Cost-to-complete & Margin Reports",
        "Subcontractor Measurement, Billing Checks & Retention",
      ]],
      ["Teamwork & Conduct", [
        "Coordination with Project Engineers, Costing & Finance",
        "Documentation Good Enough to Defend Every Claim",
        "Confidentiality of Prices and Contract Terms",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Measures and values the work so the company bills what it has earned, prices every change, and knows each project's true cost and margin.",
      duties: [
        "Do quantity take-offs and prepare bills of quantities from drawings and specifications",
        "Measure work done on site and prepare progress billings with the project team",
        "Price, document and submit variation orders and claims",
        "Check subcontractor billings and keep track of retention",
        "Monitor actual costs against the budget and report cost-to-complete and margin",
        "Reconcile materials delivered, used and left over",
        "Prepare the final account at project close-out",
      ],
      qualifications: [
        "Graduate of Civil or Electrical Engineering, or Quantity Surveying",
        "Experience in quantity surveying or contract administration for construction projects",
        "Strong in Excel and reading drawings",
        "Careful, organized and firm in negotiations",
      ],
    }
  ),
  role(
    "Cost Estimator",
    ["estimator", "cost estimator", "estimating", "costing", "costing engineer", "costing staff", "costing assistant", "costing analyst", "estimate engineer", "estimating engineer"],
    [
      ["Estimating Accuracy", [
        "Complete Scope Captured from Drawings, Specs & RFQs (Nothing Missed)",
        "Realistic Pricing of Materials, Labor, Equipment, Overhead & Contingency",
        "Estimates Close to Actual Cost After the Project",
      ]],
      ["Output & Commercial Support", [
        "Estimates and Quotations Finished Before the Bid Deadline",
        "Supplier & Subcontractor Quotations Gathered and Compared",
        "Clear Pricing Breakdowns, Assumptions & Exclusions for Sales",
        "Up-to-date Price Database & Labor Productivity Rates",
      ]],
      ["Teamwork & Conduct", [
        "Coordination with Sales, Design & Purchasing",
        "Responsiveness to Revisions and Clarifications",
        "Confidentiality of Prices and Bids",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Prices the company's bids and quotations accurately, so jobs are won at a fair price and make the expected margin.",
      duties: [
        "Study drawings, specifications and RFQs; list the full scope of work",
        "Do quantity take-offs and build the cost estimate: materials, labor, equipment, overhead and contingency",
        "Get and compare quotations from suppliers and subcontractors",
        "Prepare the pricing breakdown, assumptions and exclusions for the quotation",
        "Keep the price database and labor productivity rates up to date",
        "Revise estimates quickly when the client changes the scope",
        "Compare estimates with actual project costs and learn from the difference",
      ],
      qualifications: [
        "Graduate of Electrical, Civil or Mechanical Engineering, or a related course",
        "Experience in estimating for construction or electrical works",
        "Strong in Excel; estimating software is an advantage",
        "Careful with numbers and deadlines",
      ],
    }
  ),
  role(
    "Costing Supervisor",
    ["costing supervisor", "costing manager", "costing head", "head of costing", "costing lead", "estimating supervisor", "estimating manager", "chief estimator", "costing and estimating"],
    [
      ["Costing Results", [
        "Accuracy of Approved Estimates Against Actual Project Costs",
        "Bids and Quotations Released on Time by the Team",
        "Margins Protected: Pricing Discipline and Risk Allowances",
      ]],
      ["Review & Control", [
        "Checking and Approval of Every Estimate Before Release",
        "Price Database, Templates & Estimating Standards Kept Current",
        "Workload Planning & Priorities Across Bids",
        "Post-project Cost Reviews & Lessons Applied to New Estimates",
      ]],
      ["Leadership & Coordination", [
        "Coaching and Appraising Estimators and Quantity Surveyors",
        "Coordination with Sales, Projects, Purchasing & Management",
        "Clear Pricing Recommendations to Management",
        "Integrity & Confidentiality of Prices and Bids",
      ]],
    ],
    {
      summary:
        "Leads the costing team: plans the bid workload, checks and approves every estimate, and keeps the company's pricing accurate and profitable.",
      duties: [
        "Plan and assign the team's estimating work and keep bids on schedule",
        "Check and approve estimates and quotations before they go to Sales or the client",
        "Set pricing rules, mark-ups and risk allowances with management",
        "Keep the price database, templates and estimating standards up to date",
        "Compare estimates with actual project costs and correct the team's methods",
        "Advise management on pricing strategy for important bids",
        "Coach, guide and appraise Cost Estimators and Quantity Surveyors",
      ],
      qualifications: [
        "Licensed Engineer (PRC), Electrical or Civil preferred",
        "Several years in estimating or quantity surveying, with experience leading others",
        "Expert in Excel and estimating methods",
        "Sound business judgement; keeps prices confidential",
      ],
    }
  ),
  // --- site ---------------------------------------------------------------------
  role(
    "Foreman / Leadman",
    ["foreman", "leadman", "lead man", "capataz", "charge hand", "chargehand", "group leader"],
    [
      ["Safety & Discipline", [
        "Crew Safety: Toolbox Talks, PPE, Safe Work at Heights & Zero Accidents",
        "Crew Attendance, Discipline & Fair Treatment",
        "Tool, Material & Equipment Care and Accountability",
      ]],
      ["Work Output", [
        "Daily Output of the Crew Against the Target",
        "Workmanship Quality: Done Right the First Time",
        "Reading Drawings & Laying Out the Work Correctly",
        "Daily Accomplishment & Manpower Reports",
      ]],
      ["Leadership & Skill", [
        "Teaching & Guiding Workers and Helpers",
        "Coordination with the Supervisor, Engineer & Other Crews",
        "Problem Solving on the Spot",
        "Own Trade Skill and Hands-on Example",
      ]],
    ],
    {
      summary:
        "Leads a crew on site, working alongside them, to get the day's work done safely, correctly and on time.",
      duties: [
        "Assign and lead the crew's daily work as planned by the supervisor or engineer",
        "Lay out the work from the drawings and check it is done right",
        "Hold toolbox talks and enforce PPE and safety rules",
        "Keep track of crew attendance, tools and materials",
        "Report daily accomplishment, manpower and problems",
        "Teach and guide workers and helpers",
      ],
      qualifications: [
        "Long experience in the trade (electrical, civil or mechanical)",
        "TESDA NC II in the trade is an advantage",
        "Can read drawings and lead people",
        "Safe, reliable and respected by the crew",
      ],
    }
  ),
  role(
    "Lineman",
    ["lineman", "linemen", "line man", "line worker", "lineworker", "powerline", "power line", "line crew"],
    [
      ["Safety", [
        "Strict Compliance with Line Safety Rules, Clearances & Switching Orders",
        "Correct Use of Climbing Gear, Fall Protection, Hot Sticks & PPE",
        "Grounding, Testing for Dead Lines & LOTO Before Work",
      ]],
      ["Work Quality & Output", [
        "Pole Setting, Stringing, Sagging & Line Construction Quality",
        "Installation of Transformers, Cutouts, Arresters & Metering",
        "Work Completed on Schedule and Within Outage Windows",
        "Care of Trucks, Tools, Rigging & Materials",
      ]],
      ["Teamwork & Conduct", [
        "Teamwork & Communication Within the Line Crew",
        "Coordination with the Utility, Client & Traffic",
        "Readiness for Emergency and Night Work",
        "Attendance, Punctuality & Fitness for Duty",
      ]],
    ],
    {
      summary:
        "Builds and maintains overhead and underground power lines and their equipment, working safely at heights and near energized lines.",
      duties: [
        "Set poles, string and sag conductors, and build overhead lines",
        "Install and replace transformers, cutouts, arresters, insulators and meters",
        "Follow switching orders, clearances, grounding and LOTO without exception",
        "Use climbing gear, fall protection, hot sticks and PPE correctly",
        "Inspect and maintain lines; repair faults and storm damage",
        "Take care of the line truck, tools and rigging",
      ],
      qualifications: [
        "Lineman training or TESDA certification; experience with a utility or line contractor",
        "Physically fit, unafraid of heights",
        "Knows line construction standards and safety rules",
        "Willing to do emergency and night work",
      ],
    }
  ),
  role(
    "Technician",
    ["technician", "electronics technician", "instrumentation", "instrument technician", "service technician", "field technician", "maintenance technician", "electrical technician", "control technician"],
    [
      ["Technical Skill", [
        "Correct Installation, Wiring & Configuration of Equipment",
        "Testing, Troubleshooting & Repair Within Target Time",
        "Correct Use and Care of Test Instruments and Tools",
      ]],
      ["Service & Output", [
        "Service Calls and Work Orders Completed on Time",
        "Preventive Maintenance Done as Scheduled",
        "Complete, Accurate Service Reports & Checklists",
        "Customer Courtesy & Professional Conduct on Site",
      ]],
      ["Safety & Growth", [
        "Electrical Safety: LOTO, PPE & Permits",
        "Teamwork with Engineers and Other Technicians",
        "Learning New Equipment and Technologies",
        "Attendance, Punctuality & Readiness for Call-outs",
      ]],
    ],
    {
      summary:
        "Installs, configures, maintains and repairs the electrical, electronic and control equipment the company supplies and services.",
      duties: [
        "Install, wire and configure equipment as instructed by the engineer",
        "Test, troubleshoot and repair faults on site or in the shop",
        "Do preventive maintenance according to the schedule",
        "Fill in service reports and checklists completely and on time",
        "Take care of test instruments and tools",
        "Follow safety rules: LOTO, PPE and permits",
        "Deal with customers courteously and professionally",
      ],
      qualifications: [
        "Graduate of an electrical, electronics or instrumentation technical course (TESDA NC II or similar)",
        "Experience with electrical, electronic or control equipment",
        "Can read wiring diagrams and use test instruments",
        "Willing to travel and to take call-outs",
      ],
    }
  ),
  role(
    "Plumber / Pipefitter",
    ["plumber", "plumbing", "pipefitter", "pipe fitter", "pipe fitting", "aircon technician", "hvac technician", "refrigeration technician"],
    [
      ["Safety & Compliance", [
        "Site Safety Rules, PPE & Safe Use of Tools",
        "Compliance with the Plumbing Code & Drawings",
        "Pressure Testing & Leak-free Work",
      ]],
      ["Workmanship & Output", [
        "Pipe Cutting, Threading, Joining & Installation Quality",
        "Daily Output and Completion of Assigned Work",
        "Correct Installation of Fixtures, Valves & Equipment",
        "Care of Tools and Economical Use of Materials",
      ]],
      ["Conduct & Teamwork", [
        "Following Instructions from the Foreman & Engineer",
        "Teamwork with Other Trades",
        "Housekeeping & Cleanliness of the Work Area",
        "Attendance, Punctuality & Reliability",
      ]],
    ],
    {
      summary:
        "Installs and repairs piping, plumbing, fixtures and related mechanical equipment to the drawings and code.",
      duties: [
        "Cut, thread, join and install pipes for water, drainage, air and other services",
        "Install fixtures, valves, pumps and related equipment",
        "Pressure-test lines and fix leaks",
        "Read drawings and follow the Plumbing Code",
        "Maintain and repair existing piping systems",
        "Keep tools in good order and the work area clean",
      ],
      qualifications: [
        "TESDA Plumbing NC II, or Pipefitting / RAC servicing certification",
        "Experience in building or industrial piping work",
        "Can read plumbing and piping drawings",
        "Physically fit and safety-minded",
      ],
    }
  ),
  role(
    "Heavy Equipment Operator / Mechanic",
    ["equipment operator", "heavy equipment", "crane operator", "boom truck", "backhoe", "forklift", "rigger", "signalman", "mechanic"],
    [
      ["Safe Operation", [
        "Safe Operation Within Load Charts, Signals & Site Rules",
        "Pre-operation Checks & Daily Inspection of the Unit",
        "Rigging, Lifting Plans & Signaling Done Correctly",
      ]],
      ["Equipment Care & Output", [
        "Productive Use of the Equipment on Assigned Jobs",
        "Preventive Maintenance, Lubrication & Minor Repairs",
        "Accurate Equipment Logs, Hour Meters & Fuel Records",
        "Quick Reporting of Defects and Breakdowns",
      ]],
      ["Conduct & Teamwork", [
        "Coordination with the Foreman, Riggers & Ground Crew",
        "Valid Licenses & Certificates (TESDA / LTO)",
        "Fitness for Duty: Sober, Rested & Alert",
        "Attendance, Punctuality & Reliability",
      ]],
    ],
    {
      summary:
        "Operates and looks after the company's heavy equipment and vehicles, such as boom trucks, cranes, backhoes and forklifts, safely and productively.",
      duties: [
        "Operate equipment safely within its load chart and site rules",
        "Inspect the unit before use and keep it in good working order",
        "Rig loads and follow signals and lifting plans",
        "Do preventive maintenance, lubrication and minor repairs",
        "Keep equipment logs, hour meters and fuel records",
        "Report defects and breakdowns right away",
      ],
      qualifications: [
        "TESDA Heavy Equipment Operation NC II (for the equipment type) and a valid LTO license",
        "Experience operating or repairing construction equipment",
        "Knows rigging and signaling",
        "Fit for duty, sober and alert",
      ],
    }
  ),
  // --- support -----------------------------------------------------------------
  role(
    "Sales Coordinator",
    ["sales coordinator", "sales admin", "sales assistant", "sales support", "customer service", "account coordinator", "sales secretary"],
    [
      ["Sales Support", [
        "Quotations, Proposals & Order Documents Prepared Accurately and on Time",
        "Customer Inquiries & RFQs Answered Promptly",
        "Order Processing, Delivery Follow-up & Customer Updates",
      ]],
      ["Records & Coordination", [
        "Accurate Sales Records, Pipeline & CRM Updates",
        "Coordination with Purchasing, Warehouse, Projects & Finance",
        "Billing Support & Collection Follow-up",
        "Sales Reports Prepared on Time",
      ]],
      ["Conduct & Teamwork", [
        "Courtesy & Professionalism with Customers",
        "Support to Sales Engineers and the Sales Manager",
        "Confidentiality of Prices and Customer Data",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Supports the sales team and customers: quotations, orders, follow-ups and sales records.",
      duties: [
        "Prepare quotations, proposals and order documents",
        "Answer customer inquiries and RFQs promptly",
        "Process orders and follow up deliveries; keep customers informed",
        "Keep sales records and the CRM / pipeline up to date",
        "Coordinate with Purchasing, Warehouse, Projects and Finance",
        "Support billing and follow up collections",
        "Prepare sales reports",
      ],
      qualifications: [
        "Bachelor's degree in Business, Marketing or a related course",
        "Experience in sales support or customer service",
        "Good with Excel and office software",
        "Friendly, organized and responsive",
      ],
    }
  ),
  role(
    "Purchasing Officer",
    ["purchasing", "procurement", "buyer", "purchaser", "purchase officer", "sourcing"],
    [
      ["Procurement Results", [
        "Materials Bought at the Right Price, Quality & Quantity",
        "On-time Delivery of Materials to Sites and the Warehouse",
        "Canvassing: Three Quotations & Fair Supplier Selection",
      ]],
      ["Process & Records", [
        "Purchase Orders Complete, Approved & Matched to Requests",
        "Supplier Follow-up, Delivery Tracking & Problem Resolution",
        "Accurate Purchasing Records & Price Database",
        "Supplier Accreditation & Performance Evaluation",
      ]],
      ["Integrity & Teamwork", [
        "Integrity: No Conflicts of Interest, Gifts or Kickbacks",
        "Coordination with Projects, Warehouse & Finance",
        "Cost Savings & Alternative Sources Found",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Buys the materials, equipment and services the company needs at the right price, quality and time, with honest and traceable records.",
      duties: [
        "Canvass suppliers and get at least three quotations where required",
        "Prepare purchase orders matched to approved requests",
        "Follow up deliveries and solve supply problems",
        "Keep purchasing records and a price database",
        "Accredit and evaluate suppliers",
        "Coordinate with Projects, Warehouse and Finance on deliveries and payments",
        "Look for cost savings and alternative sources",
      ],
      qualifications: [
        "Bachelor's degree in Business, Engineering or a related course",
        "Experience in purchasing, preferably construction or electrical materials",
        "Good negotiator; good with Excel",
        "Honest and transparent",
      ],
    }
  ),
  role(
    "Warehouse / Storekeeper",
    ["warehouse", "storekeeper", "store keeper", "stockman", "stock clerk", "inventory", "materials custodian", "tool keeper", "toolkeeper", "logistics", "dispatcher", "warehouse assistant", "logistics assistant"],
    [
      ["Inventory Control", [
        "Inventory Accuracy: Physical Count Matches the Records",
        "Receiving Checked Against Purchase Orders and Delivery Receipts",
        "Issuance Only with Approved Requests; Tools Accounted For",
      ]],
      ["Warehouse Operations", [
        "Orderly, Labeled & Safe Storage of Materials and Tools",
        "On-time Preparation and Dispatch of Materials to Sites",
        "Accurate Stock Cards, Inventory System & Reports",
        "Reorder Alerts & Prevention of Stock-outs",
      ]],
      ["Conduct & Teamwork", [
        "Honesty & Accountability for Company Property",
        "Coordination with Purchasing, Projects & Drivers",
        "Housekeeping, Fire Safety & Security of the Warehouse",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Receives, stores, issues and accounts for the company's materials, equipment and tools.",
      duties: [
        "Receive deliveries and check them against purchase orders and delivery receipts",
        "Store materials and tools in an orderly, labeled and safe way",
        "Issue materials and tools only with approved requests; track tool returns",
        "Prepare and dispatch materials to sites on time",
        "Keep stock cards and the inventory system accurate; run physical counts",
        "Warn Purchasing of low stock before it runs out",
        "Keep the warehouse clean, secure and fire-safe",
      ],
      qualifications: [
        "At least a high-school or vocational graduate; college level preferred",
        "Experience in warehouse or inventory work, preferably construction or electrical materials",
        "Good with records and basic computer use",
        "Honest and organized",
      ],
    }
  ),
  role(
    "Document Controller",
    ["document controller", "document control", "doc controller", "records officer", "technical secretary"],
    [
      ["Document Control", [
        "Accurate Document Register, Numbering & Revision Control",
        "Transmittals to Clients & Consultants Sent and Tracked on Time",
        "Incoming Documents Logged and Routed the Same Day",
      ]],
      ["Records & Turnover", [
        "Filing System (Paper and Electronic) Complete and Easy to Search",
        "Tracking of Submittal Approvals and Comments",
        "Turnover Documents & As-built Packages Prepared on Time",
        "Backups & Retention of Project Records",
      ]],
      ["Conduct & Teamwork", [
        "Coordination with Engineers, AutoCAD & QA/QC",
        "Confidentiality of Client and Company Documents",
        "Attention to Detail & Follow-through",
        "Attendance, Punctuality & Professional Conduct",
      ]],
    ],
    {
      summary:
        "Keeps every project document controlled, current and easy to find, from submittals to turnover.",
      duties: [
        "Keep the document register, numbering and revision control",
        "Log and route incoming documents and correspondence",
        "Send transmittals to clients and consultants and track replies",
        "Track submittal approvals and comments",
        "Maintain paper and electronic files and backups",
        "Prepare turnover and as-built document packages",
      ],
      qualifications: [
        "College graduate, preferably with experience in construction or engineering projects",
        "Good with Excel, file systems and document management tools",
        "Very organized and careful",
        "Keeps documents confidential",
      ],
    }
  ),
  role(
    "Liaison Officer",
    ["liaison", "messenger", "permit officer", "permits officer", "permit processor", "liaison officer"],
    [
      ["Permits & Government Transactions", [
        "Permits and Clearances Secured on Time (LGU, Meralco, DOLE, Fire, etc.)",
        "Complete, Correct Requirements Prepared Before Filing",
        "Tracking & Follow-up of Pending Applications",
      ]],
      ["Errands & Records", [
        "Deliveries, Pick-ups & Bank or Government Errands Done on Time",
        "Accurate Liquidation of Cash Advances and Fees with Receipts",
        "Records of Permits, Expiry Dates & Renewals",
        "Updates to the Office on Status and Problems",
      ]],
      ["Conduct", [
        "Honesty: No Fixers, Bribes or Unofficial Payments",
        "Courtesy & Good Relations with Government Offices",
        "Safe Handling of Documents and Cash",
        "Attendance, Punctuality & Reliability",
      ]],
    ],
    {
      summary:
        "Secures the company's permits and clearances and handles its errands with government offices, utilities, banks and clients.",
      duties: [
        "Prepare requirements and file applications for permits and clearances (LGU, Meralco, DOLE, BFP, etc.)",
        "Follow up pending applications until released",
        "Track permit expiry dates and file renewals on time",
        "Deliver and pick up documents, cheques and items",
        "Do bank and government errands; liquidate cash advances with receipts",
        "Report status and problems to the office promptly",
      ],
      qualifications: [
        "At least college level",
        "Experience with LGU, utility and government permits is an advantage",
        "Has a driver's or motorcycle license (preferred)",
        "Honest, persistent and courteous",
      ],
    }
  ),
  role(
    "IT Support",
    ["it support", "it staff", "it specialist", "it officer", "it assistant", "it technician", "it administrator", "network administrator", "system administrator", "systems administrator", "programmer", "developer", "helpdesk"],
    [
      ["Service & Reliability", [
        "Help Requests Resolved Within Target Time",
        "Network, Internet, Email & Server Uptime",
        "Backups Done and Restores Tested",
      ]],
      ["Systems & Security", [
        "Security: Accounts, Passwords, Antivirus, Updates & Access Control",
        "Computer and Equipment Setup, Inventory & Maintenance",
        "Support of Company Systems (HR Portal, Accounting, CAD Licenses)",
        "Documentation of Systems, Accounts & Procedures",
      ]],
      ["Conduct & Growth", [
        "Courtesy & Patience with Users",
        "Confidentiality of Company and Employee Data",
        "Learning New Tools and Improving Systems",
        "Attendance, Punctuality & Availability for Urgent Issues",
      ]],
    ],
    {
      summary:
        "Keeps the company's computers, network, systems and data running, secure and backed up, and helps users when something goes wrong.",
      duties: [
        "Set up, maintain and repair computers, printers and network equipment",
        "Answer help requests and resolve them quickly",
        "Manage user accounts, email, access rights and passwords",
        "Keep systems updated, protected and backed up; test restores",
        "Support company systems such as the HR portal, accounting and CAD software",
        "Keep an inventory of IT equipment and licenses",
        "Document systems and procedures",
      ],
      qualifications: [
        "Bachelor's degree in IT, Computer Science or Computer Engineering",
        "Experience in IT support or network administration",
        "Knows Windows, networking, Microsoft 365 / Google Workspace",
        "Patient, helpful and trustworthy with data",
      ],
    }
  ),
  // --- trainees ---------------------------------------------------------------
  // "Trainee", "intern", "OJT" and "apprentice" outrank the trade in a job
  // title, so an "Electrician Trainee" is rated as a trainee (see matchForm).
  role(
    "Trainee",
    ["trainee", "intern", "ojt", "on the job trainee", "apprentice", "management trainee", "engineering trainee", "student trainee"],
    [
      ["Learning & Skills", [
        "Learns the Assigned Tasks, Tools and Procedures Quickly",
        "Applies What Was Taught Correctly, With Less Supervision Over Time",
        "Basic Technical Knowledge of the Trade or Department",
      ]],
      ["Work Quality & Safety", [
        "Completes Assigned Tasks Accurately and on Time",
        "Follows Safety Rules, Wears PPE and Reports Hazards",
        "Takes Care of Tools, Equipment and Materials",
        "Keeps the Training Logbook / Daily Report Complete",
      ]],
      ["Attitude & Conduct", [
        "Initiative, Curiosity and Willingness to Ask Questions",
        "Accepts Feedback and Corrects Mistakes",
        "Teamwork and Respect for Supervisors and Co-workers",
        "Attendance, Punctuality & Company Rules",
      ]],
    ],
    {
      summary:
        "Learns the work of a department or trade under the guidance of a supervisor or mentor, building the skills and habits needed to work on their own.",
      duties: [
        "Follow the training plan and complete the tasks assigned by the supervisor or mentor",
        "Assist engineers, technicians or staff in their daily work",
        "Learn and follow company procedures, quality standards and safety rules",
        "Wear the required PPE and report hazards, incidents and near misses",
        "Take care of tools, equipment and materials entrusted to them",
        "Keep a training logbook or daily report of work done and lessons learned",
        "Ask questions, accept feedback and apply it to the next task",
      ],
      qualifications: [
        "Graduate or student of a related course (engineering, technical-vocational, business), or a TESDA trainee",
        "For OJT / interns: endorsement or training agreement from the school",
        "Willing to learn, follow instructions and work on site when assigned",
        "Physically fit for field work where the role requires it",
      ],
    }
  ),
];

// As forms (same shape as DEFAULT_FORMS) and as { name: jd }.
const EXTRA_FORMS = ROLES.map((r) => ({
  name: r.name,
  subtitle: `Performance Evaluation Framework & Rating Sheet for ${r.name}`,
  job_titles: r.jobTitles,
  sections: r.sections.map(([title, items], si) => {
    if (items.length !== W[si].length) throw new Error(`${r.name}: section ${si + 1} needs ${W[si].length} criteria`);
    return { title, items: items.map((text, ii) => ({ text, weight: W[si][ii] })) };
  }),
}));

const EXTRA_JOB_DESCRIPTIONS = Object.fromEntries(ROLES.map((r) => [r.name, r.jd]));

module.exports = { EXTRA_FORMS, EXTRA_JOB_DESCRIPTIONS };
