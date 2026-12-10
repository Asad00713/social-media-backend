/* eslint-disable @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- test doubles are loosely typed */
import { NOTIFICATION_TYPES } from '../drizzle/schema/notifications.schema';
import { NotificationEmitterService } from './notification-emitter.service';

/** QA #30: the person whose role changed is told, live over /notifications. */
describe('NotificationEmitterService.roleChanged', () => {
  function build() {
    const created = { id: 'n1', type: 'role_changed' };
    const notifications = {
      create: jest.fn().mockResolvedValue(created),
      getUnreadCount: jest.fn().mockResolvedValue(3),
    };
    const gateway = {
      sendNotificationToUser: jest.fn(),
      sendUnreadCountUpdate: jest.fn(),
    };
    const emitter = new NotificationEmitterService(
      notifications as any,
      gateway as any,
    );
    return { emitter, notifications, gateway, created };
  }

  it('role_changed is a notification type (migration 0104)', () => {
    expect(NOTIFICATION_TYPES).toContain('role_changed');
  });

  it.each([
    ['ADMIN', 'MEMBER', "You're now an Admin in Acme."],
    ['MEMBER', 'ADMIN', "You're now a Member in Acme."],
    ['GUEST', 'MEMBER', "You're now a Viewer in Acme."],
  ] as const)(
    'to %s from %s: creates role_changed and pushes it live',
    async (role, previousRole, message) => {
      const { emitter, notifications, gateway, created } = build();
      const result = await emitter.roleChanged('u1', {
        workspaceId: 'w1',
        workspaceName: 'Acme',
        role,
        previousRole,
        changedByName: 'M Rehman',
      });
      expect(result).toBe(created);
      expect(notifications.create).toHaveBeenCalledWith({
        userId: 'u1',
        type: 'role_changed',
        title: 'Your role changed',
        message,
        priority: 'medium',
        metadata: {
          workspaceId: 'w1',
          role,
          previousRole,
          changedByName: 'M Rehman',
        },
        actionUrl: '/w/w1',
      });
      expect(gateway.sendNotificationToUser).toHaveBeenCalledWith(
        'u1',
        created,
      );
      expect(gateway.sendUnreadCountUpdate).toHaveBeenCalledWith('u1', 3);
    },
  );

  it('without a name, the metadata names nobody', async () => {
    const { emitter, notifications } = build();
    await emitter.roleChanged('u1', {
      workspaceId: 'w1',
      workspaceName: 'Acme',
      role: 'ADMIN',
      previousRole: 'MEMBER',
    });
    const created = notifications.create.mock.calls[0][0];
    expect(created.metadata).toEqual({
      workspaceId: 'w1',
      role: 'ADMIN',
      previousRole: 'MEMBER',
    });
    expect(created.metadata).not.toHaveProperty('changedByName');
  });
});
