import { Module } from "@nestjs/common";
import { WorkflowModule } from "../workflow/workflow.module";
import { CatalogController } from "./catalog.controller";
import { CatalogService } from "./catalog.service";
import { VendorDetailsService } from "./vendor-details.service";

@Module({
  imports: [WorkflowModule],
  controllers: [CatalogController],
  providers: [CatalogService, VendorDetailsService],
})
export class CatalogModule {}
