/**
 * GrantCohostCommand.js — FR-04 Host/Guest Roles
 * Host grants co-host rights to a guest.
 */
'use strict';

const BaseCommand = require('./BaseCommand');

class GrantCohostCommand extends BaseCommand {
  validate(msg) {
    if (this.userRole !== 'host') {
      return { valid: false, error: 'Only host can grant co-host' };
    }
    if (!msg.targetUserId) {
      return { valid: false, error: 'targetUserId is required' };
    }
    return { valid: true };
  }

  async execute(msg) {
    const target = await this.ctx.getMember(msg.targetUserId);
    if (!target) {
      this.send({ type: 'ERROR', message: 'Target user not in room' });
      return;
    }

    // Update role in Redis
    await this.ctx.roomManager.setRole(this.roomId, msg.targetUserId, 'co-host');

    // Notify the promoted user directly
    this.ctx.roomManager.sendToMember(this.roomId, msg.targetUserId, {
      type: 'HOST_PROMOTED', role: 'co-host', userId: msg.targetUserId,
    });

    await this.broadcastMemberList();
    this.emitEvent('room:grant_cohost', { targetUserId: msg.targetUserId });
  }
}

module.exports = GrantCohostCommand;
