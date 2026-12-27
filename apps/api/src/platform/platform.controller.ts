import { Body, Controller, Get, Headers, Inject, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { PERMISSIONS } from "@vmp/shared";
import { Public, RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { contentDisposition } from "../common/http";
import { PlatformService } from "./platform.service";

@ApiTags("platform")
@Controller()
export class PlatformController {
  constructor(@Inject(PlatformService) private readonly platform: PlatformService) {}

  @Public()
  @Get("health")
  live() {
    return { data: { status: "ok" } };
  }

  @Public()
  @Get("health/ready")
  ready() {
    return this.platform.ready();
  }

  @Get("dashboard")
  @RequirePermissions(PERMISSIONS.reportsRead)
  dashboard(@Req() request: AuthedRequest) {
    return this.platform.dashboard(request.user!);
  }

  @Get("search")
  search(@Req() request: AuthedRequest, @Query("q") q = "") {
    return this.platform.search(request.user!, q);
  }

  @Get("notifications")
  notifications(@Req() request: AuthedRequest) {
    return this.platform.notifications(request.user!);
  }

  @Post("notifications/:id/read")
  read(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.platform.markRead(request.user!, id);
  }

  @Get("audit-logs")
  @RequirePermissions(PERMISSIONS.auditRead)
  audits(@Req() request: AuthedRequest, @Query("cursor") cursor?: string) {
    return this.platform.audits(request.user!, cursor);
  }

  @Get("reports/form-export/fields")
  @RequirePermissions(PERMISSIONS.reportsExport)
  formExportFields(@Req() request: AuthedRequest, @Query("formTemplateId") formTemplateId = "") {
    return this.platform.formExportFields(request.user!, formTemplateId);
  }

  @Post("reports/form-export")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async formAnswersExport(@Req() request: AuthedRequest, @Body() body: unknown, @Res() response: Response) {
    const bytes = await this.platform.formAnswersExport(request.user!, body);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", 'attachment; filename="form-answers-export.xlsx"');
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  /** Zip for one contractor's form: their answers in Excel plus the files they uploaded. */
  @Get("reports/assignment/:id/zip")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async contractorZip(@Req() request: AuthedRequest, @Param("id") id: string, @Res() response: Response) {
    const { filename, bytes } = await this.platform.reviewQueueExport(request.user!, id);
    response.setHeader("Content-Type", "application/zip");
    response.setHeader("Content-Disposition", contentDisposition(filename, false));
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  /** All contractors with the fields of one form, for the Contractor data page. */
  @Get("reports/contractor-table")
  @RequirePermissions(PERMISSIONS.submissionsRead)
  contractorTable(@Req() request: AuthedRequest, @Query("formTemplateId") formTemplateId = "") {
    return this.platform.contractorTable(request.user!, formTemplateId);
  }

  /** Zip of everything on the Check answers screen: answers.xlsx plus all uploaded files. */
  @Get("reports/review-queue.zip")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async reviewQueueExport(@Req() request: AuthedRequest, @Res() response: Response) {
    const { filename, bytes } = await this.platform.reviewQueueExport(request.user!);
    response.setHeader("Content-Type", "application/zip");
    response.setHeader("Content-Disposition", contentDisposition(filename, false));
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  /** Export the contractors currently shown on Check answers (ids from the active filter/search). */
  @Post("reports/review-queue.zip")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async reviewQueueExportFiltered(@Req() request: AuthedRequest, @Body() body: unknown, @Res() response: Response) {
    const assignmentIds = Array.isArray((body as { assignmentIds?: unknown } | null)?.assignmentIds)
      ? ((body as { assignmentIds: string[] }).assignmentIds)
      : undefined;
    const { filename, bytes } = await this.platform.reviewQueueExport(request.user!, undefined, assignmentIds);
    response.setHeader("Content-Type", "application/zip");
    response.setHeader("Content-Disposition", contentDisposition(filename, false));
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  /** Excel of the contractors shown on Check answers, with a browser link for every file. */
  @Post("reports/review-answers.xlsx")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async reviewAnswersExport(@Req() request: AuthedRequest, @Body() body: unknown, @Res() response: Response) {
    const { filename, bytes } = await this.platform.reviewAnswersExport(request.user!, (body as { assignmentIds?: unknown } | null)?.assignmentIds);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", contentDisposition(filename, false));
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  @Get("reports/review-files/:id")
  @RequirePermissions(PERMISSIONS.documentsRead)
  reviewFiles(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.platform.reviewFiles(request.user!, id);
  }

  /** Latest contractor documents master sheet. */
  @Get("reports/contractor-documents")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async contractorDocuments(@Req() request: AuthedRequest, @Res() response: Response) {
    const report = await this.platform.contractorDocumentsReport(request.user!);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("Content-Disposition", contentDisposition(report.filename, false));
    response.setHeader("Content-Length", String(report.buffer.length));
    response.send(report.buffer);
  }

  @Get("reports/:kind")
  @RequirePermissions(PERMISSIONS.reportsExport)
  async report(@Req() request: AuthedRequest, @Param("kind") kind: "contractors" | "vendors" | "submissions" | "corrections" | "emails" | "documents", @Res() response: Response) {
    const bytes = await this.platform.report(request.user!, kind);
    response.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const filename = kind === "contractors" ? "IKTVA27-Contractor-Report.xlsx" : `${kind}-report.xlsx`;
    response.setHeader("Content-Disposition", contentDisposition(filename, false));
    response.setHeader("Content-Length", String(bytes.length));
    response.send(bytes);
  }

  @Get("jobs")
  @RequirePermissions(PERMISSIONS.jobsRead)
  jobs(@Req() request: AuthedRequest) {
    return this.platform.jobs(request.user!);
  }

  @Post("jobs/:id/retry")
  @RequirePermissions(PERMISSIONS.jobsRetry)
  retry(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.platform.retryJob(request.user!, id);
  }

  @Get("client-errors")
  @RequirePermissions(PERMISSIONS.jobsRead)
  clientErrors(@Req() request: AuthedRequest) {
    return this.platform.clientErrors(request.user!);
  }

  @Post("client-errors")
  reportClientError(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.platform.reportClientError(request.user!, body, request.headers["user-agent"]);
  }

  @Get("organization")
  organization(@Req() request: AuthedRequest) {
    return this.platform.organization(request.user!);
  }

  @Get("organization/smtp-credentials")
  @RequirePermissions(PERMISSIONS.settingsManage)
  async smtpCredentials(@Req() request: AuthedRequest, @Res({ passthrough: true }) response: Response) {
    response.setHeader("Cache-Control", "no-store");
    return this.platform.smtpCredentials(request.user!);
  }

  @Patch("organization")
  @RequirePermissions(PERMISSIONS.settingsManage)
  updateOrganization(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.platform.updateOrganization(request.user!, body);
  }

  @Get("organization/email-sending")
  @RequirePermissions(PERMISSIONS.settingsManage)
  emailSending(@Req() request: AuthedRequest) {
    return this.platform.emailSendingStatus(request.user!);
  }

  @Patch("organization/email-sending")
  @RequirePermissions(PERMISSIONS.settingsManage)
  updateEmailSending(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.platform.updateEmailSending(request.user!, body);
  }

  @Get("organization/email-templates")
  @RequirePermissions(PERMISSIONS.settingsManage)
  emailTemplates(@Req() request: AuthedRequest) {
    return this.platform.emailTemplates(request.user!);
  }

  @Patch("organization/email-templates")
  @RequirePermissions(PERMISSIONS.settingsManage)
  updateEmailTemplates(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.platform.updateEmailTemplates(request.user!, body);
  }

  @Post("organization/test-email")
  @RequirePermissions(PERMISSIONS.settingsManage)
  testEmail(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.platform.sendTestEmail(request.user!, body);
  }

  @Public()
  @Post("email/provider-events")
  providerEvent(@Headers("x-email-webhook-secret") secret: string | undefined, @Body() body: unknown) {
    return this.platform.providerEvent(secret, body);
  }
}
