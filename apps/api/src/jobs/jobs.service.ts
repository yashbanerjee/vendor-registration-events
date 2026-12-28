import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { formatBrandName } from "@vmp/shared";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import nodemailer from "nodemailer";
import { env } from "../config/env";
import { decryptString, encryptString } from "../common/crypto";
import { AuditService } from "../audit/audit.service";
import { scanBuffer } from "../documents/scan";
import { EMAIL_HOLD_UNTIL, EMAIL_SEND_INTERVAL_MS, effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { catalogKeyFor, composeEmailTemplate } from "./email-catalog";
import { EMAIL_LOGO_PATH, publicActionUrl, publicAssetUrl, renderEmail, type EmailAudience } from "./email-templates";
import { beginMailSend, mailSendIntervalMs } from "./mail-pace";
import { GraphMailError, type GraphAttachment, graphFailureMessage, graphMailFromSettings, sendGraphMail } from "./graph-mail";
import { MailDeliveryError, addressIn, batchFailureKind, deliveryRoutes, senderIdentity, transactionalHeaders, type SmtpEndpoint } from "./mail-route";
import { smtpTransportOptions } from "./smtp-options";
import { StorageService } from "../storage/storage.service";

export type OutboxPayload = Record<string, unknown>;

@Injectable()
export class OutboxService {
  constructor(@Inject(TenantService) private readonly tenant: TenantService) {}

  async enqueue(tx: Tx, input: {
    organizationId: string;
    type: string;
    idempotencyKey: string;
    payload: OutboxPayload;
    availableAt?: Date;
  }) {
    const existing = await tx.outboxEvent.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (existing) return existing;
    return tx.outboxEvent.create({
      data: {
        organizationId: input.organizationId,
        type: input.type,
        idempotencyKey: input.idempotencyKey,
        payloadEnc: encryptString(JSON.stringify(input.payload)),
        availableAt: input.availableAt ?? new Date(),
      },
    });
  }
}

type Claimed = {
  id: string;
  organizationId: string;
  type: string;
  payloadEnc: string;
  attempts: number;
  idempotencyKey: string;
};

@Injectable()
export class OutboxProcessor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxProcessor.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private queue: Queue | null = null;
  private worker: Worker | null = null;
  private connection: IORedis | null = null;
  private workerConnection: IORedis | null = null;
  private readonly transports = new Map<string, nodemailer.Transporter>();
  private readonly mailIntervals = new Map<string, { interval: number; expires: number }>();
  /** Earliest time another real SMTP message may start. */
  private paceNextAt = 0;
  private paceLoaded = false;

  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  onModuleInit() {
    const config = env();
    const relay = (config.PROCESS_ROLE === "worker" && config.JOBS_MODE === "queue") || (config.PROCESS_ROLE === "api" && config.JOBS_MODE === "inline");
    if (!relay) return;
    if (config.JOBS_MODE === "queue") {
      this.connection = new IORedis(config.REDIS_URL, { maxRetriesPerRequest: null });
      this.queue = new Queue("portal-outbox", { connection: this.connection });
      if (config.PROCESS_ROLE === "worker") {
        this.workerConnection = new IORedis(config.REDIS_URL, { maxRetriesPerRequest: null });
        this.worker = new Worker("portal-outbox", async (job) => this.handleById(String(job.data.id)), {
          connection: this.workerConnection,
          concurrency: 4,
        });
      }
    }
    this.timer = setInterval(() => void this.flush(), 1000);
    this.timer.unref?.();
  }

  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    await this.worker?.close();
    await this.queue?.close();
    await this.connection?.quit();
    await this.workerConnection?.quit();
    await Promise.all([...this.transports.values()].map((transport) => transport.close()));
    this.transports.clear();
  }

  async flush(limit = 40) {
    if (this.running) {
      // Another tick is mid-flight; wait once so callers that just enqueued mail still get a turn.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 75);
        timer.unref?.();
      });
      if (this.running) return;
    }
    this.running = true;
    try {
      await this.reclaimStuck();
      await this.ensurePace();
      for (let index = 0; index < limit; index += 1) {
        const claimed = await this.claim(false);
        if (!claimed) break;
        await this.enqueueOrDispatch(claimed);
      }
      await this.dispatchDueMail(limit);
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : "Outbox flush failed.";
      this.logger.error(`Outbox flush failed: ${message}`);
    } finally {
      this.running = false;
    }
  }

  /**
   * Holds a test message until the shared mailbox slot is free, then reserves
   * that slot so a queued batch does not send in the same moment.
   */
  async reserveMailSlot(host: string) {
    const interval = mailSendIntervalMs(host, this.configuredInterval());
    if (interval <= 0) return;
    await this.ensurePace();
    const now = Date.now();
    const startAt = Math.max(now, this.paceNextAt);
    this.paceNextAt = startAt + interval;
    const waitMs = startAt - now;
    if (waitMs <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      timer.unref?.();
    });
  }

  async retry(organizationId: string, id: string) {
    const updated = await this.tenant.transaction(organizationId, async (tx) => {
      const event = await tx.outboxEvent.findFirst({ where: { id, organizationId, status: "FAILED" } });
      if (!event) return null;
      return tx.outboxEvent.update({
        where: { id },
        data: { status: "PENDING", attempts: 0, availableAt: new Date(), lastError: "" },
      });
    });
    if (!updated) return null;
    await this.flush(10);
    return updated;
  }

  private async claim(emailOnly: boolean): Promise<Claimed | null> {
    return this.tenant.unscoped(async (tx) => {
      const rows = emailOnly
        ? await tx.$queryRaw<Claimed[]>`
            UPDATE outbox_events
            SET status = 'PROCESSING', available_at = NOW()
            WHERE id = (
              SELECT id FROM outbox_events
              WHERE status = 'PENDING' AND available_at <= NOW() AND type LIKE 'email.%'
              ORDER BY created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING id, organization_id AS "organizationId", type, payload_enc AS "payloadEnc", attempts, idempotency_key AS "idempotencyKey"
          `
        : await tx.$queryRaw<Claimed[]>`
            UPDATE outbox_events
            SET status = 'PROCESSING', available_at = NOW()
            WHERE id = (
              SELECT id FROM outbox_events
              WHERE status = 'PENDING' AND available_at <= NOW() AND type NOT LIKE 'email.%'
              ORDER BY created_at
              FOR UPDATE SKIP LOCKED
              LIMIT 1
            )
            RETURNING id, organization_id AS "organizationId", type, payload_enc AS "payloadEnc", attempts, idempotency_key AS "idempotencyKey"
          `;
      return rows[0] ?? null;
    });
  }

  private configuredInterval() {
    const config = env();
    if (config.NODE_ENV === "test") return 0;
    return Math.max(config.SMTP_MIN_INTERVAL_MS, EMAIL_SEND_INTERVAL_MS);
  }

  async releaseHeldEmails(organizationId: string) {
    const held = await this.tenant.transaction(organizationId, (tx) =>
      tx.outboxEvent.findMany({
        where: {
          organizationId,
          status: "PENDING",
          type: { startsWith: "email." },
          availableAt: { gte: EMAIL_HOLD_UNTIL },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      }),
    );
    if (!held.length) return { released: 0 };
    const interval = this.configuredInterval() || EMAIL_SEND_INTERVAL_MS;
    const start = Date.now();
    await this.tenant.transaction(organizationId, async (tx) => {
      for (const [index, row] of held.entries()) {
        await tx.outboxEvent.update({
          where: { id: row.id },
          data: { availableAt: new Date(start + index * interval), lastError: "" },
        });
      }
    });
    this.paceNextAt = Math.max(this.paceNextAt, start);
    this.paceLoaded = true;
    if (env().JOBS_MODE === "inline") await this.flush(20);
    return { released: held.length };
  }

  async countHeldEmails(organizationId: string) {
    return this.tenant.transaction(organizationId, (tx) =>
      tx.outboxEvent.count({
        where: {
          organizationId,
          status: "PENDING",
          type: { startsWith: "email." },
          availableAt: { gte: EMAIL_HOLD_UNTIL },
        },
      }),
    );
  }

  private async ensurePace() {
    if (this.paceLoaded) return;
    this.paceLoaded = true;
    const rows = await this.tenant.unscoped((tx) => tx.$queryRaw<{ publishedAt: Date | null }[]>`
      SELECT published_at AS "publishedAt"
      FROM outbox_events
      WHERE status = 'PUBLISHED' AND type LIKE 'email.%' AND published_at IS NOT NULL
      ORDER BY published_at DESC
      LIMIT 1
    `);
    const publishedAt = rows[0]?.publishedAt;
    if (!publishedAt) return;
    const nextAt = new Date(publishedAt).getTime() + this.configuredInterval();
    if (nextAt > this.paceNextAt) this.paceNextAt = nextAt;
  }

  private async dispatchDueMail(limit: number) {
    let sent = 0;
    while (sent < limit) {
      const claimed = await this.claim(true);
      if (!claimed) return;
      if (!(await this.emailSendingAllowed(claimed.organizationId, claimed.type))) {
        await this.deferMail(claimed.id, EMAIL_HOLD_UNTIL.getTime());
        continue;
      }
      const interval = await this.intervalFor(claimed.organizationId);
      const decision = beginMailSend({ nextAt: this.paceNextAt }, Date.now(), interval);
      this.paceNextAt = decision.pace.nextAt;
      if (decision.action === "wait") {
        await this.deferMail(claimed.id, decision.availableAt);
        const parked = await this.parkDueMail(decision.availableAt);
        this.logMailQueue(parked + 1);
        return;
      }
      await this.enqueueOrDispatch(claimed);
      sent += 1;
      if (interval > 0) {
        const parked = await this.parkDueMail(decision.pace.nextAt);
        this.logMailQueue(parked);
        return;
      }
    }
  }

  private logMailQueue(waiting: number) {
    if (waiting <= 0) return;
    const intervalMs = this.configuredInterval();
    const seconds = Math.max(0.1, Math.round((intervalMs / 1000) * 10) / 10);
    const perMinute = Math.max(1, Math.floor(60_000 / Math.max(intervalMs, 1)));
    this.logger.log(`Queued ${waiting} email(s). One message is sent every ${seconds} seconds (max ${perMinute} per minute).`);
  }

  private async emailSendingAllowed(organizationId: string, type: string) {
    if (!type.startsWith("email.")) return true;
    if (type === "email.test" || type === "email.error-alert" || type === "email.password-reset" || type === "email.self-registration") return true;
    const organization = await this.tenant.transaction(organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } }),
    );
    return effectiveSettings(parseStored(organization?.settings)).emailSendEnabled;
  }

  private async intervalFor(organizationId: string) {
    const cached = this.mailIntervals.get(organizationId);
    if (cached && cached.expires > Date.now()) return cached.interval;
    const organization = await this.tenant.transaction(organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } }),
    );
    const mail = effectiveSettings(parseStored(organization?.settings));
    const base = this.configuredInterval();
    // Microsoft Graph and real SMTP both wait 6.2s between messages; only local/json skip pacing.
    const interval = mail.mailMethod === "microsoft_graph"
      ? base
      : mailSendIntervalMs(mail.smtpHost, base);
    this.mailIntervals.set(organizationId, { interval, expires: Date.now() + 60_000 });
    return interval;
  }

  private async deferMail(id: string, availableAt: number) {
    await this.tenant.unscoped((tx) =>
      tx.outboxEvent.update({
        where: { id },
        data: { status: "PENDING", availableAt: new Date(availableAt) },
      }),
    );
  }

  private async parkDueMail(availableAt: number) {
    const when = new Date(availableAt);
    const count = await this.tenant.unscoped((tx) => tx.$executeRaw`
      UPDATE outbox_events
      SET available_at = ${when}
      WHERE status = 'PENDING' AND type LIKE 'email.%' AND available_at <= NOW()
    `);
    return Number(count);
  }

  private async enqueueOrDispatch(claimed: Claimed) {
    if (env().JOBS_MODE === "queue" && this.queue) {
      await this.queue.add("dispatch", { id: claimed.id }, {
        jobId: claimed.id,
        attempts: 8,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: 1000,
        removeOnFail: 1000,
      });
      return;
    }
    await this.dispatchClaim(claimed);
  }

  private async reclaimStuck() {
    await this.tenant.unscoped((tx) => tx.$executeRaw`
      UPDATE outbox_events
      SET status = 'PENDING'
      WHERE status = 'PROCESSING' AND available_at < NOW() - INTERVAL '2 minutes'
    `);
  }

  private async handleById(id: string) {
    const event = await this.tenant.unscoped((tx) => tx.outboxEvent.findUnique({ where: { id } }));
    if (!event || event.status === "PUBLISHED") return;
    await this.dispatchClaim({
      id: event.id,
      organizationId: event.organizationId,
      type: event.type,
      payloadEnc: event.payloadEnc,
      attempts: event.attempts,
      idempotencyKey: event.idempotencyKey,
    });
  }

  private async dispatchClaim(claimed: Claimed) {
    try {
      const payload = JSON.parse(decryptString(claimed.payloadEnc)) as OutboxPayload;
      if (claimed.type.startsWith("email.")) await this.sendEmail(claimed.organizationId, payload, claimed.attempts + 1);
      else if (claimed.type === "document.scan") await this.scanDocument(claimed.organizationId, payload);
      else throw new Error(`Unknown outbox type ${claimed.type}`);
      await this.tenant.unscoped((tx) =>
        tx.outboxEvent.update({
          where: { id: claimed.id },
          data: { status: "PUBLISHED", publishedAt: new Date(), lastError: "" },
        }),
      );
    } catch (error) {
      const attempts = claimed.attempts + 1;
      const permanent = error instanceof MailDeliveryError && error.kind === "permanent";
      const exhausted = permanent || attempts >= 8;
      const delay = Math.min(60_000 * 2 ** attempts, 15 * 60_000);
      const message = error instanceof Error ? error.message.slice(0, 500) : "Background job failed.";
      this.logger.warn(`Outbox ${claimed.type} failed: ${message}`);
      await this.tenant.unscoped((tx) =>
        tx.outboxEvent.update({
          where: { id: claimed.id },
          data: {
            status: exhausted ? "FAILED" : "PENDING",
            attempts,
            availableAt: new Date(Date.now() + delay),
            lastError: message,
          },
        }),
      );
      // Only Bull workers should rethrow so the queue retries. API inline / kick paths must not crash the request.
      if (env().JOBS_MODE === "queue" && this.worker) throw error;
    }
  }

  private async sendEmail(organizationId: string, payload: OutboxPayload, attempt: number) {
    const to = String(payload.to ?? "");
    const cc = Array.isArray(payload.cc)
      ? [...new Set(payload.cc.flatMap((item) => {
        if (typeof item !== "string") return [];
        const address = item.trim().toLowerCase();
        return address && address !== to.trim().toLowerCase() && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) ? [address] : [];
      }))]
      : [];
    const subject = String(payload.subject ?? "");
    const text = String(payload.text ?? "");
    const template = String(payload.template ?? "generic");
    const idempotencyKey = String(payload.idempotencyKey ?? "");
    const userId = typeof payload.userId === "string" ? payload.userId : null;
    if (!to || !idempotencyKey) throw new Error("Email payload is incomplete.");

    const existing = await this.tenant.transaction(organizationId, async (tx) => {
      const found = await tx.emailMessage.findUnique({ where: { idempotencyKey } });
      if (found && (found.status === "SENT" || found.status === "DELIVERED")) return found;
      if (found) return found;
      const created = await tx.emailMessage.create({
        data: {
          organizationId,
          toAddress: to,
          template,
          subject,
          status: "QUEUED",
          idempotencyKey,
        },
      });
      if (userId) {
        await tx.notification.create({
          data: {
            organizationId,
            userId,
            title: String(payload.title ?? subject),
            body: text.slice(0, 500),
            link: String(payload.link ?? ""),
          },
        });
      }
      return created;
    });
    if (existing.status === "SENT" || existing.status === "DELIVERED") return;

    const organization = await this.tenant.transaction(organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: organizationId }, select: { name: true, settings: true } }),
    );
    const mail = effectiveSettings(parseStored(organization?.settings));
    const audience: EmailAudience = payload.audience === "admin" ? "admin" : "vendor";
    const vars = payload.vars && typeof payload.vars === "object" && !Array.isArray(payload.vars)
      ? payload.vars as Record<string, string | number | undefined | null>
      : null;
    const catalogKey = catalogKeyFor(template, audience);
    const composed = catalogKey && vars
      ? composeEmailTemplate(catalogKey, vars, mail.emailTemplates)
      : null;
    const resolvedSubject = composed?.subject || subject;
    const resolvedTitle = composed?.title || String(payload.title ?? subject);
    const resolvedText = composed?.body || text;
    const actionLabel = composed?.actionLabel || (typeof payload.actionLabel === "string" ? payload.actionLabel : undefined);
    const config = env();
    const actionUrl = publicActionUrl({
      link: String(payload.actionUrl ?? payload.link ?? ""),
      text: resolvedText,
      origin: config.WEB_ORIGIN,
    });
    const logoUrl = publicAssetUrl(config.WEB_ORIGIN, EMAIL_LOGO_PATH);
    const verbatim = payload.verbatim === true;
    const renderedFor = (fromAddress: string) => renderEmail({
      template,
      audience,
      organizationName: formatBrandName(organization?.name) || organization?.name || "iktva",
      title: verbatim ? resolvedTitle : formatBrandName(resolvedTitle) || resolvedTitle,
      body: verbatim ? resolvedText : formatBrandName(resolvedText) || resolvedText,
      actionUrl,
      actionLabel,
      fromAddress,
      logoUrl,
    });
    const files = await this.loadAttachments(organizationId, payload.attachments);
    const failures: unknown[] = [];
    // mailMethod in org settings: microsoft_graph → Graph only; smtp → normal SMTP.
    const graph = graphMailFromSettings(mail);
    if (mail.mailMethod === "microsoft_graph" && !graph) {
      const message = "Microsoft 365 (Graph) is selected but tenant ID, client ID, or client secret is missing.";
      await this.tenant.transaction(organizationId, async (tx) => {
        await tx.emailMessage.update({
          where: { id: existing.id },
          data: { status: "FAILED", attemptCount: { increment: 1 }, lastError: message },
        });
        await tx.emailDeliveryEvent.create({
          data: {
            organizationId,
            emailMessageId: existing.id,
            status: "FAILED",
            source: "graph_error",
            payload: { message, route: "graph" },
          },
        });
      });
      throw new MailDeliveryError(message, [new Error(message)], "permanent");
    }
    if (graph) {
      try {
        const rendered = renderedFor(graph.sender);
        const info = await sendGraphMail(graph, {
          to,
          cc,
          subject: resolvedSubject,
          text: rendered.text,
          html: rendered.html,
          fromName: mail.emailFromName,
          replyTo: mail.emailFromAddress,
          attachments: files,
        });
        await this.tenant.transaction(organizationId, async (tx) => {
          await tx.emailMessage.update({
            where: { id: existing.id },
            data: {
              subject: resolvedSubject,
              status: "SENT",
              providerMessageId: info.providerMessageId,
              attemptCount: { increment: 1 },
              lastError: "",
            },
          });
          await tx.emailDeliveryEvent.create({
            data: {
              organizationId,
              emailMessageId: existing.id,
              status: "SENT",
              source: "graph_accepted",
              payload: { accepted: true, route: "graph" },
            },
          });
        });
        return;
      } catch (error) {
        failures.push(error);
        const message = graphFailureMessage(error).slice(0, 500);
        await this.tenant.transaction(organizationId, async (tx) => {
          await tx.emailDeliveryEvent.create({
            data: {
              organizationId,
              emailMessageId: existing.id,
              status: "FAILED",
              source: "graph_error",
              payload: { message, route: "graph" },
            },
          });
        });
        // Selected method is Graph only — never fall through to SMTP.
        const permanent = !(error instanceof GraphMailError && error.kind === "transient");
        const exhausted = permanent || attempt >= 8;
        await this.tenant.transaction(organizationId, async (tx) => {
          await tx.emailMessage.update({
            where: { id: existing.id },
            data: { status: exhausted ? "FAILED" : "QUEUED", attemptCount: { increment: 1 }, lastError: message },
          });
        });
        throw new MailDeliveryError(message, failures, permanent ? "permanent" : "retryable");
      }
    }

    const primary: SmtpEndpoint = {
      host: mail.smtpHost,
      port: mail.smtpPort,
      secure: mail.smtpSecure,
      user: mail.smtpUser,
      password: mail.smtpPassword,
      from: mail.emailFrom,
    };
    const routes = deliveryRoutes(primary, [
      {
        host: config.SMTP_FALLBACK_HOST,
        port: config.SMTP_FALLBACK_PORT,
        secure: config.SMTP_FALLBACK_SECURE,
        user: config.SMTP_FALLBACK_USER,
        password: config.SMTP_FALLBACK_PASS,
        from: config.SMTP_FALLBACK_FROM || mail.emailFrom,
      },
      {
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        user: config.SMTP_USER,
        password: config.SMTP_PASS,
        from: config.SMTP_FROM,
      },
    ]);
    for (const route of routes) {
      try {
        const identity = senderIdentity({
          fromName: mail.emailFromName,
          fromAddress: addressIn(route.from) || mail.emailFromAddress,
          smtpUser: route.user,
        });
        const rendered = renderedFor(identity.replyTo);
        const info = await this.transportFor(route).sendMail({
          from: identity.from,
          replyTo: identity.replyTo,
          envelope: { from: identity.envelopeFrom, to: [to, ...cc] },
          messageId: identity.messageId,
          to,
          ...(cc.length ? { cc } : {}),
          subject: resolvedSubject,
          text: rendered.text,
          html: rendered.html,
          headers: transactionalHeaders(idempotencyKey),
          ...(files.length ? { attachments: files.map((file) => ({ filename: file.filename, contentType: file.contentType, content: file.content })) } : {}),
        });
        await this.tenant.transaction(organizationId, async (tx) => {
          await tx.emailMessage.update({
            where: { id: existing.id },
            data: {
              subject: resolvedSubject,
              status: "SENT",
              providerMessageId: info.messageId ?? null,
              attemptCount: { increment: 1 },
              lastError: "",
            },
          });
          await tx.emailDeliveryEvent.create({
            data: {
              organizationId,
              emailMessageId: existing.id,
              status: "SENT",
              source: route.name === "fallback" ? "smtp_fallback_accepted" : "smtp_accepted",
              payload: { accepted: true, route: route.name },
            },
          });
        });
        return;
      } catch (error) {
        failures.push(error);
        const message = error instanceof Error ? error.message.slice(0, 500) : "SMTP send failed.";
        await this.tenant.transaction(organizationId, async (tx) => {
          await tx.emailDeliveryEvent.create({
            data: {
              organizationId,
              emailMessageId: existing.id,
              status: "FAILED",
              source: route.name === "fallback" ? "smtp_fallback_error" : "smtp_error",
              payload: { message, route: route.name },
            },
          });
        });
      }
    }
    const kind = batchFailureKind(failures);
    const exhausted = kind === "permanent" || attempt >= 8;
    const lastFailure = failures[failures.length - 1];
    const message = (lastFailure instanceof Error ? lastFailure.message : "SMTP send failed.").slice(0, 500);
    await this.tenant.transaction(organizationId, async (tx) => {
      await tx.emailMessage.update({
        where: { id: existing.id },
        data: { status: exhausted ? "FAILED" : "QUEUED", attemptCount: { increment: 1 }, lastError: message },
      });
    });
    throw new MailDeliveryError(message, failures, kind);
  }

  /** Reads the files an email carries (for example the files a reviewer attached to a correction comment). */
  private async loadAttachments(organizationId: string, raw: unknown): Promise<GraphAttachment[]> {
    if (!Array.isArray(raw)) return [];
    const files: GraphAttachment[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { storageKey?: unknown; filename?: unknown; mimeType?: unknown };
      if (typeof entry.storageKey !== "string" || !entry.storageKey) continue;
      const content = await this.storage.get(organizationId, entry.storageKey);
      files.push({
        filename: typeof entry.filename === "string" && entry.filename ? entry.filename : "attachment",
        contentType: typeof entry.mimeType === "string" && entry.mimeType ? entry.mimeType : "application/octet-stream",
        content,
      });
    }
    return files;
  }

  private transportFor(route: SmtpEndpoint) {
    const key = `${route.host}:${route.port}:${route.user}`;
    const cached = this.transports.get(key);
    if (cached) return cached;
    const transport = route.host === "json"
      ? nodemailer.createTransport({ jsonTransport: true })
      : nodemailer.createTransport({
          pool: true,
          // Office 365 / remote hosts: STARTTLS is required before credentials, TLS 1.2 or newer.
          ...smtpTransportOptions({
            host: route.host,
            port: route.port,
            secure: route.secure,
            user: route.user,
            password: route.password,
            name: senderIdentity({ fromName: "", fromAddress: route.from, smtpUser: route.user }).domain,
          }),
          maxConnections: 1,
          maxMessages: 100,
        });
    this.transports.set(key, transport);
    return transport;
  }

  private async scanDocument(organizationId: string, payload: OutboxPayload) {
    const documentId = String(payload.documentId ?? "");
    const versionId = String(payload.versionId ?? "");
    const record = await this.tenant.transaction(organizationId, async (tx) => {
      const version = await tx.documentVersion.findFirst({
        where: { id: versionId, organizationId, documentId },
        include: { document: true },
      });
      return version;
    });
    if (!record) throw new Error("Document version was not found.");
    if (record.document.status === "AVAILABLE" || record.document.status === "REJECTED") return;
    const bytes = await this.storage.get(organizationId, record.storageKey);
    const config = env();
    const result = await scanBuffer(bytes, record.filename, record.mimeType, {
      host: config.CLAMAV_HOST,
      port: config.CLAMAV_PORT,
    });
    await this.tenant.transaction(organizationId, async (tx) => {
      await tx.documentVersion.update({
        where: { id: versionId },
        data: { scanStatus: result.clean ? "clean" : "rejected", scanDetails: result.details },
      });
      await tx.document.update({
        where: { id: documentId },
        data: { status: result.clean ? "AVAILABLE" : "REJECTED" },
      });
      await this.audit.record(tx, {
        organizationId,
        action: result.clean ? "document.scanned" : "document.rejected",
        resourceType: "document",
        resourceId: documentId,
        vendorId: record.document.vendorId,
        newValue: { scanStatus: result.clean ? "clean" : "rejected" },
      });
    });
  }
}
