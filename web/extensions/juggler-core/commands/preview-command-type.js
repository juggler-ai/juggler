//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   Apache-2.0 - see LICENSE
// SPDX-License-Identifier: Apache-2.0

import CommandType from 'juggler/command-type';
import { translator } from 'juggler/i18n';
import { parsePreviewArgs } from '../lib/web-preview.js';

const t = translator('@juggler/core');

/**
 * Preview command — `/preview 5173 [/page]` pins a Web preview of a port on the
 * machine Juggler runs on, or shows the pin already previewing it.
 *
 * It only asks for the pin: the board is the host's, so the command declares an
 * `openPin` side effect, and it leaves the conversation alone.
 */
class PreviewCommandType extends CommandType {
  static MANIFEST = {
    id: 'preview',
    name: 'Web preview',
    version: '1.0.0',
    description: 'Pin a live preview of a port on this machine: /preview 5173 [/page]',
    icon: 'icon-web'
  };

  /**
   * @param {string[]} args - The port, and optionally a page; or a loopback link.
   * @returns {Promise<import('juggler/command-type').CommandResult>} Command result
   */
  async execute(args) {
    const config = parsePreviewArgs(args, globalThis.location?.origin || '');
    if (!config) {
      return {
        handled: true,
        message: t('Say which port to preview, as in /preview 5173 or /preview 3000 /about.'),
        error: true
      };
    }
    return { handled: true, sideEffects: [{ type: 'openPin', data: { type: 'web-preview', config } }] };
  }
}

export default PreviewCommandType;
