"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Lock, Pencil, Plus, ShieldCheck, Trash2, UserPlus, UserX, UserCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { PERMISSION_GROUPS, ROLE_PRESETS, withImpliedPermissions, type PermissionItem, type PermissionLevel } from "@vmp/shared";
import { api } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { useIsAdmin } from "@/lib/permissions";
import { useSession } from "@/components/providers";
import { Badge, Button, EmptyState, ErrorNote, Field, LoadingState, Modal, ModalActions, Notice, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type RoleRow = {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: string[];
  memberCount: number;
  editable: boolean;
  assignable: boolean;
  createdAt: string;
};

type MemberRow = {
  id: string;
  name: string;
  email: string;
  status: "ACTIVE" | "INVITED" | "DISABLED";
  mustChangePassword: boolean;
  createdAt: string;
  isYou: boolean;
  roles: { id: string; name: string }[];
  manageable: boolean;
};

const LEVEL_ORDER: Record<PermissionLevel, number> = { view: 1, edit: 2, manage: 3 };
const LEVEL_LABEL: Record<PermissionLevel, string> = { view: "View", edit: "Edit", manage: "Full" };

function roleLabel(name: string) {
  return name === "ORG_ADMIN" ? "Administrator" : name === "REVIEWER" ? "Reviewer" : name;
}

/** Highest level held in a feature, e.g. "View" or "Edit". */
function groupLevel(held: Set<string>, items: PermissionItem[]) {
  const mine = items.filter((item) => held.has(item.key));
  if (!mine.length) return null;
  if (items.length === 1) return "Allowed";
  const top = mine.reduce((best, item) => (LEVEL_ORDER[item.level] > LEVEL_ORDER[best.level] ? item : best), mine[0]);
  return LEVEL_LABEL[top.level];
}

function generatePassword() {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnpqrstuvwxyz", "23456789", "!@#$%&*?"];
  const all = sets.join("");
  const pick = (chars: string) => chars[crypto.getRandomValues(new Uint32Array(1))[0] % chars.length];
  const chars = sets.map(pick);
  while (chars.length < 14) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      type="button"
      size="sm"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          window.setTimeout(() => setDone(false), 2000);
        });
      }}
    >
      {done ? <Check size={14} /> : <Copy size={14} />}
      {done ? "Copied" : label}
    </Button>
  );
}

export default function TeamPage() {
  const [tab, setTab] = useState<"members" | "roles">("members");
  const isAdmin = useIsAdmin();
  const roles = useQuery({ queryKey: ["team-roles"], queryFn: () => api<{ data: RoleRow[] }>("/team/roles") });
  const members = useQuery({ queryKey: ["team-members"], queryFn: () => api<{ data: MemberRow[] }>("/team/members") });

  return (
    <div>
      <PageHeader
        title="Roles & team"
        description="Create roles with exactly the access you want, then give staff their own sign-in. Everything a role does not include stays hidden from that person."
      />
      <div className="mb-4 flex items-start gap-3 rounded-md border border-[var(--border)] bg-secondary p-3 text-sm text-muted">
        <ShieldCheck size={18} className="mt-0.5 shrink-0" aria-hidden />
        <p>
          {isAdmin
            ? "You are the Administrator, the top role. Nobody below you can see this area unless you give them the “Manage roles and accounts” permission, and even then they can never see or give a role above their own."
            : "You can only see and give roles that are at or below your own access. Roles above yours, including the Administrator, are hidden from you."}
        </p>
      </div>
      <div className="mb-4 flex gap-1 border-b border-[var(--border)]" role="tablist">
        {(["members", "roles"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className={`-mb-px border-b-2 px-4 py-2 text-sm font-medium ${tab === id ? "border-[#009ef0] text-[var(--heading)]" : "border-transparent text-muted hover:text-[var(--heading)]"}`}
            onClick={() => setTab(id)}
          >
            {id === "members" ? `Team accounts${members.data ? ` (${members.data.data.length})` : ""}` : `Roles${roles.data ? ` (${roles.data.data.length})` : ""}`}
          </button>
        ))}
      </div>
      {tab === "members" ? (
        <MembersTab roles={roles.data?.data ?? []} members={members.data?.data ?? []} loading={members.isLoading || roles.isLoading} failed={members.isError} />
      ) : (
        <RolesTab roles={roles.data?.data ?? []} loading={roles.isLoading} failed={roles.isError} onJump={() => setTab("members")} />
      )}
    </div>
  );
}

/* --------------------------------- Roles tab --------------------------------- */

function RolesTab({ roles, loading, failed, onJump }: { roles: RoleRow[]; loading: boolean; failed: boolean; onJump: () => void }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState<RoleRow | "new" | null>(null);
  const [viewing, setViewing] = useState<RoleRow | null>(null);
  const [removing, setRemoving] = useState<RoleRow | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const remove = useMutation({
    mutationFn: (role: RoleRow) => api(`/team/roles/${role.id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setRemoving(null);
      setNotice("Role deleted.");
      await client.invalidateQueries({ queryKey: ["team-roles"] });
    },
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not delete this role."),
  });

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Roles are listed from the most access to the least.</p>
        <Button variant="primary" onClick={() => { setNotice(""); setEditing("new"); }}>
          <Plus size={16} />
          New role
        </Button>
      </div>
      <Notice message={notice} />
      <ErrorNote className="mb-3" message={failed ? "Roles could not be loaded." : error && !removing ? error : ""} />
      {loading ? <LoadingState label="Loading roles…" description="Getting the roles you can manage." /> : null}
      <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
        {roles.map((role) => {
          const held = new Set(role.permissions);
          const chips = PERMISSION_GROUPS.map((group) => ({ group, level: groupLevel(held, group.items) })).filter((entry) => entry.level);
          return (
            <section key={role.id} className="flex min-w-0 flex-col gap-3 rounded-md border border-[var(--border)] bg-[var(--card,transparent)] p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="break-words text-base font-semibold">{roleLabel(role.name)}</h3>
                  <p className="mt-0.5 text-sm text-muted">{role.description || "No description."}</p>
                </div>
                <Badge tone={role.isSystem ? "info" : "neutral"}>{role.isSystem ? "Built-in" : "Custom"}</Badge>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {chips.length ? (
                  chips.map(({ group, level }) => (
                    <span key={group.id} className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs">
                      {group.label}: <strong className="font-semibold">{level}</strong>
                    </span>
                  ))
                ) : (
                  <span className="text-xs text-muted">No access</span>
                )}
              </div>
              <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-1">
                <button type="button" className="text-sm underline" onClick={onJump}>
                  {role.memberCount} account{role.memberCount === 1 ? "" : "s"}
                </button>
                <div className="flex gap-2">
                  {role.editable ? (
                    <>
                      <Button size="sm" onClick={() => { setNotice(""); setEditing(role); }}>
                        <Pencil size={14} />
                        Edit
                      </Button>
                      <Button size="sm" variant="danger" onClick={() => { setError(""); setRemoving(role); }}>
                        <Trash2 size={14} />
                        Delete
                      </Button>
                    </>
                  ) : (
                    <Button size="sm" onClick={() => setViewing(role)}>
                      <Lock size={14} />
                      View access
                    </Button>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>
      {!loading && !roles.length && !failed ? <EmptyState title="No roles yet" body="Create the first role to start adding staff." /> : null}

      {editing ? (
        <RoleEditor
          key={editing === "new" ? "new" : editing.id}
          role={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={async (message) => {
            setEditing(null);
            setNotice(message);
            await client.invalidateQueries({ queryKey: ["team-roles"] });
          }}
        />
      ) : null}

      <Modal open={Boolean(viewing)} title={viewing ? `${roleLabel(viewing.name)} access` : "Access"} wide onClose={() => setViewing(null)}>
        {viewing ? (
          <div className="grid gap-3">
            <p className="text-sm text-muted">{viewing.isSystem ? "This is a built-in role, so it cannot be changed." : "This is the role you are using, so someone above you must change it."}</p>
            <PermissionMatrix selected={new Set(viewing.permissions)} grantable={null} readOnly onChange={() => undefined} />
            <ModalActions>
              <Button type="button" onClick={() => setViewing(null)}>Close</Button>
            </ModalActions>
          </div>
        ) : null}
      </Modal>

      <Modal open={Boolean(removing)} title="Delete role" onClose={() => { if (!remove.isPending) setRemoving(null); }}>
        <div className="grid gap-3">
          <ErrorNote message={error} />
          <p className="text-sm">Delete the role “{removing?.name}”? This cannot be undone.</p>
          <ModalActions>
            <Button type="button" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button type="button" variant="danger" disabled={remove.isPending} onClick={() => removing && remove.mutate(removing)}>
              {remove.isPending ? "Deleting…" : "Delete role"}
            </Button>
          </ModalActions>
        </div>
      </Modal>
    </div>
  );
}

function RoleEditor({ role, onClose, onSaved }: { role: RoleRow | null; onClose: () => void; onSaved: (message: string) => Promise<void> }) {
  const { session } = useSession();
  const isAdmin = useIsAdmin();
  const grantable = useMemo(() => (isAdmin ? null : new Set(session?.permissions ?? [])), [isAdmin, session?.permissions]);
  const [name, setName] = useState(role?.name ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [selected, setSelected] = useState<Set<string>>(new Set(role?.permissions ?? []));
  const [error, setError] = useState("");

  const save = useMutation({
    mutationFn: () => {
      const body = JSON.stringify({ name, description, permissions: [...selected] });
      return role ? api(`/team/roles/${role.id}`, { method: "PATCH", body }) : api("/team/roles", { method: "POST", body });
    },
    onSuccess: () => onSaved(role ? "Role saved. People with this role get the new access straight away." : "Role created. You can now give it to a team account."),
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not save this role."),
  });

  function applyPreset(permissions: string[]) {
    const allowed = grantable ? permissions.filter((key) => grantable.has(key)) : permissions;
    setSelected(new Set(withImpliedPermissions(allowed)));
  }

  return (
    <Modal open title={role ? `Edit role: ${role.name}` : "New role"} wide onClose={() => { if (!save.isPending) onClose(); }}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          if (!selected.size) return setError("Choose at least one permission.");
          save.mutate();
        }}
      >
        <ErrorNote message={error} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Role name">
            <input className={inputClass} required minLength={2} maxLength={60} value={name} onChange={(event) => setName(event.target.value)} placeholder="For example: Form editor" />
          </Field>
          <Field label="What is this role for? (optional)">
            <input className={inputClass} maxLength={240} value={description} onChange={(event) => setDescription(event.target.value)} />
          </Field>
        </div>
        <div>
          <p className="mb-2 text-sm font-medium">Start from a preset</p>
          <div className="flex flex-wrap gap-2">
            {ROLE_PRESETS.map((preset) => (
              <Button key={preset.id} type="button" size="sm" title={preset.description} onClick={() => applyPreset(preset.permissions)}>
                {preset.label}
              </Button>
            ))}
            <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear all</Button>
          </div>
        </div>
        <PermissionMatrix selected={selected} grantable={grantable} onChange={setSelected} />
        {grantable ? <p className="text-xs text-muted">Greyed-out items are access you do not have yourself, so you cannot give them to others.</p> : null}
        <ModalActions>
          <Button type="button" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : role ? "Save role" : "Create role"}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function PermissionMatrix({
  selected,
  grantable,
  readOnly,
  onChange,
}: {
  selected: Set<string>;
  grantable: Set<string> | null;
  readOnly?: boolean;
  onChange: (next: Set<string>) => void;
}) {
  function toggle(item: PermissionItem, checked: boolean) {
    const next = new Set(selected);
    if (checked) {
      for (const key of withImpliedPermissions([item.key])) if (!grantable || grantable.has(key)) next.add(key);
    } else {
      next.delete(item.key);
      // Remove anything that depends on what was just removed, so no role is left half-working.
      let changed = true;
      while (changed) {
        changed = false;
        for (const group of PERMISSION_GROUPS) {
          for (const other of group.items) {
            if (next.has(other.key) && other.requires.some((need) => !next.has(need))) {
              next.delete(other.key);
              changed = true;
            }
          }
        }
      }
    }
    onChange(next);
  }

  return (
    <div className="grid gap-3 md:grid-cols-2">
      {PERMISSION_GROUPS.map((group) => {
        const level = groupLevel(selected, group.items);
        return (
          <fieldset key={group.id} className="min-w-0 rounded-md border border-[var(--border)] p-3">
            <legend className="px-1 text-sm font-semibold">
              {group.label}
              <span className={`ml-2 text-xs font-normal ${level ? "text-[var(--success)]" : "text-muted"}`}>{level ?? "No access"}</span>
            </legend>
            <p className="mb-2 text-xs text-muted">{group.description}</p>
            <div className="grid gap-1.5">
              {group.items.map((item) => {
                const blocked = Boolean(grantable && !grantable.has(item.key));
                const disabled = readOnly || blocked;
                return (
                  <label key={item.key} className={`flex items-start gap-2 text-sm ${disabled && !readOnly ? "opacity-50" : ""}`}>
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selected.has(item.key)}
                      disabled={disabled}
                      onChange={(event) => toggle(item, event.target.checked)}
                    />
                    <span className="min-w-0">
                      <span className="font-medium">{item.label}</span>
                      <span className="block text-xs text-muted">{item.hint}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}

/* -------------------------------- Members tab -------------------------------- */

function MembersTab({ roles, members, loading, failed }: { roles: RoleRow[]; members: MemberRow[]; loading: boolean; failed: boolean }) {
  const client = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<MemberRow | null>(null);
  const [resetting, setResetting] = useState<MemberRow | null>(null);
  const [created, setCreated] = useState<{ email: string; password: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const toggleStatus = useMutation({
    mutationFn: (member: MemberRow) => api(`/team/members/${member.id}`, { method: "PATCH", body: JSON.stringify({ status: member.status === "DISABLED" ? "ACTIVE" : "DISABLED" }) }),
    onSuccess: async (_data, member) => {
      setNotice(member.status === "DISABLED" ? `${member.name} can sign in again.` : `${member.name} has been signed out and can no longer sign in.`);
      await client.invalidateQueries({ queryKey: ["team-members"] });
    },
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not change this account."),
  });

  const assignable = roles.filter((role) => role.assignable);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Staff accounts sign in at the same login page as everyone else.</p>
        <Button variant="primary" disabled={!assignable.length} onClick={() => { setNotice(""); setError(""); setCreating(true); }}>
          <UserPlus size={16} />
          Add account
        </Button>
      </div>
      <Notice message={notice} />
      <ErrorNote className="mb-3" message={failed ? "Accounts could not be loaded." : error} />
      {loading ? <LoadingState label="Loading accounts…" description="Getting the team accounts you can manage." /> : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Added</th><th className="text-right">Actions</th></tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.id}>
                <td data-label="Name" className="font-medium">
                  {member.name}
                  {member.isYou ? <span className="ml-2 text-xs font-normal text-muted">(you)</span> : null}
                </td>
                <td data-label="Email" className="break-all">{member.email}</td>
                <td data-label="Role">
                  <div className="flex flex-wrap gap-1">
                    {member.roles.map((role) => <Badge key={role.id} tone={role.name === "ORG_ADMIN" ? "info" : "neutral"}>{roleLabel(role.name)}</Badge>)}
                  </div>
                </td>
                <td data-label="Status">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusBadge status={member.status} />
                    {member.mustChangePassword ? <span className="text-xs text-muted">Must set new password</span> : null}
                  </div>
                </td>
                <td data-label="Added" className="whitespace-nowrap">{formatDate(member.createdAt)}</td>
                <td data-label="Actions">
                  {member.manageable ? (
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button size="sm" onClick={() => { setNotice(""); setError(""); setEditing(member); }}>
                        <Pencil size={14} />
                        Change role
                      </Button>
                      <Button size="sm" onClick={() => { setNotice(""); setError(""); setResetting(member); }}>
                        <KeyRound size={14} />
                        New password
                      </Button>
                      <Button size="sm" variant={member.status === "DISABLED" ? "default" : "danger"} disabled={toggleStatus.isPending} onClick={() => { setNotice(""); setError(""); toggleStatus.mutate(member); }}>
                        {member.status === "DISABLED" ? <UserCheck size={14} /> : <UserX size={14} />}
                        {member.status === "DISABLED" ? "Enable" : "Disable"}
                      </Button>
                    </div>
                  ) : (
                    <span className="block text-right text-xs text-muted">{member.isYou ? "Your own account" : "—"}</span>
                  )}
                </td>
              </tr>
            ))}
            {!loading && !members.length ? (
              <tr><td colSpan={6} className="text-sm font-normal text-muted">No team accounts yet.</td></tr>
            ) : null}
          </tbody>
        </table>
      </div>

      {creating ? (
        <MemberCreate
          roles={assignable}
          onClose={() => setCreating(false)}
          onCreated={async (credentials) => {
            setCreating(false);
            setCreated(credentials);
            await client.invalidateQueries({ queryKey: ["team-members"] });
            await client.invalidateQueries({ queryKey: ["team-roles"] });
          }}
        />
      ) : null}

      {editing ? (
        <MemberRoleEditor
          member={editing}
          roles={assignable}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setNotice(`${editing.name}'s role was changed. It applies straight away.`);
            setEditing(null);
            await client.invalidateQueries({ queryKey: ["team-members"] });
            await client.invalidateQueries({ queryKey: ["team-roles"] });
          }}
        />
      ) : null}

      {resetting ? (
        <PasswordReset
          member={resetting}
          onClose={() => setResetting(null)}
          onDone={(credentials) => {
            setResetting(null);
            setCreated(credentials);
          }}
        />
      ) : null}

      <Modal open={Boolean(created)} title="Share these sign-in details" onClose={() => setCreated(null)}>
        {created ? (
          <div className="grid gap-3">
            <p className="text-sm">Send these to the person privately. This is the only time the password is shown. They will be asked to choose their own password the first time they sign in.</p>
            <div className="grid gap-1 rounded-md bg-secondary p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2"><span className="break-all"><span className="text-muted">Email: </span>{created.email}</span><CopyButton text={created.email} label="Copy email" /></div>
              <div className="flex flex-wrap items-center justify-between gap-2"><span className="break-all"><span className="text-muted">Password: </span><code>{created.password}</code></span><CopyButton text={created.password} label="Copy password" /></div>
            </div>
            <ModalActions>
              <Button type="button" variant="primary" onClick={() => setCreated(null)}>Done</Button>
            </ModalActions>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function RoleSelect({ roles, value, onChange }: { roles: RoleRow[]; value: string; onChange: (id: string) => void }) {
  return (
    <select className={inputClass} required value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">Choose a role…</option>
      {roles.map((role) => (
        <option key={role.id} value={role.id}>
          {roleLabel(role.name)}
        </option>
      ))}
    </select>
  );
}

function RolePreview({ roles, id }: { roles: RoleRow[]; id: string }) {
  const role = roles.find((entry) => entry.id === id);
  if (!role) return null;
  const held = new Set(role.permissions);
  const chips = PERMISSION_GROUPS.map((group) => ({ group, level: groupLevel(held, group.items) })).filter((entry) => entry.level);
  return (
    <div className="rounded-md bg-secondary p-3 text-xs text-muted">
      <p className="mb-1.5 font-medium text-[var(--heading)]">{role.description || "This role can:"}</p>
      <div className="flex flex-wrap gap-1.5">
        {chips.map(({ group, level }) => (
          <span key={group.id} className="rounded-full border border-[var(--border)] px-2 py-0.5">{group.label}: {level}</span>
        ))}
      </div>
    </div>
  );
}

function MemberCreate({ roles, onClose, onCreated }: { roles: RoleRow[]; onClose: () => void; onCreated: (credentials: { email: string; password: string }) => Promise<void> }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [roleId, setRoleId] = useState("");
  const [password, setPassword] = useState(() => generatePassword());
  const [show, setShow] = useState(true);
  const [error, setError] = useState("");

  const create = useMutation({
    mutationFn: () => api("/team/members", { method: "POST", body: JSON.stringify({ name, email, roleId, password }) }),
    onSuccess: () => onCreated({ email: email.trim().toLowerCase(), password }),
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not create this account."),
  });

  return (
    <Modal open title="Add team account" onClose={() => { if (!create.isPending) onClose(); }}>
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); create.mutate(); }}>
        <ErrorNote message={error} />
        <Field label="Full name"><input className={inputClass} required minLength={2} value={name} onChange={(event) => setName(event.target.value)} /></Field>
        <Field label="Email address"><input className={inputClass} type="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></Field>
        <Field label="Role"><RoleSelect roles={roles} value={roleId} onChange={setRoleId} /></Field>
        <RolePreview roles={roles} id={roleId} />
        <Field label="Temporary password" hint="At least 8 characters. They must change it when they first sign in.">
          <div className="flex gap-2">
            <input className={`${inputClass} font-mono`} required minLength={8} type={show ? "text" : "password"} value={password} onChange={(event) => setPassword(event.target.value)} />
            <Button type="button" onClick={() => { setPassword(generatePassword()); setShow(true); }}>Generate</Button>
          </div>
        </Field>
        <ModalActions>
          <Button type="button" disabled={create.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={create.isPending}>{create.isPending ? "Creating…" : "Create account"}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function MemberRoleEditor({ member, roles, onClose, onSaved }: { member: MemberRow; roles: RoleRow[]; onClose: () => void; onSaved: () => Promise<void> }) {
  const [roleId, setRoleId] = useState(member.roles[0]?.id ?? "");
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: () => api(`/team/members/${member.id}`, { method: "PATCH", body: JSON.stringify({ roleId }) }),
    onSuccess: onSaved,
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not change this role."),
  });
  return (
    <Modal open title={`Change role for ${member.name}`} onClose={() => { if (!save.isPending) onClose(); }}>
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); save.mutate(); }}>
        <ErrorNote message={error} />
        <Field label="Role"><RoleSelect roles={roles} value={roleId} onChange={setRoleId} /></Field>
        <RolePreview roles={roles} id={roleId} />
        <ModalActions>
          <Button type="button" disabled={save.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={save.isPending || !roleId}>{save.isPending ? "Saving…" : "Save role"}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

function PasswordReset({ member, onClose, onDone }: { member: MemberRow; onClose: () => void; onDone: (credentials: { email: string; password: string }) => void }) {
  const [password, setPassword] = useState(() => generatePassword());
  const [error, setError] = useState("");
  const reset = useMutation({
    mutationFn: () => api(`/team/members/${member.id}/reset-password`, { method: "POST", body: JSON.stringify({ password }) }),
    onSuccess: () => onDone({ email: member.email, password }),
    onError: (caught) => setError(caught instanceof Error ? caught.message : "Could not set a new password."),
  });
  return (
    <Modal open title={`New password for ${member.name}`} onClose={() => { if (!reset.isPending) onClose(); }}>
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); reset.mutate(); }}>
        <ErrorNote message={error} />
        <p className="text-sm text-muted">They will be signed out everywhere and must choose their own password when they next sign in.</p>
        <Field label="Temporary password">
          <div className="flex gap-2">
            <input className={`${inputClass} font-mono`} required minLength={8} value={password} onChange={(event) => setPassword(event.target.value)} />
            <Button type="button" onClick={() => setPassword(generatePassword())}>Generate</Button>
          </div>
        </Field>
        <ModalActions>
          <Button type="button" disabled={reset.isPending} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={reset.isPending}>{reset.isPending ? "Saving…" : "Set password"}</Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
