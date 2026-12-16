"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { applyTheme, readTheme, type ThemeChoice } from "@/lib/theme";
import { Badge, Button, ErrorNote, Field, LoadingState, Notice, PageHeader, PasswordInput, inputClass } from "@/components/ui";

type Settings = {
  sessionTtlHours: number;
  invitationTtlHours: number;
  maxUploadMb: number;
  importMaxRows: number;
  totalSponsors: number;
  emailFromName: string;
  emailFromAddress: string;
  mailMethod: "smtp" | "microsoft_graph";
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPasswordSet: boolean;
  graphTenantId: string;
  graphClientId: string;
  graphClientSecretSet: boolean;
  graphSender: string;
  storageEndpoint: string;
  storageRegion: string;
  storageBucket: string;
  storageAccessKey: string;
  storagePathStyle: boolean;
  storageSecretSet: boolean;
  emailSendEnabled: boolean;
};

type MailAuth = {
  domain: string;
  spf: boolean;
  dkim: boolean;
  dmarc: boolean;
  dmarcName: string;
  dmarcValue: string;
};

type Organization = {
  data: {
    name: string;
    settings: Settings;
    mailAuth: MailAuth | null;
    limits: { maxUploadMb: number; importMaxRows: number };
  };
};

const empty: Settings & { name: string } = {
  name: "",
  sessionTtlHours: 12,
  invitationTtlHours: 72,
  maxUploadMb: 1024,
  importMaxRows: 5000,
  totalSponsors: 0,
  emailFromName: "",
  emailFromAddress: "",
  mailMethod: "smtp",
  smtpHost: "",
  smtpPort: 1025,
  smtpSecure: false,
  smtpUser: "",
  smtpPasswordSet: false,
  graphTenantId: "",
  graphClientId: "",
  graphClientSecretSet: false,
  graphSender: "",
  storageEndpoint: "",
  storageRegion: "",
  storageBucket: "",
  storageAccessKey: "",
  storagePathStyle: false,
  storageSecretSet: false,
  emailSendEnabled: true,
};

export default function SettingsPage() {
  const client = useQueryClient();
  const organization = useQuery({ queryKey: ["organization"], queryFn: () => api<Organization>("/organization") });
  const credentials = useQuery({
    queryKey: ["organization", "smtp-credentials"],
    queryFn: () => api<{ data: { smtpUser: string; smtpPassword: string; passwordSaved: boolean; unreadable: boolean } }>("/organization/smtp-credentials"),
    gcTime: 0,
    staleTime: 0,
  });
  const [form, setForm] = useState(empty);
  const [smtpPassword, setSmtpPassword] = useState("");
  const [clearSmtpPassword, setClearSmtpPassword] = useState(false);
  const [graphClientSecret, setGraphClientSecret] = useState("");
  const [clearGraphClientSecret, setClearGraphClientSecret] = useState(false);
  const [storageSecret, setStorageSecret] = useState("");
  const [clearStorageSecret, setClearStorageSecret] = useState(false);
  const [secret, setSecret] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [theme, setTheme] = useState<ThemeChoice>("dark");
  const [testTo, setTestTo] = useState("");
  const [testNote, setTestNote] = useState("");
  const [testError, setTestError] = useState("");
  useEffect(() => {
    if (!organization.data) return;
    const settings = organization.data.data.settings;
    setForm({
      ...empty,
      ...settings,
      name: organization.data.data.name,
      mailMethod: settings.mailMethod === "microsoft_graph" ? "microsoft_graph" : "smtp",
      graphTenantId: settings.graphTenantId ?? "",
      graphClientId: settings.graphClientId ?? "",
      graphClientSecretSet: settings.graphClientSecretSet ?? false,
      graphSender: settings.graphSender ?? "",
      emailSendEnabled: true,
    });
  }, [organization.data]);

  // Show the SMTP login that is saved in the database (the password is decrypted on the server for admins only).
  useEffect(() => {
    if (!credentials.data) return;
    setForm((current) => ({ ...current, smtpUser: credentials.data.data.smtpUser || current.smtpUser }));
    setSmtpPassword(credentials.data.data.smtpPassword);
  }, [credentials.data]);

  useEffect(() => setTheme(readTheme()), []);

  const save = useMutation({
    mutationFn: () =>
      api("/organization", {
        method: "PATCH",
        body: JSON.stringify({
          name: form.name,
          sessionTtlHours: Number(form.sessionTtlHours),
          invitationTtlHours: Number(form.invitationTtlHours),
          maxUploadMb: Number(form.maxUploadMb),
          importMaxRows: Number(form.importMaxRows),
          totalSponsors: Number(form.totalSponsors),
          emailFromName: form.emailFromName,
          emailFromAddress: form.emailFromAddress,
          mailMethod: form.mailMethod,
          smtpHost: form.smtpHost,
          smtpPort: Number(form.smtpPort),
          smtpSecure: form.smtpSecure,
          smtpUser: form.smtpUser,
          smtpPassword,
          clearSmtpPassword,
          graphTenantId: form.graphTenantId,
          graphClientId: form.graphClientId,
          graphClientSecret,
          clearGraphClientSecret,
          graphSender: form.graphSender,
          storageEndpoint: form.storageEndpoint,
          storageRegion: form.storageRegion,
          storageBucket: form.storageBucket,
          storageAccessKey: form.storageAccessKey,
          storageSecret,
          clearStorageSecret,
          storagePathStyle: form.storagePathStyle,
        }),
      }),
    onSuccess: async () => {
      setMessage("Settings saved for this organization.");
      setError("");
      setClearSmtpPassword(false);
      setGraphClientSecret("");
      setClearGraphClientSecret(false);
      setStorageSecret("");
      setClearStorageSecret(false);
      await client.invalidateQueries({ queryKey: ["organization"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Settings could not be saved."),
  });

  const testMail = useMutation({
    mutationFn: () => api("/organization/test-email", { method: "POST", body: JSON.stringify({ to: testTo.trim() }) }),
    onSuccess: () => {
      setTestNote(`Test email sent to ${testTo.trim()}.`);
      setTestError("");
    },
    onError: (caught) => {
      setTestNote("");
      setTestError(caught instanceof ApiError ? caught.message : "The test email could not be sent.");
    },
  });

  const setup = useMutation({
    mutationFn: () => api<{ data: { secret: string; otpauthUrl: string } }>("/auth/mfa/setup", { method: "POST" }),
    onSuccess: (result) => setSecret(`${result.data.secret} ${result.data.otpauthUrl}`),
  });
  const confirm = useMutation({
    mutationFn: () => api("/auth/mfa/confirm", { method: "POST", body: JSON.stringify({ code }) }),
    onSuccess: () => setMessage("Multi-factor authentication is enabled."),
  });

  const limits = organization.data?.data.limits;
  function set<K extends keyof typeof form>(key: K, value: (typeof form)[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  return (
    <div>
      <PageHeader
        title="Settings"
        description="The database connection stays in the server environment. Session, email, and Railway storage values are saved for this organization."
        actions={<Button type="submit" form="organization-settings" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save settings"}</Button>}
      />
      <Notice message={message} />
      {organization.isLoading ? <LoadingState label="Loading settings…" description="Fetching organization configuration." /> : null}
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
        <form
          id="organization-settings"
          className="grid min-w-0 gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <ErrorNote message={error} />
          <Card title="Organization" description="Name, sign-in lifetime, and the limits applied to uploads and imports.">
            <Field label="Organization name">
              <input className={inputClass} value={form.name} onChange={(event) => set("name", event.target.value)} required />
            </Field>
            <div className="grid items-start gap-3 sm:grid-cols-2">
              <Field label="Session length (hours)" hint="New sign-ins use this lifetime.">
                <input className={inputClass} type="number" min={1} max={336} value={form.sessionTtlHours} onChange={(event) => set("sessionTtlHours", Number(event.target.value))} required />
              </Field>
              <Field label="Invitation length (hours)">
                <input className={inputClass} type="number" min={1} max={720} value={form.invitationTtlHours} onChange={(event) => set("invitationTtlHours", Number(event.target.value))} required />
              </Field>
              <Field label="Maximum upload (MB)" hint={limits ? `Server ceiling: ${limits.maxUploadMb} MB.` : undefined}>
                <input className={inputClass} type="number" min={1} max={limits?.maxUploadMb ?? 1024} value={form.maxUploadMb} onChange={(event) => set("maxUploadMb", Number(event.target.value))} required />
              </Field>
              <Field label="Import row limit" hint={limits ? `Server ceiling: ${limits.importMaxRows} rows.` : undefined}>
                <input className={inputClass} type="number" min={1} max={limits?.importMaxRows ?? 50000} value={form.importMaxRows} onChange={(event) => set("importMaxRows", Number(event.target.value))} required />
              </Field>
              <Field label="Total sponsors" hint="Shown on the Home dashboard. Set the planned sponsor / exhibitor total for this event.">
                <input className={inputClass} type="number" min={0} max={100000} value={form.totalSponsors} onChange={(event) => set("totalSponsors", Number(event.target.value))} required />
              </Field>
            </div>
          </Card>
          <Card
            title="Email"
            description="Choose Normal SMTP or Microsoft 365. Both settings stay saved; only the selected method is used to send."
            extra={
              form.mailMethod === "microsoft_graph"
                ? (form.graphClientSecretSet ? <Badge tone="success">Microsoft 365 selected</Badge> : <Badge tone="warning">Microsoft 365 needs secret</Badge>)
                : (form.smtpPasswordSet ? <Badge tone="success">SMTP selected</Badge> : <Badge tone="neutral">SMTP selected</Badge>)
            }
          >
            <p className="text-sm text-muted">Invitation emails are sent one vendor at a time from the Vendors list.</p>
            <MailAuthNote auth={organization.data?.data.mailAuth ?? null} />
            <div className="grid items-start gap-3 sm:grid-cols-2">
              <Field label="From name">
                <input className={inputClass} value={form.emailFromName} onChange={(event) => set("emailFromName", event.target.value)} required />
              </Field>
              <Field label="From address">
                <input className={inputClass} type="email" value={form.emailFromAddress} onChange={(event) => set("emailFromAddress", event.target.value)} required />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Mail method" hint="Normal SMTP for Hostinger and similar. Microsoft 365 for Office Graph with Mail.Send.">
                  <select
                    className={inputClass}
                    value={form.mailMethod}
                    onChange={(event) => set("mailMethod", event.target.value === "microsoft_graph" ? "microsoft_graph" : "smtp")}
                  >
                    <option value="smtp">Normal SMTP</option>
                    <option value="microsoft_graph">Microsoft 365 (Office / Graph)</option>
                  </select>
                </Field>
              </div>
            </div>
            {form.mailMethod === "microsoft_graph" ? (
              <div className="grid gap-3 rounded-lg border border-border bg-secondary p-3 sm:p-4">
                <div>
                  <h3 className="text-sm font-semibold">Microsoft 365 (Graph)</h3>
                  <p className="mt-1 text-xs text-muted">App registration with application permission Mail.Send and admin consent. Values are saved in the database only.</p>
                </div>
                <div className="grid items-start gap-3 sm:grid-cols-2">
                  <Field label="Tenant ID">
                    <input className={inputClass} value={form.graphTenantId} onChange={(event) => set("graphTenantId", event.target.value)} autoComplete="off" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
                  </Field>
                  <Field label="Client ID">
                    <input className={inputClass} value={form.graphClientId} onChange={(event) => set("graphClientId", event.target.value)} autoComplete="off" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />
                  </Field>
                  <Field
                    label="Client secret"
                    hint={form.graphClientSecretSet ? "A secret is saved. Leave blank to keep it." : "Paste the secret value from Entra ID."}
                  >
                    <PasswordInput className={inputClass} value={graphClientSecret} onChange={(event) => setGraphClientSecret(event.target.value)} autoComplete="new-password" />
                  </Field>
                  <Field label="Send as mailbox" hint="Defaults to the From address. Usually order@iktva.sa.">
                    <input className={inputClass} type="email" value={form.graphSender} onChange={(event) => set("graphSender", event.target.value)} autoComplete="off" placeholder={form.emailFromAddress || "order@iktva.sa"} />
                  </Field>
                </div>
                {form.graphClientSecretSet ? (
                  <label className="flex items-start gap-2.5 text-sm leading-5">
                    <input className="mt-0.5" type="checkbox" checked={clearGraphClientSecret} onChange={(event) => setClearGraphClientSecret(event.target.checked)} />
                    Remove the saved Graph client secret
                  </label>
                ) : null}
              </div>
            ) : (
              <div className="grid gap-3 rounded-lg border border-border bg-secondary p-3 sm:p-4">
                <div>
                  <h3 className="text-sm font-semibold">Normal SMTP</h3>
                  <p className="mt-1 text-xs text-muted">Host, port, username, and password for a standard SMTP server (for example Hostinger).</p>
                </div>
                <div className="grid items-start gap-3 sm:grid-cols-2">
                  <Field label="SMTP host" hint="Leave blank to use the server mail host.">
                    <input className={inputClass} value={form.smtpHost} onChange={(event) => set("smtpHost", event.target.value)} />
                  </Field>
                  <Field label="SMTP port">
                    <input className={inputClass} type="number" min={1} max={65535} value={form.smtpPort} onChange={(event) => set("smtpPort", Number(event.target.value))} required />
                  </Field>
                  <Field label="SMTP username">
                    <input className={inputClass} value={form.smtpUser} onChange={(event) => set("smtpUser", event.target.value)} autoComplete="off" />
                  </Field>
                  <Field
                    label="SMTP password"
                    hint={
                      credentials.data?.data.unreadable
                        ? "The saved password could not be read. Enter it again and save."
                        : form.smtpPasswordSet
                          ? "This is the saved password. Use the eye icon to show it. Leave it unchanged to keep it."
                          : "Leave blank to use the server password."
                    }
                  >
                    <PasswordInput className={inputClass} value={smtpPassword} onChange={(event) => setSmtpPassword(event.target.value)} autoComplete="new-password" />
                  </Field>
                </div>
                <label className="flex items-start gap-2.5 text-sm leading-5">
                  <input className="mt-0.5" type="checkbox" checked={form.smtpSecure} onChange={(event) => set("smtpSecure", event.target.checked)} />
                  Use TLS for SMTP
                </label>
                {form.smtpPasswordSet ? (
                  <label className="flex items-start gap-2.5 text-sm leading-5">
                    <input className="mt-0.5" type="checkbox" checked={clearSmtpPassword} onChange={(event) => setClearSmtpPassword(event.target.checked)} />
                    Remove the saved SMTP password and use the server password
                  </label>
                ) : null}
              </div>
            )}
            <div className="grid gap-3 rounded-lg border border-border bg-secondary p-3 sm:p-4">
              <div>
                <h3 className="text-sm font-semibold">Send a test email</h3>
                <p className="mt-1 text-xs text-muted">
                  Uses the selected method ({form.mailMethod === "microsoft_graph" ? "Microsoft 365" : "Normal SMTP"}). Save settings first if you changed them.
                </p>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <Field label="Send test to">
                    <input className={inputClass} type="email" value={testTo} onChange={(event) => setTestTo(event.target.value)} placeholder="name@example.com" autoComplete="off" />
                  </Field>
                </div>
                <Button type="button" variant="primary" disabled={testMail.isPending || !testTo.trim()} onClick={() => testMail.mutate()}>
                  {testMail.isPending ? "Sending…" : "Send test"}
                </Button>
              </div>
              <Notice message={testNote} />
              <ErrorNote message={testError} />
            </div>
          </Card>
          <Card
            title="Railway storage"
            description="Bucket endpoint, region, name, and access key are saved here. The secret is encrypted and is not shown again."
            extra={form.storageSecretSet ? <Badge tone="success">Secret saved</Badge> : <Badge tone="warning">Secret missing</Badge>}
          >
            <div className="grid items-start gap-3 sm:grid-cols-2">
              <Field label="Endpoint" hint="Example: https://t3.storageapi.dev">
                <input className={inputClass} value={form.storageEndpoint} onChange={(event) => set("storageEndpoint", event.target.value)} placeholder="https://t3.storageapi.dev" />
              </Field>
              <Field label="Region" hint="Railway uses auto.">
                <input className={inputClass} value={form.storageRegion} onChange={(event) => set("storageRegion", event.target.value)} placeholder="auto" />
              </Field>
              <Field label="Bucket">
                <input className={inputClass} value={form.storageBucket} onChange={(event) => set("storageBucket", event.target.value)} />
              </Field>
              <Field label="Access key">
                <input className={inputClass} value={form.storageAccessKey} onChange={(event) => set("storageAccessKey", event.target.value)} autoComplete="off" />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Secret access key" hint={form.storageSecretSet ? "A secret is saved. Leave blank to keep it." : "Filled from Railway when the service starts with bucket variables."}>
                  <PasswordInput className={inputClass} value={storageSecret} onChange={(event) => setStorageSecret(event.target.value)} autoComplete="new-password" />
                </Field>
              </div>
            </div>
            <label className="flex items-start gap-2.5 text-sm leading-5">
              <input className="mt-0.5" type="checkbox" checked={form.storagePathStyle} onChange={(event) => set("storagePathStyle", event.target.checked)} />
              Use path-style URLs. Leave this off for Railway virtual-hosted buckets.
            </label>
            {form.storageSecretSet ? (
              <label className="flex items-start gap-2.5 text-sm leading-5">
                <input className="mt-0.5" type="checkbox" checked={clearStorageSecret} onChange={(event) => setClearStorageSecret(event.target.checked)} />
                Remove the saved storage secret
              </label>
            ) : null}
          </Card>
          <div className="flex items-center justify-end">
            <Button className="w-full sm:w-auto" type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save settings"}</Button>
          </div>
        </form>
        <aside className="grid min-w-0 content-start gap-4">
          <Card title="Appearance" description="Dark is the default. This choice is saved in this browser.">
            <Field label="Theme">
              <select
                className={inputClass}
                value={theme}
                onChange={(event) => {
                  const next = event.target.value as ThemeChoice;
                  setTheme(next);
                  applyTheme(next);
                }}
              >
                <option value="light">Light</option>
                <option value="dark">Dark</option>
                <option value="system">Match this device</option>
              </select>
            </Field>
          </Card>
          <Card title="Multi-factor authentication" description="Add a second step when this administrator signs in.">
            <Button type="button" className="h-auto min-h-10 whitespace-normal py-2" onClick={() => setup.mutate()}>Generate authenticator secret</Button>
            {secret ? <p className="break-all rounded-md bg-secondary p-2 text-xs text-muted">{secret}</p> : null}
            <Field label="6-digit code"><input className={inputClass} inputMode="numeric" value={code} onChange={(event) => setCode(event.target.value)} /></Field>
            <Button type="button" onClick={() => confirm.mutate()} disabled={!code.trim()}>Confirm code</Button>
          </Card>
          <Card title="Exports" description="Download organization Excel files, or build a custom form-field export.">
            <div className="flex flex-wrap gap-2">
              {["vendors", "submissions", "corrections", "emails", "documents"].map((kind) => (
                <a key={kind} className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-medium capitalize hover:bg-secondary sm:h-8 sm:px-2.5" href={`/api/v1/reports/${kind}`}>{kind}</a>
              ))}
              <a className="inline-flex h-9 items-center rounded-md border border-border px-3 text-sm font-medium hover:bg-secondary sm:h-8 sm:px-2.5" href="/admin/exports">Form field export</a>
            </div>
          </Card>
        </aside>
      </div>
    </div>
  );
}

function MailAuthNote({ auth }: { auth: MailAuth | null }) {
  if (!auth) return null;
  if (auth.spf && auth.dkim && auth.dmarc) {
    return <p className="text-sm text-muted">SPF, DKIM, and DMARC are published for {auth.domain}.</p>;
  }
  return (
    <div className="grid gap-2 rounded-md border border-[var(--warning)] bg-[var(--badge-warning-bg)] p-3 text-sm">
      <p>Add the missing DNS records so inboxes deliver mail from {auth.domain} to the inbox.</p>
      {auth.spf ? null : <p>Add an SPF TXT record for {auth.domain} that includes the mailbox host.</p>}
      {auth.dkim ? null : <p>Turn on DKIM for {auth.domain} in the mailbox settings. In Hostinger this is under Email deliverability.</p>}
      {auth.dmarc ? null : <p>Add a TXT record named <span className="font-medium">{auth.dmarcName}</span> with value <span className="break-all font-medium">{auth.dmarcValue}</span>.</p>}
    </div>
  );
}

function Card({ title, description, extra, children }: { title: string; description?: string; extra?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="panel grid min-w-0 gap-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">{title}</h2>
          {description ? <p className="mt-1 text-sm leading-5 text-muted">{description}</p> : null}
        </div>
        {extra}
      </div>
      {children}
    </section>
  );
}
