const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "json"]);
const OFFICE365_HOSTS = new Set(["smtp.office365.com", "outlook.office365.com"]);

export function isLocalSmtpHost(host: string) {
  return LOCAL_HOSTS.has(host.trim().toLowerCase());
}

/** Microsoft 365 / Office 365 client SMTP submission (SMTP AUTH). */
export function isOffice365Host(host: string) {
  return OFFICE365_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Port and TLS mode that actually work for a host.
 * - Office 365 only supports STARTTLS on 587 (or 25). Port 465 / implicit TLS is not supported, so it becomes 587.
 * - Elsewhere: 587 = STARTTLS, 465 = implicit TLS, other ports keep the saved choice.
 */
export function normalizeSmtpEndpoint(input: { host: string; port: number; secure: boolean }) {
  if (isOffice365Host(input.host)) {
    return { port: input.port === 465 ? 587 : input.port, secure: false };
  }
  if (input.port === 587) return { port: input.port, secure: false };
  if (input.port === 465) return { port: input.port, secure: true };
  return { port: input.port, secure: input.secure };
}

/** Message shown when someone saves a setting Office 365 does not accept. */
export function smtpSettingsProblem(input: { host: string; port: number }) {
  if (isOffice365Host(input.host) && input.port === 465) {
    return "Office 365 does not accept port 465. Use port 587 (STARTTLS) with smtp.office365.com.";
  }
  return null;
}

/**
 * Nodemailer options shared by invitations, test emails, and scripts.
 * Credentials never travel without TLS on a remote host, and remote hosts need TLS 1.2 or newer.
 */
export function smtpTransportOptions(input: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  name?: string;
}) {
  const host = input.host.trim();
  const local = isLocalSmtpHost(host);
  const { port, secure } = normalizeSmtpEndpoint({ host, port: input.port, secure: input.secure });
  const requireTLS = !secure && (port === 587 || (!local && (isOffice365Host(host) || Boolean(input.user))));
  return {
    host,
    port,
    secure,
    requireTLS,
    ...(local ? {} : { tls: { minVersion: "TLSv1.2" as const, servername: host } }),
    ...(input.name ? { name: input.name } : {}),
    auth: input.user ? { user: input.user, pass: input.password } : undefined,
  };
}
