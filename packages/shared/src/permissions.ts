export const PERMISSIONS = {
  vendorsRead: "vendors.read",
  vendorsWrite: "vendors.write",
  vendorsImport: "vendors.import",
  exhibitionsRead: "exhibitions.read",
  exhibitionsWrite: "exhibitions.write",
  formsRead: "forms.read",
  formsWrite: "forms.write",
  formsPublish: "forms.publish",
  assignmentsRead: "assignments.read",
  assignmentsWrite: "assignments.write",
  submissionsRead: "submissions.read",
  submissionsReview: "submissions.review",
  documentsRead: "documents.read",
  documentsWrite: "documents.write",
  auditRead: "audit.read",
  reportsRead: "reports.read",
  reportsExport: "reports.export",
  jobsRead: "jobs.read",
  jobsRetry: "jobs.retry",
  settingsManage: "settings.manage",
  usersManage: "users.manage",
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

export const ROLE_NAMES = {
  orgAdmin: "ORG_ADMIN",
  reviewer: "REVIEWER",
  vendor: "VENDOR",
} as const;

export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  [ROLE_NAMES.orgAdmin]: ALL_PERMISSIONS,
  [ROLE_NAMES.reviewer]: [
    PERMISSIONS.vendorsRead,
    PERMISSIONS.exhibitionsRead,
    PERMISSIONS.formsRead,
    PERMISSIONS.assignmentsRead,
    PERMISSIONS.submissionsRead,
    PERMISSIONS.submissionsReview,
    PERMISSIONS.documentsRead,
    PERMISSIONS.reportsRead,
    PERMISSIONS.auditRead,
  ],
  [ROLE_NAMES.vendor]: [],
};

/* ------------------------------------------------------------------ */
/* Admin "Roles & team" metadata: feature groups, levels, presets.     */
/* ------------------------------------------------------------------ */

export type PermissionLevel = "view" | "edit" | "manage";

export type PermissionItem = {
  key: Permission;
  label: string;
  hint: string;
  level: PermissionLevel;
  /** Other permissions that must come with this one for the screens to work. */
  requires: Permission[];
};

export type PermissionGroup = {
  id: string;
  label: string;
  description: string;
  items: PermissionItem[];
};

const P = PERMISSIONS;

export const PERMISSION_GROUPS: PermissionGroup[] = [
  {
    id: "home",
    label: "Home dashboard",
    description: "The Home screen with counts, recent submissions and due-soon list.",
    items: [{ key: P.reportsRead, label: "See Home dashboard", hint: "Counts, recent submissions and deadlines.", level: "view", requires: [] }],
  },
  {
    id: "contractors",
    label: "Contractors",
    description: "Contractor accounts, registration links and categories.",
    items: [
      { key: P.vendorsRead, label: "View contractors", hint: "Open the Contractors list and profiles.", level: "view", requires: [] },
      { key: P.vendorsWrite, label: "Add and edit contractors", hint: "Create, edit, archive, registration links, categories.", level: "edit", requires: [P.vendorsRead] },
      { key: P.vendorsImport, label: "Bulk upload contractors", hint: "Upload a spreadsheet of contractors.", level: "manage", requires: [P.vendorsRead, P.vendorsWrite] },
    ],
  },
  {
    id: "events",
    label: "Events",
    description: "Exhibitions and the forms attached to them.",
    items: [
      { key: P.exhibitionsRead, label: "View events", hint: "Open the Events list and event pages.", level: "view", requires: [] },
      { key: P.exhibitionsWrite, label: "Add and edit events", hint: "Create, edit and archive events, manage PDF packets.", level: "edit", requires: [P.exhibitionsRead] },
    ],
  },
  {
    id: "forms",
    label: "Forms",
    description: "The forms contractors fill in.",
    items: [
      { key: P.formsRead, label: "View forms", hint: "Open forms and compare versions.", level: "view", requires: [] },
      { key: P.formsWrite, label: "Edit forms", hint: "Change fields and sections, save drafts, duplicate.", level: "edit", requires: [P.formsRead] },
      { key: P.formsPublish, label: "Publish forms", hint: "Make a new version live for contractors.", level: "manage", requires: [P.formsRead, P.formsWrite] },
    ],
  },
  {
    id: "assignments",
    label: "Sending forms",
    description: "Assign forms to contractors, send invites and reminders.",
    items: [
      { key: P.assignmentsRead, label: "View assigned forms", hint: "See who received which form.", level: "view", requires: [P.vendorsRead, P.exhibitionsRead, P.formsRead] },
      {
        key: P.assignmentsWrite,
        label: "Send and manage forms",
        hint: "Assign, invite, remind, resend and revoke.",
        level: "edit",
        requires: [P.assignmentsRead, P.vendorsRead, P.exhibitionsRead, P.formsRead],
      },
    ],
  },
  {
    id: "answers",
    label: "Answers and review",
    description: "Submitted answers and the approval workflow.",
    items: [
      { key: P.submissionsRead, label: "View all answers", hint: "Read submitted forms.", level: "view", requires: [] },
      { key: P.submissionsReview, label: "Check and decide", hint: "Approve, reject or request corrections.", level: "edit", requires: [P.submissionsRead] },
    ],
  },
  {
    id: "files",
    label: "Files",
    description: "Documents uploaded by contractors.",
    items: [
      { key: P.documentsRead, label: "View and download files", hint: "Open the Files area.", level: "view", requires: [] },
      { key: P.documentsWrite, label: "Archive files", hint: "Archive uploaded documents.", level: "edit", requires: [P.documentsRead] },
    ],
  },
  {
    id: "exports",
    label: "Exports",
    description: "CSV and spreadsheet exports.",
    items: [{ key: P.reportsExport, label: "Download exports", hint: "Contractor lists and form answers.", level: "view", requires: [] }],
  },
  {
    id: "emails",
    label: "Emails and errors",
    description: "Outgoing email log and system errors.",
    items: [
      { key: P.jobsRead, label: "View emails and errors", hint: "See email status and error log.", level: "view", requires: [] },
      { key: P.jobsRetry, label: "Retry failed emails", hint: "Send a failed email again.", level: "edit", requires: [P.jobsRead] },
    ],
  },
  {
    id: "history",
    label: "History",
    description: "The audit trail of who changed what.",
    items: [{ key: P.auditRead, label: "View history", hint: "Read the audit log.", level: "view", requires: [] }],
  },
  {
    id: "settings",
    label: "Settings and email templates",
    description: "Organisation settings, email sending and email templates.",
    items: [{ key: P.settingsManage, label: "Manage settings", hint: "Change settings and edit email templates.", level: "manage", requires: [] }],
  },
  {
    id: "team",
    label: "Roles and team accounts",
    description: "Create roles and staff accounts. Only roles at or below your own can be managed.",
    items: [{ key: P.usersManage, label: "Manage roles and accounts", hint: "Create roles and staff logins within your own access.", level: "manage", requires: [] }],
  },
];

const PERMISSION_ITEMS = new Map<Permission, PermissionItem>(PERMISSION_GROUPS.flatMap((group) => group.items.map((item) => [item.key, item] as const)));

/** Adds every permission that the chosen ones depend on, so a role can never be half-working. */
export function withImpliedPermissions(selected: Iterable<string>): Permission[] {
  const result = new Set<Permission>();
  const visit = (key: string) => {
    const item = PERMISSION_ITEMS.get(key as Permission);
    if (!item || result.has(item.key)) return;
    result.add(item.key);
    item.requires.forEach(visit);
  };
  for (const key of selected) visit(key);
  return ALL_PERMISSIONS.filter((key) => result.has(key));
}

export type RolePreset = { id: string; label: string; description: string; permissions: Permission[] };

const viewOnly = PERMISSION_GROUPS.flatMap((group) => group.items)
  .filter((item) => item.level === "view" && item.key !== P.reportsExport)
  .map((item) => item.key);

export const ROLE_PRESETS: RolePreset[] = [
  { id: "view-only", label: "View only", description: "Can look at everything but change nothing.", permissions: withImpliedPermissions(viewOnly) },
  {
    id: "form-editor",
    label: "Form editor",
    description: "Can see events and contractors and edit forms (no publishing).",
    permissions: withImpliedPermissions([P.reportsRead, P.exhibitionsRead, P.vendorsRead, P.formsRead, P.formsWrite]),
  },
  {
    id: "form-publisher",
    label: "Form publisher",
    description: "Can edit and publish forms.",
    permissions: withImpliedPermissions([P.reportsRead, P.exhibitionsRead, P.vendorsRead, P.formsRead, P.formsWrite, P.formsPublish]),
  },
  {
    id: "contractor-manager",
    label: "Contractor manager",
    description: "Manages contractors, uploads, links and sending forms.",
    permissions: withImpliedPermissions([P.reportsRead, P.vendorsWrite, P.vendorsImport, P.exhibitionsRead, P.formsRead, P.assignmentsWrite, P.reportsExport]),
  },
  {
    id: "reviewer",
    label: "Reviewer",
    description: "Checks answers and approves or rejects submissions.",
    permissions: withImpliedPermissions(ROLE_PERMISSIONS[ROLE_NAMES.reviewer] ?? []),
  },
  {
    id: "auditor",
    label: "Auditor",
    description: "Read-only access plus history and exports.",
    permissions: withImpliedPermissions([...viewOnly, P.reportsExport, P.auditRead]),
  },
];
