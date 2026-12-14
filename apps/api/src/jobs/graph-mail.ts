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

/** Graph accepts a file inside the JSON of a send / draft request up to about 3 MB; bigger ones need an upload session. */
const GRAPH_INLINE_FILE_LIMIT = 2.5 * 1024 * 1024;
/** Upload-session chunks must be a multiple of 320 KiB. */
const GRAPH_UPLOAD_CHUNK = 320 * 1024 * 10;

function graphFailure(response: Response, payload: { error?: { code?: string; message?: string } }, what: string) {
  const detail = payload.error?.message || payload.error?.code || `HTTP ${response.status}`;
  const kind = response.status === 401 || response.status === 403 ? "auth"
    : response.status >= 500 || response.status === 429 ? "transient"
    : "permanent";
  return new GraphMailError(`Microsoft Graph ${what} failed: ${detail}`, kind, response.status);
}

async function graphCall(token: string, url: string, body: unknown, what: string) {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.ok) return (await response.json().catch(() => ({}))) as Record<string, unknown>;
  throw graphFailure(response, await response.json().catch(() => ({})), what);
}

function fileAttachment(file: GraphAttachment) {
  return {
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: file.filename,
    contentType: file.contentType || "application/octet-stream",
    contentBytes: file.content.toString("base64"),
  };
}

/** Large files: save a draft, upload each file in pieces, then send the draft. */
async function sendWithUploads(config: GraphMailConfig, token: string, message: Record<string, unknown>, files: GraphAttachment[]) {
  const base = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}`;
  const draft = await graphCall(token, `${base}/messages`, message, "draft");
  const id = String(draft.id ?? "");
  if (!id) throw new GraphMailError("Microsoft Graph did not return a draft id.", "transient");
  for (const file of files) {
    if (file.content.length <= GRAPH_INLINE_FILE_LIMIT) {
      await graphCall(token, `${base}/messages/${encodeURIComponent(id)}/attachments`, fileAttachment(file), "attachment");
      continue;
    }
    const session = await graphCall(
      token,
      `${base}/messages/${encodeURIComponent(id)}/attachments/createUploadSession`,
      { AttachmentItem: { attachmentType: "file", name: file.filename, size: file.content.length, contentType: file.contentType || "application/octet-stream" } },
      "upload session",
    );
    const uploadUrl = String(session.uploadUrl ?? "");
    if (!uploadUrl) throw new GraphMailError("Microsoft Graph did not return an upload address.", "transient");
    for (let start = 0; start < file.content.length; start += GRAPH_UPLOAD_CHUNK) {
      const end = Math.min(start + GRAPH_UPLOAD_CHUNK, file.content.length);
      const chunk = new Blob([new Uint8Array(file.content.subarray(start, end))]);
      // The upload address is pre-authorised, so no bearer token is sent to it.
      const put = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "Content-Length": String(chunk.size), "Content-Range": `bytes ${start}-${end - 1}/${file.content.length}`, "Content-Type": "application/octet-stream" },
        body: chunk,
      });
      if (!put.ok) throw graphFailure(put, await put.json().catch(() => ({})), "file upload");
    }
  }
  const sent = await fetch(`${base}/messages/${encodeURIComponent(id)}/send`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (!sent.ok) throw graphFailure(sent, await sent.json().catch(() => ({})), "send");
  return { providerMessageId: `graph:${config.sender}:${Date.now()}`, status: sent.status };
}

/** Sends one message as the configured mailbox. Graph returns 202 with an empty body on success. */
export async function sendGraphMail(config: GraphMailConfig, input: GraphSendInput) {
  const token = await getGraphAccessToken(config);
  const from = input.fromName
    ? { emailAddress: { address: config.sender, name: input.fromName } }
    : { emailAddress: { address: config.sender } };
  const files = input.attachments ?? [];
  const message: Record<string, unknown> = {
    subject: input.subject,
    body: { contentType: "HTML", content: input.html || escapeHtml(input.text) },
    toRecipients: [{ emailAddress: { address: input.to } }],
    from,
    sender: from,
    ...(input.replyTo ? { replyTo: [{ emailAddress: { address: input.replyTo } }] } : {}),
  };

  const totalBytes = files.reduce((sum, file) => sum + file.content.length, 0);
  if (files.length && totalBytes > GRAPH_INLINE_FILE_LIMIT) return sendWithUploads(config, token, message, files);
  if (files.length) message.attachments = files.map(fileAttachment);

  const response = await fetch(
    `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(config.sender)}/sendMail`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ message, saveToSentItems: input.saveToSentItems !== false }),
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
