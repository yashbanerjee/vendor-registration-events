import { Body, Controller, Get, Inject, Param, Post, Query, Req, Res, StreamableFile, UploadedFile, UploadedFiles, UseInterceptors } from "@nestjs/common";
import { FileInterceptor, FilesInterceptor } from "@nestjs/platform-express";
import { ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { memoryStorage } from "multer";
import { PERMISSIONS } from "@vmp/shared";
import { RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { isPreviewableMime } from "../documents/scan";
import { MaterialsService } from "./materials.service";

type Upload = { buffer: Buffer; originalname: string; mimetype: string; size: number };

const sheetUpload = FileInterceptor("file", { storage: memoryStorage(), limits: { fileSize: 1_073_741_824 } });
const referenceUpload = FilesInterceptor("files", 8, { storage: memoryStorage(), limits: { fileSize: 1_073_741_824 } });

@ApiTags("material-specifications")
@Controller()
export class MaterialsController {
  constructor(@Inject(MaterialsService) private readonly materials: MaterialsService) {}

  @Get("material-specifications")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  list(@Req() request: AuthedRequest) {
    return this.materials.list(request.user!);
  }

  @Get("material-specifications/unread-count")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  unreadCount(@Req() request: AuthedRequest) {
    return this.materials.unreadCount(request.user!);
  }

  @Post("material-specifications/:id/read")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  markOpened(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.materials.markOpened(request.user!, id);
  }

  @Post("material-specifications/:id/reupload")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  @UseInterceptors(referenceUpload)
  reupload(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: { note?: string }, @UploadedFiles() files: Upload[]) {
    return this.materials.requestReupload(request.user!, id, body.note ?? "", files ?? []);
  }

  @Get("material-specifications/:id/file")
  @RequirePermissions(PERMISSIONS.submissionsReview)
  sheet(@Req() request: AuthedRequest, @Param("id") id: string, @Query("disposition") disposition: string, @Query("stand") stand: string, @Res({ passthrough: true }) response: Response) {
    return this.send(response, disposition, () => this.materials.downloadSheet(request.user!, id, stand));
  }

  @Get("material-specification-attachments/:id/file")
  attachment(@Req() request: AuthedRequest, @Param("id") id: string, @Query("disposition") disposition: string, @Res({ passthrough: true }) response: Response) {
    return this.send(response, disposition, () => this.materials.downloadAttachment(request.user!, id));
  }

  @Get("my/material-specification")
  mine(@Req() request: AuthedRequest) {
    return this.materials.mine(request.user!);
  }

  @Post("my/material-specification")
  @UseInterceptors(sheetUpload)
  upload(@Req() request: AuthedRequest, @UploadedFile() file: Upload) {
    return this.materials.uploadMine(request.user!, file);
  }

  @Get("my/material-specification/file")
  mineFile(@Req() request: AuthedRequest, @Query("disposition") disposition: string, @Res({ passthrough: true }) response: Response) {
    return this.send(response, disposition, () => this.materials.downloadMine(request.user!));
  }

  private async send(
    response: Response,
    disposition: string | undefined,
    load: () => Promise<{ bytes: Buffer; filename: string; mimeType: string }>,
  ) {
    const file = await load();
    const safeMime = file.mimeType === "image/svg+xml" ? "application/octet-stream" : file.mimeType || "application/octet-stream";
    const inline = disposition !== "attachment" && isPreviewableMime(safeMime);
    const type = inline ? safeMime : "application/octet-stream";
    const asciiName = file.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
    const contentDisposition = `${inline ? "inline" : "attachment"}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`;
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Type", type);
    response.setHeader("Content-Disposition", contentDisposition);
    response.setHeader("Content-Length", String(file.bytes.length));
    return new StreamableFile(file.bytes, { type, disposition: contentDisposition, length: file.bytes.length });
  }
}
