import { Module } from "@nestjs/common";
import { ContractorMailController } from "./contractor-mail.controller";
import { ContractorMailService } from "./contractor-mail.service";

@Module({
  controllers: [ContractorMailController],
  providers: [ContractorMailService],
})
export class ContractorMailModule {}
