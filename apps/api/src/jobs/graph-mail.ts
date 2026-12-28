import MailComposer from "nodemailer/lib/mail-composer";
/**
 * Microsoft Graph mail via OAuth 2.0 client credentials (application permission Mail.Send).
 * Prefer this over SMTP Basic Auth for Microsoft 365 tenants that block password login.
 */

export type GraphMailConfig = {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  /** Mailbox used in /users/{sender}/sendMail (usually the From address). */
  sender: string;
};

export type GraphSendInput = {
  to: string;
  cc?: string[];
  subject: string;
  text: string;
  html: string;
  fromName?: string;
  replyTo?: string;
  saveToSentItems?: boolean;
  attachments?: GraphAttachment[];
};

type TokenCache = { accessToken: string; expiresAt: number };

const tokenByKey = new Map<string, TokenCache>();

export function isGraphConfigured(config: Partial<GraphMailConfig> | null | undefined): config is GraphMailConfig {
  return Boolean(
    config?.tenantId?.trim()
    && config?.clientId?.trim()
    && config?.clientSecret?.trim()
    && config?.sender?.trim(),
  );
}

/** Builds Graph config only when mailMethod is microsoft_graph and credentials are complete. */
export function graphMailFromSettings(mail: {
  mailMethod?: "smtp" | "microsoft_graph" | string;
  graphTenantId?: string;
  graphClientId?: string;
  graphClientSecret?: string;
  graphSender?: string;
  emailFromAddress?: string;
}): GraphMailConfig | null {
  if (mail.mailMethod !== "microsoft_graph") return null;
  const config = {
    tenantId: mail.graphTenantId?.trim() || "",
    clientId: mail.graphClientId?.trim() || "",
    clientSecret: mail.graphClientSecret?.trim() || "",
    sender: (mail.graphSender || mail.emailFromAddress || "").trim(),
  };
  return isGraphConfigured(config) ? config : null;
}

function tokenKey(config: GraphMailConfig) {
  return `${config.tenantId}:${config.clientId}`;
}

/** Fetches (and caches) an app-only access token for https://graph.microsoft.com/.default */
export async function getGraphAccessToken(config: GraphMailConfig, now = Date.now()): Promise<string> {
  const key = tokenKey(config);
  const cached = tokenByKey.get(key);
  // Refresh 2 minutes before expiry so a send never races the clock.
  if (cached && cached.expiresAt > now + 120_000) return cached.accessToken;

  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });
  const response = await fetch(
    `https://login.microsoftonline.com/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    },
  );
  const payload = await response.json().catch(() => ({})) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!response.ok || !payload.access_token) {
    const detail = payload.error_description || payload.error || `HTTP ${response.status}`;
    throw new GraphMailError(`Microsoft login failed: ${detail}`, "auth", response.status);
  }
  const expiresIn = Number(payload.expires_in) || 3600;
  tokenByKey.set(key, { accessToken: payload.access_token, expiresAt: now + expiresIn * 1000 });
  return payload.access_token;
}

/** A file sent with the message. */
export type GraphAttachment = { filename: string; contentType: string; content: Buffer };

function graphFailure(response: Response, payload: { error?: { code?: string; message?: string } }, what: string) {
  const detail = payload.error?.message || payload.error?.code || `HTTP ${response.status}`;
  const kind = response.status === 401 || response.status === 403 ? "auth"
    : response.status >= 500 || response.status === 429 ? "transient"
    : "permanent";
  return new GraphMailError(`Microsoft Graph ${what} failed: ${detail}`, kind, response.status);
}

/**
 * A message with files goes as raw MIME (Content-Type: text/plain, base64 body). That needs only the Mail.Send
 * permission and allows large messages; the JSON form is limited to about 3 MB and drafts would need Mail.ReadWrite.
 */
async function sendRawMime(config: GraphMailConfig, token: string, input: GraphSendInput) {
  const composer = new MailComposer({
    from: input.fromName ? { name: input.fromName, address: config.sender } : config.sender,
    to: input.to,
    ...(input.cc?.length ? { cc: input.cc } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
    subject: input.subject,
    text: input.text,
    html: input.html || undefined,
    attachments: (input.attachments ?? []).map((file) => ({
      filename: file.filename,
      contentType: file.contentType || "application/octet-stream",
      content: file.content,
    })),
  });
  const mime = await new Promise<Buffer>((resolve, reject) => {
    composer.compile().build((error, message) => (error ? reject(error) : resolve(message)));
  });
  const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: mime.toString("base64"),
  });
  if (response.status === 202 || response.ok) {
    return { providerMessageId: `graph:${config.sender}:${Date.now()}`, status: response.status };
  }
  throw graphFailure(response, await response.json().catch(() => ({})), "send");
}

/** Sends one message as the configured mailbox. Graph returns 202 with an empty body on success. */
export async function sendGraphMail(config: GraphMailConfig, input: GraphSendInput) {
  const token = await getGraphAccessToken(config);
  if (input.attachments?.length) return sendRawMime(config, token, input);
  const from = input.fromName
    ? { emailAddress: { address: config.sender, name: input.fromName } }
    : { emailAddress: { address: config.sender } };
  const response = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}/sendMail`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: {
          subject: input.subject,
          body: { contentType: "HTML", content: input.html || escapeHtml(input.text) },
          toRecipients: [{ emailAddress: { address: input.to } }],
          ...(input.cc?.length ? { ccRecipients: input.cc.map((address) => ({ emailAddress: { address } })) } : {}),
          from,
          sender: from,
          ...(input.replyTo ? { replyTo: [{ emailAddress: { address: input.replyTo } }] } : {}),
        },
        saveToSentItems: input.saveToSentItems !== false,
      }),
    },
  );

  if (response.status === 202 || response.ok) {
    return { providerMessageId: `graph:${config.sender}:${Date.now()}`, status: response.status };
  }

  throw graphFailure(response, await response.json().catch(() => ({})), "send");
}
export class GraphMailError extends Error {
  constructor(
    message: string,
    readonly kind: "auth" | "transient" | "permanent",
    readonly status?: number,
  ) {
    super(message);
    this.name = "GraphMailError";
  }
}

export function clearGraphTokenCache() {
  tokenByKey.clear();
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Short admin-facing copy for Graph failures (the web UI hides long technical text). */
export function graphFailureMessage(error: unknown) {
  if (error instanceof GraphMailError) {
    if (error.kind === "auth" || error.status === 401 || error.status === 403) {
      return "Microsoft Graph refused the app login. Check the tenant ID, client ID, client secret, and that Mail.Send has admin consent.";
    }
    if (/MailboxNotEnabledForRESTAPI|ErrorInvalidUser|ErrorItemNotFound|does not exist/i.test(error.message)) {
      return "Microsoft Graph could not send as that From address. Confirm the mailbox exists and the app may send as it.";
    }
    return error.message.slice(0, 220);
  }
  if (error instanceof Error && error.message.trim()) return error.message.slice(0, 220);
  return "Microsoft Graph could not send the email.";
}
