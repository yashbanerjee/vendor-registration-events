import { Body, Controller, Get, Inject, Post, Req, UploadedFile, UploadedFiles, UseInterceptors } from "@nestjs/common";
import { FileInterceptor, FilesInterceptor } from "@nestjs/platform-express";
import { ApiTags } from "@nestjs/swagger";
import { memoryStorage } from "multer";
import { PERMISSIONS } from "@vmp/shared";
import { RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { MAX_MAIL_BYTES, MAX_MAIL_FILES } from "./contractor-mail";
import { ContractorMailService } from "./contractor-mail.service";
import { MAX_INVOICE_ZIP_BYTES } from "./invoice-mail";

type Upload = { buffer: Buffer; originalname: string; mimetype: string; size: number };

const mediaUpload = FilesInterceptor("files", MAX_MAIL_FILES, {
  storage: memoryStorage(),
  limits: { fileSize: MAX_MAIL_BYTES, files: MAX_MAIL_FILES, fields: 12, fieldSize: 200_000 },
});

const invoiceZipUpload = FileInterceptor("file", {
  storage: memoryStorage(),
  limits: { fileSize: MAX_INVOICE_ZIP_BYTES, files: 1, fields: 4, fieldSize: 40_000 },
});

@ApiTags("contractor-emails")
@Controller("contractor-emails")
export class ContractorMailController {
  constructor(@Inject(ContractorMailService) private readonly mail: ContractorMailService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  overview(@Req() request: AuthedRequest) {
    return this.mail.overview(request.user!);
  }

  @Post("invoice-drafts")
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  @UseInterceptors(invoiceZipUpload)
  draftInvoices(@Req() request: AuthedRequest, @UploadedFile() file: Upload | undefined, @Body() body: Record<string, unknown>) {
    return this.mail.draftInvoices(request.user!, file, body);
  }

  @Post()
  @RequirePermissions(PERMISSIONS.assignmentsWrite)
  @UseInterceptors(mediaUpload)
  send(@Req() request: AuthedRequest, @Body() body: Record<string, unknown>, @UploadedFiles() files: Upload[]) {
    return this.mail.send(request.user!, body, files ?? []);
  }
}
