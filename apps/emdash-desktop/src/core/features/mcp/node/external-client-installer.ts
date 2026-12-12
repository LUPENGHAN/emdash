import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { KeyedMutex } from '@emdash/shared/concurrency';
import { applyEdits, modify } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import {
  externalClient,
  type ExternalClient,
  type ExternalInstallation,
  type ExternalClientTarget,
} from '../api/external-clients';

const serverName = 'emdash-workspace';
type Server = { command: string; args: string[]; env: { ELECTRON_RUN_AS_NODE: string } };
type Grant = {
  root?: string;
  installationId: string;
  client: ExternalClient;
  configPath: string;
  server: Server;
};
type InstallerOptions = {
  directory: string;
  command: string;
  bridge: string;
  home: string;
  env: NodeJS.ProcessEnv;
  listScopes(): Promise<readonly { name: string; path: string }[]>;
};

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function readText(file: string) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

function configEntries(client: ExternalClient, raw: string | undefined): Record<string, unknown> {
  const data = client === 'codex' ? structuredClone(parseToml(raw ?? '')) : JSON.parse(raw ?? '{}');
  const key = client === 'codex' ? 'mcp_servers' : 'mcpServers';
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new Error('客户端配置必须是对象。');
  if (!Object.hasOwn(data, key)) return {};
  const map = data[key];
  if (!map || typeof map !== 'object' || Array.isArray(map))
    throw new Error('客户端 MCP 列表格式错误。');
  return map;
}

function tomlBlock(server: Server): string {
  return `[mcp_servers.${serverName}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\nenv = { ELECTRON_RUN_AS_NODE = "1" }\n`;
}

function editConfig(
  client: ExternalClient,
  original: string | undefined,
  server: Server,
  remove: boolean
) {
  if (client === 'codex') {
    const raw = original ?? '';
    const block = tomlBlock(server);
    if (!remove) return raw + (raw && !raw.endsWith('\n') ? '\n' : '') + block;
    if (!raw.includes(block)) throw new Error('Codex 配置段已被编辑，已保留。');
    const next = raw.replace(block, '');
    // A textual match inside another TOML value must never remove unrelated data.
    const expected = parseToml(raw);
    delete (expected.mcp_servers as Record<string, unknown>)[serverName];
    if (Object.keys(expected.mcp_servers as object).length === 0) delete expected.mcp_servers;
    const actual = parseToml(next);
    if (actual.mcp_servers && Object.keys(actual.mcp_servers as object).length === 0)
      delete actual.mcp_servers;
    if (!isDeepStrictEqual(expected, actual))
      throw new Error('无法单独移除 Emdash 配置段，已保留。');
    return next;
  }
  const raw = original ?? '{}\n';
  return applyEdits(
    raw,
    modify(raw, ['mcpServers', serverName], remove ? undefined : server, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: raw.includes('\r\n') ? '\r\n' : '\n',
      },
    })
  );
}

async function writeAtomic(file: string, original: string | undefined, updated: string) {
  // Resolve intentional config symlinks before atomic rename.
  const dest = original === undefined ? file : await fs.realpath(file);
  await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  const tmp = dest + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, updated, {
      flag: 'wx',
      mode: original === undefined ? 0o600 : (await fs.stat(dest)).mode & 0o777,
    });
    if ((await readText(file)) !== original) throw new Error('客户端配置刚刚发生变化，请重试。');
    if (original === undefined) await fs.link(tmp, dest);
    else await fs.rename(tmp, dest);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function checkWorkspaceConfig(root: string) {
  if ((await fs.realpath(root)) !== root) throw new Error('工作区路径已改变。');
  for (const file of [path.join(root, '.agents'), path.join(root, '.agents', 'mcp_config.json')]) {
    const info = await fs.lstat(file).catch((error) => {
      if (missing(error)) return undefined;
      throw error;
    });
    if (!info) continue;
    if (path.basename(file) === '.agents' ? !info.isDirectory() : !info.isFile()) {
      throw new Error('工作区 MCP 配置必须是 .agents 目录下的普通文件。');
    }
  }
}

export class ExternalClientInstaller {
  private readonly locks = new KeyedMutex();
  constructor(private readonly options: InstallerOptions) {}

  private configPath(client: ExternalClient): string {
    const { env, home } = this.options;
    switch (client) {
      case 'codex':
        return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
      case 'claude':
        return path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
      case 'antigravity':
        return path.join(home, '.gemini', 'config', 'mcp_config.json');
    }
  }

  private get grantsDir() {
    return path.join(this.options.directory, 'grants');
  }

  private async grants(client: ExternalClient): Promise<Grant[]> {
    const files = await fs.readdir(this.grantsDir).catch((error) => {
      if (missing(error)) return [];
      throw error;
    });
    const matches: Grant[] = [];
    for (const file of files.filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name))) {
      const raw = await readText(path.join(this.grantsDir, file));
      if (!raw) continue;
      const grant = JSON.parse(raw) as Grant;
      if (grant.client === client && file === grant.installationId + '.json') matches.push(grant);
    }
    return matches;
  }

  private async workspaceFolders() {
    const catalog = await this.options.listScopes();
    const folders = new Map<string, string>();
    await Promise.all(
      catalog.map(async (scope) => {
        if (!path.isAbsolute(scope.path)) return;
        try {
          const root = await fs.realpath(scope.path);
          if ((await fs.stat(root)).isDirectory()) folders.set(root, scope.name);
        } catch {
          /* Offline or removed workspace. Existing grants remain revocable. */
        }
      })
    );
    return folders;
  }

  async list() {
    const global = await Promise.all(externalClient.options.map((client) => this.status(client)));
    const folders = await this.workspaceFolders();
    const grants = await this.grants('antigravity');
    for (const grant of grants)
      if (grant.root && !folders.has(grant.root)) folders.set(grant.root, grant.root);
    const local = await Promise.all(
      [...folders]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(async ([root, name]) => ({
          ...(await this.status('antigravity', root, grants)),
          name,
        }))
    );
    return [...global, ...local];
  }

  private async status(
    client: ExternalClient,
    root?: string,
    existing?: Grant[]
  ): Promise<ExternalInstallation> {
    const grants = (existing ?? (await this.grants(client))).filter((item) => item.root === root);
    const configPath =
      grants[0]?.configPath ??
      (root ? path.join(root, '.agents', 'mcp_config.json') : this.configPath(client));
    const base = { client, configPath, root, authorized: grants.length > 0 };
    try {
      if (root) await checkWorkspaceConfig(root);
      const entry = configEntries(client, await readText(configPath))[serverName];
      if (grants.length === 1 && isDeepStrictEqual(entry, grants[0]!.server))
        return { ...base, state: 'enabled' };
      if (entry !== undefined || grants.length)
        return { ...base, state: 'conflict', detail: '同名配置已存在或已被修改。' };
      return { ...base, state: 'available' };
    } catch {
      return { ...base, state: 'error', detail: '无法读取客户端配置。请检查配置文件格式和权限。' };
    }
  }

  install(target: ExternalClientTarget) {
    const client = typeof target === 'string' ? target : 'antigravity';
    const root = typeof target === 'string' ? undefined : target.root;
    return this.locks.runExclusive(root ?? client, async () => {
      if (root && !(await this.workspaceFolders()).has(root))
        throw new Error('请选择已登记的本地工作区。');
      const status = await this.status(client, root);
      if (status.state === 'enabled') return;
      if (status.state !== 'available') throw new Error(status.detail);
      const original = await readText(status.configPath);
      if (configEntries(client, original)[serverName] !== undefined)
        throw new Error('同名服务已存在。');
      const installationId = randomUUID();
      const { command, bridge, directory } = this.options;
      await fs.access(bridge);
      const server: Server = {
        command,
        args: [bridge, '--directory', directory, '--installation', installationId],
        env: { ELECTRON_RUN_AS_NODE: '1' },
      };
      if (client === 'codex') server.args.push('--use-cwd');
      if (root) server.args.push('--root', root);
      const content = editConfig(client, original, server, false);
      if (!isDeepStrictEqual(configEntries(client, content)[serverName], server))
        throw new Error('无法在现有客户端配置中添加 MCP。');
      await fs.mkdir(this.grantsDir, { recursive: true, mode: 0o700 });
      const grantFile = path.join(this.grantsDir, installationId + '.json');
      await writeAtomic(
        grantFile,
        undefined,
        JSON.stringify({
          installationId,
          client,
          root,
          server,
          configPath: status.configPath,
          secret: randomBytes(32).toString('base64url'),
        })
      );
      try {
        if (root) await checkWorkspaceConfig(root);
        await writeAtomic(status.configPath, original, content);
      } catch (error) {
        await fs.rm(grantFile, { force: true });
        throw error;
      }
    });
  }

  revoke(target: ExternalClientTarget) {
    const client = typeof target === 'string' ? target : 'antigravity';
    const root = typeof target === 'string' ? undefined : target.root;
    return this.locks.runExclusive(root ?? client, async () => {
      const grants = (await this.grants(client)).filter((item) => item.root === root);
      for (const grant of grants)
        await fs.rm(path.join(this.grantsDir, grant.installationId + '.json'), { force: true });
      for (const grant of grants) {
        if (root) {
          try {
            await checkWorkspaceConfig(root);
          } catch (error) {
            if (missing(error)) continue;
            throw error;
          }
        }
        const original = await readText(grant.configPath);
        if (!original) continue;
        const current = configEntries(client, original)[serverName];
        if (!isDeepStrictEqual(current, grant.server)) continue;
        await writeAtomic(
          grant.configPath,
          original,
          editConfig(client, original, grant.server, true)
        );
      }
    });
  }
}
