"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { createColumnHelper, flexRender, getCoreRowModel, useReactTable } from "@tanstack/react-table";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { loadAllVendors } from "@/lib/vendors";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, FilterBar, LoadingState, Modal, ModalActions, Notice, PageHeader, Spinner, StatusBadge, inputClass } from "@/components/ui";
import { dedupeRowsByStandFirstRegistered } from "@/lib/stands";
import { formatBrandName, formatDate } from "@/lib/utils";
import { useCan } from "@/lib/permissions";

function fieldError(caught: unknown, fallback: string) {
  if (!(caught instanceof ApiError)) return fallback;
  if (Array.isArray(caught.details)) {
    const issue = caught.details.find((item) => item && typeof item === "object" && "message" in item) as { message?: unknown } | undefined;
    if (typeof issue?.message === "string" && issue.message) return issue.message;
  }
  return caught.message || fallback;
}

type Assignment = {
  id: string;
  status: string;
  exhibitionId: string;
  invitationSentAt: string | null;
  vendorStandId?: string | null;
  vendorStand?: { standNumber: string; sponsorCompanyName: string } | null;
  formVersion: { id: string; versionNumber: number; template: { name: string } };
};

type Vendor = {
  id: string;
  reference: string;
  companyName: string;
  contactName: string;
  email: string;
  standNumber?: string;
  sponsorCompanyName?: string;
  stands?: { standNumber: string; sponsorCompanyName: string }[];
  status: string;
  source: "MANUAL" | "SELF_REGISTERED";
  archivedAt?: string | null;
  createdAt: string;
  assignments: Assignment[];
};

/** One list/Excel-style row per stand (multi-stand contractors appear multiple times). */
type VendorStandRow = Vendor & {
  rowKey: string;
  standNumber: string;
  sponsorCompanyName: string;
};

function standLines(vendor: {
  standNumber?: string;
  sponsorCompanyName?: string;
  stands?: { standNumber: string; sponsorCompanyName: string }[];
}) {
  if (vendor.stands?.length) {
    return vendor.stands
      .filter((stand) => stand.standNumber.trim() || stand.sponsorCompanyName.trim())
      .map((stand) => ({
        standNumber: stand.standNumber.trim(),
        sponsorCompanyName: stand.sponsorCompanyName.trim(),
      }));
  }
  const stands = (vendor.standNumber || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = (vendor.sponsorCompanyName || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length && !sponsors.length) return [];
  if (!stands.length) return sponsors.map((sponsor) => ({ standNumber: "", sponsorCompanyName: sponsor }));
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

function assignmentForStand(vendor: Vendor, standNumber: string, standIndex: number): Assignment | undefined {
  const byStand = vendor.assignments.find(
    (assignment) =>
      assignment.vendorStand?.standNumber === standNumber ||
      (standNumber && assignment.vendorStand?.standNumber?.trim() === standNumber),
  );
  if (byStand) return byStand;
  // Prefer stand-scoped assignments in order; fall back to the first open assignment.
  const standScoped = vendor.assignments.filter((assignment) => assignment.vendorStandId);
  if (standScoped[standIndex]) return standScoped[standIndex];
  return vendor.assignments[0];
}

function expandVendorsByStand(vendors: Vendor[]): VendorStandRow[] {
  const expanded = vendors.flatMap((vendor) => {
    const lines = standLines(vendor);
    if (!lines.length) {
      return [
        {
          ...vendor,
          rowKey: vendor.id,
          standNumber: "",
          sponsorCompanyName: "",
          assignments: vendor.assignments.slice(0, 1),
        },
      ];
    }
    return lines.map((line, index) => {
      const assignment = assignmentForStand(vendor, line.standNumber, index);
      return {
        ...vendor,
        rowKey: `${vendor.id}:${index}:${line.standNumber}`,
        standNumber: line.standNumber,
        sponsorCompanyName: line.sponsorCompanyName,
        stands: undefined,
        assignments: assignment ? [assignment] : [],
      };
    });
  });
  // No duplicate stand numbers — keep the first-registered contractor for that stand.
  // Newest contractors first (then stand label within the same registration).
  return dedupeRowsByStandFirstRegistered(expanded).sort((left, right) => {
    const leftAt = left.createdAt ? new Date(left.createdAt).getTime() : 0;
    const rightAt = right.createdAt ? new Date(right.createdAt).getTime() : 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
    return (left.standNumber || "").localeCompare(right.standNumber || "", undefined, { sensitivity: "base" });
  });
}

type FormOption = { id: string; name: string; status: string; versions?: { id: string; versionNumber: number }[] };
type ExhibitionOption = { id: string; name: string };
type RegistrationLink = {
  id: string;
  active: boolean;
  link: string;
  exhibition: { id: string; name: string; code: string };
  formVersion: { id: string; versionNumber: number; template: { id: string; name: string } };
};
type ImportResult = { id: string; filename: string; createdCount: number; skippedCount: number; errorCount: number; createdVendorIds: string[]; rows?: { rowNumber: number; status: string; messages: string[] }[] };
const emptyVendor = { companyName: "", contactName: "", email: "", phone: "", exhibitionId: "", formVersionId: "" };
const helper = createColumnHelper<VendorStandRow>();

const CLOSED_ASSIGNMENT = new Set(["APPROVED", "REVOKED", "REJECTED"]);
/** Must match API INVITE_RESEND_COOLDOWN_MS — no Send again within 30 minutes of the last send. */
const INVITE_RESEND_COOLDOWN_MS = 30 * 60 * 1000;

function canRemind(assignment: Assignment | undefined) {
  return Boolean(assignment && !CLOSED_ASSIGNMENT.has(assignment.status));
}

function canMail(assignment: Assignment | undefined) {
  return Boolean(assignment && !CLOSED_ASSIGNMENT.has(assignment.status));
}

function inviteResendRemainingMs(invitationSentAt: string | null | undefined) {
  if (!invitationSentAt) return 0;
  return Math.max(0, new Date(invitationSentAt).getTime() + INVITE_RESEND_COOLDOWN_MS - Date.now());
}

function canSendInviteAgain(assignment: Assignment | undefined) {
  return canMail(assignment) && Boolean(assignment?.invitationSentAt) && inviteResendRemainingMs(assignment?.invitationSentAt) === 0;
}

function inviteCooldownLabel(invitationSentAt: string | null | undefined) {
  const remaining = inviteResendRemainingMs(invitationSentAt);
  if (remaining <= 0) return "";
  const minutes = Math.max(1, Math.ceil(remaining / 60_000));
  return `Wait ${minutes}m`;
}

function VendorActions({
  vendor,
  sending,
  reminding,
  copying,
  onSendMail,
  onRemind,
  onCopyLink,
  onChange,
  onDelete,
  onDeleteStand,
  archived = false,
}: {
  vendor: VendorStandRow;
  sending: boolean;
  reminding: boolean;
  copying: boolean;
  archived?: boolean;
  onSendMail: (vendor: Vendor, force?: boolean) => void;
  onRemind: (vendor: Vendor) => void;
  onCopyLink: (vendor: Vendor) => void;
  onChange: (vendor: Vendor) => void;
  onDelete: (vendor: Vendor) => void;
  onDeleteStand: (vendor: VendorStandRow) => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const can = useCan();
  const canSend = can("assignments.write");
  const canDelete = can("vendors.write");
  const [menu, setMenu] = useState<{ top: number; left: number } | null>(null);
  const assignment = vendor.assignments[0];
  const mailReady = canMail(assignment);
  const canSendFirst = mailReady && !assignment?.invitationSentAt;
  const canSendAgain = canSendInviteAgain(assignment);
  const cooldownLabel = inviteCooldownLabel(assignment?.invitationSentAt);
  const inCooldown = mailReady && Boolean(assignment?.invitationSentAt) && !canSendAgain;
  const remindReady = canRemind(assignment);

  function toggle() {
    const node = anchorRef.current;
    if (!node || menu) {
      setMenu(null);
      return;
    }
    const rect = node.getBoundingClientRect();
    const width = 220;
    const height = 180;
    const left = Math.min(Math.max(8, rect.right - width), window.innerWidth - width - 8);
    const top = rect.bottom + 4 + height > window.innerHeight ? Math.max(8, rect.top - height - 4) : rect.bottom + 4;
    setMenu({ top, left });
  }

  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2">
      {assignment && canSend && !archived ? (
        <Button
          size="sm"
          variant={canSendFirst || canSendAgain ? "primary" : "secondary"}
          disabled={!mailReady || inCooldown || sending || reminding || copying}
          title={inCooldown ? "You can send again 30 minutes after the last invitation email." : undefined}
          onClick={() => onSendMail(vendor, canSendAgain)}
        >
          {sending ? "Sending…" : inCooldown ? cooldownLabel : canSendAgain ? "Send again" : canSendFirst ? "Send mail" : "Closed"}
        </Button>
      ) : null}
      <span ref={anchorRef} className="inline-flex">
        <Button size="sm" aria-expanded={Boolean(menu)} aria-haspopup="menu" onClick={toggle}>Actions</Button>
        {menu ? (
          <div role="menu" className="fixed z-50 w-56 rounded-md border border-border bg-surface p-1 shadow-panel" style={{ top: menu.top, left: menu.left }}>
            {canSend && !archived ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-secondary disabled:opacity-50"
                  disabled={!mailReady || copying}
                  onClick={() => { setMenu(null); onCopyLink(vendor); }}
                >
                  {copying ? "Copying…" : "Copy portal link"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-secondary disabled:opacity-50"
                  disabled={!remindReady || reminding}
                  onClick={() => { setMenu(null); onRemind(vendor); }}
                >
                  {reminding ? "Sending reminder…" : "Send deadline reminder"}
                </button>
                <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-sm hover:bg-secondary" onClick={() => { setMenu(null); onChange(vendor); }}>Change form</button>
              </>
            ) : null}
            {canDelete && !archived && vendor.standNumber ? (
              <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-sm text-danger hover:bg-secondary" onClick={() => { setMenu(null); onDeleteStand(vendor); }}>Delete stand</button>
            ) : null}
            {canDelete ? (
              <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-sm text-danger hover:bg-secondary" onClick={() => { setMenu(null); onDelete(vendor); }}>{archived ? "Permanently delete" : "Archive"}</button>
            ) : null}
          </div>
        ) : null}
      </span>
    </span>
  );
}

/** Export drop-down: basic contractor details (Excel) or form answers (choose fields first). */
function ExportMenu({ onBasicDetails }: { onBasicDetails: () => void }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === "Escape") setOpen(false);
        return;
      }
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);

  return (
    <span ref={wrapRef} className="relative inline-flex">
      <Button className="w-full" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((current) => !current)}>
        Export ▾
      </Button>
      {open ? (
        <div role="menu" className="absolute right-0 top-full z-50 mt-1 w-64 rounded-md border border-border bg-surface p-1 shadow-panel">
          <button
            type="button"
            role="menuitem"
            className="block w-full rounded px-2 py-2 text-left text-sm hover:bg-secondary"
            onClick={() => { setOpen(false); onBasicDetails(); }}
          >
            <span className="block font-medium">Basic details</span>
            <span className="block text-xs text-muted">Contractor report with registered stands, form submissions, and material specifications</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="block w-full rounded px-2 py-2 text-left text-sm hover:bg-secondary"
            onClick={() => { setOpen(false); router.push("/admin/exports"); }}
          >
            <span className="block font-medium">Form answers</span>
            <span className="block text-xs text-muted">Choose a form and its fields</span>
          </button>
        </div>
      ) : null}
    </span>
  );
}

export default function VendorsPage() {
  const client = useQueryClient();
  const can = useCan();
  const canWrite = can("vendors.write");
  const canImport = can("vendors.import");
  const canSend = can("assignments.write");
  const canExport = can("reports.export");
  const canManageRows = canWrite || canSend;
  const fileRef = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  const [sourceFilter, setSourceFilter] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [open, setOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkExhibitionId, setLinkExhibitionId] = useState("");
  const [linkFormVersionId, setLinkFormVersionId] = useState("");
  const [createdLink, setCreatedLink] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [form, setForm] = useState(emptyVendor);
  const [changing, setChanging] = useState<Vendor | null>(null);
  const [nextFormId, setNextFormId] = useState("");
  const [nextExhibitionId, setNextExhibitionId] = useState("");
  const [removing, setRemoving] = useState<Vendor | null>(null);
  const [removingStand, setRemovingStand] = useState<VendorStandRow | null>(null);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [bulkFormId, setBulkFormId] = useState("");
  const [bulkExhibitionId, setBulkExhibitionId] = useState("");
  const [formAssigned, setFormAssigned] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [remindingId, setRemindingId] = useState<string | null>(null);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmRemind, setConfirmRemind] = useState(false);
  const [confirmBulkMail, setConfirmBulkMail] = useState(false);
  const [bulkMailForce, setBulkMailForce] = useState(false);
  const query = useQuery({
    queryKey: ["vendors", q, sourceFilter, showArchived],
    queryFn: () => {
      const query: Record<string, string> = { q };
      if (sourceFilter) query.source = sourceFilter;
      if (showArchived) query.status = "ARCHIVED";
      return loadAllVendors<Vendor>(query);
    },
  });
  const pickerOpen = open || Boolean(changing) || Boolean(importResult) || linkOpen;
  const exhibitions = useQuery({
    queryKey: ["exhibitions"],
    queryFn: () => api<{ data: ExhibitionOption[] }>("/exhibitions"),
    enabled: pickerOpen,
  });
  const forms = useQuery({
    queryKey: ["forms"],
    queryFn: () => api<{ data: FormOption[] }>("/forms"),
    enabled: pickerOpen,
  });
  const registrationLinks = useQuery({
    queryKey: ["registration-links"],
    queryFn: () => api<{ data: RegistrationLink[] }>("/registration-links"),
    enabled: canWrite,
  });
  const publishedForms = (forms.data?.data ?? []).flatMap((item) =>
    item.status === "PUBLISHED" ? (item.versions ?? []).map((version) => ({ id: version.id, label: `${item.name} v${version.versionNumber}` })) : [],
  );
  const refresh = () => client.invalidateQueries({ queryKey: ["vendors"] });
  const create = useMutation({
    mutationFn: () => api("/vendors", { method: "POST", body: JSON.stringify(form) }),
    onSuccess: async () => {
      setOpen(false);
      setForm(emptyVendor);
      setError("");
      setNotice("Contractor created. Use Send mail when you are ready to email the contractor account and submission link.");
      await refresh();
    },
    onError: (caught) => setError(fieldError(caught, "Could not create the contractor.")),
  });
  const changeForm = useMutation({
    mutationFn: () => {
      const assignment = changing?.assignments[0];
      if (!changing) throw new Error("Choose a vendor.");
      // API resets every stand copy for this exhibition together.
      if (assignment) return api(`/assignments/${assignment.id}/form`, { method: "POST", body: JSON.stringify({ formVersionId: nextFormId }) });
      return api("/assignments", { method: "POST", body: JSON.stringify({ vendorId: changing.id, exhibitionId: nextExhibitionId, formVersionId: nextFormId }) });
    },
    onSuccess: async () => {
      setChanging(null);
      setNotice("The form was saved for every stand. Use Send mail when you are ready to email the invitation.");
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not change the form."),
  });
  const sendMail = useMutation({
    mutationFn: ({ assignmentId, force }: { assignmentId: string; force?: boolean }) =>
      api(`/assignments/${assignmentId}/send-invite`, { method: "POST", body: JSON.stringify({ force: Boolean(force) }) }),
    onMutate: ({ assignmentId }) => setSendingId(assignmentId),
    onSuccess: async (_result, variables) => {
      setNotice(variables.force ? "Invitation email queued again." : "Invitation email queued.");
      setError("");
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not send the invitation email."),
    onSettled: () => setSendingId(null),
  });
  const sendBulkMail = useMutation({
    mutationFn: ({ assignmentIds, force }: { assignmentIds: string[]; force?: boolean }) =>
      api<{ data: { sent: number; skipped: { assignmentId: string; reason: string }[]; requested: number } }>(
        "/assignments/invites",
        { method: "POST", body: JSON.stringify({ assignmentIds, force: Boolean(force) }) },
      ),
    onSuccess: async (result, variables) => {
      const { sent, skipped } = result.data;
      setConfirmBulkMail(false);
      setBulkMailForce(false);
      setSelectedIds(new Set());
      setError("");
      setNotice(
        skipped.length
          ? `Queued ${sent} invitation email${sent === 1 ? "" : "s"}${variables.force ? " again" : ""}. ${skipped.length} skipped.`
          : `Queued ${sent} invitation email${sent === 1 ? "" : "s"}${variables.force ? " again" : ""}.`,
      );
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not send invitation emails."),
  });
  const copyInviteLink = useMutation({
    mutationFn: async (assignmentId: string) => {
      const result = await api<{ data: { link: string; portal: string; expiresAt: string } }>(
        `/assignments/${assignmentId}/invite-link`,
        { method: "POST" },
      );
      await navigator.clipboard.writeText(result.data.link);
      return result.data;
    },
    onMutate: (assignmentId) => setCopyingId(assignmentId),
    onSuccess: () => {
      setError("");
      setNotice("Portal invite link copied. You can paste it and send it directly to the contractor.");
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not copy the portal link."),
    onSettled: () => setCopyingId(null),
  });
  const sendReminders = useMutation({
    mutationFn: (assignmentIds: string[]) =>
      api<{ data: { sent: number; skipped: { assignmentId: string; reason: string }[]; requested: number } }>(
        "/assignments/reminders",
        { method: "POST", body: JSON.stringify({ assignmentIds }) },
      ),
    onMutate: (assignmentIds) => {
      if (assignmentIds.length === 1) setRemindingId(assignmentIds[0]!);
    },
    onSuccess: async (result) => {
      const { sent, skipped } = result.data;
      setConfirmRemind(false);
      setSelectedIds(new Set());
      setError("");
      setNotice(
        skipped.length
          ? `Queued ${sent} deadline reminder${sent === 1 ? "" : "s"}. ${skipped.length} skipped.`
          : `Queued ${sent} deadline reminder${sent === 1 ? "" : "s"}.`,
      );
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not send deadline reminders."),
    onSettled: () => setRemindingId(null),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(showArchived ? "/vendors/delete" : "/vendors/archive", { method: "POST", body: JSON.stringify({ ids: [id] }) }),
    onSuccess: async () => {
      setRemoving(null);
      setNotice(showArchived ? "Contractor permanently deleted." : "Contractor archived.");
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : showArchived ? "Could not permanently delete the contractor." : "Could not archive the contractor."),
  });
  const removeStand = useMutation({
    mutationFn: (row: VendorStandRow) => api<{ data: { standNumber: string; contractorDeleted: boolean } }>("/vendors/stands/delete", {
      method: "POST",
      body: JSON.stringify({ vendorId: row.id, standNumber: row.standNumber }),
    }),
    onSuccess: async (result) => {
      const standNumber = result.data.standNumber;
      setRemovingStand(null);
      setError("");
      setNotice(result.data.contractorDeleted
        ? `Stand ${standNumber} deleted. The contractor account was removed because it had no other stands.`
        : `Stand ${standNumber} deleted.`);
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not delete the stand."),
  });
  const createRegistrationLink = useMutation({
    mutationFn: () =>
      api<{ data: { link: string } }>("/registration-links", {
        method: "POST",
        body: JSON.stringify({ exhibitionId: linkExhibitionId, formVersionId: linkFormVersionId }),
      }),
    onSuccess: async (result) => {
      setCreatedLink(result.data.link);
      setError("");
      setNotice("Universal registration link ready. Copy and share it with contractors.");
      await client.invalidateQueries({ queryKey: ["registration-links"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not create the registration link."),
  });
  const toggleRegistrationLink = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api(`/registration-links/${id}`, { method: "PATCH", body: JSON.stringify({ active }) }),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["registration-links"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not update the registration link."),
  });
  const deleteRegistrationLink = useMutation({
    mutationFn: (id: string) => api(`/registration-links/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setNotice("Registration link deleted.");
      setError("");
      if (createdLink) setCreatedLink("");
      await client.invalidateQueries({ queryKey: ["registration-links"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not delete the registration link."),
  });
  const upload = useMutation({
    mutationFn: async (file: File) => {
      const body = new FormData();
      body.set("file", file);
      return api<{ data: ImportResult }>("/imports", { method: "POST", body });
    },
    onSuccess: async (result) => {
      setBulkFormId("");
      setBulkExhibitionId("");
      setFormAssigned(false);
      setImportResult(result.data);
      setError("");
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Import failed."),
  });
  const assignImported = useMutation({
    mutationFn: () => api<{ data: { assigned: number; failed: number; failedVendorIds: string[] } }>("/assignments/bulk", { method: "POST", body: JSON.stringify({ vendorIds: importResult?.createdVendorIds ?? [], exhibitionId: bulkExhibitionId, formVersionId: bulkFormId }) }),
    onSuccess: async (result) => {
      setFormAssigned(true);
      setNotice(`${result.data.assigned} contractors were assigned the form. Select them and use Send mail to email invitations.${result.data.failed ? ` ${result.data.failed} could not be assigned.` : ""}`);
      await refresh();
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not assign the form."),
  });
  const standRows = useMemo(() => expandVendorsByStand(query.data?.data ?? []), [query.data?.data]);
  const vendors = usePagedRows(standRows, `${q}|${sourceFilter}|${showArchived ? "archived" : "active"}`);
  const allVendors = query.data?.data ?? [];
  const mailableOnPage = vendors.rows.filter((vendor) => canMail(vendor.assignments[0]));
  const selectedMailable = allVendors.filter(
    (vendor) => selectedIds.has(vendor.id) && vendor.assignments.some((assignment) => canMail(assignment)),
  );
  const selectedUnsent = selectedMailable.filter((vendor) =>
    vendor.assignments.some((assignment) => canMail(assignment) && !assignment.invitationSentAt),
  );
  const selectedSent = selectedMailable.filter((vendor) =>
    vendor.assignments.some((assignment) => canMail(assignment) && Boolean(assignment.invitationSentAt)),
  );
  const selectedResendable = selectedMailable.filter((vendor) =>
    vendor.assignments.some((assignment) => canSendInviteAgain(assignment)),
  );
  const pageSelectedMailable = mailableOnPage.filter((vendor) => selectedIds.has(vendor.id));
  const allMailableSelected = mailableOnPage.length > 0 && pageSelectedMailable.length === mailableOnPage.length;

  function toggleVendor(vendorId: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(vendorId);
      else next.delete(vendorId);
      return next;
    });
  }

  function toggleAllMailable(checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const vendor of mailableOnPage) {
        if (checked) next.add(vendor.id);
        else next.delete(vendor.id);
      }
      return next;
    });
  }

  function mailAssignmentIds(vendorList: Vendor[], mode: "unsent" | "resend" = "unsent") {
    const ids = new Set<string>();
    for (const vendor of vendorList) {
      for (const assignment of vendor.assignments) {
        if (mode === "unsent" && canMail(assignment) && !assignment.invitationSentAt) ids.add(assignment.id);
        if (mode === "resend" && canSendInviteAgain(assignment)) ids.add(assignment.id);
      }
    }
    return [...ids];
  }

  function reminderAssignmentIds(vendorList: Vendor[]) {
    const ids = new Set<string>();
    for (const vendor of vendorList) {
      for (const assignment of vendor.assignments) {
        if (canRemind(assignment)) ids.add(assignment.id);
      }
    }
    return [...ids];
  }

  const allColumns = [
    helper.display({
      id: "select",
      header: () => (
        <input
          type="checkbox"
          className="size-4 accent-[var(--primary)]"
          checked={allMailableSelected}
          disabled={mailableOnPage.length === 0 || sendBulkMail.isPending || sendReminders.isPending}
          aria-label="Select all vendors that can receive mail"
          onChange={(event) => toggleAllMailable(event.target.checked)}
        />
      ),
      cell: (info) => {
        const vendor = info.row.original;
        const ready = canMail(vendor.assignments[0]);
        return (
          <input
            type="checkbox"
            className="size-4 accent-[var(--primary)]"
            checked={selectedIds.has(vendor.id)}
            disabled={!ready || sendBulkMail.isPending || sendReminders.isPending}
            aria-label={`Select ${vendor.companyName}`}
            onChange={(event) => toggleVendor(vendor.id, event.target.checked)}
          />
        );
      },
    }),
    helper.accessor("companyName", {
      header: "Contractor",
      cell: (info) => {
        const vendor = info.row.original;
        const detail = [vendor.reference, vendor.contactName].filter(Boolean).join(" · ");
        return (
          <div className="min-w-0 sm:min-w-36">
            <Link className="font-medium underline" href={`/admin/vendors/${vendor.id}`}>{vendor.companyName}</Link>
            <p className="truncate text-xs font-normal text-muted sm:max-w-xs" title={detail}>{detail}</p>
          </div>
        );
      },
    }),
    helper.accessor("email", { header: "Email", cell: (info) => <span className="block truncate sm:max-w-[220px]" title={info.getValue()}>{info.getValue()}</span> }),
    helper.accessor("standNumber", {
      header: "Stand",
      cell: (info) => {
        const value = info.getValue();
        return value ? <span className="whitespace-nowrap">{value}</span> : <span className="text-xs text-muted">—</span>;
      },
    }),
    helper.accessor("sponsorCompanyName", {
      header: "Sponsor / Exhibitor",
      cell: (info) => {
        const value = info.getValue();
        return value ? (
          <span className="block truncate sm:max-w-[200px]" title={value}>
            {value}
          </span>
        ) : (
          <span className="text-xs text-muted">—</span>
        );
      },
    }),
    helper.display({
      id: "mail",
      header: "Mail",
      cell: (info) => {
        const assignment = info.row.original.assignments[0];
        if (!assignment) return <span className="text-xs text-muted">No form</span>;
        if (CLOSED_ASSIGNMENT.has(assignment.status)) return <span className="text-xs text-muted">Closed</span>;
        const selfRegistered = info.row.original.source === "SELF_REGISTERED";
        if (!assignment.invitationSentAt) {
          return <span className="text-xs text-muted">{selfRegistered ? "Welcome pending" : "Not sent"}</span>;
        }
        const wait = inviteCooldownLabel(assignment.invitationSentAt);
        if (selfRegistered && !wait) {
          return <span className="text-xs text-[var(--success)]" title="Welcome email sent at registration">Welcome sent</span>;
        }
        return wait
          ? <span className="text-xs text-muted" title="Send again unlocks 30 minutes after the last email">Sent · {wait}</span>
          : <span className="text-xs text-[var(--success)]">Sent</span>;
      },
    }),
    helper.accessor("source", {
      header: "Source",
      cell: (info) => <StatusBadge status={info.getValue() || "MANUAL"} />,
    }),
    helper.accessor("status", { header: "Status", cell: (info) => <StatusBadge status={info.getValue()} /> }),
    helper.accessor("createdAt", {
      header: "Created",
      cell: (info) => <span className="whitespace-nowrap">{formatDate(info.getValue())}</span>,
    }),
    helper.display({
      id: "actions",
      header: "",
      cell: (info) => {
        const vendor = info.row.original;
        const assignment = vendor.assignments[0];
        return (
          <VendorActions
            vendor={vendor}
            sending={Boolean(assignment && sendingId === assignment.id)}
            reminding={Boolean(assignment && remindingId === assignment.id)}
            copying={Boolean(assignment && copyingId === assignment.id)}
            onSendMail={(row, force) => {
              const target = row.assignments[0];
              if (!canMail(target)) return;
              setError("");
              sendMail.mutate({ assignmentId: target!.id, force: Boolean(force) });
            }}
            onRemind={(row) => {
              const target = row.assignments[0];
              if (!canRemind(target)) return;
              setError("");
              setSelectedIds(new Set([row.id]));
              setConfirmRemind(true);
            }}
            onCopyLink={(row) => {
              const target = row.assignments[0];
              if (!canMail(target)) return;
              setError("");
              copyInviteLink.mutate(target!.id);
            }}
            onChange={(row) => { setError(""); const current = row.assignments[0]; setNextFormId(current?.formVersion.id ?? ""); setNextExhibitionId(current?.exhibitionId ?? ""); setChanging(row); }}
            onDelete={(row) => { setError(""); setRemoving(row); }}
            onDeleteStand={(row) => { setError(""); setRemovingStand(row); }}
            archived={showArchived}
          />
        );
      },
    }),
  ];
  // People who can only view never see the tick boxes or the action buttons.
  const columns = canManageRows ? allColumns : allColumns.filter((column) => column.id !== "select" && column.id !== "actions");
  const table = useReactTable({
    data: vendors.rows,
    columns,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (row) => row.rowKey,
    autoResetPageIndex: false,
  });
  const selectedCount = selectedMailable.length;
  const selectedRemindCount = selectedMailable.filter((vendor) => canRemind(vendor.assignments[0])).length;
  return (
    <div>
      <PageHeader
        title="Contractors"
        description={showArchived ? "Archived contractors stay here until you permanently delete them." : "Add or import contractors, or share one universal registration link for an event form. Self-registered contractors appear with a Self-registered source badge."}
        actions={
          <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:flex-wrap">
            {canImport ? <Button onClick={() => void download("/imports/template", "vendor-demo.csv").catch(() => setError("Could not download the demo CSV."))}>Demo CSV</Button> : null}
            {canImport ? (
              <Button disabled={upload.isPending} onClick={() => fileRef.current?.click()}>
                {upload.isPending ? <Spinner size="sm" /> : null}
                {upload.isPending ? "Uploading…" : "Bulk upload"}
              </Button>
            ) : null}
            {canExport ? <ExportMenu onBasicDetails={() => void download("/reports/contractors", "IKTVA27-Contractor-Report.xlsx").catch(() => setError("Could not export the contractors."))} /> : null}
            {canWrite ? (
              <Button onClick={() => { setError(""); setCreatedLink(""); setLinkExhibitionId(""); setLinkFormVersionId(""); setLinkOpen(true); }}>
                Registration link
              </Button>
            ) : null}
            {upload.isSuccess && !upload.isPending ? <span className="col-span-2 inline-flex items-center gap-1 self-center text-sm text-[var(--success)]"><Check size={16} aria-hidden /> Uploaded</span> : null}
            {canWrite ? <Button className="col-span-2" variant="primary" onClick={() => { setError(""); setOpen(true); }}>Add contractor</Button> : null}
            <input ref={fileRef} className="hidden" type="file" accept=".csv,.xlsx" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) upload.mutate(file); }} />
          </div>
        }
      />
      <Notice message={notice} />
      <ErrorNote className="mb-3" message={error} />
      {canWrite && (registrationLinks.data?.data ?? []).length ? (
        <section className="mb-4 rounded-md border border-border bg-surface p-3 sm:p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold uppercase tracking-[0.06em]">Created registration links</h2>
              <p className="text-xs text-muted">Share these with contractors. Each link is tied to one event and form.</p>
            </div>
            <Button size="sm" onClick={() => { setError(""); setCreatedLink(""); setLinkExhibitionId(""); setLinkFormVersionId(""); setLinkOpen(true); }}>
              Manage links
            </Button>
          </div>
          <ul className="grid gap-2">
            {(registrationLinks.data?.data ?? []).map((row) => (
              <li key={row.id} className="flex flex-col gap-2 rounded-md border border-border bg-secondary/40 p-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium">{row.exhibition.name} · {row.formVersion.template.name} v{row.formVersion.versionNumber}</p>
                  <p className="truncate text-xs text-muted" title={row.link}>{row.link}</p>
                  <p className="text-xs text-muted">{row.active ? "Active" : "Inactive"}</p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      void navigator.clipboard.writeText(row.link).then(() => setNotice("Registration link copied."));
                    }}
                  >
                    Copy
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={toggleRegistrationLink.isPending || deleteRegistrationLink.isPending}
                    onClick={() => toggleRegistrationLink.mutate({ id: row.id, active: !row.active })}
                  >
                    {row.active ? "Disable" : "Enable"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={deleteRegistrationLink.isPending}
                    onClick={() => {
                      if (window.confirm(`Delete the registration link for ${row.exhibition.name}? Contractors will no longer be able to use it.`)) {
                        deleteRegistrationLink.mutate(row.id);
                      }
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <FilterBar>
        <input className={`${inputClass} col-span-2 sm:max-w-sm`} placeholder="Search contractor, stand, email, or reference" value={q} onChange={(event) => setQ(event.target.value)} aria-label="Filter contractors" />
        <select className={inputClass} value={sourceFilter} onChange={(event) => setSourceFilter(event.target.value)} aria-label="Filter by source">
          <option value="">All sources</option>
          <option value="MANUAL">Added by admin</option>
          <option value="SELF_REGISTERED">Self-registered</option>
        </select>
        <label className="col-span-2 inline-flex items-center gap-2 text-sm sm:col-span-1">
          <input
            type="checkbox"
            className="size-4 accent-[var(--primary)]"
            checked={showArchived}
            onChange={(event) => {
              setShowArchived(event.target.checked);
              setSelectedIds(new Set());
              setNotice("");
              setError("");
            }}
          />
          Show archived contractors
        </label>
        {canSend && !showArchived ? <div className="col-span-2 flex flex-wrap items-center gap-2 sm:col-span-1 sm:justify-end">
          <Button
            variant="primary"
            disabled={selectedUnsent.length === 0 || sendBulkMail.isPending || sendReminders.isPending}
            onClick={() => { setError(""); setBulkMailForce(false); setConfirmBulkMail(true); }}
          >
            {sendBulkMail.isPending && !bulkMailForce ? "Sending…" : `Send mail${selectedUnsent.length ? ` (${selectedUnsent.length})` : ""}`}
          </Button>
          <Button
            variant="secondary"
            disabled={selectedResendable.length === 0 || sendBulkMail.isPending || sendReminders.isPending}
            title={selectedSent.length && !selectedResendable.length ? "Wait 30 minutes after the last send before sending again." : undefined}
            onClick={() => { setError(""); setBulkMailForce(true); setConfirmBulkMail(true); }}
          >
            {sendBulkMail.isPending && bulkMailForce ? "Sending…" : `Send again${selectedResendable.length ? ` (${selectedResendable.length})` : ""}`}
          </Button>
          <Button
            variant="secondary"
            disabled={selectedRemindCount === 0 || sendReminders.isPending || sendBulkMail.isPending}
            onClick={() => { setError(""); setConfirmRemind(true); }}
          >
            {sendReminders.isPending ? "Sending…" : `Deadline reminder${selectedRemindCount ? ` (${selectedRemindCount})` : ""}`}
          </Button>
          {selectedCount > 0 ? (
            <Button type="button" variant="secondary" disabled={sendBulkMail.isPending || sendReminders.isPending} onClick={() => setSelectedIds(new Set())}>
              Clear selection
            </Button>
          ) : null}
        </div> : null}
      </FilterBar>
      <div className="table-wrap">
        <table className="data">
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>{group.headers.map((header) => <th key={header.id}>{flexRender(header.column.columnDef.header, header.getContext())}</th>)}</tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr key={row.id}>
                {row.getVisibleCells().map((cell) => {
                  // The company cell is the card title on a phone, and the actions cell spans the card.
                  const header = cell.column.columnDef.header;
                  const label = cell.column.id === "select"
                    ? "Select"
                    : cell.column.id !== "companyName" && typeof header === "string" && header
                      ? header
                      : undefined;
                  return <td key={cell.id} data-label={label} className={cell.column.id === "actions" ? "text-right" : undefined}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={vendors.page} pageCount={vendors.pageCount} total={vendors.total} rangeStart={vendors.rangeStart} rangeEnd={vendors.rangeEnd} onPage={vendors.setPage} />
      {query.isLoading ? <LoadingState label="Loading contractors…" description="Fetching the contractor list." /> : null}
      {!query.isLoading && vendors.total === 0 ? <p className="text-sm text-muted sm:mt-3">No contractors match this filter.</p> : null}
      <Modal open={open} title="Add a contractor" onClose={() => setOpen(false)}>
        <form className="grid gap-3" onSubmit={(event) => {
          event.preventDefault();
          const name = form.contactName.trim();
          if (name.length < 2 || !/^[\p{L}][\p{L}\s.'’-]*$/u.test(name)) {
            setError("Use letters, spaces, hyphens, and apostrophes only.");
            return;
          }
          if (form.phone.length > 0 && form.phone.length !== 10) {
            setError("Enter a 10-digit phone number.");
            return;
          }
          setError("");
          create.mutate();
        }}>
          <ErrorNote message={error} />
          <Field label="Contractor name"><input className={inputClass} required value={form.companyName} onChange={(event) => setForm({ ...form, companyName: event.target.value })} /></Field>
          <Field label="Contact" hint="Letters, spaces, hyphens, and apostrophes only."><input className={inputClass} required value={form.contactName} autoComplete="name" onChange={(event) => setForm({ ...form, contactName: event.target.value.replace(/[^\p{L}\s.'’-]/gu, "") })} /></Field>
          <Field label="Email"><input className={inputClass} type="email" required value={form.email} onChange={(event) => setForm({ ...form, email: event.target.value })} /></Field>
          <Field label="Phone" hint="10 digits."><input className={inputClass} inputMode="numeric" autoComplete="tel" maxLength={10} pattern="\d{10}" value={form.phone} onChange={(event) => setForm({ ...form, phone: event.target.value.replace(/\D/g, "").slice(0, 10) })} /></Field>
          <Field label="Exhibition">
            <select className={inputClass} required value={form.exhibitionId} onChange={(event) => setForm({ ...form, exhibitionId: event.target.value })}>
              <option value="">Select</option>
              {(exhibitions.data?.data ?? []).map((exhibition) => <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>)}
            </select>
          </Field>
          <Field label="Form" hint="Assigns the form now. Use Send mail when you are ready to email the invitation.">
            <select className={inputClass} required value={form.formVersionId} onChange={(event) => setForm({ ...form, formVersionId: event.target.value })}>
              <option value="">Select</option>
              {publishedForms.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </Field>
          {open && !forms.isLoading && publishedForms.length === 0 ? <p className="text-sm text-muted">Publish a form before adding a contractor.</p> : null}
          <Button type="submit" variant="primary" disabled={create.isPending || publishedForms.length === 0}>Create contractor</Button>
        </form>
      </Modal>
      <Modal open={Boolean(changing)} title={changing ? `Change form for ${changing.companyName}` : "Change form"} onClose={() => setChanging(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); changeForm.mutate(); }}>
          <ErrorNote message={error} />
          {changing && !changing.assignments[0] ? (
            <Field label="Exhibition">
              <select className={inputClass} required value={nextExhibitionId} onChange={(event) => setNextExhibitionId(event.target.value)}>
                <option value="">Select</option>
                {(exhibitions.data?.data ?? []).map((exhibition) => <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>)}
              </select>
            </Field>
          ) : null}
          <Field label="Form" hint="This replaces the current form. After saving, use Send mail from the list.">
            <select className={inputClass} required value={nextFormId} onChange={(event) => setNextFormId(event.target.value)}>
              <option value="">Select</option>
              {publishedForms.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="primary" disabled={changeForm.isPending || !nextFormId}>Save form</Button>
        </form>
      </Modal>
      <Modal open={Boolean(removing)} title={showArchived ? "Permanently delete contractor" : "Archive contractor"} onClose={() => setRemoving(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (removing) remove.mutate(removing.id); }}>
          <ErrorNote message={error} />
          <p className="text-sm">
            {showArchived
              ? `Permanently delete ${removing?.companyName}? This removes the contractor and their forms. This cannot be undone.`
              : `Archive ${removing?.companyName}? The contractor leaves the active list. You can open archived contractors later and permanently delete them.`}
          </p>
          <ModalActions>
            <Button type="button" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={remove.isPending}>{showArchived ? "Permanently delete" : "Archive"}</Button>
          </ModalActions>
        </form>
      </Modal>
      <Modal open={Boolean(removingStand)} title="Delete stand" onClose={() => setRemovingStand(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (removingStand) removeStand.mutate(removingStand); }}>
          <ErrorNote message={error} />
          <p className="text-sm">
            Delete stand {removingStand?.standNumber}? This removes the stand and its form. If it is the contractor&apos;s only stand, the contractor account is deleted too.
          </p>
          <ModalActions>
            <Button type="button" onClick={() => setRemovingStand(null)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={removeStand.isPending}>Delete stand</Button>
          </ModalActions>
        </form>
      </Modal>
      <Modal open={confirmBulkMail} title={bulkMailForce ? "Send mail again" : "Send mail"} onClose={() => { if (!sendBulkMail.isPending) { setConfirmBulkMail(false); setBulkMailForce(false); } }}>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const vendorList = bulkMailForce ? selectedResendable : selectedUnsent;
            const assignmentIds = mailAssignmentIds(vendorList, bulkMailForce ? "resend" : "unsent");
            if (!assignmentIds.length) {
              setError(bulkMailForce
                ? "Select vendors that can be emailed again (wait 30 minutes after the last send)."
                : "Select at least one vendor that has not been emailed yet.");
              setConfirmBulkMail(false);
              return;
            }
            setError("");
            sendBulkMail.mutate({ assignmentIds, force: bulkMailForce });
          }}
        >
          <ErrorNote message={error} />
          <p className="text-sm">
            {bulkMailForce
              ? <>Queue the contractor account and submission email again for <strong>{selectedResendable.length}</strong> vendor{selectedResendable.length === 1 ? "" : "s"}? Vendors emailed in the last 30 minutes are skipped.</>
              : <>Queue the contractor account and submission email for <strong>{selectedUnsent.length}</strong> vendor{selectedUnsent.length === 1 ? "" : "s"}?</>}
          </p>
          <ModalActions>
            <Button type="button" disabled={sendBulkMail.isPending} onClick={() => { setConfirmBulkMail(false); setBulkMailForce(false); }}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={sendBulkMail.isPending || (bulkMailForce ? selectedResendable.length === 0 : selectedUnsent.length === 0)}>
              {sendBulkMail.isPending ? "Sending…" : bulkMailForce ? "Send again" : "Send mail"}
            </Button>
          </ModalActions>
        </form>
      </Modal>
      <Modal open={confirmRemind} title="Send deadline reminder" onClose={() => { if (!sendReminders.isPending) setConfirmRemind(false); }}>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const assignmentIds = reminderAssignmentIds(selectedMailable);
            if (!assignmentIds.length) {
              setError("Select at least one vendor with an open form assignment.");
              setConfirmRemind(false);
              return;
            }
            setError("");
            sendReminders.mutate(assignmentIds);
          }}
        >
          <ErrorNote message={error} />
          <p className="text-sm">
            Queue the Submission Deadline Reminder email for{" "}
            <strong>{selectedRemindCount}</strong> vendor{selectedRemindCount === 1 ? "" : "s"}?
            Closed assignments (approved, rejected, or revoked) are skipped.
          </p>
          <ModalActions>
            <Button type="button" disabled={sendReminders.isPending} onClick={() => setConfirmRemind(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={sendReminders.isPending || selectedRemindCount === 0}>
              {sendReminders.isPending ? "Sending…" : "Send reminders"}
            </Button>
          </ModalActions>
        </form>
      </Modal>
      <Modal open={Boolean(importResult)} title="Upload summary" onClose={() => { setImportResult(null); setFormAssigned(false); }}>
        {importResult ? (
          <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); assignImported.mutate(); }}>
            <ErrorNote message={error} />
            <p className="text-sm font-medium">{importResult.filename}</p>
            {importResult.rows?.length ? (
              <ul className="grid gap-1 text-sm text-muted">
                {importResult.rows.slice(0, 8).map((row) => (
                  <li key={row.rowNumber}>Row {row.rowNumber}: {row.messages.join(" ") || row.status}</li>
                ))}
              </ul>
            ) : null}
            <dl className="grid grid-cols-3 gap-2 text-sm">
              <div className="flex min-w-0 flex-col justify-between rounded-md bg-secondary px-2.5 py-2 sm:px-3"><dt className="text-xs leading-4 text-muted sm:text-sm">Transferred</dt><dd className="text-lg font-semibold">{importResult.createdCount}</dd></div>
              <div className="flex min-w-0 flex-col justify-between rounded-md bg-secondary px-2.5 py-2 sm:px-3"><dt className="text-xs leading-4 text-muted sm:text-sm">Skipped</dt><dd className="text-lg font-semibold">{importResult.skippedCount}</dd></div>
              <div className="flex min-w-0 flex-col justify-between rounded-md bg-secondary px-2.5 py-2 sm:px-3"><dt className="text-xs leading-4 text-muted sm:text-sm">Not transferred</dt><dd className="text-lg font-semibold">{importResult.errorCount}</dd></div>
            </dl>
            {importResult.createdVendorIds.length > 0 && !formAssigned ? (
              <>
                <p className="text-sm text-muted">Assign a form to everyone transferred in this file. Then select vendors and use Send mail.</p>
                <Field label="Exhibition">
                  <select className={inputClass} required value={bulkExhibitionId} onChange={(event) => setBulkExhibitionId(event.target.value)}>
                    <option value="">Select</option>
                    {(exhibitions.data?.data ?? []).map((exhibition) => <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>)}
                  </select>
                </Field>
                <Field label="Form">
                  <select className={inputClass} required value={bulkFormId} onChange={(event) => setBulkFormId(event.target.value)}>
                    <option value="">Select</option>
                    {publishedForms.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </select>
                </Field>
                <Button type="submit" variant="primary" disabled={assignImported.isPending || !bulkFormId || !bulkExhibitionId}>Assign form</Button>
              </>
            ) : null}
            {formAssigned ? <p className="text-sm text-muted">Forms assigned. Close this window, select vendors, and press Send mail.</p> : null}
            {importResult.createdVendorIds.length === 0 ? <p className="text-sm text-muted">No new vendors were transferred, so there is nobody to assign.</p> : null}
            {importResult.errorCount > 0 ? <Button type="button" onClick={() => void download(`/imports/${importResult.id}/errors.csv`, "import-errors.csv")}>Download error report</Button> : null}
          </form>
        ) : null}
      </Modal>
      <Modal
        open={linkOpen}
        title="Universal registration link"
        wide
        onClose={() => {
          if (!createRegistrationLink.isPending) setLinkOpen(false);
        }}
      >
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            setError("");
            createRegistrationLink.mutate();
          }}
        >
          <ErrorNote message={error} />
          <p className="text-sm text-muted">
            Create one link for an event and form. Any contractor who opens it can register with email, name, mobile, and password, then lands in the portal with that form assigned.
          </p>
          <Field label="Exhibition">
            <select className={inputClass} required value={linkExhibitionId} onChange={(event) => setLinkExhibitionId(event.target.value)}>
              <option value="">Select</option>
              {(exhibitions.data?.data ?? []).map((exhibition) => (
                <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>
              ))}
            </select>
          </Field>
          <Field label="Form">
            <select className={inputClass} required value={linkFormVersionId} onChange={(event) => setLinkFormVersionId(event.target.value)}>
              <option value="">Select</option>
              {publishedForms.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </Field>
          {createdLink ? (
            <div className="grid gap-2 rounded-md border border-border bg-secondary p-3">
              <p className="break-all text-sm font-medium">{createdLink}</p>
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  void navigator.clipboard.writeText(createdLink).then(() => setNotice("Registration link copied."));
                }}
              >
                Copy link
              </Button>
            </div>
          ) : null}
          <ModalActions>
            <Button type="button" onClick={() => setLinkOpen(false)}>Close</Button>
            <Button type="submit" variant="primary" disabled={createRegistrationLink.isPending || !linkExhibitionId || !linkFormVersionId}>
              {createRegistrationLink.isPending ? "Creating…" : createdLink ? "Refresh link" : "Create link"}
            </Button>
          </ModalActions>
        </form>
        {(registrationLinks.data?.data ?? []).length ? (
          <div className="mt-4 grid gap-2 border-t border-border pt-4">
            <p className="text-sm font-medium">Existing links</p>
            <ul className="grid gap-2">
              {(registrationLinks.data?.data ?? []).map((row) => (
                <li key={row.id} className="flex flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">{row.exhibition.name} · {row.formVersion.template.name} v{row.formVersion.versionNumber}</p>
                    <p className="truncate text-xs text-muted" title={row.link}>{row.link}</p>
                    <p className="text-xs text-muted">{row.active ? "Active" : "Inactive"}</p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      onClick={() => {
                        void navigator.clipboard.writeText(row.link).then(() => setNotice("Registration link copied."));
                      }}
                    >
                      Copy
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={toggleRegistrationLink.isPending || deleteRegistrationLink.isPending}
                      onClick={() => toggleRegistrationLink.mutate({ id: row.id, active: !row.active })}
                    >
                      {row.active ? "Disable" : "Enable"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="danger"
                      disabled={deleteRegistrationLink.isPending}
                      onClick={() => {
                        if (window.confirm(`Delete the registration link for ${row.exhibition.name}? Contractors will no longer be able to use it.`)) {
                          deleteRegistrationLink.mutate(row.id);
                        }
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
