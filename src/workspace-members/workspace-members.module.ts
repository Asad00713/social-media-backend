import { Module } from '@nestjs/common';
import { WorkspaceMembersService } from './workspace-members.service';
import { WorkspaceRoleModule } from './workspace-role.module';
import { WorkspaceMembersController } from './workspace-members.controller';
import { PublicInvitationsController } from './public-invitations.controller';
import { JoinLinkController } from './join-link.controller';
import { InviteLinkService } from './invite-link.service';
import { PassportModule } from '@nestjs/passport';
import { AuthModule } from 'src/auth/auth.module';
import { JwtModule } from '@nestjs/jwt';
import { BillingModule } from 'src/billing/billing.module';
import { EmailModule } from 'src/email/email.module';
import { UsersModule } from 'src/users/users.module';

@Module({
  imports: [
    PassportModule,
    AuthModule,
    JwtModule.register({}),
    BillingModule,
    EmailModule,
    UsersModule,
    WorkspaceRoleModule,
  ],
  providers: [WorkspaceMembersService, InviteLinkService],
  controllers: [
    WorkspaceMembersController,
    PublicInvitationsController,
    JoinLinkController,
  ],
  // Re-export the role module so existing consumers of WorkspaceMembersModule
  // keep receiving WorkspaceRoleService / WorkspaceRoleGuard.
  //
  // The service itself is exported for the admin dashboard, which performs
  // member removals and role changes through these same methods rather than
  // reimplementing them — the usage counters and side effects live in here.
  // InviteLinkService: Maestro's team tool reads the link's on/off state.
  exports: [WorkspaceRoleModule, WorkspaceMembersService, InviteLinkService],
})
export class WorkspaceMembersModule {}
