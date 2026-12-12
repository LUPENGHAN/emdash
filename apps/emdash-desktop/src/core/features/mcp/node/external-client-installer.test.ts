import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { externalClient } from '../api/external-clients';
import { ExternalClientInstaller } from './external-client-installer';

describe('external MCP client installation', () => {
  let home: string;
  let directory: string;
  let installer: ExternalClientInstaller;
  let scopes: { path: string; name: string }[];
  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'emdash-external-install-'));
    directory = path.join(home, 'private');
    const bridge = path.join(home, 'bridge.mjs');
    await writeFile(bridge, '');
    scopes = [];
    installer = new ExternalClientInstaller({
      home,
      directory,
      command: process.execPath,
      bridge,
      env: {},
      listScopes: async () => scopes,
    });
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it.each(externalClient.options)(
    'installs and revokes %s without exposing a secret or overwriting neighbors',
    async (client) => {
      const config = (await installer.list()).find((item) => item.client === client)!.configPath;
      const existing =
        client === 'codex'
          ? '# Important comment\n[mcp_servers.emdash]\ncommand = "other"\n'
          : '{"mcpServers":{"emdash":{"command":"other"}},"unrelated":true}';
      await mkdir(path.dirname(config), { recursive: true });
      await writeFile(config, existing);
      await Promise.all([installer.install(client), installer.install(client)]);
      const installed = await readFile(config, 'utf8');
      const grants = path.join(directory, 'grants');
      const files = await readdir(grants);
      expect(files).toHaveLength(1);
      const grant = path.join(grants, files[0]!);
      const { secret, installationId } = JSON.parse(await readFile(grant, 'utf8'));
      expect(installed).toContain(installationId);
      expect(installed).not.toContain(secret);
      expect(installed.includes('--use-cwd')).toBe(client === 'codex');
      if (process.platform !== 'win32') expect((await stat(grant)).mode & 0o777).toBe(0o600);
      expect((await installer.list()).find((item) => item.client === client)?.state).toBe(
        'enabled'
      );
      await installer.revoke(client);
      expect(await readdir(grants)).toEqual([]);
      const after = await readFile(config, 'utf8');
      if (client === 'codex') expect(after).toBe(existing);
      else expect(JSON.parse(after)).toEqual(JSON.parse(existing));
    }
  );

  it('leaves conflicting registrations alone and revokes the grant if a user replaces an entry', async () => {
    const config = path.join(home, '.claude.json');
    const custom = '{"mcpServers":{"emdash-workspace":{"command":"my-bridge"}}}';
    await writeFile(config, custom);
    await expect(installer.install('claude')).rejects.toThrow();
    expect(await readFile(config, 'utf8')).toBe(custom);
    await rm(config);
    await installer.install('claude');
    await writeFile(config, custom);
    await installer.revoke('claude');
    expect(await readFile(config, 'utf8')).toBe(custom);
    expect(await readdir(path.join(directory, 'grants'))).toEqual([]);
  });

  it('pins only the selected registered folder and supports revocation after deregistration', async () => {
    const root = await realpath(home);
    const folder = path.join(root, 'project');
    const other = path.join(root, 'another');
    await Promise.all([mkdir(folder), mkdir(other)]);
    scopes = [
      { path: folder, name: 'Project' },
      { path: other, name: 'Another' },
    ];
    await installer.install('antigravity');
    await installer.install({ root: folder });
    await expect(installer.install({ root })).rejects.toThrow('已登记');
    const items = await installer.list();
    expect(items.find((item) => item.root === other)?.state).toBe('available');
    await expect(stat(path.join(other, '.agents'))).rejects.toMatchObject({ code: 'ENOENT' });
    const local = items.find((item) => item.root === folder)!;
    expect(local.state).toBe('enabled');
    const raw = await readFile(local.configPath, 'utf8');
    const server = JSON.parse(raw).mcpServers['emdash-workspace'];
    expect(server.args.slice(-2)).toEqual(['--root', folder]);
    const grantFile = path.join(
      directory,
      'grants',
      server.args[server.args.indexOf('--installation') + 1] + '.json'
    );
    const grant = JSON.parse(await readFile(grantFile, 'utf8'));
    expect(grant.root).toBe(folder);
    expect(raw).not.toContain(grant.secret);
    scopes = [];
    expect((await installer.list()).find((item) => item.root === folder)?.authorized).toBe(true);
    await installer.revoke({ root: folder });
    await expect(stat(grantFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      JSON.parse(await readFile(local.configPath, 'utf8')).mcpServers['emdash-workspace']
    ).toBeUndefined();
    expect((await installer.list()).find((item) => item.client === 'antigravity')?.state).toBe(
      'enabled'
    );
  });

  it('refuses a workspace config that links outside the registered folder', async () => {
    const root = path.join(await realpath(home), 'repo');
    await mkdir(root);
    await symlink(home, path.join(root, '.agents'), 'dir');
    scopes = [{ path: root, name: 'Repo' }];
    await expect(installer.install({ root })).rejects.toThrow();
    await expect(stat(path.join(home, 'mcp_config.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('revokes immediately even when the edited client config cannot be parsed', async () => {
    await installer.install('claude');
    await writeFile(path.join(home, '.claude.json'), '{');
    await expect(installer.revoke('claude')).rejects.toThrow();
    expect(await readdir(path.join(directory, 'grants'))).toEqual([]);
    expect(await readFile(path.join(home, '.claude.json'), 'utf8')).toBe('{');
  });
});
