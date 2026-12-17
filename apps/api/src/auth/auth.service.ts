import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { Algorithm, hash as argonHash, verify as argonVerify } from "@node-rs/argon2";
import * as OTPAuth from "otpauth";
import type { Request, Response } from "express";
import { z } from "zod";
import { formSchemaDefinition, passwordSchema } from "@vmp/shared";
import {
  findStandConflicts,
  flattenedDetails,
  loadStandOptions,
  normalizeStands,
  replaceVendorStands,
  standComplete,
  standTakenMessage,
  type StandConflict,
  type StandSponsor,
  type VendorStandRow,
} from "../common/vendor-details";
import { env } from "../config/env";
import type { AuthContext } from "../common/auth";
import { decryptString, encryptString, randomReference, randomToken, sha256 } from "../common/crypto";
import { assertRateLimit } from "../common/http";
import { AuditService } from "../audit/audit.service";
import { composeEmailTemplate } from "../jobs/email-catalog";
import { EMAIL_BRAND_NAME } from "../jobs/email-templates";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";

const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
});

const acceptSchema = z.object({
  token: z.string().min(20),
  password: z.string().min(1).max(200),
  name: z.string().min(2).max(200),
});

const resetSchema = z.object({
  token: z.string().min(20),
  password: passwordSchema,
});

const registerPasswordSchema = z
  .string()
  .min(7, "Password must be more than 6 characters.")
  .max(200);

const registerSchema = z
  .object({
    token: z.string().min(20),
    email: z.string().trim().email().max(320),
    name: z.string().trim().min(2, "Enter your name.").max(200),
    companyName: z.string().trim().min(2, "Enter your company name.").max(200),
    stands: z
      .array(
        z.object({
          standNumber: z.string().trim().min(1, "Choose your stand number.").max(100),
          sponsorCompanyName: z.string().trim().min(2, "Enter the sponsor / exhibitor company name.").max(200),
        }),
      )
      .min(1, "Add at least one stand.")
      .max(20)
      .optional(),
    standNumber: z.string().trim().max(100).optional(),
    sponsorCompanyName: z.string().trim().max(200).optional(),
    phone: z
      .string()
      .trim()
      .min(7, "Enter a mobile number.")
      .max(40)
      .refine((value) => value.replace(/\D/g, "").length >= 7, "Enter a valid mobile number."),
    password: registerPasswordSchema,
    confirmPassword: z.string().min(1, "Confirm your password."),
  })
  .superRefine((value, ctx) => {
    if (value.password !== value.confirmPassword) {
      ctx.addIssue({
        code: "custom",
        path: ["confirmPassword"],
        message: "Password and confirm password must be the same.",
      });
    }
    const stands = value.stands?.length
      ? value.stands
      : value.standNumber || value.sponsorCompanyName
        ? [{ standNumber: value.standNumber ?? "", sponsorCompanyName: value.sponsorCompanyName ?? "" }]
        : [];
    if (!stands.length || !stands.every(standComplete)) {
      ctx.addIssue({
        code: "custom",
        path: ["stands"],
        message: "Add at least one stand with a sponsor / exhibitor company name.",
      });
    }
  });

@Injectable()
export class AuthService {
  private dummyHash: Promise<string> | null = null;

  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
  ) {}

  async authenticate(rawToken: string): Promise<AuthContext | null> {
    const tokenHash = sha256(rawToken);
    return this.tenant.unscoped(async (tx) => {
      const session = await tx.session.findUnique({
        where: { tokenHash },
        include: {
          user: {
            include: {
              roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } },
            },
          },
        },
      });
      if (!session || session.revokedAt || session.expiresAt.getTime() < Date.now()) return null;
      if (session.user.status !== "ACTIVE") return null;
      if (await vendorAccessRetired(tx, session.user.vendorId)) return null;
      const roles = session.user.roles.map((entry) => entry.role.name);
      const permissions = [
        ...new Set(session.user.roles.flatMap((entry) => entry.role.permissions.map((item) => item.permission.key))),
      ];
      return {
        id: session.user.id,
        organizationId: session.user.organizationId,
        email: session.user.email,
        name: session.user.name,
        vendorId: session.user.vendorId,
        roles,
        permissions,
        sessionId: session.id,
        csrfHash: session.csrfHash,
        mustChangePassword: session.user.mustChangePassword,
      };
    });
  }

  async login(body: unknown, request: Request, response: Response) {
    assertRateLimit(`login:${request.ip}`, 10, 15 * 60 * 1000);
    const input = loginSchema.parse(body);
    const email = input.email.toLowerCase();
    const user = await this.tenant.unscoped((tx) =>
      tx.user.findUnique({
        where: { email },
        include: { mfa: true },
      }),
    );
    const passwordHash = user?.passwordHash ?? (await this.placeholderHash());
    const valid = await argonVerify(passwordHash, input.password).catch(() => false);
    const retired = await this.tenant.unscoped((tx) => vendorAccessRetired(tx, user?.vendorId));
    if (!user || !user.passwordHash || !valid || user.status !== "ACTIVE" || retired) {
      throw new UnauthorizedException("The email or password is incorrect.");
    }
    if (user.mfaEnabled && user.mfa?.confirmedAt) {
      const mfaToken = randomToken();
      await this.tenant.unscoped((tx) =>
        tx.mfaChallenge.create({
          data: {
            userId: user.id,
            tokenHash: sha256(mfaToken),
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
          },
        }),
      );
      return { data: { mfaRequired: true, mfaToken } };
    }
    await this.createSession(user.id, request, response);
    return { data: { mfaRequired: false } };
  }

  async verifyMfa(body: unknown, request: Request, response: Response) {
    const input = z.object({ mfaToken: z.string().min(20), code: z.string().regex(/^\d{6}$/) }).parse(body);
    const challenge = await this.tenant.unscoped((tx) =>
      tx.mfaChallenge.findUnique({
        where: { tokenHash: sha256(input.mfaToken) },
        include: { user: { include: { mfa: true } } },
      }),
    );
    if (!challenge || challenge.expiresAt.getTime() < Date.now() || !challenge.user.mfa) {
      throw new UnauthorizedException("The verification challenge has expired.");
    }
    const secret = OTPAuth.Secret.fromBase32(decryptString(challenge.user.mfa.secretEnc));
    const totp = new OTPAuth.TOTP({ secret, digits: 6, period: 30, algorithm: "SHA1" });
    const delta = totp.validate({ token: input.code, window: 1 });
    if (delta === null) throw new UnauthorizedException("The authentication code is incorrect.");
    await this.tenant.unscoped((tx) => tx.mfaChallenge.delete({ where: { id: challenge.id } }));
    await this.createSession(challenge.userId, request, response);
    return { data: { mfaRequired: false } };
  }

  async logout(user: AuthContext | undefined, response: Response) {
    if (user) {
      await this.tenant.unscoped((tx) =>
        tx.session.updateMany({ where: { id: user.sessionId, revokedAt: null }, data: { revokedAt: new Date() } }),
      );
    }
    response.clearCookie("sid", this.sessionCookie(true));
    response.clearCookie("csrf", this.sessionCookie(false));
    return { data: { signedOut: true } };
  }

  async changePassword(user: AuthContext, body: unknown) {
    const input = z
      .object({
        currentPassword: z.string().min(1).max(200),
        password: passwordSchema,
      })
      .parse(body);
    if (input.password === input.currentPassword) {
      throw new ConflictException("Choose a password that is different from the temporary password.");
    }
    const account = await this.tenant.transaction(user.organizationId, (tx) => tx.user.findUnique({ where: { id: user.id } }));
    if (!account?.passwordHash) throw new UnauthorizedException("The current password is incorrect.");
    const valid = await argonVerify(account.passwordHash, input.currentPassword).catch(() => false);
    if (!valid) throw new UnauthorizedException("The current password is incorrect.");
    const passwordHash = await argonHash(input.password, argonOptions);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      await tx.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, status: "ACTIVE" } });
      if (user.vendorId) {
        await tx.vendor.updateMany({ where: { id: user.vendorId, organizationId: user.organizationId, status: "INVITED" }, data: { status: "ACTIVE" } });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "password.changed",
        resourceType: "user",
        resourceId: user.id,
      });
    });
    return { data: { changed: true } };
  }

  me(user: AuthContext) {
    return {
      data: {
        id: user.id,
        organizationId: user.organizationId,
        email: user.email,
        name: user.name,
        vendorId: user.vendorId,
        roles: user.roles,
        permissions: user.permissions,
        mustChangePassword: user.mustChangePassword,
      },
    };
  }

  async acceptInvitation(body: unknown, request: Request, response: Response) {
    const input = acceptSchema.parse(body);
    const tokenHash = sha256(input.token);
    const result = await this.tenant.unscoped(async (tx) => {
      const invitation = await tx.invitation.findUnique({ where: { tokenHash } });
      if (!invitation || invitation.usedAt || invitation.revokedAt || invitation.expiresAt.getTime() < Date.now()) {
        throw new NotFoundException("This invitation is invalid or has expired.");
      }
      if (!invitation.vendorId) throw new NotFoundException("This invitation is invalid or has expired.");
      const vendor = await tx.vendor.findUnique({ where: { id: invitation.vendorId } });
      if (!vendor || vendor.archivedAt) throw new NotFoundException("This invitation is invalid or has expired.");
      const email = invitation.email.toLowerCase();
      let user = await tx.user.findUnique({ where: { email } });
      const passwordHash = await argonHash(input.password, argonOptions);
      const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
      if (!vendorRole) throw new ConflictException("Vendor access is not configured.");
      const replaceRetired = await vendorAccessRetired(tx, user?.vendorId);
      if (user?.passwordHash && !replaceRetired) {
        throw new ConflictException("This account already has a password. Open the invitation to sign in.");
      }
      if (!user) {
        user = await tx.user.create({
          data: {
            organizationId: invitation.organizationId,
            email,
            name: input.name,
            passwordHash,
            status: "ACTIVE",
            vendorId: vendor.id,
            roles: { create: { roleId: vendorRole.id } },
          },
        });
      } else {
        if (user.organizationId !== invitation.organizationId) {
          throw new ConflictException("This email is already used in another organization.");
        }
        if (replaceRetired) {
          await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } });
        }
        user = await tx.user.update({
          where: { id: user.id },
          data: {
            name: input.name,
            passwordHash,
            status: "ACTIVE",
            vendorId: vendor.id,
            mustChangePassword: false,
          },
        });
        await tx.userRole.upsert({
          where: { userId_roleId: { userId: user.id, roleId: vendorRole.id } },
          update: {},
          create: { userId: user.id, roleId: vendorRole.id },
        });
      }
      await tx.vendor.update({ where: { id: vendor.id }, data: { status: "ACTIVE" } });
      await tx.invitation.update({ where: { id: invitation.id }, data: { usedAt: new Date(), userId: user.id } });
      if (invitation.assignmentId) {
        const assignment = await tx.formAssignment.findUnique({ where: { id: invitation.assignmentId } });
        if (assignment?.status === "INVITED") {
          await tx.formAssignment.update({ where: { id: assignment.id }, data: { status: "IN_PROGRESS", lockVersion: { increment: 1 } } });
        }
      }
      await this.audit.record(tx, {
        organizationId: invitation.organizationId,
        actorId: user.id,
        actorRole: "VENDOR",
        action: "invitation.accepted",
        resourceType: "invitation",
        resourceId: invitation.id,
        vendorId: vendor.id,
      });
      return { user, assignmentId: invitation.assignmentId };
    });
    await this.createSession(result.user.id, request, response);
    return { data: { accepted: true, assignmentId: result.assignmentId } };
  }

  async previewInvitation(body: unknown) {
    const input = z.object({ token: z.string().min(20) }).parse(body);
    return this.tenant.unscoped(async (tx) => {
      const invitation = await this.findOpenInvitation(tx, input.token);
      const user = await tx.user.findUnique({ where: { email: invitation.email.toLowerCase() } });
      const vendor = invitation.vendorId ? await tx.vendor.findUnique({ where: { id: invitation.vendorId } }) : null;
      if (invitation.vendorId && (!vendor || vendor.archivedAt)) throw new NotFoundException("This invitation is invalid or has expired.");
      const replaceRetired = await vendorAccessRetired(tx, user?.vendorId);
      return {
        data: {
          purpose: invitation.purpose,
          email: invitation.email,
          needsPassword: !user?.passwordHash || replaceRetired,
          companyName: vendor?.companyName ?? "",
          assignmentId: invitation.assignmentId,
        },
      };
    });
  }

  async openInvitation(body: unknown, request: Request, response: Response) {
    const input = z.object({ token: z.string().min(20) }).parse(body);
    const opened = await this.tenant.unscoped(async (tx) => {
      const invitation = await this.findOpenInvitation(tx, input.token);
      const account = await tx.user.findUnique({ where: { email: invitation.email.toLowerCase() } });
      if (!account?.passwordHash || await vendorAccessRetired(tx, account.vendorId)) {
        throw new ConflictException({ message: "Create a password to continue.", code: "PASSWORD_REQUIRED" });
      }
      if (account.organizationId !== invitation.organizationId) throw new ConflictException("This invitation cannot be used.");
      await tx.invitation.update({ where: { id: invitation.id }, data: { usedAt: new Date(), userId: account.id } });
      if (invitation.assignmentId) {
        const assignment = await tx.formAssignment.findUnique({ where: { id: invitation.assignmentId } });
        if (assignment?.status === "INVITED") {
          await tx.formAssignment.update({ where: { id: assignment.id }, data: { status: "IN_PROGRESS", lockVersion: { increment: 1 } } });
        }
      }
      await this.audit.record(tx, {
        organizationId: invitation.organizationId,
        actorId: account.id,
        actorRole: "VENDOR",
        action: "invitation.opened",
        resourceType: "invitation",
        resourceId: invitation.id,
        vendorId: invitation.vendorId,
      });
      return { account, assignmentId: invitation.assignmentId };
    });
    await this.createSession(opened.account.id, request, response);
    return { data: { opened: true, assignmentId: opened.assignmentId } };
  }

  async previewRegistrationLink(body: unknown) {
    const input = z.object({ token: z.string().min(20) }).parse(body);
    return this.tenant.unscoped(async (tx) => {
      const link = await this.findOpenRegistrationLink(tx, input.token);
      return {
        data: {
          exhibitionName: link.exhibition.name,
          formName: link.formVersion.template.name,
          formVersion: link.formVersion.versionNumber,
          organizationName: link.organization.name,
          standOptions: await loadStandOptions(tx, link.organizationId, formSchemaDefinition.parse(link.formVersion.schema)),
        },
      };
    });
  }

  async registerViaLink(body: unknown, request: Request, response: Response) {
    assertRateLimit(`register:${request.ip}`, 8, 15 * 60 * 1000);
    const input = registerSchema.parse(body);
    const email = input.email.toLowerCase();
    const contactName = input.name;
    const companyName = input.companyName.trim();
    const accountExists = () =>
      new ConflictException({
        message: "Your account already exists. Please login.",
        code: "ACCOUNT_EXISTS",
      });
    const result = await this.tenant.unscoped(async (tx) => {
      const link = await this.findOpenRegistrationLink(tx, input.token);
      const standOptions = await loadStandOptions(tx, link.organizationId, formSchemaDefinition.parse(link.formVersion.schema));
      const stands = normalizeStands(
        input.stands?.length
          ? input.stands
          : [{ standNumber: input.standNumber ?? "", sponsorCompanyName: input.sponsorCompanyName ?? "" }],
      );
      if (!stands.length || !stands.every(standComplete)) {
        throw new BadRequestException("Add at least one stand with a sponsor / exhibitor company name.");
      }
      for (const stand of stands) {
        if (standOptions.length && !standOptions.includes(stand.standNumber)) {
          throw new BadRequestException(`Choose a stand number from the list (${stand.standNumber}).`);
        }
      }
      const conflicts = await findStandConflicts(
        tx,
        link.organizationId,
        stands.map((stand) => stand.standNumber),
      );
      if (conflicts.length) {
        return {
          kind: "stand_taken" as const,
          organizationId: link.organizationId,
          exhibitionName: link.exhibition.name,
          formName: link.formVersion.template.name,
          stands,
          conflicts,
        };
      }
      const flat = flattenedDetails({ stands });
      const existingUser = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
      if (existingUser) throw accountExists();
      const existingVendor = await tx.vendor.findFirst({
        where: { organizationId: link.organizationId, archivedAt: null, email: { equals: email, mode: "insensitive" } },
      });
      if (existingVendor) throw accountExists();
      const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
      if (!vendorRole) throw new ConflictException("Vendor access is not configured.");
      const passwordHash = await argonHash(input.password, argonOptions);
      let vendor;
      let user;
      let standRows: VendorStandRow[] = [];
      try {
        vendor = await tx.vendor.create({
          data: {
            organizationId: link.organizationId,
            reference: randomReference(),
            companyName,
            contactName,
            email,
            phone: input.phone,
            standNumber: flat.standNumber,
            sponsorCompanyName: flat.sponsorCompanyName,
            status: "ACTIVE",
            source: "SELF_REGISTERED",
          },
        });
        standRows = await replaceVendorStands(tx, link.organizationId, vendor.id, stands);
        user = await tx.user.create({
          data: {
            organizationId: link.organizationId,
            email,
            name: contactName,
            passwordHash,
            status: "ACTIVE",
            mustChangePassword: false,
            vendorId: vendor.id,
            roles: { create: { roleId: vendorRole.id } },
          },
        });
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "P2002") {
          throw accountExists();
        }
        throw error;
      }
      await tx.vendorExhibition.upsert({
        where: { vendorId_exhibitionId: { vendorId: vendor.id, exhibitionId: link.exhibitionId } },
        update: {},
        create: {
          organizationId: link.organizationId,
          vendorId: vendor.id,
          exhibitionId: link.exhibitionId,
        },
      });
      const deadline = new Date(env().DEFAULT_FORM_DEADLINE);
      const invitedAt = new Date();
      let assignment: { id: string } | null = null;
      for (const stand of standRows) {
        const created = await tx.formAssignment.create({
          data: {
            organizationId: link.organizationId,
            vendorId: vendor.id,
            exhibitionId: link.exhibitionId,
            formVersionId: link.formVersionId,
            vendorStandId: stand.id,
            createdById: user.id,
            deadline,
            status: "IN_PROGRESS",
            // Welcome email is queued below — treat as already notified so admin Mail shows Sent.
            invitationSentAt: invitedAt,
          },
        });
        if (!assignment) assignment = created;
      }
      if (!assignment) throw new ConflictException("Could not create a form for your stand.");
      const origin = env().WEB_ORIGIN.replace(/\/$/, "");
      const formLink = `${origin}/vendor/assignments/${assignment.id}`;
      const portal = `${origin}/vendor`;
      const organization = await tx.organization.findUnique({ where: { id: link.organizationId }, select: { settings: true } });
      const vars = {
        contactName,
        companyName,
        email,
        formName: link.formVersion.template.name,
        exhibitionName: link.exhibition.name,
        link: formLink,
        portal,
      };
      const copy = composeEmailTemplate("self-registration", vars, parseStored(organization?.settings).emailTemplates);
      const idempotencyKey = `self-registration:${vendor.id}:${assignment.id}`;
      await this.outbox.enqueue(tx, {
        organizationId: link.organizationId,
        type: "email.self-registration",
        idempotencyKey,
        payload: {
          to: email,
          userId: user.id,
          template: "self-registration",
          subject: copy.subject,
          title: copy.title,
          text: copy.body,
          actionLabel: copy.actionLabel,
          vars,
          link: `/vendor/assignments/${assignment.id}`,
          actionUrl: formLink,
          audience: "vendor",
          idempotencyKey,
        },
      });
      await this.audit.record(tx, {
        organizationId: link.organizationId,
        actorId: user.id,
        actorRole: "VENDOR",
        action: "vendor.self_registered",
        resourceType: "vendor",
        resourceId: vendor.id,
        vendorId: vendor.id,
        newValue: {
          registrationLinkId: link.id,
          exhibitionId: link.exhibitionId,
          formVersionId: link.formVersionId,
          assignmentId: assignment.id,
        },
      });
      return { kind: "ok" as const, user, assignmentId: assignment.id };
    });

    if (result.kind === "stand_taken") {
      await this.notifyStandClash({
        organizationId: result.organizationId,
        exhibitionName: result.exhibitionName,
        formName: result.formName,
        contactName,
        companyName,
        email,
        phone: input.phone,
        stands: result.stands,
        conflicts: result.conflicts,
      });
      await this.processor.flush(5);
      throw new ConflictException({
        message: standTakenMessage(result.conflicts),
        code: "STAND_TAKEN",
        details: {
          stands: result.conflicts.map((row) => row.standNumber),
        },
      });
    }

    await this.createSession(result.user.id, request, response);
    // Always attempt delivery now. Flush never throws; queue workers still pick up anything left pending.
    await this.processor.flush(5);
    return { data: { registered: true, assignmentId: result.assignmentId } };
  }

  /** Alert organizers when registration is blocked because a stand is already taken. */
  private async notifyStandClash(input: {
    organizationId: string;
    exhibitionName: string;
    formName: string;
    contactName: string;
    companyName: string;
    email: string;
    phone: string;
    stands: StandSponsor[];
    conflicts: StandConflict[];
  }) {
    const stamp = new Date().toISOString().slice(0, 19);
    const standNumbers = [...new Set(input.conflicts.map((row) => row.standNumber))].join(", ");
    const existingContractors = input.conflicts
      .map((row) => `${row.companyName || row.contactName || row.email} (${row.existingStandNumber})`)
      .join("; ");
    const attemptedStands = input.stands
      .map((stand) => `${stand.standNumber}${stand.sponsorCompanyName ? ` — ${stand.sponsorCompanyName}` : ""}`)
      .join("; ");
    const vars = {
      standNumbers,
      existingContractors,
      contactName: input.contactName,
      companyName: input.companyName,
      email: input.email,
      phone: input.phone,
      attemptedStands,
      exhibitionName: input.exhibitionName,
      formName: input.formName,
    };
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const contractorsPath = "/admin/vendors";

    await this.tenant.unscoped(async (tx) => {
      const organization = await tx.organization.findUnique({
        where: { id: input.organizationId },
        select: { settings: true },
      });
      const copy = composeEmailTemplate("stand-clash-admin", vars, parseStored(organization?.settings).emailTemplates);
      const recipients = await tx.user.findMany({
        where: {
          organizationId: input.organizationId,
          status: "ACTIVE",
          vendorId: null,
          OR: [
            { roles: { some: { role: { name: "ORG_ADMIN" } } } },
            { roles: { some: { role: { permissions: { some: { permission: { key: "submissions.review" } } } } } } },
          ],
        },
        select: { id: true, email: true },
      });
      const extras = env()
        .SUBMISSION_NOTIFY_EMAILS.split(",")
        .map((address) => address.trim().toLowerCase())
        .filter(Boolean);
      const seen = new Set<string>();
      const queue: Array<{ email: string; userId?: string }> = [];
      for (const admin of recipients) {
        const key = admin.email.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        queue.push({ email: admin.email, userId: admin.id });
      }
      for (const address of extras) {
        if (seen.has(address)) continue;
        seen.add(address);
        queue.push({ email: address });
      }
      for (const recipient of queue) {
        const idempotencyKey = `stand-clash:${input.organizationId}:${standNumbers}:${input.email}:${stamp}:${recipient.email.toLowerCase()}`;
        await this.outbox.enqueue(tx, {
          organizationId: input.organizationId,
          type: "email.stand-clash",
          idempotencyKey,
          payload: {
            to: recipient.email,
            userId: recipient.userId,
            template: "stand-clash-admin",
            audience: "admin",
            subject: copy.subject,
            title: copy.title,
            text: copy.body,
            actionLabel: copy.actionLabel,
            vars,
            link: contractorsPath,
            actionUrl: `${origin}${contractorsPath}`,
            idempotencyKey,
          },
        });
      }
      await this.audit.record(tx, {
        organizationId: input.organizationId,
        actorId: null,
        actorRole: "SYSTEM",
        action: "vendor.registration_stand_taken",
        resourceType: "vendor",
        resourceId: input.conflicts[0]?.vendorId,
        vendorId: input.conflicts[0]?.vendorId,
        newValue: {
          attemptedEmail: input.email,
          attemptedCompany: input.companyName,
          attemptedName: input.contactName,
          attemptedPhone: input.phone,
          attemptedStands: input.stands,
          conflicts: input.conflicts,
        },
      });
    });
  }

  async forgotPassword(body: unknown) {
    const input = z.object({ email: z.string().trim().email() }).parse(body);
    const email = input.email.toLowerCase();
    const queued = await this.tenant.unscoped(async (tx) => {
      let user = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
      if (!user) {
        const vendor = await tx.vendor.findFirst({
          where: { archivedAt: null, status: { not: "SUSPENDED" }, email: { equals: email, mode: "insensitive" } },
          orderBy: { createdAt: "desc" },
        });
        if (!vendor) return false;
        const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
        if (!vendorRole) return false;
        user = await tx.user.create({
          data: {
            organizationId: vendor.organizationId,
            email: vendor.email.toLowerCase(),
            name: vendor.contactName || vendor.companyName || email,
            status: "ACTIVE",
            vendorId: vendor.id,
            roles: { create: { roleId: vendorRole.id } },
          },
        });
      }
      if (user.status === "DISABLED") return false;
      if (await vendorAccessRetired(tx, user.vendorId)) return false;
      const token = randomToken();
      const invitation = await tx.invitation.create({
        data: {
          organizationId: user.organizationId,
          purpose: "PASSWORD_RESET",
          email: user.email,
          tokenHash: sha256(token),
          userId: user.id,
          vendorId: user.vendorId,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      const link = `${env().WEB_ORIGIN}/reset-password/${token}`;
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { name: true, settings: true } });
      const vars = {
        link,
        userName: user.name || user.email,
        expiryText: "1 hour",
        exhibitionName: EMAIL_BRAND_NAME,
      };
      const copy = composeEmailTemplate("password-reset", vars, parseStored(organization?.settings).emailTemplates);
      await this.outbox.enqueue(tx, {
        organizationId: user.organizationId,
        type: "email.password-reset",
        idempotencyKey: `password-reset:${invitation.id}`,
        payload: {
          to: user.email,
          userId: user.id,
          template: "password-reset",
          subject: copy.subject,
          title: copy.title,
          text: copy.body,
          actionLabel: copy.actionLabel,
          vars,
          link,
          actionUrl: link,
          audience: "vendor",
          idempotencyKey: `password-reset:${invitation.id}`,
        },
      });
      return true;
    });
    if (queued && env().JOBS_MODE === "inline") void this.processor.flush(5);
    return { data: { accepted: true } };
  }

  async resetPassword(body: unknown) {
    const input = resetSchema.parse(body);
    await this.tenant.unscoped(async (tx) => {
      const invitation = await tx.invitation.findUnique({ where: { tokenHash: sha256(input.token) } });
      if (!invitation || invitation.purpose !== "PASSWORD_RESET" || invitation.usedAt || invitation.revokedAt || invitation.expiresAt.getTime() < Date.now() || !invitation.userId) {
        throw new NotFoundException("This reset link is invalid or has expired.");
      }
      await tx.user.update({
        where: { id: invitation.userId },
        data: { passwordHash: await argonHash(input.password, argonOptions), status: "ACTIVE", mustChangePassword: false },
      });
      if (invitation.vendorId) {
        await tx.vendor.updateMany({
          where: { id: invitation.vendorId, status: "INVITED" },
          data: { status: "ACTIVE" },
        });
      }
      await tx.session.updateMany({ where: { userId: invitation.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.invitation.update({ where: { id: invitation.id }, data: { usedAt: new Date() } });
      await this.audit.record(tx, {
        organizationId: invitation.organizationId,
        actorId: invitation.userId,
        action: "password.reset",
        resourceType: "user",
        resourceId: invitation.userId,
      });
    });
    return { data: { reset: true } };
  }

  async setupMfa(user: AuthContext) {
    const secret = new OTPAuth.Secret({ size: 20 });
    const totp = new OTPAuth.TOTP({
      issuer: "iktva",
      label: user.email,
      algorithm: "SHA1",
      digits: 6,
      period: 30,
      secret,
    });
    await this.tenant.transaction(user.organizationId, async (tx) => {
      await tx.mfaSecret.upsert({
        where: { userId: user.id },
        update: { secretEnc: encryptString(secret.base32), confirmedAt: null },
        create: { userId: user.id, secretEnc: encryptString(secret.base32) },
      });
      await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: false } });
    });
    return { data: { otpauthUrl: totp.toString(), secret: secret.base32 } };
  }

  async confirmMfa(user: AuthContext, body: unknown) {
    const input = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const record = await tx.mfaSecret.findUnique({ where: { userId: user.id } });
      if (!record) throw new NotFoundException("Set up multi-factor authentication first.");
      const totp = new OTPAuth.TOTP({
        secret: OTPAuth.Secret.fromBase32(decryptString(record.secretEnc)),
        digits: 6,
        period: 30,
        algorithm: "SHA1",
      });
      if (totp.validate({ token: input.code, window: 1 }) === null) {
        throw new UnauthorizedException("The authentication code is incorrect.");
      }
      await tx.mfaSecret.update({ where: { userId: user.id }, data: { confirmedAt: new Date() } });
      await tx.user.update({ where: { id: user.id }, data: { mfaEnabled: true } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "mfa.enabled",
        resourceType: "user",
        resourceId: user.id,
      });
    });
    return { data: { enabled: true } };
  }

  private async findOpenInvitation(tx: Tx, token: string) {
    const invitation = await tx.invitation.findUnique({ where: { tokenHash: sha256(token) } });
    if (!invitation || invitation.usedAt || invitation.revokedAt || invitation.expiresAt.getTime() < Date.now()) {
      throw new NotFoundException("This invitation is invalid or has expired.");
    }
    return invitation;
  }

  private async findOpenRegistrationLink(tx: Tx, token: string) {
    const link = await tx.registrationLink.findUnique({
      where: { token },
      include: {
        organization: { select: { id: true, name: true } },
        exhibition: { select: { id: true, name: true, status: true } },
        formVersion: {
          select: {
            id: true,
            versionNumber: true,
            schema: true,
            template: { select: { id: true, name: true, archivedAt: true, status: true } },
          },
        },
      },
    });
    if (!link || !link.active || (link.expiresAt && link.expiresAt.getTime() < Date.now())) {
      throw new NotFoundException("This registration link is invalid or has expired.");
    }
    if (link.exhibition.status === "ARCHIVED") {
      throw new NotFoundException("This registration link is no longer available.");
    }
    if (link.formVersion.template.archivedAt || link.formVersion.template.status !== "PUBLISHED") {
      throw new NotFoundException("This registration link is no longer available.");
    }
    return link;
  }

  private async createSession(userId: string, request: Request, response: Response) {
    const rawSession = randomToken();
    const rawCsrf = randomToken();
    const account = await this.tenant.unscoped((tx) =>
      tx.user.findUnique({ where: { id: userId }, include: { organization: true } }),
    );
    const ttl = effectiveSettings(parseStored(account?.organization.settings)).sessionTtlHours * 60 * 60 * 1000;
    await this.tenant.unscoped((tx) =>
      tx.session.create({
        data: {
          userId,
          tokenHash: sha256(rawSession),
          csrfHash: sha256(rawCsrf),
          expiresAt: new Date(Date.now() + ttl),
          ip: request.ip ?? null,
          userAgent: request.header("user-agent")?.slice(0, 300) ?? null,
        },
      }),
    );
    response.cookie("sid", rawSession, { ...this.sessionCookie(true), maxAge: ttl });
    response.cookie("csrf", rawCsrf, { ...this.sessionCookie(false), maxAge: ttl });
  }

  private sessionCookie(httpOnly: boolean) {
    return { httpOnly, secure: env().COOKIE_SECURE, sameSite: "lax" as const, path: "/" };
  }

  private placeholderHash() {
    this.dummyHash ??= argonHash("not-a-real-password", argonOptions);
    return this.dummyHash;
  }
}

async function vendorAccessRetired(tx: Tx, vendorId: string | null | undefined) {
  if (!vendorId) return false;
  const vendor = await tx.vendor.findUnique({ where: { id: vendorId }, select: { archivedAt: true } });
  return !vendor || vendor.archivedAt !== null;
}
