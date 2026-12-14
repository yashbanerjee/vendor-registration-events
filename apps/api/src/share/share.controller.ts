import { Body, Controller, Delete, Get, Inject, Param, Post, Query, Req, Res, StreamableFile } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { PERMISSIONS } from "@vmp/shared";
import { Public, RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { ShareService } from "./share.service";

@ApiTags("share")
@Controller()
export class ShareController {
  constructor(@Inject(ShareService) private readonly share: ShareService) {}

  @Post("assignments/:id/share-links")
  @RequirePermissions(PERMISSIONS.reportsExport)
  create(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.share.create(request.user!, id, body);
  }

  @Get("assignments/:id/share-links")
  @RequirePermissions(PERMISSIONS.reportsExport)
  list(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.share.list(request.user!, id);
  }

  @Delete("share-links/:id")
  @RequirePermissions(PERMISSIONS.reportsExport)
  revoke(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.share.revoke(request.user!, id);
  }

  /** Public: anyone holding the link can read the form. */
  @Public()
  @Get("shared/:token")
  view(@Req() request: AuthedRequest, @Param("token") token: string, @Res({ passthrough: true }) response: Response) {
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Robots-Tag", "noindex, nofollow");
    return this.share.view(token, request.ip ?? "unknown");
  }

  @Public()
  @Get("shared/:token/files/:documentId")
  async file(
    @Req() request: AuthedRequest,
    @Param("token") token: string,
    @Param("documentId") documentId: string,
    @Query("disposition") disposition: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const file = await this.share.file(token, documentId, disposition, request.ip ?? "unknown");
    const contentDisposition = `${file.inline ? "inline" : "attachment"}; filename="${file.filename.replace(/[^\x20-\x7e]+/g, "_")}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`;
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    response.setHeader("Content-Type", file.mimeType);
    response.setHeader("Content-Disposition", contentDisposition);
    response.setHeader("Content-Length", String(file.bytes.length));
    return new StreamableFile(file.bytes, { type: file.mimeType, disposition: contentDisposition, length: file.bytes.length });
  }
}
