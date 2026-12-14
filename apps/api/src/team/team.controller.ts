import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, Req } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import { PERMISSIONS } from "@vmp/shared";
import { RequirePermissions } from "../common/auth";
import type { AuthedRequest } from "../common/guards";
import { TeamService } from "./team.service";

@ApiTags("team")
@Controller("team")
export class TeamController {
  constructor(@Inject(TeamService) private readonly team: TeamService) {}

  @Get("roles")
  @RequirePermissions(PERMISSIONS.usersManage)
  roles(@Req() request: AuthedRequest) {
    return this.team.listRoles(request.user!);
  }

  @Post("roles")
  @RequirePermissions(PERMISSIONS.usersManage)
  createRole(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.team.createRole(request.user!, body);
  }

  @Patch("roles/:id")
  @RequirePermissions(PERMISSIONS.usersManage)
  updateRole(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.team.updateRole(request.user!, id, body);
  }

  @Delete("roles/:id")
  @RequirePermissions(PERMISSIONS.usersManage)
  deleteRole(@Req() request: AuthedRequest, @Param("id") id: string) {
    return this.team.deleteRole(request.user!, id);
  }

  @Get("members")
  @RequirePermissions(PERMISSIONS.usersManage)
  members(@Req() request: AuthedRequest) {
    return this.team.listMembers(request.user!);
  }

  @Post("members")
  @RequirePermissions(PERMISSIONS.usersManage)
  createMember(@Req() request: AuthedRequest, @Body() body: unknown) {
    return this.team.createMember(request.user!, body);
  }

  @Patch("members/:id")
  @RequirePermissions(PERMISSIONS.usersManage)
  updateMember(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.team.updateMember(request.user!, id, body);
  }

  @Post("members/:id/reset-password")
  @RequirePermissions(PERMISSIONS.usersManage)
  resetPassword(@Req() request: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.team.resetMemberPassword(request.user!, id, body);
  }
}
