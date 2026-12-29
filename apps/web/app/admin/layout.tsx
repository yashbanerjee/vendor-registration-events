"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, BadgeCheck, Box, ClipboardCheck, ClipboardList, Clock3, Download, FilePenLine, FileText, Files, History, Layers, LayoutDashboard, Lock, Mail, Send, Settings, Store, Table2, Tickets, UsersRound, Workflow, Zap } from "lucide-react";
import { useMemo } from "react";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api";
import { uniqueStandCount } from "@/lib/stands";
import { useSession } from "@/components/providers";
import { ShellFrame, type NavItem } from "@/components/shell";
import { PageHeader } from "@/components/ui";
import { useCan, useIsAdmin } from "@/lib/permissions";

const BASE_ITEMS: NavItem[] = [
  { href: "/admin", label: "Home", icon: <LayoutDashboard size={16} /> },
  { href: "/admin/exhibitions", label: "Events", icon: <Tickets size={16} />, permission: ["exhibitions.read"] },
  { href: "/admin/vendors", label: "Contractors", icon: <Store size={16} />, permission: ["vendors.read"] },
  { href: "/admin/forms", label: "Forms", icon: <Workflow size={16} />, permission: ["forms.read"] },
  { href: "/admin/reviews", label: "Check answers", icon: <ClipboardCheck size={16} />, permission: ["submissions.review"] },
  { href: "/admin/approved", label: "Approved", icon: <BadgeCheck size={16} />, permission: ["submissions.review"] },
  { href: "/admin/not-submitted", label: "Not submitted", icon: <Clock3 size={16} />, permission: ["submissions.review"] },
  { href: "/admin/power-orders", label: "Power orders", icon: <Zap size={16} />, permission: ["submissions.review"] },
  { href: "/admin/render-design", label: "Render design", icon: <Box size={16} />, permission: ["submissions.review"] },
  { href: "/admin/approved-designs", label: "Approved designs", icon: <BadgeCheck size={16} />, permission: ["submissions.review"] },
  { href: "/admin/material-specification", label: "Material Specification", icon: <Layers size={16} />, permission: ["submissions.review"] },
  { href: "/admin/national-address-pdf", label: "National Address PDF", icon: <FileText size={16} />, permission: ["submissions.review"] },
  { href: "/admin/send-email", label: "Send email", icon: <Send size={16} />, permission: ["assignments.write"] },
  { href: "/admin/documents", label: "Files", icon: <Files size={16} />, secondary: true, permission: ["documents.read"] },
  { href: "/admin/submissions", label: "All answers", icon: <ClipboardList size={16} />, secondary: true, permission: ["submissions.read"] },
  { href: "/admin/contractor-data", label: "Contractor data", icon: <Table2 size={16} />, secondary: true, permission: ["submissions.read"] },
  { href: "/admin/exports", label: "Exports", icon: <Download size={16} />, secondary: true, permission: ["reports.export"] },
  { href: "/admin/jobs", label: "Emails", icon: <Mail size={16} />, secondary: true, permission: ["jobs.read"] },
  { href: "/admin/email-templates", label: "Email templates", icon: <FilePenLine size={16} />, secondary: true, permission: ["settings.manage"] },
  { href: "/admin/errors", label: "Errors", icon: <AlertTriangle size={16} />, secondary: true, permission: ["jobs.read"] },
  { href: "/admin/audit", label: "History", icon: <History size={16} />, secondary: true, permission: ["audit.read"] },
  { href: "/admin/team", label: "Roles & team", icon: <UsersRound size={16} />, secondary: true, adminOnly: true },
  { href: "/admin/settings", label: "Settings", icon: <Settings size={16} />, secondary: true, permission: ["settings.manage"] },
];

// Longest prefix wins. Pages not listed here (Home, imports, etc.) are not gated by route.
const ROUTE_ACCESS: { prefix: string; permission: string[] }[] = [
  { prefix: "/admin/exhibitions", permission: ["exhibitions.read"] },
  { prefix: "/admin/vendors", permission: ["vendors.read"] },
  { prefix: "/admin/imports", permission: ["vendors.import"] },
  { prefix: "/admin/forms", permission: ["forms.read"] },
  { prefix: "/admin/reviews", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/approved", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/not-submitted", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/power-orders", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/render-design", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/approved-designs", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/material-specification", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/national-address-pdf", permission: ["submissions.review", "submissions.read"] },
  { prefix: "/admin/send-email", permission: ["assignments.write"] },
  { prefix: "/admin/documents", permission: ["documents.read"] },
  { prefix: "/admin/files", permission: ["documents.read"] },
  { prefix: "/admin/submissions", permission: ["submissions.read"] },
  { prefix: "/admin/contractor-data", permission: ["submissions.read"] },
  { prefix: "/admin/exports", permission: ["reports.export"] },
  { prefix: "/admin/jobs", permission: ["jobs.read"] },
  { prefix: "/admin/errors", permission: ["jobs.read"] },
  { prefix: "/admin/email-templates", permission: ["settings.manage"] },
  { prefix: "/admin/audit", permission: ["audit.read"] },
  { prefix: "/admin/settings", permission: ["settings.manage"] },
];

function AccessGate({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const can = useCan();
  const isAdmin = useIsAdmin();
  const rule = ROUTE_ACCESS.filter((entry) => pathname === entry.prefix || pathname.startsWith(`${entry.prefix}/`)).sort((a, b) => b.prefix.length - a.prefix.length)[0];
  const adminArea = pathname === "/admin/team" || pathname.startsWith("/admin/team/");
  if ((rule && !can(...rule.permission)) || (adminArea && !isAdmin)) {
    return (
      <div>
        <PageHeader title="You do not have access to this page" description="Your role does not include this area. Ask an administrator if you need it." />
        <div className="flex items-center gap-3 rounded-md border border-[var(--border)] bg-secondary p-4 text-sm text-muted">
          <Lock size={18} aria-hidden />
          <span>Nothing here has been changed. You can use the menu to open the areas you can access.</span>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const can = useCan();
  const { session } = useSession();
  const userId = session?.id;
  const canReview = can("submissions.review");
  // Unread badges are keyed by user so Admin A's views never leak into Admin B's cache.
  const unread = useQuery({
    queryKey: ["reviews", "unread-count", userId],
    queryFn: () => api<{ data: { unreadCount: number } }>("/reviews/unread-count"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const approved = useQuery({
    queryKey: ["reviews", "approved", userId],
    queryFn: () => api<{ data: unknown[] }>("/reviews/approved"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const notSubmitted = useQuery({
    queryKey: ["reviews", "incomplete", userId],
    queryFn: () => api<{ data: unknown[] }>("/reviews/incomplete"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const renderUnread = useQuery({
    queryKey: ["renders-3d", "unread-count", userId],
    queryFn: () => api<{ data: { unreadCount: number; standCount?: number } }>("/documents/renders-3d/unread-count"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const powerUnread = useQuery({
    queryKey: ["pdf-form-returns", "unread-count", userId],
    queryFn: () => api<{ data: { unreadCount: number } }>("/pdf-form-returns/unread-count"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const materialUnread = useQuery({
    queryKey: ["material-specifications", "unread-count", userId],
    queryFn: () => api<{ data: { unreadCount: number } }>("/material-specifications/unread-count"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const addressPdfs = useQuery({
    queryKey: ["address-pdf", userId],
    queryFn: () => api<{ data: unknown[]; missingRequiredCount?: number }>("/documents/address-pdf"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const approvedDesigns = useQuery({
    queryKey: ["renders-3d", "approved", userId],
    queryFn: () => api<{ data: { stand?: { standNumber?: string }; stands?: { standNumber?: string }[] }[] }>("/documents/renders-3d/approved"),
    enabled: canReview && Boolean(userId),
    refetchInterval: 60_000,
    retry: 4,
  });
  const items = useMemo(
    () =>
      BASE_ITEMS.map((item) => {
        if (item.href === "/admin/reviews") return { ...item, badge: unread.data?.data.unreadCount ?? 0 };
        if (item.href === "/admin/approved") return { ...item, badge: approved.data?.data.length ?? 0 };
        if (item.href === "/admin/not-submitted") return { ...item, badge: notSubmitted.data?.data.length ?? 0 };
        if (item.href === "/admin/render-design") return { ...item, badge: renderUnread.data?.data.standCount ?? renderUnread.data?.data.unreadCount ?? 0 };
        if (item.href === "/admin/approved-designs") return { ...item, badge: uniqueStandCount(approvedDesigns.data?.data ?? []) };
        if (item.href === "/admin/power-orders") return { ...item, badge: powerUnread.data?.data.unreadCount ?? 0 };
        if (item.href === "/admin/material-specification") return { ...item, badge: materialUnread.data?.data.unreadCount ?? 0 };
        if (item.href === "/admin/national-address-pdf") return { ...item, badge: addressPdfs.data?.missingRequiredCount ?? 0 };
        return item;
      }),
    [unread.data?.data.unreadCount, approved.data?.data.length, notSubmitted.data?.data.length, renderUnread.data?.data.standCount, renderUnread.data?.data.unreadCount, approvedDesigns.data?.data, powerUnread.data?.data.unreadCount, materialUnread.data?.data.unreadCount, addressPdfs.data?.missingRequiredCount],
  );

  return (
    <ShellFrame items={items} home="/admin">
      <AccessGate>{children}</AccessGate>
    </ShellFrame>
  );
}
