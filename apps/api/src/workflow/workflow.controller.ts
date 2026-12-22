import { Body, Controller, Delete, Get, Inject, Param, Post, Put, Query, Req, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { memoryStorage } from "multer";
import { ApiTags } from "@nestjs/swagger";
import { PERMISSIONS } from "@vmp/shared";
import { RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { WorkflowService } from "./workflow.service";

@ApiTags("assignments")
@Controller()
export class WorkflowController {
  constructor(@Inject(WorkflowService) private readonly workflow: WorkflowService) {}

  @Get("assignments")
  list(@Req() request: AuthedRequest, @Query() query: { cursor?: string; status?: string; q?: string; limit?: string }) {
    return this.workflow.list(request.user!, query);
  }

  @Get("submissions")
  @RequirePermissions(PERMISSIONS.submissionsRead)
  submissions(@Req() request: AuthedRequest) {
    return this.workflow.submissions(request.user!);
  }

  @Get("reviews")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  queue(@Req() request: AuthedRequest) {
    return this.workflow.reviewQueue(request.user!);
  }

  @Get("reviews/unread-count")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  unreadCount(@Req() request: AuthedRequest) {
    return this.workflow.reviewUnreadCount(request.user!);
  }

  @Get("reviews/incomplete")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  incomplete(@Req() request: AuthedRequest) {
    return this.workflow.incompleteQueue(request.user!);
  }

  @Get("reviews/approved")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  approved(@Req() request: AuthedRequest) {
    return this.workflow.approvedQueue(request.user!);
  }

  @Get("assignments/:id")
  get(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.workflow.get(request.user!, id);
  }

  @Post("assignments")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  assign(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.assign(request.user!, body);
  }

  @Post("assignments/bulk")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  assignMany(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.assignMany(request.user!, body);
  }

  @Post("assignments/mail-summary")
  @RequirePermissions(PERMISSIONS.assignmentsRead)
  mailSummary(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.mailSummary(request.user!, body);
  }

  @Post("assignments/mail-resend")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  resendFailedMail(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.resendFailedMail(request.user!, body);
  }

  @Post("assignments/reminders")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  sendDeadlineReminders(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.sendDeadlineReminders(request.user!, body);
  }

  @Post("assignments/invites")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  sendInvites(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.workflow.sendInvites(request.user!, body);
  }

  @Post("assignments/:id/send-invite")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  sendInvite(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.sendInvite(request.user!, id, body);
  }

  @Post("assignments/:id/invite-link")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  inviteLink(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.workflow.inviteLink(request.user!, id);
  }

  @Post("assignments/:id/remind")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  sendDeadlineReminder(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.workflow.sendDeadlineReminder(request.user!, id);
  }

  @Post("assignments/:id/resend")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  resend(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.workflow.resend(request.user!, id);
  }

  @Post("assignments/:id/form")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  replaceForm(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.replaceForm(request.user!, id, body);
  }

  @Post("assignments/:id/revoke")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  revoke(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.workflow.revoke(request.user!, id);
  }

  @Put("assignments/:id/draft")
  draft(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.saveDraft(request.user!, id, body);
  }

  @Post("assignments/:id/submit")
  submit(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.submit(request.user!, id, body);
  }

  @Post("assignments/:id/corrections")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  correct(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.requestCorrection(request.user!, id, body);
  }

  @Post("assignments/:id/correction-files")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  @UseInterceptors(FileInterceptor("file", { storage: memoryStorage(), limits: { fileSize: 12 * 1024 * 1024, files: 1 } }))
  correctionFile(
    @Req() request: AuthedRequest,
    @Param("id") id: string,
    @Body("fieldId") fieldId: string,
    @UploadedFile() file: { buffer: Buffer; originalname: string; mimetype: string; size: number },
  ) {
    return this.workflow.uploadCorrectionFile(request.user!, id, fieldId, file);
  }

  @Delete("assignments/:id/correction-files/:fileId")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  removeCorrectionFile(@Req() request: AuthedRequest, @Param("id") id: string, @Param("fileId") fileId: string) {
    return this.workflow.removeCorrectionFile(request.user!, id, fileId);
  }

  @Post("assignments/:id/approve")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  approve(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.approve(request.user!, id, body);
  }

  @Post("assignments/:id/reject")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  reject(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.reject(request.user!, id, body);
  }

  @Post("assignments/:id/notes")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  note(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.addNote(request.user!, id, body);
  }

  @Post("assignments/:id/form-documents")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  saveFormDocuments(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.workflow.saveFormDocuments(request.user!, id, body);
  }
}
