/**
 * LoadCommand.js — Host loads a new video URL
 * Validates URL (it must match one of our video adapters), normalises it,
 * updates state, broadcasts LOAD.
 */
'use strict';

const BaseCommand = require('./BaseCommand');
const { setState, buildPlaybackClock } = require('../stateStore');
const { clearSkipVotes } = require('../queueService');
const { normaliseUrl, isSupportedVideoUrl } = require('../urlUtils');

class LoadCommand extends BaseCommand {
  validate(msg) {
    if (!this.isAuthorised()) {
      return { valid: false, error: 'Only host can load videos' };
    }
    const url = normaliseUrl(msg.url ?? '');
    if (!url) {
      return { valid: false, error: 'Invalid video URL' };
    }
    if (!isSupportedVideoUrl(msg.url)) {
      return { valid: false, error: 'This video link is not supported' };
    }
    return { valid: true };
  }

  async execute(msg) {
    const url = normaliseUrl(msg.url ?? '');
    const snap = await setState(this.roomId, { url, position: 0, status: 'paused' });
    await clearSkipVotes(this.roomId);
    await this.broadcast({ type: 'LOAD', ...buildPlaybackClock(snap) });
    await this.ctx.broadcastSkipStatus(0);
    this.emitEvent('playback:load', { url });
    console.log(`[sync] LOAD room=${this.roomId} user=${this.userId}`);
  }
}

module.exports = LoadCommand;
