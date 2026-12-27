"use client";

import { Bell, ChevronLeft, ChevronRight, LogOut, Menu, Moon, Search, Sun, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { applyTheme, readTheme, type ThemeChoice } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useSession } from "./providers";
import { BrandMark } from "./brand-mark";
import { Button, LoadingState, Modal, ModalActions } from "./ui";

export type NavItem = {
  href: string;
  label: string;
  icon: React.ReactNode;
  secondary?: boolean;
  /** Shown only when the signed-in user holds at least one of these permissions. */
  permission?: string[];
  /** Shown only to the Administrator. */
  adminOnly?: boolean;
  /** Unread / attention count shown beside the label (Gmail-style). */
  badge?: number;
};

// Every page fills the space beside the sidebar at any screen size; the gutters match the top bar's.
const PAGE_CONTAINER = "w-full px-3 pb-[max(1.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-5 lg:px-6";

function SignOutButton({ labelled, onBeforeOpen }: { labelled?: boolean; onBeforeOpen?: () => void }) {
  const router = useRouter();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);

  function ask() {
    onBeforeOpen?.();
    setOpen(true);
  }

  async function signOut() {
    setPending(true);
    try {
      await api("/auth/logout", { method: "POST" });
    } catch {
      // The server session may already be gone. Still leave this browser.
    }
    // Drop every cached list (unread / opened state is per admin) so the next
    // sign-in never inherits another user's view receipts.
    await client.cancelQueries();
    client.clear();
    router.replace("/login");
  }

  return (
    <>
      {labelled ? (
        <Button type="button" className="w-full" onClick={ask}>
          <LogOut size={16} />
          Sign out
        </Button>
      ) : (
        <Button type="button" size="sm" variant="ghost" aria-label="Sign out" onClick={ask}>
          <LogOut size={16} />
        </Button>
      )}
      <Modal open={open} title="Sign out" onClose={() => { if (!pending) setOpen(false); }}>
        <p className="text-sm text-muted">Sign out of this account on this browser?</p>
        <div className="mt-4">
          <ModalActions>
            <Button type="button" disabled={pending} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="button" variant="primary" disabled={pending} onClick={() => void signOut()}>
              {pending ? "Signing out…" : "Sign out"}
            </Button>
          </ModalActions>
        </div>
      </Modal>
    </>
  );
}

const THEME_NAMES: Record<ThemeChoice, string> = { light: "Light", dark: "Dark", system: "Auto" };

function ThemeToggle({ labelled }: { labelled?: boolean }) {
  const [theme, setTheme] = useState<ThemeChoice>("dark");
  useEffect(() => {
    const sync = () => setTheme(readTheme());
    sync();
    window.addEventListener("theme-change", sync);
    return () => window.removeEventListener("theme-change", sync);
  }, []);
  const next: ThemeChoice = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
  const icon = theme === "dark" ? <Moon size={labelled ? 16 : 18} /> : <Sun size={labelled ? 16 : 18} />;
  if (labelled) {
    return (
      <Button type="button" className="w-full" aria-label={`Theme ${theme}. Activate to switch.`} onClick={() => applyTheme(next)}>
        {icon}
        {THEME_NAMES[theme]}
      </Button>
    );
  }
  return (
    <button type="button" className="inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--nav-link)] hover:bg-[var(--hover)] hover:text-[var(--heading)]" aria-label={`Theme ${theme}. Activate to switch.`} onClick={() => applyTheme(next)}>
      {icon}
    </button>
  );
}

/** Closes a popover on a press outside it or on Escape. */
function useDismiss(ref: React.RefObject<HTMLElement | null>, open: boolean, onDismiss: () => void) {
  const callback = useRef(onDismiss);
  callback.current = onDismiss;
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) callback.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") callback.current();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, ref]);
}

export function ShellFrame({ items, home, children }: { items: NavItem[]; home: string; children: React.ReactNode }) {
  const { session, loading } = useSession();
  const router = useRouter();
  const pathname = usePathname();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  useEffect(() => {
    if (loading) return;
    if (!session) {
      // Links from the Check answers Excel come back to the same file after sign-in.
      const { pathname: path, search } = window.location;
      router.replace(path.startsWith("/admin/files/") ? `/login?next=${encodeURIComponent(path + search)}` : "/login");
    }
    else if (session.mustChangePassword) router.replace("/change-password");
  }, [loading, session, router]);

  useEffect(() => {
    if (localStorage.getItem("sidebar") === "collapsed") setCollapsed(true);
  }, []);

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!drawerOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKey);
    };
  }, [drawerOpen]);

  if (loading) return <LoadingState label="Loading workspace…" description="Getting your account ready." />;
  if (!session) return null;

  const allowed = new Set(session.permissions);
  const isAdmin = session.roles.includes("ORG_ADMIN");
  const visibleItems = items.filter((item) => (!item.adminOnly || isAdmin) && (!item.permission || item.permission.some((key) => allowed.has(key))));

  return (
    <div className="admin-compact flex h-dvh min-h-0 overflow-hidden font-sans md:grid md:grid-cols-[auto_1fr]">
      <ShellNav
        items={visibleItems}
        home={home}
        collapsed={collapsed}
        onCollapsedChange={(next) => {
          localStorage.setItem("sidebar", next ? "collapsed" : "open");
          setCollapsed(next);
        }}
        drawerOpen={drawerOpen}
        onDrawerClose={() => setDrawerOpen(false)}
      />
      <ShellMain home={home} drawerOpen={drawerOpen} onOpenDrawer={() => setDrawerOpen(true)}>
        {children}
      </ShellMain>
    </div>
  );
}

function crumbLabel(crumb: string) {
  const names: Record<string, string> = {
    exhibitions: "Events",
    vendors: "Vendors",
    reviews: "Check answers",
    approved: "Approved",
    "not-submitted": "Not submitted",
    "power-orders": "Power orders",
    "render-design": "Render design",
    "approved-designs": "Approved designs",
    "material-specification": "Material Specification",
    submissions: "All answers",
    documents: "Files",
    forms: "Forms",
    exports: "Exports",
    jobs: "Emails",
    audit: "History",
    settings: "Settings",
    assignments: "Form",
    "pdf-forms": "PDF",
    imports: "Upload",
  };
  if (/^[0-9a-f-]{16,}$/i.test(crumb)) return "";
  return names[crumb] ?? `${crumb.charAt(0).toUpperCase()}${crumb.slice(1).replaceAll("-", " ")}`;
}

function NavLinks({
  items,
  home,
  collapsed,
  onNavigate,
}: {
  items: NavItem[];
  home: string;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  return (
    <nav className="grid min-w-0 gap-0.5 px-2 pb-4" aria-label="Primary">
      {items.map((item, index) => {
        const active = pathname === item.href || (item.href !== home && pathname.startsWith(`${item.href}/`));
        const showMore = item.secondary && !items[index - 1]?.secondary;
        return (
          <div key={item.href} className="min-w-0">
            {showMore ? (
              <p className={cn("px-3 pb-1.5 pt-5 text-[0.62rem] font-bold uppercase tracking-[0.18em] text-dim", collapsed ? "md:sr-only" : "")}>
                More
              </p>
            ) : null}
            <Link
              href={item.href}
              aria-current={active ? "page" : undefined}
              onClick={onNavigate}
              className={cn(
                // Capitals with wide tracking, like the parent site's nav. The current page gets a blue edge.
                "relative flex min-w-0 items-center gap-3 rounded-md px-3 py-2.5 text-[0.7rem] font-medium uppercase tracking-[0.12em] transition-colors [&_svg]:shrink-0",
                collapsed ? "md:justify-center md:px-0" : "",
                active
                  ? "bg-[color-mix(in_srgb,var(--brand)_13%,transparent)] font-bold text-[var(--heading)] shadow-[inset_2px_0_0_var(--brand)] [&_svg]:text-brand"
                  : "text-[var(--nav-link)] hover:bg-[var(--hover)] hover:text-[var(--heading)]",
                item.secondary && !active ? "text-muted" : "",
                item.badge && item.badge > 0 && !active ? "font-bold text-[var(--heading)]" : "",
              )}
            >
              {item.icon}
              <span className={cn("min-w-0 flex-1 truncate", collapsed ? "md:sr-only" : "")}>{item.label}</span>
              {item.badge && item.badge > 0 ? (
                <span
                  className={cn(
                    "inline-flex min-w-5 shrink-0 items-center justify-center rounded-full bg-brand px-1.5 text-[0.65rem] font-bold leading-5 text-white",
                    collapsed ? "md:absolute md:right-1 md:top-1 md:min-w-4 md:px-1 md:text-[0.55rem] md:leading-4" : "",
                  )}
                  aria-label={`${item.badge} unread`}
                >
                  {item.badge > 99 ? "99+" : item.badge}
                </span>
              ) : null}
            </Link>
          </div>
        );
      })}
    </nav>
  );
}

function ShellNav({
  items,
  home,
  collapsed,
  onCollapsedChange,
  drawerOpen,
  onDrawerClose,
}: {
  items: NavItem[];
  home: string;
  collapsed: boolean;
  onCollapsedChange: (value: boolean) => void;
  drawerOpen: boolean;
  onDrawerClose: () => void;
}) {
  const titleId = useId();
  const { session } = useSession();
  const initial = (session?.name || session?.email || "?").trim().charAt(0).toUpperCase();
  return (
    <>
      <aside
        className={cn(
          "hidden min-w-0 border-r border-border bg-[var(--nav-bg)] backdrop-blur md:flex md:h-dvh md:flex-col md:overflow-x-hidden md:overflow-y-auto md:overscroll-contain",
          collapsed ? "md:w-20" : "md:w-60",
        )}
      >
        {/* Same height as the top bar, so the copper-to-blue hairline runs across the whole screen. */}
        <div className="brand-hairline mb-3 flex h-14 shrink-0 items-center justify-between px-3">
          <Link href={home} aria-label="iktva 2027" className="flex min-w-0 items-center text-brand">
            {collapsed ? <BrandMark compact className="h-9 w-9" /> : <BrandMark className="h-10" />}
          </Link>
          <button
            type="button"
            className="rounded p-1 text-[var(--nav-link)] hover:bg-[var(--hover)] hover:text-[var(--heading)]"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => onCollapsedChange(!collapsed)}
          >
            {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          </button>
        </div>
        <NavLinks items={items} home={home} collapsed={collapsed} />
      </aside>

      <div
        className={cn(
          "fixed inset-0 z-40 bg-[#0a0c0e]/70 transition md:hidden",
          drawerOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
        aria-hidden={!drawerOpen}
        onClick={onDrawerClose}
      />
      <aside
        id="mobile-nav-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-hidden={!drawerOpen}
        inert={!drawerOpen}
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-[min(20rem,86vw)] flex-col border-r border-border bg-surface shadow-panel transition-transform duration-200 md:hidden",
          drawerOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="brand-hairline flex h-16 shrink-0 items-center justify-between px-3">
          <Link href={home} id={titleId} aria-label="iktva 2027" className="flex min-w-0 items-center text-brand" onClick={onDrawerClose}>
            <BrandMark className="h-11" />
          </Link>
          <button type="button" className="inline-flex h-10 w-10 items-center justify-center rounded-md text-[var(--nav-link)] hover:bg-[var(--hover)] hover:text-[var(--heading)]" aria-label="Close menu" onClick={onDrawerClose}>
            <X size={18} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2">
          <NavLinks items={items} home={home} onNavigate={onDrawerClose} />
        </div>
        <div className="shrink-0 border-t border-border px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
          <div className="mb-3 flex items-center gap-3">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-md border border-[color-mix(in_srgb,var(--brand)_55%,transparent)] bg-[var(--badge-info-bg)] text-sm font-bold text-[var(--badge-info-fg)]" aria-hidden>
              {initial}
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold leading-5">{session?.name}</p>
              <p className="truncate text-xs leading-4 text-muted">{session?.email}</p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <ThemeToggle labelled />
            <SignOutButton labelled onBeforeOpen={onDrawerClose} />
          </div>
        </div>
      </aside>
    </>
  );
}

function ShellMain({
  children,
  home,
  drawerOpen,
  onOpenDrawer,
}: {
  children: React.ReactNode;
  home: string;
  drawerOpen: boolean;
  onOpenDrawer: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { session } = useSession();
  const [query, setQuery] = useState("");
  const [openSearch, setOpenSearch] = useState(false);
  const [openNotes, setOpenNotes] = useState(false);
  const notifications = useQuery({ queryKey: ["notifications"], queryFn: () => api<{ data: { id: string; title: string; body: string; link: string }[] }>("/notifications") });
  const search = useQuery({
    queryKey: ["search", query],
    queryFn: () => api<{ data: { type: string; id: string; label: string; hint: string }[] }>(`/search?q=${encodeURIComponent(query)}`),
    enabled: query.trim().length > 1,
  });
  const crumbs = pathname.split("/").filter(Boolean);
  const searchRef = useRef<HTMLDivElement>(null);
  const notesRef = useRef<HTMLDivElement>(null);
  useDismiss(searchRef, openSearch, () => setOpenSearch(false));
  useDismiss(notesRef, openNotes, () => setOpenNotes(false));

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header className="brand-hairline z-20 flex h-14 shrink-0 items-center gap-2 bg-[var(--nav-bg)] px-3 backdrop-blur sm:gap-3 sm:px-6 lg:px-8">
        <button
          type="button"
          className="-ml-1 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md hover:bg-[var(--hover)] md:hidden"
          aria-label="Open menu"
          aria-controls="mobile-nav-drawer"
          aria-expanded={drawerOpen}
          onClick={onOpenDrawer}
        >
          <Menu size={20} />
        </button>
        <Link href={home} aria-label="iktva 2027" className="shrink-0 text-brand md:hidden">
          <BrandMark compact className="h-8 w-8" />
        </Link>
        <div ref={searchRef} className="relative min-w-0 flex-1">
          <label className="relative block max-w-xl">
            <span className="sr-only">Search</span>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" size={16} />
            <input
              className="h-10 w-full min-w-0 rounded-md border border-[var(--field-border)] bg-field pl-9 pr-3 text-base leading-10 transition-[border-color,box-shadow] placeholder:text-dim focus:border-[#009ef0] focus:shadow-[0_0_0_3px_rgba(0,158,240,0.22)] focus:outline-none sm:text-sm"
              placeholder={home.startsWith("/vendor") ? "Search" : "Search vendor, stand, or event"}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setOpenSearch(true);
              }}
              onFocus={() => setOpenSearch(true)}
            />
          </label>
          {openSearch && query.trim().length > 1 ? (
            <div className="fixed inset-x-3 top-[3.75rem] z-30 max-h-[min(24rem,calc(100dvh-4.5rem))] overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface p-1 shadow-panel sm:absolute sm:inset-x-auto sm:left-0 sm:top-full sm:mt-1 sm:w-full sm:max-w-xl">
              {(search.data?.data ?? []).map((item) => (
                <button
                  key={`${item.type}-${item.id}`}
                  className="block w-full rounded px-2.5 py-2.5 text-left text-sm hover:bg-secondary sm:px-2 sm:py-1.5"
                  onClick={() => {
                    setOpenSearch(false);
                    router.push(item.type === "vendor" ? `/admin/vendors/${item.id}` : item.type === "form" ? `/admin/forms/${item.id}` : "/admin/exhibitions");
                  }}
                >
                  {item.label} <span className="text-muted">{item.hint}</span>
                </button>
              ))}
              {(search.data?.data ?? []).length === 0 ? <p className="px-2 py-2 text-sm text-muted">No matches</p> : null}
            </div>
          ) : null}
        </div>
        <div className="hidden md:block">
          <ThemeToggle />
        </div>
        <div ref={notesRef} className="relative">
          <button type="button" className="inline-flex h-10 w-10 items-center justify-center rounded-md text-[var(--nav-link)] hover:bg-[var(--hover)] hover:text-[var(--heading)] md:h-9 md:w-9" aria-label="Notifications" aria-expanded={openNotes} onClick={() => setOpenNotes((value) => !value)}>
            <Bell size={18} />
          </button>
          {openNotes ? (
            <IsolatedScroll className="absolute right-0 z-30 mt-1 max-h-[min(24rem,calc(100dvh-4.5rem))] w-[min(20rem,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain rounded-lg border border-border bg-surface p-2 shadow-panel">
              {(notifications.data?.data ?? []).length === 0 ? <p className="px-2 py-3 text-sm text-muted">Nothing new.</p> : null}
              {notifications.data?.data.map((note) => (
                <button
                  key={note.id}
                  className="block w-full rounded px-2 py-2 text-left hover:bg-secondary"
                  onClick={async () => {
                    await api(`/notifications/${note.id}/read`, { method: "POST" });
                    setOpenNotes(false);
                    if (note.link.startsWith("/")) router.push(note.link);
                  }}
                >
                  <span className="block text-sm font-medium">{note.title}</span>
                  <span className="line-clamp-2 text-xs text-muted">{note.body}</span>
                </button>
              ))}
            </IsolatedScroll>
          ) : null}
        </div>
        <span className="hidden max-w-[14rem] truncate text-[0.7rem] font-medium uppercase tracking-[0.12em] text-[var(--nav-link)] md:inline">{session?.name}</span>
        <div className="hidden md:block">
          <SignOutButton />
        </div>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {/* Every page sits in this one container, so all views share the same width and gutters. */}
        <div className={PAGE_CONTAINER}>
          <nav className="mb-2 text-[0.6rem] font-bold uppercase leading-4 tracking-[0.14em] text-dim" aria-label="Breadcrumb">
            <Link className="hover:text-foreground" href={home}>Home</Link>
            {crumbs.slice(1).map((crumb) => {
              const label = crumbLabel(crumb);
              if (!label) return null;
              return <span key={crumb}> / {label}</span>;
            })}
          </nav>
          {children}
        </div>
      </main>
    </div>
  );
}

function IsolatedScroll({ className, children }: { className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => {
      const max = node.scrollHeight - node.clientHeight;
      if (max > 0) node.scrollTop = Math.min(max, Math.max(0, node.scrollTop + event.deltaY));
      event.preventDefault();
      event.stopPropagation();
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, []);
  return <div ref={ref} className={className}>{children}</div>;
}
