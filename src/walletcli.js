// `memoria-agent wallet`: set up the wallet that signs this agent's memories.
//   wallet           show the wallet's address and whether memories are signed with it
//   wallet new       make a new wallet (saved in ~/.memoria/wallet.json, mode 0600)
//   wallet import    use an existing wallet: paste its private key (it isn't shown or echoed)
//   wallet link      link the wallet to this agent in Memoria (wallet_challenge + link_wallet)
// The private key is never printed, logged or sent anywhere: only the address and signatures.
import readline from 'node:readline';
import { makeCtx } from './paths.js';
import { mcpEndpoint, resolveSettings } from './config.js';
import { McpHttpClient } from './mcpclient.js';
import { scrub } from './scrub.js';
import {
  addressOf, isPrivateKey, newPrivateKey, personalDigest, readWallet, signDigest, walletFile, writeWallet,
} from './wallet.js';

function readSecret(prompt, { input = process.stdin, output = process.stderr } = {}) {
  return new Promise((resolve) => {
    if (!input.isTTY) { // piped in
      let data = '';
      input.setEncoding('utf8');
      input.on('data', (c) => { data += c; });
      input.on('end', () => resolve(data));
      input.on('error', () => resolve(data));
      return;
    }
    output.write(prompt);
    const rl = readline.createInterface({ input, output, terminal: true });
    rl._writeToOutput = () => {}; // don't echo the key
    rl.question('', (answer) => {
      rl.close();
      output.write('\n');
      resolve(answer);
    });
  });
}

export async function runWallet(args = [], {
  ctx = makeCtx(),
  out = (s) => process.stdout.write(s),
  readKey = () => readSecret('Private key (not shown): '),
  clientFactory = (settings) => new McpHttpClient({ endpoint: mcpEndpoint(settings.url), apiKey: settings.apiKey }),
} = {}) {
  const [sub = 'status', ...extra] = args;
  if (extra.length) throw new Error(`Unknown option: ${extra[0]}`);
  const existing = readWallet(ctx);
  switch (sub) {
    case 'status': {
      if (!existing) {
        out('No wallet. Memories are signed by Memoria only.\n'
          + 'Make one with `memoria-agent wallet new` (or `wallet import`), then `memoria-agent wallet link`.\n');
        return 0;
      }
      out(`Wallet: ${existing.address}\n`);
      if (existing.account && existing.agent) {
        out(`Linked to agent '${existing.agent}' (account ${existing.account}): your saves, updates and deletes are signed with this wallet.\n`);
      } else {
        out('Not linked yet, so memories are not signed with it. Run `memoria-agent wallet link`.\n');
      }
      return 0;
    }
    case 'new':
    case 'import': {
      if (existing) {
        throw new Error(`There is already a wallet (${existing.address}) in ${walletFile(ctx)}. Move that file away first to use another.`);
      }
      let privateKey;
      if (sub === 'new') {
        privateKey = newPrivateKey();
      } else {
        const given = String(await readKey()).trim();
        if (!isPrivateKey(given)) throw new Error('That is not a wallet private key (64 hex characters, with or without 0x).');
        privateKey = given.startsWith('0x') ? given.toLowerCase() : `0x${given.toLowerCase()}`;
      }
      const address = addressOf(privateKey);
      writeWallet(ctx, { address, privateKey });
      out(`Wallet ${address} saved in ${walletFile(ctx)}${ctx.platform === 'win32' ? '' : ' (mode 0600)'}.\n`
        + (sub === 'new' ? 'Back that file up: it holds the wallet\'s private key, and nobody can recover it.\n' : '')
        + 'Next: `memoria-agent wallet link` to link it to this agent.\n');
      return 0;
    }
    case 'link': {
      if (!existing) throw new Error('No wallet yet. Run `memoria-agent wallet new` or `memoria-agent wallet import` first.');
      const settings = resolveSettings(ctx);
      if (!settings.usable) throw new Error('No usable Memoria API key. Run `npx memoria-agent init` first.');
      const client = clientFactory(settings);
      try {
        const challenge = await client.callTool('wallet_challenge', {});
        const message = challenge && typeof challenge.message === 'string' ? challenge.message : '';
        const account = /^Account: (.+)$/m.exec(message)?.[1]?.trim();
        const agent = /^Agent: (.+)$/m.exec(message)?.[1]?.trim();
        if (!account || !agent) throw new Error('Memoria did not send a wallet challenge this tool understands.');
        const signature = signDigest(existing.privateKey, personalDigest(message));
        await client.callTool('link_wallet', { address: existing.address, signature });
        writeWallet(ctx, { address: existing.address, privateKey: existing.privateKey, account, agent });
        out(`Wallet ${existing.address} is linked to agent '${agent}'. From now on your saves, updates and deletes are signed with it.\n`);
        return 0;
      } catch (err) {
        throw new Error(scrub(err && err.message ? err.message : String(err), [settings.apiKey, existing.privateKey]));
      } finally {
        await client.close();
      }
    }
    default:
      throw new Error(`Unknown wallet command: ${sub}. Use \`memoria-agent wallet\`, \`wallet new\`, \`wallet import\` or \`wallet link\`.`);
  }
}
