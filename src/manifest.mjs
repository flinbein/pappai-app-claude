// The APP's manifest: the same for the APP with the account and for its profiles.
import { agentFeatures } from '@flinbein/pappai-agent-kit/contract';
import { terminalHandler } from '@flinbein/pappai-agent-kit/terminal';

/**
 * @param {string} root the absolute path of this package
 * @param {string} node the path of Node
 */
export const manifest = (root, node) => ({
  handlers: {terminal: terminalHandler(node, `${root}/src/terminal/main.mjs`), main: {run: {command: node, args: ['--no-warnings', `${root}/src/main.mjs`]}, persistent: true, autorun: true, concurrency: 256}},
  features: {
    ...agentFeatures({title: 'Claude', terminal: {name: 'claude.terminal', handler: 'terminal'}}),
    claude: {type: 'document', description: 'Claude itself: its terminal and the sign-in.', doc: 'Begin with `claude.terminal`: choose the connections and settings and work in sessions. The subscription is for its owner alone: give a profile of this APP only to your own applications and agents.'},
    'claude.logout': {type: 'method', handler: 'main', schema: {input: {type: 'object', additionalProperties: false, properties: {}}}, description: 'Sign out. The sessions stay.'},
  },
});
