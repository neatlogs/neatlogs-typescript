import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import protobuf from 'protobufjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NeatlogsOpencodePlugin } from '../../src/opencode-plugin.js';
import { TraceShipper, type OtlpSpan } from '../../src/opencode-trace-shipper.js';
import {
  MAX_SESSION_NAME_CODE_POINTS,
  SESSION_NAME_KEY,
  sanitizeSessionName,
} from '../../src/core/session.js';

let shipped: OtlpSpan[];
let createdShippers: TraceShipper[];
let tempDirs: string[];
let savedEnvSessionName: string | undefined;
let savedEnvApiKey: string | undefined;

function attr(span: OtlpSpan, key: string): string | boolean | undefined {
  const value = span.attributes.find((a) => a.key === key)?.value;
  return value?.stringValue ?? value?.boolValue;
}

function attrCount(span: OtlpSpan, key: string): number {
  return span.attributes.filter((a) => a.key === key).length;
}

function workflowRoots(): OtlpSpan[] {
  return shipped.filter((s) => attr(s, 'neatlogs.span.kind') === 'WORKFLOW');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function runTurn(
  plugin: Record<string, any>,
  opts: {
    sessionID: string;
    prompt: string;
    messageID: string;
    sessionTitle?: string;
    midTurnEvents?: Array<Record<string, unknown>>;
    withTool?: boolean;
  },
): Promise<void> {
  await plugin['chat.message'](
    {
      sessionID: opts.sessionID,
      ...(opts.sessionTitle !== undefined ? { sessionTitle: opts.sessionTitle } : {}),
    },
    { parts: [{ type: 'text', text: opts.prompt }] },
  );

  if (opts.withTool) {
    await plugin['tool.execute.before'](
      { sessionID: opts.sessionID, callID: `call_${opts.messageID}`, tool: 'read' },
      { args: { path: 'src/index.ts' } },
    );
    await plugin['tool.execute.after'](
      { sessionID: opts.sessionID, callID: `call_${opts.messageID}`, tool: 'read' },
      { output: 'ok' },
    );
  }

  for (const event of opts.midTurnEvents ?? []) {
    await plugin.event({ event });
  }

  await plugin.event({
    event: {
      type: 'message.updated',
      properties: {
        info: {
          id: opts.messageID,
          sessionID: opts.sessionID,
          role: 'assistant',
          modelID: 'claude-test',
          time: { created: 1000, completed: 2000 },
        },
      },
    },
  });

  await plugin.event({
    event: {
      type: 'session.idle',
      properties: { sessionID: opts.sessionID },
    },
  });
}

beforeEach(() => {
  shipped = [];
  createdShippers = [];
  tempDirs = [];
  savedEnvSessionName = process.env.NEATLOGS_SESSION_NAME;
  savedEnvApiKey = process.env.NEATLOGS_API_KEY;
  delete process.env.NEATLOGS_SESSION_NAME;

  vi.spyOn(TraceShipper.prototype, 'enqueue').mockImplementation(function (
    this: TraceShipper,
    span: OtlpSpan,
  ) {
    if (!createdShippers.includes(this)) createdShippers.push(this);
    shipped.push(span);
  });
  vi.spyOn(TraceShipper.prototype, 'flush').mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedEnvSessionName === undefined) delete process.env.NEATLOGS_SESSION_NAME;
  else process.env.NEATLOGS_SESSION_NAME = savedEnvSessionName;
  if (savedEnvApiKey === undefined) delete process.env.NEATLOGS_API_KEY;
  else process.env.NEATLOGS_API_KEY = savedEnvApiKey;

  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('OpenCode semantic workflow & privacy-safe session naming', () => {
  it('sets low-cardinality "OpenCode" on OTLP Resource and root WORKFLOW span and never leaks prompt secrets', async () => {
    const secret = ['s', 'k', '-', 'pro', 'j-', '1234567890', 'abcdef1234567890'].join('');
    const prompt = `Please rotate my credential ${secret} in checkout`;
    const echoedPrefix = `Please rotate my credential ${secret.slice(0, 14)}...`;

    const plugin = await NeatlogsOpencodePlugin({});
    await runTurn(plugin, {
      sessionID: 'ses_998877665544',
      prompt,
      messageID: 'm1',
      midTurnEvents: [
        // OpenCode auto-generated title echoing a prefix of the user's prompt.
        {
          type: 'session.updated',
          properties: {
            info: { id: 'ses_998877665544', title: echoedPrefix },
          },
        },
      ],
    });

    // OTLP Resource workflowName on TraceShipper
    expect(createdShippers).toHaveLength(1);
    expect(createdShippers[0].workflowName).toBe('OpenCode');

    const [root] = workflowRoots();
    expect(attr(root, 'neatlogs.workflow_name')).toBe('OpenCode');
    expect(attr(root, SESSION_NAME_KEY)).toBe('Session · ses_9988');
    expect(root.name).toBe('Session · ses_9988 · Turn 1');

    // Verify zero secret / prompt leakage into workflow_name, session.name, or root span.name
    for (const value of [
      createdShippers[0].workflowName,
      String(attr(root, 'neatlogs.workflow_name') ?? ''),
      String(attr(root, SESSION_NAME_KEY) ?? ''),
      root.name,
    ]) {
      expect(value).not.toContain('sk-');
      expect(value).not.toContain('rotate');
      expect(value).not.toContain('credential');
    }
  });

  it('rejects prompt-derived titles even when session.updated arrives before chat.message or after session.idle', async () => {
    const secret = ['s', 'k', '-', 'pro', 'j-', 'abcdef1234', '567890abcdef1234'].join('');
    const prompt = `Investigate leaked token ${secret} in staging`;

    const plugin = await NeatlogsOpencodePlugin({});

    // Out-of-order: auto-title arrives BEFORE chat.message
    await plugin.event({
      event: {
        type: 'session.updated',
        properties: {
          info: { id: 'sess_order_1', title: `Investigate leaked token ${secret.slice(0, 10)}…` },
        },
      },
    });
    await runTurn(plugin, {
      sessionID: 'sess_order_1',
      prompt,
      messageID: 'm1',
    });

    // Late async auto-title arrives AFTER session.idle (when st.currentInput was reset)
    await plugin.event({
      event: {
        type: 'session.updated',
        properties: {
          info: { id: 'sess_order_1', title: 'Investigate leaked token' },
        },
      },
    });
    await runTurn(plugin, {
      sessionID: 'sess_order_1',
      prompt: 'Now check metrics',
      messageID: 'm2',
    });

    const roots = workflowRoots();
    expect(roots).toHaveLength(2);
    expect(attr(roots[0], SESSION_NAME_KEY)).toBe('Session · sess_ord');
    expect(roots[0].name).toBe('Session · sess_ord · Turn 1');
    expect(attr(roots[1], SESSION_NAME_KEY)).toBe('Session · sess_ord');
    expect(roots[1].name).toBe('Session · sess_ord · Turn 2');
  });

  it('encodes Resource neatlogs.workflow_name="OpenCode" onto wire OTLP protobuf without prompt secrets', async () => {
    vi.restoreAllMocks();
    process.env.NEATLOGS_API_KEY = ['nl', 'w_', 'synthetic_unit_test_key'].join('');
    const capturedBodies: Uint8Array[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBodies.push(new Uint8Array(init?.body as Uint8Array));
      return { ok: true, status: 200 } as Response;
    });

    const secret = ['s', 'k', '-', 'pro', 'j-', '9876543210', 'fedcba9876543210'].join('');
    const plugin = await NeatlogsOpencodePlugin({});
    await plugin['chat.message'](
      { sessionID: 'wire_sess_1234' },
      { parts: [{ type: 'text', text: `Check ${secret}` }] },
    );
    await plugin.event({
      event: {
        type: 'session.updated',
        properties: { info: { id: 'wire_sess_1234', title: `Check ${secret.slice(0, 12)}...` } },
      },
    });
    await plugin.event({
      event: {
        type: 'session.idle',
        properties: { sessionID: 'wire_sess_1234' },
      },
    });
    await plugin.dispose();

    expect(capturedBodies.length).toBeGreaterThan(0);

    // Decode the wire OTLP protobuf payload directly to verify Resource & root span attributes.
    const rootProto = protobuf.Root.fromJSON({
      nested: {
        AnyValue: {
          fields: {
            stringValue: { type: 'string', id: 1 },
            boolValue: { type: 'bool', id: 2 },
            intValue: { type: 'int64', id: 3 },
            doubleValue: { type: 'double', id: 4 },
          },
        },
        KeyValue: {
          fields: { key: { type: 'string', id: 1 }, value: { type: 'AnyValue', id: 2 } },
        },
        Resource: {
          fields: { attributes: { rule: 'repeated', type: 'KeyValue', id: 1 } },
        },
        Span: {
          fields: {
            name: { type: 'string', id: 5 },
            attributes: { rule: 'repeated', type: 'KeyValue', id: 9 },
          },
        },
        ScopeSpans: {
          fields: { spans: { rule: 'repeated', type: 'Span', id: 2 } },
        },
        ResourceSpans: {
          fields: {
            resource: { type: 'Resource', id: 1 },
            scopeSpans: { rule: 'repeated', type: 'ScopeSpans', id: 2 },
          },
        },
        ExportTraceServiceRequest: {
          fields: { resourceSpans: { rule: 'repeated', type: 'ResourceSpans', id: 1 } },
        },
      },
    });
    const RequestType = rootProto.lookupType('ExportTraceServiceRequest');
    const decoded = RequestType.toObject(RequestType.decode(capturedBodies[0])) as any;
    const resourceAttrs: Array<{ key: string; value?: { stringValue?: string } }> =
      decoded.resourceSpans?.[0]?.resource?.attributes ?? [];
    const resourceWorkflow = resourceAttrs.find((a) => a.key === 'neatlogs.workflow_name')?.value
      ?.stringValue;
    expect(resourceWorkflow).toBe('OpenCode');
    for (const a of resourceAttrs) {
      expect(String(a.value?.stringValue ?? '')).not.toContain('sk-');
    }

    const decodedSpans: Array<{
      name: string;
      attributes?: Array<{ key: string; value?: { stringValue?: string } }>;
    }> = decoded.resourceSpans?.[0]?.scopeSpans?.[0]?.spans ?? [];
    const decodedRoot = decodedSpans.find(
      (s) =>
        s.attributes?.find((a) => a.key === 'neatlogs.span.kind')?.value?.stringValue ===
        'WORKFLOW',
    );
    expect(decodedRoot?.name).toBe('Session · wire_ses · Turn 1');
    expect(
      decodedRoot?.attributes?.find((a) => a.key === 'neatlogs.workflow_name')?.value?.stringValue,
    ).toBe('OpenCode');
    expect(
      decodedRoot?.attributes?.find((a) => a.key === SESSION_NAME_KEY)?.value?.stringValue,
    ).toBe('Session · wire_ses');
  });

  it('accepts non-prompt _input.sessionTitle, rejects prompt-matching _input.sessionTitle, and scrubs secrets in explicit titles', async () => {
    const plugin = await NeatlogsOpencodePlugin({});

    // Non-prompt explicit _input.sessionTitle accepted
    await runTurn(plugin, {
      sessionID: 'sess_input_ok',
      prompt: 'Investigate 502s from gateway',
      messageID: 'm1',
      sessionTitle: 'Gateway triage',
    });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('Gateway triage');
    expect(workflowRoots()[0].name).toBe('Gateway triage · Turn 1');

    // Prompt-matching _input.sessionTitle rejected
    shipped = [];
    const secret = ['s', 'k', '-', 'pro', 'j-', 'abcdef0123', '456789abcdef0123'].join('');
    await runTurn(plugin, {
      sessionID: 'sess_input_leak',
      prompt: `Please inspect ${secret} failure`,
      messageID: 'm1',
      sessionTitle: `Please inspect ${secret.slice(0, 12)}...`,
    });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('Session · sess_inp');
    expect(workflowRoots()[0].name).toBe('Session · sess_inp · Turn 1');

    // Non-prompt explicit title still gets secret-scrubbed via sanitizeSessionName
    shipped = [];
    await runTurn(plugin, {
      sessionID: 'sess_explicit_secret',
      prompt: 'Check billing queue',
      messageID: 'm1',
      midTurnEvents: [
        {
          type: 'session.updated',
          properties: {
            info: { id: 'sess_explicit_secret', title: `Audit ${secret} rotation` },
          },
        },
      ],
    });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('Audit [REDACTED] rotation');
    expect(workflowRoots()[0].name).toBe('Audit [REDACTED] rotation · Turn 1');
  });

  it('supports explicit /rename-style session.updated titles across multi-turn Turn 1, Turn 2, Turn 3', async () => {
    const plugin = await NeatlogsOpencodePlugin({});

    // Turn 1: mid-turn /rename updates open root before flush
    await runTurn(plugin, {
      sessionID: 'sess_multi_001',
      prompt: 'Why is POST /checkout returning 504?',
      messageID: 'm1',
      midTurnEvents: [
        {
          type: 'session.updated',
          properties: {
            info: { id: 'sess_multi_001', title: 'Checkout latency debugging' },
          },
        },
      ],
    });

    // Turn 2 & Turn 3 reuse the explicit title with monotonic turn numbers
    await runTurn(plugin, {
      sessionID: 'sess_multi_001',
      prompt: 'Inspect database pool saturation',
      messageID: 'm2',
    });
    await runTurn(plugin, {
      sessionID: 'sess_multi_001',
      prompt: 'Propose retry backoff fix',
      messageID: 'm3',
    });

    const roots = workflowRoots();
    expect(roots).toHaveLength(3);
    expect(roots.map((r) => r.name)).toEqual([
      'Checkout latency debugging · Turn 1',
      'Checkout latency debugging · Turn 2',
      'Checkout latency debugging · Turn 3',
    ]);
    for (const root of roots) {
      expect(attr(root, SESSION_NAME_KEY)).toBe('Checkout latency debugging');
      expect(attrCount(root, SESSION_NAME_KEY)).toBe(1);
      expect(attr(root, 'neatlogs.workflow_name')).toBe('OpenCode');
    }
  });

  it('gives NEATLOGS_SESSION_NAME env override top priority across multi-turn sessions', async () => {
    process.env.NEATLOGS_SESSION_NAME = '  On-Call\tTriage\u200B  ';
    const plugin = await NeatlogsOpencodePlugin({ directory: '/nonexistent/repo' });

    await plugin.event({
      event: {
        type: 'session.created',
        properties: { info: { id: 'sess_env_1234', title: 'Should Be Overridden' } },
      },
    });

    await runTurn(plugin, {
      sessionID: 'sess_env_1234',
      prompt: 'First prompt',
      messageID: 'm1',
      sessionTitle: 'Input Title Override Attempt',
    });
    await runTurn(plugin, {
      sessionID: 'sess_env_1234',
      prompt: 'Second prompt',
      messageID: 'm2',
    });
    await runTurn(plugin, {
      sessionID: 'sess_env_1234',
      prompt: 'Third prompt',
      messageID: 'm3',
    });

    const roots = workflowRoots();
    expect(roots.map((r) => r.name)).toEqual([
      'On-Call Triage · Turn 1',
      'On-Call Triage · Turn 2',
      'On-Call Triage · Turn 3',
    ]);
    for (const root of roots) {
      expect(attr(root, SESSION_NAME_KEY)).toBe('On-Call Triage');
    }
  });

  it('builds structural fallback <repo> (<branch>) · <shortId> for .git/HEAD, worktree gitdir:, detached HEAD, non-git, symlink .git, and {} context', async () => {
    const base = makeTempDir('nl-opencode-git-');

    // 1. Standard .git/HEAD directory
    const stdRepo = join(base, 'payments-api');
    mkdirSync(join(stdRepo, '.git'), { recursive: true });
    writeFileSync(join(stdRepo, '.git', 'HEAD'), 'ref: refs/heads/feat/nl-2458-semantic\n');

    const stdPlugin = await NeatlogsOpencodePlugin({ directory: `${stdRepo}///` });
    await runTurn(stdPlugin, {
      sessionID: 'abc_1234-xyz999',
      prompt: 'hello',
      messageID: 'm1',
    });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe(
      'payments-api (feat/nl-2458-semantic) · abc_1234',
    );
    expect(workflowRoots()[0].name).toBe(
      'payments-api (feat/nl-2458-semantic) · abc_1234 · Turn 1',
    );

    // 2. Worktree `.git` file with `gitdir:` pointer (via `_ctx.worktree` and `_ctx.project.worktree`)
    shipped = [];
    const realGitDir = join(base, 'bare-git-store', 'worktrees', 'wt-1');
    mkdirSync(realGitDir, { recursive: true });
    writeFileSync(join(realGitDir, 'HEAD'), 'ref: refs/heads/main\r\n');
    const worktreeRepo = join(base, 'checkout-wt');
    mkdirSync(worktreeRepo, { recursive: true });
    writeFileSync(join(worktreeRepo, '.git'), `gitdir: ${realGitDir}\n`);

    const wtPlugin = await NeatlogsOpencodePlugin({ project: { worktree: worktreeRepo } });
    await runTurn(wtPlugin, {
      sessionID: 'wt:session/987654321',
      prompt: 'hello',
      messageID: 'm1',
    });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('checkout-wt (main) · wtsessio');

    // 3. Relative `gitdir:` worktree pointer
    shipped = [];
    const relWorktree = join(base, 'rel-wt');
    mkdirSync(relWorktree, { recursive: true });
    writeFileSync(join(relWorktree, '.git'), 'gitdir: ../bare-git-store/worktrees/wt-1\n');
    const relPlugin = await NeatlogsOpencodePlugin({ worktree: relWorktree });
    await runTurn(relPlugin, { sessionID: 'rel123456789', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('rel-wt (main) · rel12345');

    // 4. Detached HEAD → `<repo> · <shortId>`
    shipped = [];
    const detachedRepo = join(base, 'detached-repo');
    mkdirSync(join(detachedRepo, '.git'), { recursive: true });
    writeFileSync(
      join(detachedRepo, '.git', 'HEAD'),
      '3cc14113b389b050b1fca1b1907e2abf9166c686\n',
    );
    const detachedPlugin = await NeatlogsOpencodePlugin({ directory: detachedRepo });
    await runTurn(detachedPlugin, { sessionID: 'det_0001_extra', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('detached-repo · det_0001');

    // 5. Non-git directory → `<repo> · <shortId>`
    shipped = [];
    const nonGitRepo = join(base, 'plain-folder');
    mkdirSync(nonGitRepo, { recursive: true });
    const nonGitPlugin = await NeatlogsOpencodePlugin({ directory: nonGitRepo });
    await runTurn(nonGitPlugin, { sessionID: 'ng_42', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('plain-folder · ng_42');

    // 6. Symlink `.git` rejected → `<repo> · <shortId>` (no branch read)
    shipped = [];
    const symlinkRepo = join(base, 'symlink-git-repo');
    mkdirSync(symlinkRepo, { recursive: true });
    symlinkSync(join(stdRepo, '.git'), join(symlinkRepo, '.git'));
    const symlinkPlugin = await NeatlogsOpencodePlugin({ directory: symlinkRepo });
    await runTurn(symlinkPlugin, { sessionID: 'sym1234567', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('symlink-git-repo · sym12345');

    // 7. Symlink `.git/HEAD` rejected & symlink `gitdir:` target rejected & >4096B HEAD rejected
    shipped = [];
    const symlinkHeadRepo = join(base, 'symlink-head-repo');
    mkdirSync(join(symlinkHeadRepo, '.git'), { recursive: true });
    symlinkSync(join(stdRepo, '.git', 'HEAD'), join(symlinkHeadRepo, '.git', 'HEAD'));
    const symHeadPlugin = await NeatlogsOpencodePlugin({ directory: symlinkHeadRepo });
    await runTurn(symHeadPlugin, { sessionID: 'symh12345', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('symlink-head-repo · symh1234');

    shipped = [];
    const symlinkGitDirTarget = join(base, 'symlink-gitdir-target');
    symlinkSync(realGitDir, symlinkGitDirTarget);
    const symlinkGitDirRepo = join(base, 'symlink-gitdir-repo');
    mkdirSync(symlinkGitDirRepo, { recursive: true });
    writeFileSync(join(symlinkGitDirRepo, '.git'), `gitdir: ${symlinkGitDirTarget}/\n`);
    const symGitDirPlugin = await NeatlogsOpencodePlugin({ directory: symlinkGitDirRepo });
    await runTurn(symGitDirPlugin, { sessionID: 'symg12345', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('symlink-gitdir-repo · symg1234');

    shipped = [];
    const hugeHeadRepo = join(base, 'huge-head-repo');
    mkdirSync(join(hugeHeadRepo, '.git'), { recursive: true });
    writeFileSync(join(hugeHeadRepo, '.git', 'HEAD'), `ref: refs/heads/${'a'.repeat(5000)}\n`);
    const hugeHeadPlugin = await NeatlogsOpencodePlugin({ directory: hugeHeadRepo });
    await runTurn(hugeHeadPlugin, { sessionID: 'huge12345', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('huge-head-repo · huge1234');

    // 8. Empty `{}` context → deterministic `Session · <shortId>` (never process.cwd())
    shipped = [];
    const emptyCtxPlugin = await NeatlogsOpencodePlugin({});
    await runTurn(emptyCtxPlugin, { sessionID: 'ctx_empty_999', prompt: 'hello', messageID: 'm1' });
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('Session · ctx_empt');
    expect(workflowRoots()[0].name).toBe('Session · ctx_empt · Turn 1');
  });

  it('never stamps neatlogs.session.name on child LLM, TOOL, or neatlogs.trace.complete spans', async () => {
    process.env.NEATLOGS_SESSION_NAME = 'Root Only Session';
    const plugin = await NeatlogsOpencodePlugin({});

    await runTurn(plugin, {
      sessionID: 'sess_root_only',
      prompt: 'Read index.ts',
      messageID: 'm1',
      withTool: true,
    });

    const roots = workflowRoots();
    const llmSpans = shipped.filter((s) => attr(s, 'neatlogs.span.kind') === 'LLM');
    const toolSpans = shipped.filter((s) => attr(s, 'neatlogs.span.kind') === 'TOOL');
    const completeSpans = shipped.filter((s) => s.name === 'neatlogs.trace.complete');

    expect(roots).toHaveLength(1);
    expect(llmSpans).toHaveLength(1);
    expect(toolSpans).toHaveLength(1);
    expect(completeSpans).toHaveLength(1);

    expect(attr(roots[0], SESSION_NAME_KEY)).toBe('Root Only Session');
    expect(attr(roots[0], 'neatlogs.workflow_name')).toBe('OpenCode');

    for (const child of [...llmSpans, ...toolSpans, ...completeSpans]) {
      expect(attr(child, SESSION_NAME_KEY)).toBeUndefined();
      expect(attr(child, 'neatlogs.workflow_name')).toBeUndefined();
    }
  });

  it('truncates root span.name to <= 255 Unicode code points while preserving 4-byte emoji surrogate pairs and " · Turn <N>" suffix', async () => {
    // 255 emoji code points (510 UTF-16 code units)
    process.env.NEATLOGS_SESSION_NAME = '🚀'.repeat(260);
    const plugin = await NeatlogsOpencodePlugin({});

    await runTurn(plugin, {
      sessionID: 'sess_emoji_1',
      prompt: 'hi',
      messageID: 'm1',
    });

    const [root1] = workflowRoots();
    const sessionName1 = String(attr(root1, SESSION_NAME_KEY));
    expect(Array.from(sessionName1)).toHaveLength(MAX_SESSION_NAME_CODE_POINTS);
    expect(hasLoneSurrogate(sessionName1)).toBe(false);

    expect(root1.name.endsWith(' · Turn 1')).toBe(true);
    expect(Array.from(root1.name)).toHaveLength(MAX_SESSION_NAME_CODE_POINTS);
    expect(hasLoneSurrogate(root1.name)).toBe(false);

    // Boundary where UTF-16 slicing would split a 4-byte emoji right before " · Turn 1"
    shipped = [];
    process.env.NEATLOGS_SESSION_NAME = `${'a'.repeat(245)}🚀trailing`;
    const plugin2 = await NeatlogsOpencodePlugin({});
    await runTurn(plugin2, {
      sessionID: 'sess_emoji_2',
      prompt: 'hi',
      messageID: 'm1',
    });

    const [root2] = workflowRoots();
    expect(root2.name).toBe(`${'a'.repeat(245)}🚀 · Turn 1`);
    expect(Array.from(root2.name)).toHaveLength(MAX_SESSION_NAME_CODE_POINTS);
    expect(hasLoneSurrogate(root2.name)).toBe(false);
  });

  it('hardens sanitizeSessionName for zero-width chars, AWS ASIA, github_pat_, Slack xox*, monotonic O(N) PEM, and linear slash trimming', async () => {
    // Zero-width format chars stripped before secret detection
    const zeroWidthSecret = [
      'Key ',
      's',
      'k-',
      '\u00AD\u200B\u200C\u200D\u2060\uFEFF',
      '1234567890',
      'abcdef1234',
      ' end',
    ].join('');
    expect(sanitizeSessionName(zeroWidthSecret)).toBe('Key [REDACTED] end');
    expect(sanitizeSessionName('\u00AD\u200B\u200C\u200D\u2060\uFEFF')).toBeUndefined();

    // Extended secret families: AWS ASIA, github_pat_, Slack xox*
    const awsStsSecret = ['STS ', 'AS', 'IA', 'IOSFODNN', '7EXAMPLE', ' ok'].join('');
    const githubPatSecret = [
      'PAT ',
      'git',
      'hub',
      '_',
      'pat',
      '_',
      '11AAAAAA',
      '0123456789',
      '_',
      'abcdefghij',
      '1234567890',
      ' ok',
    ].join('');
    const slackBotSecret = [
      'Bot ',
      'xo',
      'xb',
      '-',
      '1234567890',
      '-',
      'abcdef123456',
      ' ok',
    ].join('');
    const slackUserSecret = [
      'User ',
      'xo',
      'xe',
      '.',
      'xo',
      'xp',
      '-1-',
      'abcdef',
      '1234567890',
      ' ok',
    ].join('');
    expect(sanitizeSessionName(awsStsSecret)).toBe('STS [REDACTED] ok');
    expect(sanitizeSessionName(githubPatSecret)).toBe('PAT [REDACTED] ok');
    expect(sanitizeSessionName(slackBotSecret)).toBe('Bot [REDACTED] ok');
    expect(sanitizeSessionName(slackUserSecret)).toBe('User [REDACTED] ok');

    // Adversarial unclosed/repeated PEM markers stay strictly linear O(N)
    const pemAdversarial =
      ['-----BE', 'GIN A'].join('').repeat(200) +
      ['-----BE', 'GIN ', 'PRIVATE ', 'KEY-----'].join('') +
      ['-----E', 'ND X'].join('').repeat(200);
    const pemStart = performance.now();
    const pemResult = sanitizeSessionName(pemAdversarial);
    const pemElapsedMs = performance.now() - pemStart;
    expect(pemResult).toBeDefined();
    expect(pemElapsedMs).toBeLessThan(20);

    // Pathological trailing slashes on cwd stay strictly linear O(N)
    const slashBase = makeTempDir('nl-opencode-slash-');
    const slashRepo = join(slashBase, 'my-repo');
    mkdirSync(slashRepo, { recursive: true });
    const slashStart = performance.now();
    const plugin = await NeatlogsOpencodePlugin({ directory: `${slashRepo}${'/'.repeat(100_000)}` });
    await runTurn(plugin, { sessionID: 'slash12345', prompt: 'hi', messageID: 'm1' });
    const slashElapsedMs = performance.now() - slashStart;
    expect(attr(workflowRoots()[0], SESSION_NAME_KEY)).toBe('my-repo · slash123');
    expect(slashElapsedMs).toBeLessThan(50);
  });
});
