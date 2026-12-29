import { Body, Controller, ForbiddenException, Get, Inject, Param, Post, Query, Req, Res, StreamableFile, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { memoryStorage } from "multer";
import { PERMISSIONS } from "@vmp/shared";
import { RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { contentDisposition } from "../common/http";
import { DocumentsService, uploadFields } from "./documents.service";

@ApiTags("documents")
@Controller("documents")
export class DocumentsController {
  constructor(@Inject(DocumentsService) private readonly documents: DocumentsService) {}

  @Get()
  list(
    @Req() request: AuthedRequest,
    @Query() query: { cursor?: string; q?: string; vendorId?: string; exhibitionId?: string; status?: string; limit?: string },
  ) {
    const user = request.user!;
    if (!user.vendorId && !user.permissions.includes(PERMISSIONS.documentsRead)) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    return this.documents.list(user, query);
  }

  @Get("renders-3d")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  listRenders3d(@Req() request: AuthedRequest) {
    return this.documents.listRenders3d(request.user!);
  }

  @Get("renders-3d/approved")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  listApprovedDesigns(@Req() request: AuthedRequest) {
    return this.documents.listApprovedDesigns(request.user!);
  }

  @Post("renders-3d/:id/approve")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  approveDesign(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.documents.approveDesign(request.user!, id);
  }

  @Post("renders-3d/:id/unapprove")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  unapproveDesign(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.documents.unapproveDesign(request.user!, id);
  }

  @Get("address-pdf")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  listAddressPdfs(@Req() request: AuthedRequest) {
    return this.documents.listAddressPdfs(request.user!);
  }

  @Get("form-fields")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  listFormFields(@Req() request: AuthedRequest) {
    return this.documents.listFormFields(request.user!);
  }

  @Get("form-fields/:fieldKey")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  listFormField(@Req() request: AuthedRequest, @Param("fieldKey") fieldKey: string) {
    return this.documents.listFormField(request.user!, fieldKey);
  }

  @Get("renders-3d/unread-count")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  renders3dUnreadCount(@Req() request: AuthedRequest) {
    return this.documents.renders3dUnreadCount(request.user!);
  }

  @Post()
  @UseInterceptors(FileInterceptor("file", { storage: memoryStorage(), limits: { fileSize: 1_073_741_824 } }))
  upload(@Req() request: AuthedRequest, @UploadedFile() file: { buffer: Buffer; originalname: string; mimetype: string; size: number }, @Body() body: unknown) {
    const user = request.user!;
    if (!user.vendorId && !user.permissions.includes(PERMISSIONS.documentsWrite) && !user.permissions.includes(PERMISSIONS.submissionsReview)) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    return this.documents.upload(user, file, uploadFields.parse(body));
  }

  @Get("archive/:vendorId")
  archiveTree(@Req() request: AuthedRequest, @Param("vendorId") vendorId: string) {
    const user = request.user!;
    if (!user.vendorId && !user.permissions.includes(PERMISSIONS.documentsRead)) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    return this.documents.archiveTree(user, vendorId);
  }

  @Post(":id/read")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  markRead(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.documents.markDocumentRead(request.user!, id);
  }

  @Get(":id/content/:filename")
  namedContent(@Req() request: AuthedRequest, @Param("id") id: string, @Query("disposition") disposition: string, @Res({ passthrough: true }) response: Response) {
    return this.content(request, id, disposition, response);
  }

  @Get(":id/content")
  async content(
    @Req() request: AuthedRequest,
    @Param("id") id: string,
    @Query("disposition") disposition: string,
    @Res({ passthrough: true }) response: Response,
    @Query("naming") naming?: string,
    @Query("stand") stand?: string,
  ) {
    const user = request.user!;
    if (!user.vendorId && !user.permissions.includes(PERMISSIONS.documentsRead)) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    const file = await this.documents.read(user, id, disposition, naming === "stand" ? { stand: typeof stand === "string" ? stand : "" } : undefined);
    const type = file.inline ? file.mimeType : "application/octet-stream";
    const dispositionHeader = contentDisposition(file.filename, file.inline);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Type", type);
    response.setHeader("Content-Disposition", dispositionHeader);
    response.setHeader("Content-Length", String(file.bytes.length));
    return new StreamableFile(file.bytes, { type, disposition: dispositionHeader, length: file.bytes.length });
  }

  @Get(":id/presign")
  @RequirePermissions(PERMISSIONS.documentsRead)
  presign(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.documents.presign(request.user!, id);
  }

  @Post(":id/archive")
  @RequirePermissions(PERMISSIONS.documentsWrite)
  archive(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.documents.archive(request.user!, id);
  }
}
