import { Prisma } from "@prisma/client";
import { z } from "zod";
import { decryptString, encryptString } from "../common/crypto";
import { env } from "../config/env";
import { EMAIL_TEMPLATES, type EmailTemplateKey, type EmailTemplateOverrides } from "../jobs/email-catalog";
import { normalizeSmtpEndpoint } from "../jobs/smtp-options";

const emailTemplateCopySchema = z.object({
  subject: z.string().max(300).optional(),
  title: z.string().max(300).optional(),
  body: z.string().max(20_000).optional(),
  actionLabel: z.string().max(120).optional(),
});

const emailTemplateKeys = EMAIL_TEMPLATES.map((item) => item.key) as [EmailTemplateKey, ...EmailTemplateKey[]];

const storedSchema = z.object({
  sessionTtlHours: z.number().optional(),
  invitationTtlHours: z.number().optional(),
  maxUploadMb: z.number().optional(),
  importMaxRows: z.number().optional(),
  emailFromName: z.string().optional(),
  emailFromAddress: z.string().optional(),
  /** smtp = normal SMTP; microsoft_graph = Office 365 via Graph Mail.Send. */
  mailMethod: z.enum(["smtp", "microsoft_graph"]).optional(),
  smtpHost: z.string().optional(),
  smtpPort: z.number().optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().optional(),
  smtpPasswordEnc: z.string().optional(),
  graphTenantId: z.string().optional(),
  graphClientId: z.string().optional(),
  graphClientSecretEnc: z.string().optional(),
  graphSender: z.string().optional(),
  storageEndpoint: z.string().optional(),
  storageRegion: z.string().optional(),
  storageBucket: z.string().optional(),
  storageAccessKey: z.string().optional(),
  storageSecretEnc: z.string().optional(),
  storagePathStyle: z.boolean().optional(),
  emailSendEnabled: z.boolean().optional(),
  /** Planned total sponsors / exhibitors for the event (set in Admin → Settings). */
  totalSponsors: z.number().int().min(0).max(100_000).optional(),
  emailTemplates: z.record(z.enum(emailTemplateKeys), emailTemplateCopySchema).optional(),
});

export type StoredSettings = z.infer<typeof storedSchema>;

export const settingsBody = z.object({
  name: z.string().trim().min(2).max(200),
  sessionTtlHours: z.coerce.number().min(1).max(24 * 14),
  invitationTtlHours: z.coerce.number().min(1).max(24 * 30),
  maxUploadMb: z.coerce.number().int().min(1).max(1024),
  importMaxRows: z.coerce.number().int().min(1).max(50_000),
  emailFromName: z.string().trim().min(1).max(120),
  emailFromAddress: z.string().trim().email(),
  mailMethod: z.enum(["smtp", "microsoft_graph"]).default("smtp"),
  smtpHost: z.string().trim().max(255).default(""),
  smtpPort: z.coerce.number().int().min(1).max(65535),
  smtpSecure: z.boolean(),
  smtpUser: z.string().trim().max(255).default(""),
  smtpPassword: z.string().max(200).optional().default(""),
  clearSmtpPassword: z.boolean().optional().default(false),
  graphTenantId: z.string().trim().max(120).default(""),
  graphClientId: z.string().trim().max(120).default(""),
  graphClientSecret: z.string().max(500).optional().default(""),
  clearGraphClientSecret: z.boolean().optional().default(false),
  graphSender: z.string().trim().max(320).default(""),
  storageEndpoint: z.string().trim().max(300).default(""),
  storageRegion: z.string().trim().max(64).default(""),
  storageBucket: z.string().trim().max(200).default(""),
  storageAccessKey: z.string().trim().max(200).default(""),
  storageSecret: z.string().max(500).optional().default(""),
  clearStorageSecret: z.boolean().optional().default(false),
  storagePathStyle: z.boolean().default(false),
  emailSendEnabled: z.boolean().optional(),
  totalSponsors: z.coerce.number().int().min(0).max(100_000).default(0),
});

export function parseStored(value: Prisma.JsonValue | null | undefined): StoredSettings {
  const parsed = storedSchema.safeParse(value ?? {});
  return parsed.success ? parsed.data : {};
}

export function railwayStorageEnv() {
  const endpoint = process.env.ENDPOINT || process.env.AWS_ENDPOINT_URL || process.env.S3_ENDPOINT || "";
  const bucket = process.env.BUCKET || process.env.AWS_S3_BUCKET_NAME || process.env.S3_BUCKET || "";
  const accessKey = process.env.ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || process.env.S3_ACCESS_KEY || "";
  const secret = process.env.SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || process.env.S3_SECRET_KEY || "";
  const region = process.env.REGION || process.env.AWS_DEFAULT_REGION || process.env.AWS_REGION || process.env.S3_REGION || (endpoint ? "auto" : "");
  const style = (process.env.AWS_S3_URL_STYLE || "").toLowerCase();
  const pathStyle = style === "path" || process.env.S3_FORCE_PATH_STYLE === "true";
  return { endpoint, bucket, accessKey, secret, region, pathStyle };
}

function defaultFrom() {
  const match = env().SMTP_FROM.match(/^(.*?)\s*<([^>]+)>\s*$/);
  return {
    name: match?.[1]?.trim() || "iktva",
    address: match?.[2]?.trim() || "noreply@localhost",
  };
}

export function effectiveSettings(stored: StoredSettings) {
  const config = env();
  const from = defaultFrom();
  const emailFromName = stored.emailFromName || from.name;
  const emailFromAddress = stored.emailFromAddress || from.address;
  let smtpPassword = config.SMTP_PASS;
  if (stored.smtpPasswordEnc) {
    try {
      smtpPassword = decryptString(stored.smtpPasswordEnc);
    } catch {
      smtpPassword = config.SMTP_PASS;
    }
  }
  const maxUploadMb = stored.maxUploadMb ?? Math.max(1, Math.round(config.MAX_UPLOAD_BYTES / (1024 * 1024)));
  const railway = railwayStorageEnv();
  let storageSecret = railway.secret || config.S3_SECRET_KEY || "";
  if (stored.storageSecretEnc) {
    try {
      storageSecret = decryptString(stored.storageSecretEnc);
    } catch {
      storageSecret = railway.secret || config.S3_SECRET_KEY || "";
    }
  }
  const smtpHost = stored.smtpHost || config.SMTP_HOST;
  const smtpEndpoint = normalizeSmtpEndpoint({
    host: smtpHost,
    port: stored.smtpPort ?? config.SMTP_PORT,
    secure: stored.smtpSecure ?? config.SMTP_SECURE,
  });
  // Graph credentials live only in organization settings (admin panel → DB), never in env.
  let graphClientSecret = "";
  if (stored.graphClientSecretEnc) {
    try {
      graphClientSecret = decryptString(stored.graphClientSecretEnc);
    } catch {
      graphClientSecret = "";
    }
  }
  const graphTenantId = stored.graphTenantId || "";
  const graphClientId = stored.graphClientId || "";
  const graphSender = stored.graphSender || emailFromAddress;
  const mailMethod = stored.mailMethod === "microsoft_graph" ? "microsoft_graph" : "smtp";
  return {
    sessionTtlHours: stored.sessionTtlHours ?? config.SESSION_TTL_HOURS,
    invitationTtlHours: stored.invitationTtlHours ?? config.INVITATION_TTL_HOURS,
    maxUploadMb,
    maxUploadBytes: maxUploadMb * 1024 * 1024,
    importMaxRows: stored.importMaxRows ?? config.IMPORT_MAX_ROWS,
    emailFromName,
    emailFromAddress,
    emailFrom: `${emailFromName} <${emailFromAddress}>`,
    mailMethod,
    smtpHost,
    smtpPort: smtpEndpoint.port,
    // 587 = STARTTLS, 465 = implicit SSL, Office 365 = always STARTTLS on 587.
    smtpSecure: smtpEndpoint.secure,
    smtpUser: stored.smtpUser || config.SMTP_USER,
    smtpPassword,
    smtpPasswordSet: Boolean(stored.smtpPasswordEnc),
    graphTenantId,
    graphClientId,
    graphClientSecret,
    graphClientSecretSet: Boolean(stored.graphClientSecretEnc),
    graphSender,
    storageEndpoint: stored.storageEndpoint || railway.endpoint || "",
    storageRegion: stored.storageRegion || railway.region || "",
    storageBucket: stored.storageBucket || railway.bucket || "",
    storageAccessKey: stored.storageAccessKey || railway.accessKey || "",
    storageSecret,
    storageSecretSet: Boolean(stored.storageSecretEnc),
    storagePathStyle: stored.storagePathStyle ?? (railway.endpoint ? railway.pathStyle : false),
    // Invitations are sent one-by-one from the Companies list; keep the mail queue open.
    emailSendEnabled: true,
    totalSponsors: stored.totalSponsors ?? 0,
    emailTemplates: (stored.emailTemplates ?? {}) as EmailTemplateOverrides,
  };
}

export function publicSettings(stored: StoredSettings) {
  const settings = effectiveSettings(stored);
  return {
    sessionTtlHours: settings.sessionTtlHours,
    invitationTtlHours: settings.invitationTtlHours,
    maxUploadMb: settings.maxUploadMb,
    importMaxRows: settings.importMaxRows,
    emailFromName: settings.emailFromName,
    emailFromAddress: settings.emailFromAddress,
    mailMethod: settings.mailMethod,
    smtpHost: stored.smtpHost ?? "",
    smtpPort: settings.smtpPort,
    smtpSecure: settings.smtpSecure,
    smtpUser: stored.smtpUser ?? "",
    smtpPasswordSet: settings.smtpPasswordSet,
    graphTenantId: stored.graphTenantId ?? "",
    graphClientId: stored.graphClientId ?? "",
    graphClientSecretSet: settings.graphClientSecretSet,
    graphSender: stored.graphSender ?? "",
    storageEndpoint: settings.storageEndpoint,
    storageRegion: settings.storageRegion,
    storageBucket: settings.storageBucket,
    storageAccessKey: settings.storageAccessKey,
    storagePathStyle: settings.storagePathStyle,
    storageSecretSet: settings.storageSecretSet,
    emailSendEnabled: settings.emailSendEnabled,
    totalSponsors: settings.totalSponsors,
  };
}

export const emailTemplatesBody = z.object({
  templates: z.record(z.enum(emailTemplateKeys), emailTemplateCopySchema),
});

export function nextEmailTemplates(current: StoredSettings, input: z.infer<typeof emailTemplatesBody>): Prisma.InputJsonValue {
  const next: EmailTemplateOverrides = { ...(current.emailTemplates ?? {}) };
  for (const [key, value] of Object.entries(input.templates) as [EmailTemplateKey, z.infer<typeof emailTemplateCopySchema>][]) {
    const cleaned = {
      subject: value.subject?.trim() || undefined,
      title: value.title?.trim() || undefined,
      body: value.body?.trim() || undefined,
      actionLabel: value.actionLabel?.trim() || undefined,
    };
    if (!cleaned.subject && !cleaned.title && !cleaned.body && !cleaned.actionLabel) {
      delete next[key];
      continue;
    }
    next[key] = cleaned;
  }
  return {
    ...current,
    emailTemplates: next,
  };
}

export function nextStored(current: StoredSettings, input: z.infer<typeof settingsBody>): Prisma.InputJsonValue {
  let smtpPasswordEnc = current.smtpPasswordEnc ?? "";
  if (input.clearSmtpPassword) smtpPasswordEnc = "";
  else if (input.smtpPassword) smtpPasswordEnc = encryptString(input.smtpPassword);
  let graphClientSecretEnc = current.graphClientSecretEnc ?? "";
  if (input.clearGraphClientSecret) graphClientSecretEnc = "";
  else if (input.graphClientSecret) graphClientSecretEnc = encryptString(input.graphClientSecret);
  const railway = railwayStorageEnv();
  let storageSecretEnc = current.storageSecretEnc ?? "";
  if (input.clearStorageSecret) storageSecretEnc = "";
  else if (input.storageSecret) storageSecretEnc = encryptString(input.storageSecret);
  else if (!storageSecretEnc && railway.secret) storageSecretEnc = encryptString(railway.secret);
  return {
    sessionTtlHours: input.sessionTtlHours,
    invitationTtlHours: input.invitationTtlHours,
    maxUploadMb: input.maxUploadMb,
    importMaxRows: input.importMaxRows,
    emailFromName: input.emailFromName,
    emailFromAddress: input.emailFromAddress,
    mailMethod: input.mailMethod,
    smtpHost: input.smtpHost,
    smtpPort: input.smtpPort,
    smtpSecure: input.smtpSecure,
    smtpUser: input.smtpUser,
    smtpPasswordEnc,
    graphTenantId: input.graphTenantId,
    graphClientId: input.graphClientId,
    graphClientSecretEnc,
    graphSender: input.graphSender,
    storageEndpoint: input.storageEndpoint || railway.endpoint,
    storageRegion: input.storageRegion || railway.region || (input.storageEndpoint || railway.endpoint ? "auto" : ""),
    storageBucket: input.storageBucket || railway.bucket,
    storageAccessKey: input.storageAccessKey || railway.accessKey,
    storageSecretEnc,
    storagePathStyle: input.storagePathStyle,
    emailSendEnabled: input.emailSendEnabled ?? current.emailSendEnabled ?? true,
    totalSponsors: input.totalSponsors,
    emailTemplates: current.emailTemplates ?? {},
  };
}

export const emailSendingBody = z.object({
  enabled: z.boolean(),
});

export const EMAIL_HOLD_UNTIL = new Date("2099-01-01T00:00:00.000Z");
/** Gap between each bulk/invitation email (6.2 seconds). */
export const EMAIL_SEND_INTERVAL_MS = 6_200;
export const EMAIL_PER_MINUTE = Math.floor(60_000 / EMAIL_SEND_INTERVAL_MS);

export function nextEmailSending(current: StoredSettings, enabled: boolean): Prisma.InputJsonValue {
  return {
    ...current,
    emailSendEnabled: enabled,
  };
}
