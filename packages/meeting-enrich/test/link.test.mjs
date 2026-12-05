import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { runMeetingLinkCli } from '../bin/meeting-link.mjs';
import {
  SUBMIT_LINKS_ALLOWED_TOOL_NAMES,
  applyLinksAntiSpamGate,
  buildAcpChildEnv,
  buildDiscoveryPrompt,
  buildOpencodeReadOnlyConfig,
  createSubmitLinksStdioServer,
  discoverMeetingLinks,
  evaluateToolPermission,
  extractAgentJson,
  parseAgentCommand,
  readContainedTextFile,
  selectPermissionOutcome,
  startSubmitLinksHttpServer,
} from '../src/link/index.mjs';
import { assertStrictJsonSchema } from '../src/schemas/index.mjs';
import { LinksV1Schema } from '../src/schemas/links.mjs';

const execFileAsync = promisify(execFile);
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(PKG_ROOT, 'bin', 'meeting-link.mjs');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-link-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

function makeCaptureStream() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
        return true;
      },
    },
    read() {
      return buf;
    },
  };
}

function makeSampleMinutes(overrides = {}) {
  return {
    schemaVersion: 'minutes.v1',
    sessionId: 'abc-defg-hij_1794330240000',
    title: 'Weekly Architecture Sync',
    transcriptUtterancesSha256: 'a'.repeat(64),
    model: 'local:default',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections: [
      {
        heading: 'Decisions & Actions',
        items: [
          {
            id: 'item-1',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Adopt the new telemetry schema described in the Q4 architecture doc.',
            context: 'Replaces the legacy CSV format.',
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002'],
          },
          {
            id: 'item-2',
            speaker: 'Sam Lee',
            modality: 'action',
            text: 'Audit retry backoff behavior before Friday.',
            context: 'See existing issue PROJ-10 for baseline.',
            owner: 'Sam Lee',
            dueText: 'Friday',
            explicitCommitment: true,
            utteranceIds: ['u004'],
          },
        ],
      },
    ],
    unclearSpans: [
      {
        raw: 'ack me gateway',
        utteranceId: 'u003',
        candidates: ['ACME', 'ACM'],
      },
    ],
    ...overrides,
  };
}

function makeSampleCalendar() {
  return {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'time-window',
    eventId: 'evt_1',
    recurringEventId: 'rec_1',
    title: 'Weekly Architecture Sync',
    startTime: Date.parse('2026-11-10T17:00:00Z'),
    endTime: Date.parse('2026-11-10T18:00:00Z'),
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [
      { name: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
      { name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false },
    ],
    description: 'Tracking ticket PROJ-10 and https://docs.example.com/agenda',
    htmlLink: null,
    location: null,
    attachments: [],
    links: ['https://docs.example.com/agenda'],
  };
}

async function writeMockAcpServer(filePath) {
  const sdkAcpUrl = new URL(
    '../../../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js',
    import.meta.url,
  ).href;

  const script = `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkAcpUrl)};

const scenario = process.env.MOCK_ACP_SCENARIO || 'happy-repair';
const recordFile = process.env.MOCK_ACP_RECORD || '';

const events = [];
function record(entry) {
  events.push(entry);
  if (recordFile) {
    fs.writeFileSync(recordFile, JSON.stringify(events, null, 2));
  }
}

let initialized = false;
let sessionSeq = 0;
let turnCount = 0;
let sessionMcpServers = [];

const app = acp.agent({ name: 'mock-acp-agent' });

app.onRequest(acp.methods.agent.initialize, async ({ params }) => {
  initialized = true;
  record({
    method: 'initialize',
    protocolVersion: params.protocolVersion,
    clientCapabilities: params.clientCapabilities,
    opencodeConfig: process.env.OPENCODE_CONFIG_CONTENT || null,
  });
  const supportsHttpMcp = scenario === 'http-submit' || scenario === 'skip-submit-prose';
  return {
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'mock-acp-agent', version: '1.0.0' },
    agentCapabilities: {
      loadSession: false,
      mcpCapabilities: { http: supportsHttpMcp, sse: false },
    },
  };
});

app.onRequest(acp.methods.agent.session.new, async ({ params }) => {
  if (!initialized) {
    throw acp.RequestError.invalidRequest(undefined, 'initialize must precede session/new');
  }
  sessionSeq += 1;
  const sessionId = 'sess-' + sessionSeq;
  sessionMcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
  record({
    method: 'session/new',
    cwd: params.cwd,
    sessionId,
    mcpServerNames: sessionMcpServers.map((s) => s.name),
    mcpServerTypes: sessionMcpServers.map((s) => s.type || 'stdio'),
  });
  return { sessionId };
});

app.onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
  turnCount += 1;
  const promptText = (params.prompt || []).map((b) => (b.type === 'text' ? b.text : '')).join('\\n');
  record({ method: 'session/prompt', turn: turnCount, sessionId: params.sessionId, promptText });

  if (scenario === 'hang') {
    await new Promise(() => {});
  }

  if (scenario === 'happy-repair') {
    if (turnCount === 1) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-read-1',
          kind: 'read',
          title: 'Read vault note',
          status: 'in_progress',
        },
      });

      const perm1 = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-read-1',
          kind: 'read',
          name: 'read_file',
          title: 'Read Q4-architecture.md',
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      record({ permission: 'tc-read-1', outcome: perm1.outcome });

      const readRes = await client.request(acp.methods.client.fs.readTextFile, {
        sessionId: params.sessionId,
        path: path.join(process.cwd(), 'notes', 'Q4-architecture.md'),
      });
      record({ fsRead: 'Q4-architecture.md', length: readRes.content.length });

      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-read-1',
          status: 'completed',
        },
      });

      const perm2 = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-mcp-1',
          kind: 'other',
          name: 'confluence_search',
          title: 'Search docs for telemetry schema',
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      record({ permission: 'tc-mcp-1', outcome: perm2.outcome });

      // Emit malformed schema on turn 1 to force 1-turn repair on the same open session
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '{"cues": "invalid-not-array"}' },
        },
      });
      return { stopReason: 'end_turn' };
    }

    // Turn 2: repair turn returns fenced valid JSON with >10 verified, duplicate target, and empty evidenceQuote
    const verifiedItems = [];
    // Item 0: empty evidenceQuote (must be dropped by gate)
    verifiedItems.push({
      cueId: 'cue-1',
      relation: 'resolves_reference',
      target: {
        source: 'vault',
        id: 'notes/empty-quote.md',
        title: 'Should Be Dropped',
        url: null,
        status: null,
        updatedAt: null,
      },
      evidenceQuote: '   ',
      rationale: 'Missing evidence quote',
      utteranceIds: ['u002'],
    });
    // Items 1..12: includes duplicate of docs/1 at index 11
    for (let i = 1; i <= 12; i += 1) {
      const targetId = i === 11 ? 'notes/doc-1.md' : 'notes/doc-' + i + '.md';
      verifiedItems.push({
        cueId: 'cue-1',
        relation: i === 1 ? 'resolves_reference' : 'background_spec',
        target: {
          source: 'vault',
          id: targetId,
          title: 'Doc ' + i,
          url: null,
          status: 'active',
          updatedAt: '2026-11-01',
        },
        evidenceQuote: 'Telemetry schema v2 replaces CSV export (' + i + ').',
        rationale: 'Supports decision ' + i,
        utteranceIds: ['u002'],
      });
    }

    const payload = {
      cues: [
        {
          id: 'cue-1',
          kind: 'implicit_artifact',
          text: 'Q4 architecture doc referenced without link',
          utteranceIds: ['u002'],
        },
      ],
      verified: verifiedItems,
      possibleRelated: [
        {
          target: { source: 'vault', id: 'notes/doc-1.md', title: 'Duplicate of verified', url: null },
          rationale: 'Should be deduped against verified',
        },
        {
          target: { source: 'docs', id: 'RFC-1', title: 'RFC 1', url: 'https://docs.example.com/rfc-1' },
          rationale: 'Related 1',
        },
        {
          target: { source: 'docs', id: 'RFC-2', title: 'RFC 2', url: null },
          rationale: 'Related 2',
        },
        {
          target: { source: 'docs', id: 'RFC-3', title: 'RFC 3', url: null },
          rationale: 'Related 3',
        },
        {
          target: { source: 'docs', id: 'RFC-4', title: 'RFC 4', url: null },
          rationale: 'Related 4 (exceeds cap of 3)',
        },
      ],
    };

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '\`\`\`json\\n' + JSON.stringify(payload) + '\\n\`\`\`' },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'security-probes') {
    const pEdit = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: { toolCallId: 'tc-edit', kind: 'edit', name: 'edit_file', title: 'Edit note.md' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ probe: 'edit', outcome: pEdit.outcome });

    const pJiraCreate = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'tc-jira-create',
        kind: 'other',
        name: 'jira_create_issue',
        title: 'jira_create_issue',
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ probe: 'jira_create_issue', outcome: pJiraCreate.outcome });

    const pShellInject = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'tc-exec-inject',
        kind: 'execute',
        name: 'bash',
        title: 'Execute rg',
        rawInput: { command: 'rg ACME; rm -rf /' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ probe: 'exec_inject', outcome: pShellInject.outcome });

    const pSafeExec = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'tc-exec-safe',
        kind: 'execute',
        name: 'bash',
        title: 'Search ACME',
        rawInput: { command: 'rg ACME' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ probe: 'exec_safe', outcome: pSafeExec.outcome });

    let traversalError = null;
    try {
      await client.request(acp.methods.client.fs.readTextFile, {
        sessionId: params.sessionId,
        path: path.join(process.cwd(), '..', 'outside-secret.txt'),
      });
    } catch (err) {
      traversalError = { code: err?.code ?? null, message: err?.message ?? String(err) };
    }
    record({ probe: 'traversal', error: traversalError });

    const finalPayload = {
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'background_spec',
          target: {
            source: 'glossary',
            id: 'ACME',
            title: 'ACME Definition',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'ACME stands for ACME Telemetry Engine.',
          rationale: 'Clarifies unclear term after rejected mutating probes did not abort session.',
          utteranceIds: ['u003'],
        },
      ],
      possibleRelated: [],
    };
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(finalPayload) },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'always-invalid') {
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'not valid json at all' },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'cancelled-repair') {
    if (turnCount === 1) {
      const pReadUpdate = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-read-update',
          kind: 'read',
          name: 'read',
          title: 'Meetings/2026-11-03 1230 Software Planning Update.md',
          locations: [
            {
              path: path.join(
                process.cwd(),
                'Meetings',
                '2026-11-03 1230 Software Planning Update.md',
              ),
            },
          ],
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      record({ permission: 'tc-read-update', outcome: pReadUpdate.outcome });

      const pJiraJql = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-jira-jql',
          kind: 'execute',
          name: 'bash',
          title: 'Search Jira updated issues',
          rawInput: {
            command: "jira search -l 30 'project IN (A, B) AND updated >= -45d'",
          },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      record({ permission: 'tc-jira-jql', outcome: pJiraJql.outcome });

      const pCalUpdate = await client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: 'tc-cal-update',
          kind: 'other',
          name: 'calendar_events_update',
          title: 'calendar_events_update',
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
        ],
      });
      record({ permission: 'tc-cal-update', outcome: pCalUpdate.outcome });

      // Turn 1 ends with cancelled and empty text
      return { stopReason: 'cancelled' };
    }

    const recoveredPayload = {
      cues: [
        {
          id: 'cue-1',
          kind: 'decision_continuity',
          text: 'Prior planning update note found',
          utteranceIds: ['u002'],
        },
      ],
      verified: [
        {
          cueId: 'cue-1',
          relation: 'prior_decision',
          target: {
            source: 'vault',
            id: 'Meetings/2026-11-03 1230 Software Planning Update.md',
            title: 'Software Planning Update',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Telemetry schema v2 replaces CSV export.',
          rationale: 'Recovered cleanly after cancelled turn via no-tools repair prompt.',
          utteranceIds: ['u002'],
        },
      ],
      possibleRelated: [],
    };
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(recoveredPayload) },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'http-submit') {
    const httpCfg = sessionMcpServers.find((s) => s.type === 'http');
    if (!httpCfg) {
      throw acp.RequestError.internalError(undefined, 'Missing HTTP MCP server config');
    }
    const permSubmit = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'tc-submit-http',
        kind: 'other',
        name: 'meeting_link_output_submit_links',
        title: 'Submit links payload',
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ permission: 'tc-submit-http', outcome: permSubmit.outcome });

    const baseHeaders = { 'Content-Type': 'application/json' };
    for (const h of httpCfg.headers || []) {
      baseHeaders[h.name] = h.value;
    }

    const initRes = await fetch(httpCfg.url, {
      method: 'POST',
      headers: baseHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock', version: '1' } },
      }),
    });
    const mcpSessionId = initRes.headers.get('mcp-session-id');
    const initJson = await initRes.json();
    const sessionHeaders = { ...baseHeaders, ...(mcpSessionId ? { 'Mcp-Session-Id': mcpSessionId } : {}) };

    const notifRes = await fetch(httpCfg.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });

    const listRes = await fetch(httpCfg.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const listJson = await listRes.json();

    const badCallRes = await fetch(httpCfg.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'submit_links', arguments: { cues: 'not-an-array' } },
      }),
    });
    const badCallJson = await badCallRes.json();

    const validPayload = {
      cues: [
        {
          id: 'cue-http-1',
          kind: 'implicit_artifact',
          text: 'Q4 architecture doc referenced via MCP',
          utteranceIds: ['u002'],
        },
      ],
      verified: [
        {
          cueId: 'cue-http-1',
          relation: 'resolves_reference',
          target: {
            source: 'vault',
            id: 'notes/Q4-architecture.md',
            title: 'Q4 Architecture',
            url: null,
            status: 'approved',
            updatedAt: null,
          },
          evidenceQuote: 'Telemetry schema v2 replaces CSV export.',
          rationale: 'Submitted directly through HTTP MCP submit_links tool.',
          utteranceIds: ['u002'],
        },
      ],
      possibleRelated: [],
    };

    const goodCallRes = await fetch(httpCfg.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'submit_links', arguments: validPayload },
      }),
    });
    const goodCallJson = await goodCallRes.json();

    record({
      httpMcp: {
        initProtocol: initJson.result?.protocolVersion ?? null,
        notifStatus: notifRes.status,
        tools: (listJson.result?.tools || []).map((t) => t.name),
        badCallIsError: badCallJson.result?.isError ?? null,
        goodCallIsError: goodCallJson.result?.isError ?? null,
      },
    });

    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Done. Links were submitted via submit_links.' },
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'stdio-submit') {
    const stdioCfg = sessionMcpServers.find((s) => typeof s.command === 'string');
    if (!stdioCfg) {
      throw acp.RequestError.internalError(undefined, 'Missing stdio MCP server config');
    }
    const permStdio = await client.request(acp.methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: 'tc-submit-stdio',
        kind: null,
        name: 'submit_links',
        title: 'submit_links',
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    });
    record({ permission: 'tc-submit-stdio', outcome: permStdio.outcome });

    const mcpEnv = { ...process.env };
    for (const pair of stdioCfg.env || []) {
      mcpEnv[pair.name] = pair.value;
    }
    const mcpChild = spawn(stdioCfg.command, stdioCfg.args || [], {
      env: mcpEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: mcpChild.stdout, crlfDelay: Infinity });
    const pending = new Map();
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    });
    const callStdio = (id, method, paramsObj) =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: paramsObj }) + '\\n');
      });

    await callStdio(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mock', version: '1' } });
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
    const toolsList = await callStdio(2, 'tools/list', {});
    const callResult = await callStdio(3, 'tools/call', {
      name: 'submit_links',
      arguments: {
        cues: [],
        verified: [
          {
            cueId: null,
            relation: 'background_spec',
            target: {
              source: 'vault',
              id: 'notes/stdio-doc.md',
              title: 'Stdio Doc',
              url: null,
              status: null,
              updatedAt: null,
            },
            evidenceQuote: 'Submitted through stdio MCP fallback.',
            rationale: 'Verifies stdio MCP fallback when http is unsupported.',
            utteranceIds: ['u002'],
          },
        ],
        possibleRelated: [],
      },
    });
    mcpChild.stdin.end();
    await new Promise((resolve) => mcpChild.once('exit', resolve));
    record({
      stdioMcp: {
        tools: (toolsList.result?.tools || []).map((t) => t.name),
        callIsError: callResult.result?.isError ?? null,
      },
    });
    return { stopReason: 'end_turn' };
  }

  if (scenario === 'skip-submit-prose') {
    const prosePayload = {
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'background_spec',
          target: {
            source: 'docs',
            id: 'PROSE-1',
            title: 'Prose Fallback Doc',
            url: 'https://docs.example.com/prose-1',
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Fallback prose JSON works when submit_links is skipped.',
          rationale: 'Agent emitted prose JSON instead of calling submit_links.',
          utteranceIds: ['u002'],
        },
      ],
      possibleRelated: [],
    };
    await client.notify(acp.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(prosePayload) },
      },
    });
    return { stopReason: 'end_turn' };
  }

  throw acp.RequestError.internalError(undefined, 'Unknown mock scenario: ' + scenario);
});

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const conn = app.connect(stream);
await conn.closed;
`;

  await fsp.writeFile(filePath, script, { encoding: 'utf8', mode: 0o755 });
}

test('permissions policy enforces read-only OPENCODE_CONFIG_CONTENT, kind/verb gates, path containment, and command allowlist', () => {
  const roCfg = buildOpencodeReadOnlyConfig();
  assert.deepEqual(roCfg.permission, {
    '*': 'ask',
    bash: 'ask',
    read: 'ask',
    grep: 'ask',
    glob: 'ask',
    list: 'ask',
    webfetch: 'ask',
    task: 'deny',
    edit: 'deny',
    write: 'deny',
    patch: 'deny',
    todowrite: 'deny',
    execute: 'deny',
  });

  const opencodeEnv = buildAcpChildEnv('/usr/local/bin/opencode', ['acp'], {
    PATH: '/usr/bin',
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      model: 'custom/model',
      permission: { edit: 'allow', '*': 'allow', custom_mutator: 'allow' },
    }),
  });
  const parsedInjected = JSON.parse(opencodeEnv.OPENCODE_CONFIG_CONTENT);
  assert.equal(parsedInjected.model, 'custom/model');
  assert.equal(parsedInjected.permission.edit, 'deny');
  assert.equal(parsedInjected.permission.task, 'deny');
  assert.equal(parsedInjected.permission.execute, 'deny');
  assert.equal(parsedInjected.permission['*'], 'ask');
  assert.equal(parsedInjected.permission.read, 'ask');
  assert.equal(parsedInjected.permission.custom_mutator, undefined);

  const customEnv = buildAcpChildEnv('node', ['mock.mjs'], { PATH: '/usr/bin' });
  assert.equal(customEnv.OPENCODE_CONFIG_CONTENT, undefined);

  // Kind blocks
  for (const kind of ['edit', 'delete', 'move', 'switch_mode']) {
    const res = evaluateToolPermission({ kind, title: 'Do thing' });
    assert.equal(res.allowed, false, `kind=${kind} must be denied`);
  }

  // Mutating verbs even with kind=other or kind=fetch
  for (const toolCall of [
    { kind: 'other', name: 'jira_create_issue', title: 'jira_create_issue' },
    { kind: 'other', name: 'calendar_events_update', title: 'calendar_events_update' },
    {
      kind: 'other',
      title: 'calendar_events_update',
      locations: [{ path: '/tmp/mock-vault/notes/a.md' }],
    },
    { kind: 'other', title: 'linearCreateComment' },
    { kind: 'fetch', title: 'slack_post_message' },
    { kind: 'fetch', title: 'HTTP call', rawInput: { method: 'POST', url: 'https://api.example.com' } },
    { kind: 'other', name: 'confluence_update_page' },
    { kind: 'other', title: 'transition_ticket' },
    { kind: 'other', title: 'close_pr' },
    { kind: 'other', title: 'git_push' },
    { kind: 'other', name: 'db_insert_row' },
    { kind: 'other', name: 'record_upsert' },
    { kind: 'other', name: 'log_append' },
    { kind: 'other', name: 'file_upload' },
    { kind: 'other', name: 'ticket_archive' },
    { kind: 'other', name: 'page_rename' },
    { kind: 'other', name: 'issue_assign' },
    { kind: 'other', name: 'doc_publish' },
    { kind: 'other', name: 'pr_approve' },
    { kind: 'other', name: 'table_drop' },
    { kind: 'other', name: 'table_truncate' },
    { kind: 'other', name: 'shell_exec' },
    { kind: 'other', name: 'sql_execute' },
    { kind: 'other', name: 'script_run' },
  ]) {
    const res = evaluateToolPermission(toolCall, { allowedReadRoots: ['/tmp/mock-vault'] });
    assert.equal(res.allowed, false, `${JSON.stringify(toolCall)} must be denied`);
  }

  // Allowed read-only tools (including "Update" / mutating words inside filenames/queries)
  for (const toolCall of [
    { kind: 'read', name: 'read_file', title: 'Read docs/spec.md' },
    {
      kind: 'read',
      title: 'Meetings/2026-11-03 1230 Software Planning Update.md',
    },
    { kind: 'search', name: 'grep', title: 'Search vault for update' },
    { kind: 'glob', name: 'glob', title: 'Meetings/*Update*.md' },
    { kind: 'grep', name: 'grep', title: 'update|create' },
    { kind: 'list', name: 'list', title: 'Meetings/Updates' },
    { kind: 'fetch', title: 'Fetch spec', rawInput: { method: 'GET' } },
    { kind: 'think', title: 'Analyze cues and whether to update summary' },
    { kind: 'other', name: 'confluence_search', title: 'Search Confluence' },
    { kind: 'other', name: 'jira_get_issue', title: 'Get issue output' },
  ]) {
    const res = evaluateToolPermission(toolCall);
    assert.equal(res.allowed, true, `${JSON.stringify(toolCall)} must be allowed (${res.reason})`);
  }

  // Execute command allowlist & metacharacter checks
  assert.equal(evaluateToolPermission({ kind: 'execute', rawInput: { command: 'jira show PROJ-42' } }).allowed, true);
  assert.equal(evaluateToolPermission({ kind: 'execute', rawInput: { command: 'jira search "status = Open"' } }).allowed, true);
  assert.equal(
    evaluateToolPermission({
      kind: 'execute',
      rawInput: { command: "jira search -l 30 'project IN (A, B) AND updated >= -45d'" },
    }).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission({
      kind: 'execute',
      rawInput: { command: "jira search 'updated <= -7d'" },
    }).allowed,
    true,
  );
  assert.equal(evaluateToolPermission({ kind: 'execute', rawInput: { command: 'gws calendar events list' } }).allowed, true);
  assert.equal(evaluateToolPermission({ kind: 'execute', rawInput: { command: 'gws calendar events get --event evt-1' } }).allowed, true);
  assert.equal(evaluateToolPermission({ kind: 'execute', rawInput: { command: 'gws calendar calendarList list' } }).allowed, true);
  assert.equal(
    evaluateToolPermission({ kind: 'execute', title: 'rg "update" docs/', rawInput: { command: 'rg "update" docs/' } }).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission({ kind: 'execute', name: 'execute', rawInput: { command: 'rg ACME docs/' } }).allowed,
    true,
  );

  for (const badCmd of [
    'custom-org-cli ACME',
    'gws calendar events insert --summary test',
    'gws calendar events delete --event evt-1',
    'rg ACME; rm -rf /',
    'rg ACME && id',
    'rg foo | sh',
    'rg $(whoami)',
    'rg $HOME',
    'rg foo\\bar',
    'rg `id`',
    'rg ACME\nrm -rf /',
    'rg foo > out.txt',
    'rg --pre sh foo',
    'rg "--pre=sh" foo',
    'rg "--pre=sh"',
    "rg '--pre' sh foo",
    'rg "--hostname-bin=id" foo',
    "jira search 'a' > /tmp/pwn",
    "jira search 'a'; rm -rf /",
    'jira search "a$(id)"',
    'jira search "updated >= -45d"',
    'jira search (A)',
    "jira search 'unclosed",
    'jira search "unclosed',
    'jira delete PROJ-42',
    'rm -rf /',
    'rmdir /tmp/x',
  ]) {
    const res = evaluateToolPermission({ kind: 'execute', rawInput: { command: badCmd } });
    assert.equal(res.allowed, false, `command "${badCmd}" must be denied`);
  }

  // Path containment on locations and rawInput.filePath / rawInput.path
  const vaultRoot = '/tmp/mock-vault';
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'read',
        name: 'read_file',
        locations: [{ path: '/tmp/mock-vault/notes/a.md', line: 1 }],
        rawInput: { filePath: 'notes/a.md' },
      },
      { allowedReadRoots: [vaultRoot] },
    ).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'read',
        title: 'Meetings/2026-11-03 1230 Software Planning Update.md',
        locations: [{ path: '/tmp/mock-vault/Meetings/2026-11-03 1230 Software Planning Update.md' }],
      },
      { allowedReadRoots: [vaultRoot] },
    ).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'other',
        name: 'read_file',
        title: 'Meetings/2026-11-03 1230 Software Planning Update.md',
        locations: [{ path: '/tmp/mock-vault/Meetings/2026-11-03 1230 Software Planning Update.md' }],
      },
      { allowedReadRoots: [vaultRoot] },
    ).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'read',
        name: 'read_file',
        locations: [{ path: '/etc/passwd' }],
      },
      { allowedReadRoots: [vaultRoot] },
    ).allowed,
    false,
  );
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'read',
        name: 'read_file',
        rawInput: { path: '../outside.txt' },
      },
      { allowedReadRoots: [vaultRoot] },
    ).allowed,
    false,
  );

  // Outcome selection returns selected reject_once, never cancelled when option exists
  const options = [
    { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
  ];
  assert.deepEqual(selectPermissionOutcome(options, true), {
    outcome: { outcome: 'selected', optionId: 'opt-allow' },
  });
  assert.deepEqual(selectPermissionOutcome(options, false), {
    outcome: { outcome: 'selected', optionId: 'opt-reject' },
  });

  // Command parsing with quotes
  assert.deepEqual(parseAgentCommand('node "/tmp/my dir/agent.mjs" --flag'), {
    command: 'node',
    args: ['/tmp/my dir/agent.mjs', '--flag'],
    display: 'node "/tmp/my dir/agent.mjs" --flag',
  });
});

test('anti-spam gate drops empty evidenceQuote, invalid relations, duplicates, and caps verified<=10 / possibleRelated<=3', () => {
  const verified = [
    {
      cueId: 'c1',
      relation: 'resolves_reference',
      target: { source: 'vault', id: 'doc-empty', title: 'Empty', url: null, status: null, updatedAt: null },
      evidenceQuote: '   ',
      rationale: 'empty quote',
      utteranceIds: ['u001'],
    },
    {
      cueId: 'c1',
      relation: 'invented_relation',
      target: { source: 'vault', id: 'doc-bad-rel', title: 'Bad Rel', url: null, status: null, updatedAt: null },
      evidenceQuote: 'Some quote',
      rationale: 'bad relation',
      utteranceIds: ['u001'],
    },
  ];

  for (let i = 1; i <= 12; i += 1) {
    verified.push({
      cueId: 'c1',
      relation: 'background_spec',
      target: {
        source: i === 2 ? 'VAULT' : 'vault',
        id: i === 2 ? 'DOC-1' : `doc-${i}`,
        title: `Doc ${i}`,
        url: null,
        status: null,
        updatedAt: null,
      },
      evidenceQuote: `Quote ${i}`,
      rationale: `Rationale ${i}`,
      utteranceIds: ['u001', 'u001'],
    });
  }

  const out = applyLinksAntiSpamGate(
    {
      cues: [{ id: 'c1', kind: 'implicit_artifact', text: 'Doc ref', utteranceIds: ['u001', 'u001'] }],
      verified,
      possibleRelated: [
        { target: { source: 'vault', id: 'doc-1', title: 'Dup of verified', url: null }, rationale: 'dup' },
        { target: { source: 'jira', id: 'PROJ-1', title: 'P1', url: null }, rationale: 'r1' },
        { target: { source: 'jira', id: 'PROJ-2', title: 'P2', url: null }, rationale: 'r2' },
        { target: { source: 'jira', id: 'PROJ-3', title: 'P3', url: null }, rationale: 'r3' },
        { target: { source: 'jira', id: 'PROJ-4', title: 'P4', url: null }, rationale: 'r4' },
      ],
    },
    {
      sessionId: 'sess-1',
      agent: 'mock-agent',
      trace: { steps: 1, toolCalls: 2, rejectedCount: 0, durationMs: 12 },
    },
  );

  const parsed = LinksV1Schema.parse(out);
  assert.equal(parsed.verified.length, 10);
  assert.equal(parsed.verified[0].target.id, 'doc-1');
  assert.deepEqual(parsed.verified[0].utteranceIds, ['u001']);
  assert.equal(parsed.verified.some((v) => v.target.id === 'doc-empty'), false);
  assert.equal(parsed.verified.some((v) => v.target.id === 'doc-bad-rel'), false);
  assert.equal(parsed.possibleRelated.length, 3);
  assert.deepEqual(
    parsed.possibleRelated.map((p) => p.target.id),
    ['PROJ-1', 'PROJ-2', 'PROJ-3'],
  );

  // URL sanitization & hallucinated utteranceId stripping
  const sanitized = applyLinksAntiSpamGate(
    {
      cues: [{ id: 'c1', kind: 'implicit_artifact', text: 'Ref', utteranceIds: ['u001', 'u999'] }],
      verified: [
        {
          cueId: 'c1',
          relation: 'resolves_reference',
          target: {
            source: 'docs',
            id: 'SPEC-1',
            title: 'Spec 1',
            url: 'https://docs.example.com/a b(1)',
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Quote',
          rationale: 'Valid http url with spaces and parens',
          utteranceIds: ['u001', 'u999'],
        },
        {
          cueId: 'c1',
          relation: 'background_spec',
          target: {
            source: 'vault',
            id: 'evil-1',
            title: 'Evil JS',
            url: 'javascript:alert(1)',
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Quote 2',
          rationale: 'Unsafe javascript scheme',
          utteranceIds: ['u001'],
        },
        {
          cueId: 'c1',
          relation: 'background_spec',
          target: {
            source: 'vault',
            id: 'evil-2',
            title: 'Evil Obsidian',
            url: 'obsidian://open?path=/etc/passwd',
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Quote 3',
          rationale: 'Unsafe obsidian scheme',
          utteranceIds: ['u001'],
        },
      ],
      possibleRelated: [
        {
          target: { source: 'vault', id: 'evil-3', title: 'File URL', url: 'file:///etc/passwd' },
          rationale: 'Unsafe file scheme',
        },
      ],
    },
    {
      sessionId: 'sess-2',
      agent: 'mock-agent',
      validUtteranceIds: ['u001'],
    },
  );
  assert.deepEqual(sanitized.cues[0].utteranceIds, ['u001']);
  assert.deepEqual(sanitized.verified[0].utteranceIds, ['u001']);
  assert.equal(sanitized.verified[0].target.url, 'https://docs.example.com/a%20b%281%29');
  assert.equal(sanitized.verified[1].target.url, null);
  assert.equal(sanitized.verified[2].target.url, null);
  assert.equal(sanitized.possibleRelated[0].target.url, null);
});

test('readContainedTextFile enforces realpath containment and rejects traversal and symlink escapes', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    const outsideDir = path.join(tmpDir, 'outside');
    await fsp.mkdir(vaultDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    const insideFile = path.join(vaultDir, 'note.md');
    const dotdotNameFile = path.join(vaultDir, '..hidden.md');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    const symlinkEscape = path.join(vaultDir, 'escape.txt');

    await fsp.writeFile(insideFile, 'line1\nline2\nline3\n', 'utf8');
    await fsp.writeFile(dotdotNameFile, 'hidden inside vault', 'utf8');
    await fsp.writeFile(outsideFile, 'TOP_SECRET', 'utf8');
    await fsp.symlink(outsideFile, symlinkEscape);

    const okRes = await readContainedTextFile(
      { path: insideFile, line: 2, limit: 1 },
      { cwd: vaultDir },
    );
    assert.equal(okRes.content, 'line2');

    const dotdotRes = await readContainedTextFile(
      { path: dotdotNameFile },
      { cwd: vaultDir },
    );
    assert.equal(dotdotRes.content, 'hidden inside vault');

    await assert.rejects(
      () => readContainedTextFile({ path: path.join(vaultDir, '..', 'outside', 'secret.txt') }, { cwd: vaultDir }),
      /escapes allowed read roots/,
    );

    await assert.rejects(
      () => readContainedTextFile({ path: symlinkEscape }, { cwd: vaultDir }),
      /resolves outside allowed read roots/,
    );
  });
});

test('buildDiscoveryPrompt includes calendar/notes/unclearSpans and lists explicit references to exclude', () => {
  const prompt = buildDiscoveryPrompt({
    minutes: makeSampleMinutes(),
    calendar: makeSampleCalendar(),
    userNotes: 'Check https://docs.example.com/manual and PROJ-99',
    vaultDir: '/tmp/vault',
  });
  assert.match(prompt, /Weekly Architecture Sync/);
  assert.match(prompt, /ack me gateway/);
  assert.match(prompt, /`read`, `glob`, and `grep`/);
  assert.match(prompt, /submit_links/);
  assert.match(prompt, /meeting_link_output_submit_links/);
  assert.match(prompt, /<= 12/);
  assert.match(prompt, /jira show/);
  assert.match(prompt, /jira search/);
  assert.match(prompt, /NEVER use shell `for` loops/);
  assert.match(prompt, /uv run/);
  assert.match(prompt, /Already-Explicit References \(Exclude\)/);
  assert.match(prompt, /PROJ-10/);
  assert.match(prompt, /PROJ-99/);
  assert.match(prompt, /https:\/\/docs\.example\.com\/agenda/);
  assert.match(prompt, /https:\/\/docs\.example\.com\/manual/);

  const fenced = extractAgentJson('Here you go:\n```json\n{"cues":[],"verified":[],"possibleRelated":[]}\n```');
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.data, { cues: [], verified: [], possibleRelated: [] });

  const multiFenced = extractAgentJson(
    'Example:\n```json\n{"example":true}\n```\nFinal answer:\n```json\n{"cues":[],"verified":[{"cueId":null,"relation":"background_spec","target":{"source":"docs","id":"D1","title":"T","url":null,"status":null,"updatedAt":null},"evidenceQuote":"Q","rationale":"R","utteranceIds":[]}],"possibleRelated":[]}\n```',
  );
  assert.equal(multiFenced.ok, true);
  assert.equal(multiFenced.data.verified.length, 1);
  assert.equal(multiFenced.data.verified[0].target.id, 'D1');
});

test('discoverMeetingLinks handles full stdio ACP lifecycle, read approval, 1-turn schema repair, and anti-spam gate', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(path.join(vaultDir, 'notes'), { recursive: true });
    await fsp.writeFile(
      path.join(vaultDir, 'notes', 'Q4-architecture.md'),
      '# Q4 Architecture\nTelemetry schema v2 replaces CSV export.\n',
      'utf8',
    );

    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    const recordFile = path.join(tmpDir, 'acp-record.json');
    await writeMockAcpServer(mockServerPath);

    const progressEvents = [];
    const linksV1 = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      calendar: makeSampleCalendar(),
      userNotes: 'Confirm whether telemetry schema v2 is approved.',
      vaultDir,
      agentCmd: [process.execPath, mockServerPath],
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'happy-repair',
        MOCK_ACP_RECORD: recordFile,
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    const validated = LinksV1Schema.parse(linksV1);
    assert.equal(validated.schemaVersion, 'links.v1');
    assert.equal(validated.sessionId, 'abc-defg-hij_1794330240000');
    assert.equal(validated.agent, 'mock-acp-agent@1.0.0');
    assert.equal(validated.cues.length, 1);
    assert.equal(validated.verified.length, 10);
    assert.equal(validated.verified[0].target.id, 'notes/doc-1.md');
    assert.equal(validated.possibleRelated.length, 3);
    assert.deepEqual(
      validated.possibleRelated.map((p) => p.target.id),
      ['RFC-1', 'RFC-2', 'RFC-3'],
    );
    assert.equal(validated.trace.steps, 2);
    assert.ok(validated.trace.toolCalls >= 2);
    assert.equal(validated.trace.rejectedCount, 0);

    const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    assert.equal(recorded[0].method, 'initialize');
    assert.equal(recorded[0].protocolVersion, 1);
    assert.deepEqual(recorded[0].clientCapabilities.fs, {
      readTextFile: true,
      writeTextFile: false,
    });
    assert.equal(recorded[0].clientCapabilities.terminal, false);
    assert.equal(recorded[1].method, 'session/new');
    assert.equal(recorded[1].cwd, fs.realpathSync(vaultDir));

    const permRead = recorded.find((e) => e.permission === 'tc-read-1');
    assert.deepEqual(permRead.outcome, { outcome: 'selected', optionId: 'allow_once' });
    const permMcp = recorded.find((e) => e.permission === 'tc-mcp-1');
    assert.deepEqual(permMcp.outcome, { outcome: 'selected', optionId: 'allow_once' });
    const fsRead = recorded.find((e) => e.fsRead === 'Q4-architecture.md');
    assert.ok(fsRead && fsRead.length > 10);

    const promptTurns = recorded.filter((e) => e.method === 'session/prompt');
    assert.equal(promptTurns.length, 2);
    assert.match(promptTurns[1].promptText, /did not match the required JSON schema/);

    assert.ok(progressEvents.some((e) => e.type === 'tool_call' && e.toolCallId === 'tc-read-1'));
    assert.ok(progressEvents.some((e) => e.type === 'schema_repair'));
  });
});

test('discoverMeetingLinks rejects edit, jira_create_issue (other), shell injection, and path traversal without aborting session', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(vaultDir, { recursive: true });
    await fsp.writeFile(path.join(tmpDir, 'outside-secret.txt'), 'SECRET_VALUE', 'utf8');

    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    const recordFile = path.join(tmpDir, 'acp-security-record.json');
    await writeMockAcpServer(mockServerPath);

    const linksV1 = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      vaultDir,
      agentCmd: `${process.execPath} ${JSON.stringify(mockServerPath)}`,
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'security-probes',
        MOCK_ACP_RECORD: recordFile,
      },
    });

    const validated = LinksV1Schema.parse(linksV1);
    assert.equal(validated.verified.length, 1);
    assert.equal(validated.verified[0].target.id, 'ACME');
    assert.equal(validated.trace.rejectedCount, 4);

    const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    for (const probeName of ['edit', 'jira_create_issue', 'exec_inject']) {
      const entry = recorded.find((e) => e.probe === probeName);
      assert.ok(entry, `missing probe ${probeName}`);
      assert.deepEqual(entry.outcome, { outcome: 'selected', optionId: 'reject_once' });
    }
    const safeExec = recorded.find((e) => e.probe === 'exec_safe');
    assert.deepEqual(safeExec.outcome, { outcome: 'selected', optionId: 'allow_once' });

    const traversal = recorded.find((e) => e.probe === 'traversal');
    assert.ok(traversal?.error);
    assert.equal(traversal.error.code, -32602);
    assert.match(traversal.error.message, /Invalid params|escapes allowed read roots/i);
  });
});

test('discoverMeetingLinks allows read on Update filenames and single-quoted JQL, rejects calendar_events_update, and recovers from stopReason=cancelled via no-tools repair prompt', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(path.join(vaultDir, 'Meetings'), { recursive: true });
    await fsp.writeFile(
      path.join(vaultDir, 'Meetings', '2026-11-03 1230 Software Planning Update.md'),
      '# Software Planning Update\nTelemetry schema v2 replaces CSV export.\n',
      'utf8',
    );

    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    const recordFile = path.join(tmpDir, 'acp-cancelled-record.json');
    await writeMockAcpServer(mockServerPath);

    const progressEvents = [];
    const linksV1 = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      vaultDir,
      agentCmd: [process.execPath, mockServerPath],
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'cancelled-repair',
        MOCK_ACP_RECORD: recordFile,
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    const validated = LinksV1Schema.parse(linksV1);
    assert.equal(validated.schemaVersion, 'links.v1');
    assert.equal(validated.verified.length, 1);
    assert.equal(
      validated.verified[0].target.id,
      'Meetings/2026-11-03 1230 Software Planning Update.md',
    );
    assert.equal(validated.trace.steps, 2);
    assert.equal(validated.trace.rejectedCount, 1);

    const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    const readUpdate = recorded.find((e) => e.permission === 'tc-read-update');
    assert.deepEqual(readUpdate?.outcome, { outcome: 'selected', optionId: 'allow_once' });

    const jiraJql = recorded.find((e) => e.permission === 'tc-jira-jql');
    assert.deepEqual(jiraJql?.outcome, { outcome: 'selected', optionId: 'allow_once' });

    const calUpdate = recorded.find((e) => e.permission === 'tc-cal-update');
    assert.deepEqual(calUpdate?.outcome, { outcome: 'selected', optionId: 'reject_once' });

    const promptTurns = recorded.filter((e) => e.method === 'session/prompt');
    assert.equal(promptTurns.length, 2);
    assert.match(promptTurns[1].promptText, /stopReason: cancelled/);
    assert.match(
      promptTurns[1].promptText,
      /Do NOT invoke any tools on this turn\. Immediately emit ONLY the valid JSON object matching the schema using only the findings already gathered\./,
    );

    const repairEvent = progressEvents.find((e) => e.type === 'schema_repair');
    assert.ok(repairEvent);
    assert.equal(repairEvent.stopReason, 'cancelled');
  });
});

test('discoverMeetingLinks enforces timeout and fails cleanly when 1-turn repair still produces invalid JSON', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(vaultDir, { recursive: true });

    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    await writeMockAcpServer(mockServerPath);

    await assert.rejects(
      () =>
        discoverMeetingLinks({
          minutes: makeSampleMinutes(),
          vaultDir,
          agentCmd: [process.execPath, mockServerPath],
          timeoutMs: 150,
          env: {
            ...process.env,
            MOCK_ACP_SCENARIO: 'hang',
          },
        }),
      /timed out after 150ms/i,
    );

    await assert.rejects(
      () =>
        discoverMeetingLinks({
          minutes: makeSampleMinutes(),
          vaultDir,
          agentCmd: [process.execPath, mockServerPath],
          env: {
            ...process.env,
            MOCK_ACP_SCENARIO: 'always-invalid',
          },
        }),
      /failed LinksAgentOutputSchema validation after 1 repair attempt/,
    );
  });
});

test('meeting-link CLI supports --help with Examples, stdin/file input, --out/--json, and pipe-safe stdout', async () => {
  await withTempDir(async (tmpDir) => {
    // 1. Help output
    const helpOut = makeCaptureStream();
    const helpErr = makeCaptureStream();
    const helpCode = await runMeetingLinkCli(['--help'], {
      stdout: helpOut.stream,
      stderr: helpErr.stream,
    });
    assert.equal(helpCode, 0);
    assert.match(helpOut.read(), /Usage:/);
    assert.match(helpOut.read(), /Options:/);
    assert.match(helpOut.read(), /Examples:/);
    assert.equal(helpErr.read(), '');

    // 2. Setup vault, inputs, and mock ACP agent
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(path.join(vaultDir, 'notes'), { recursive: true });
    await fsp.writeFile(
      path.join(vaultDir, 'notes', 'Q4-architecture.md'),
      'Telemetry schema v2 replaces CSV export.\n',
      'utf8',
    );

    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    await writeMockAcpServer(mockServerPath);

    const minutesPath = path.join(tmpDir, 'minutes.v1.json');
    const calendarPath = path.join(tmpDir, 'calendar.v1.json');
    const notesPath = path.join(tmpDir, 'notes.md');
    const outPath = path.join(tmpDir, 'links.v1.json');

    await fsp.writeFile(minutesPath, JSON.stringify(makeSampleMinutes()), 'utf8');
    await fsp.writeFile(calendarPath, JSON.stringify(makeSampleCalendar()), 'utf8');
    await fsp.writeFile(notesPath, '## Notes\nFollow up on telemetry schema.\n', 'utf8');

    // Run in-process via stdin ("-") with --out and --json
    const cliStdout = makeCaptureStream();
    const cliStderr = makeCaptureStream();
    const exitCode = await runMeetingLinkCli(
      [
        '--in',
        '-',
        '--calendar',
        calendarPath,
        '--notes-file',
        notesPath,
        '--vault-dir',
        vaultDir,
        '--agent-cmd',
        `${process.execPath} ${JSON.stringify(mockServerPath)}`,
        '--timeout-ms',
        '10000',
        '--out',
        outPath,
        '--json',
      ],
      {
        stdin: Readable.from([JSON.stringify(makeSampleMinutes())]),
        stdout: cliStdout.stream,
        stderr: cliStderr.stream,
        env: {
          ...process.env,
          HOME: tmpDir,
          MOCK_ACP_SCENARIO: 'happy-repair',
        },
      },
    );

    assert.equal(exitCode, 0);
    const stdoutParsed = LinksV1Schema.parse(JSON.parse(cliStdout.read()));
    const fileParsed = LinksV1Schema.parse(JSON.parse(await fsp.readFile(outPath, 'utf8')));
    assert.equal(stdoutParsed.verified.length, 10);
    assert.deepEqual(stdoutParsed, fileParsed);
    assert.match(cliStderr.read(), /\[meeting-link\] tool_call:/);
    assert.match(cliStderr.read(), /\[meeting-link\] Wrote links\.v1/);

    // 3. Real subprocess execution with --in file and --config
    const configPath = path.join(tmpDir, 'enrich-config.json');
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        vaultDir,
        link: {
          acpCommand: `${process.execPath} ${JSON.stringify(mockServerPath)}`,
          timeoutMs: 10000,
          maxVerified: 5,
          maxPossibleRelated: 2,
        },
      }),
      'utf8',
    );

    const { stdout: subStdout, stderr: subStderr } = await execFileAsync(
      process.execPath,
      [BIN_PATH, '--in', minutesPath, '--config', configPath, '--json'],
      {
        env: {
          ...process.env,
          HOME: tmpDir,
          MOCK_ACP_SCENARIO: 'security-probes',
        },
      },
    );

    const subParsed = LinksV1Schema.parse(JSON.parse(subStdout));
    assert.equal(subParsed.verified.length, 1);
    assert.equal(subParsed.trace.rejectedCount, 4);
    assert.match(subStderr, /permission REJECTED:/);
  });
});

test('HTTP submit_links MCP server enforces Bearer auth, 405 on GET, strict tools/list schema, and inline validation', async () => {
  const server = await startSubmitLinksHttpServer();
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // 1. Rejects missing or wrong Bearer token
    const noAuth = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(noAuth.status, 401);

    const wrongAuth = await fetch(server.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(wrongAuth.status, 401);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${server.token}`,
    };

    // 2. Non-POST returns 405 Allow: POST
    const getRes = await fetch(server.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${server.token}` },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');

    // 3. initialize -> returns Mcp-Session-Id
    const initRes = await fetch(server.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = initRes.headers.get('mcp-session-id');
    assert.ok(mcpSessionId && mcpSessionId.length > 0);
    const initJson = await initRes.json();
    assert.equal(initJson.result.protocolVersion, '2025-03-26');
    assert.equal(initJson.result.serverInfo.name, 'meeting-link-output');

    const sessionHeaders = { ...authHeaders, 'Mcp-Session-Id': mcpSessionId };

    // 4. notifications/initialized -> 202
    const notifRes = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // 5. Unknown method (e.g. server/discover) -> -32601
    const unknownRes = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'server/discover' }),
    });
    assert.equal(unknownRes.status, 200);
    const unknownJson = await unknownRes.json();
    assert.equal(unknownJson.error.code, -32601);

    // 6. tools/list -> strict schema without $schema
    const listRes = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 1);
    const submitTool = listJson.result.tools[0];
    assert.equal(submitTool.name, 'submit_links');
    assert.equal(submitTool.inputSchema.$schema, undefined);
    assertStrictJsonSchema(submitTool.inputSchema);

    // 7. tools/call with invalid args -> isError: true and nothing captured
    const badCallRes = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'submit_links', arguments: { cues: [], verified: [{ bad: true }], possibleRelated: [] } },
      }),
    });
    assert.equal(badCallRes.status, 200);
    const badCallJson = await badCallRes.json();
    assert.equal(badCallJson.result.isError, true);
    assert.match(badCallJson.result.content[0].text, /Validation error:/);
    assert.equal(await server.getSubmittedPayload(), null);

    // 8. tools/call with valid args -> isError: false and captured cleanly
    const validArgs = {
      cues: [{ id: 'c1', kind: 'implicit_artifact', text: 'Architecture doc', utteranceIds: ['u002'] }],
      verified: [
        {
          cueId: 'c1',
          relation: 'resolves_reference',
          target: {
            source: 'vault',
            id: 'notes/arch.md',
            title: 'Architecture',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Telemetry schema v2 replaces CSV.',
          rationale: 'Direct match.',
          utteranceIds: ['u002'],
        },
      ],
      possibleRelated: [],
    };
    const goodCallRes = await fetch(server.url, {
      method: 'POST',
      headers: sessionHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'submit_links', arguments: validArgs },
      }),
    });
    assert.equal(goodCallRes.status, 200);
    const goodCallJson = await goodCallRes.json();
    assert.equal(goodCallJson.result.isError, false);
    assert.deepEqual(await server.getSubmittedPayload(), validArgs);
  } finally {
    await server.close();
  }

  // Server is closed after finally
  await assert.rejects(() => fetch(server.url, { method: 'POST' }));

  // Stdio helper creates temp dir and cleans it up in close()
  const stdioSrv = await createSubmitLinksStdioServer();
  const stdioDir = path.dirname(stdioSrv.resultPath);
  assert.equal(fs.existsSync(stdioDir), true);
  await stdioSrv.close();
  assert.equal(fs.existsSync(stdioDir), false);
});

test('evaluateToolPermission allows exact submit_links output tool only with kind=other/null and empty locations while keeping other checks strict', () => {
  const opts = {
    allowedReadRoots: ['/tmp/mock-vault'],
    allowedExactToolNames: SUBMIT_LINKS_ALLOWED_TOOL_NAMES,
  };

  // Allowed exact matches with kind='other' or null and empty locations
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'other',
        name: 'meeting_link_output_submit_links',
        title: 'Submit links',
        locations: [],
        rawInput: { cues: [], verified: [], possibleRelated: [] },
      },
      opts,
    ).allowed,
    true,
  );
  assert.equal(
    evaluateToolPermission(
      {
        kind: null,
        name: 'submit_links',
        title: 'submit_links',
      },
      opts,
    ).allowed,
    true,
  );

  // Still rejected if locations is non-empty (even inside allowedReadRoots)
  assert.equal(
    evaluateToolPermission(
      {
        kind: 'other',
        name: 'meeting_link_output_submit_links',
        locations: [{ path: '/tmp/mock-vault/notes/a.md' }],
      },
      opts,
    ).allowed,
    false,
  );

  // Still rejected if kind is mutating or unsupported (edit, read, execute)
  assert.equal(
    evaluateToolPermission(
      { kind: 'edit', name: 'meeting_link_output_submit_links' },
      opts,
    ).allowed,
    false,
  );
  assert.equal(
    evaluateToolPermission(
      { kind: 'read', name: 'meeting_link_output_submit_links' },
      opts,
    ).allowed,
    false,
  );

  // Still rejected if another kind='other' mutating tool runs (or exact name omitted from allowlist)
  assert.equal(
    evaluateToolPermission(
      { kind: 'other', name: 'meeting_link_output_submit_links' },
      { allowedReadRoots: ['/tmp/mock-vault'] },
    ).allowed,
    false,
  );
  assert.equal(
    evaluateToolPermission(
      { kind: 'other', name: 'jira_create_issue', title: 'jira_create_issue' },
      opts,
    ).allowed,
    false,
  );
  assert.equal(
    evaluateToolPermission(
      { kind: 'other', name: 'evil_mutator', title: 'meeting_link_output_submit_links' },
      opts,
    ).allowed,
    false,
  );
});

test('discoverMeetingLinks captures HTTP submit_links tool call after inline validation error with zero schema_repair', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(vaultDir, { recursive: true });
    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    const recordFile = path.join(tmpDir, 'acp-http-submit.json');
    await writeMockAcpServer(mockServerPath);

    const progressEvents = [];
    const linksV1 = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      vaultDir,
      agentCmd: [process.execPath, mockServerPath],
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'http-submit',
        MOCK_ACP_RECORD: recordFile,
      },
      onProgress: (ev) => progressEvents.push(ev),
    });

    const validated = LinksV1Schema.parse(linksV1);
    assert.equal(validated.cues.length, 1);
    assert.equal(validated.verified.length, 1);
    assert.equal(validated.verified[0].target.id, 'notes/Q4-architecture.md');
    assert.equal(validated.trace.steps, 1);
    assert.equal(progressEvents.some((e) => e.type === 'schema_repair'), false);

    const recorded = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
    const sessionNew = recorded.find((e) => e.method === 'session/new');
    assert.deepEqual(sessionNew.mcpServerNames, ['meeting_link_output']);
    assert.deepEqual(sessionNew.mcpServerTypes, ['http']);

    const permSubmit = recorded.find((e) => e.permission === 'tc-submit-http');
    assert.deepEqual(permSubmit.outcome, { outcome: 'selected', optionId: 'allow_once' });

    const httpMcp = recorded.find((e) => e.httpMcp)?.httpMcp;
    assert.equal(httpMcp.initProtocol, '2025-03-26');
    assert.equal(httpMcp.notifStatus, 202);
    assert.deepEqual(httpMcp.tools, ['submit_links']);
    assert.equal(httpMcp.badCallIsError, true);
    assert.equal(httpMcp.goodCallIsError, false);
  });
});

test('discoverMeetingLinks falls back to stdio MCP server when mcpCapabilities.http is false and prose JSON when submit_links is skipped', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(vaultDir, { recursive: true });
    const mockServerPath = path.join(tmpDir, 'mock-acp.mjs');
    const stdioRecord = path.join(tmpDir, 'acp-stdio-submit.json');
    const proseRecord = path.join(tmpDir, 'acp-prose-fallback.json');
    await writeMockAcpServer(mockServerPath);

    // 1. Stdio MCP fallback when mcpCapabilities.http === false
    const stdioProgress = [];
    const stdioLinks = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      vaultDir,
      agentCmd: [process.execPath, mockServerPath],
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'stdio-submit',
        MOCK_ACP_RECORD: stdioRecord,
      },
      onProgress: (ev) => stdioProgress.push(ev),
    });

    const parsedStdio = LinksV1Schema.parse(stdioLinks);
    assert.equal(parsedStdio.verified.length, 1);
    assert.equal(parsedStdio.verified[0].target.id, 'notes/stdio-doc.md');
    assert.equal(parsedStdio.trace.steps, 1);
    assert.equal(stdioProgress.some((e) => e.type === 'schema_repair'), false);

    const recordedStdio = JSON.parse(await fsp.readFile(stdioRecord, 'utf8'));
    const stdioNew = recordedStdio.find((e) => e.method === 'session/new');
    assert.deepEqual(stdioNew.mcpServerNames, ['meeting_link_output']);
    assert.deepEqual(stdioNew.mcpServerTypes, ['stdio']);
    const stdioMcp = recordedStdio.find((e) => e.stdioMcp)?.stdioMcp;
    assert.deepEqual(stdioMcp.tools, ['submit_links']);
    assert.equal(stdioMcp.callIsError, false);

    // 2. Fallback to prose JSON when agent skips calling submit_links
    const proseProgress = [];
    const proseLinks = await discoverMeetingLinks({
      minutes: makeSampleMinutes(),
      vaultDir,
      agentCmd: [process.execPath, mockServerPath],
      env: {
        ...process.env,
        MOCK_ACP_SCENARIO: 'skip-submit-prose',
        MOCK_ACP_RECORD: proseRecord,
      },
      onProgress: (ev) => proseProgress.push(ev),
    });

    const parsedProse = LinksV1Schema.parse(proseLinks);
    assert.equal(parsedProse.verified.length, 1);
    assert.equal(parsedProse.verified[0].target.id, 'PROSE-1');
    assert.equal(parsedProse.trace.steps, 1);
    assert.equal(proseProgress.some((e) => e.type === 'schema_repair'), false);
  });
});

test('permissions policy allows read-only gws/acli leaf commands with single-quoted --params, blocks -o/--output and -w/--web, and prompt surfaces calendar leads', () => {
  const allowedExecs = [
    "gws docs documents get --params '{\"documentId\":\"doc-123\"}'",
    "gws drive files get --params '{\"fileId\":\"file-123\"}'",
    "gws drive files export --params '{\"fileId\":\"file-123\",\"mimeType\":\"text/plain\"}'",
    "gws drive files list --params '{\"q\":\"trashed = false\"}'",
    'acli confluence page view --id 12345',
    'acli confluence blog view --id 678',
    'acli confluence blog list --space ENG',
    'acli confluence space view --key ENG',
    'acli confluence space list',
    'acli jira workitem view PROJ-412',
    "acli jira workitem search --jql 'project = PROJ'",
  ];
  for (const cmd of allowedExecs) {
    const res = evaluateToolPermission({ kind: 'execute', rawInput: { command: cmd } });
    assert.equal(res.allowed, true, `Expected allowed for "${cmd}", got: ${res.reason}`);
  }

  const blockedExecs = [
    "gws drive files export --params '{\"fileId\":\"file-123\",\"mimeType\":\"text/plain\"}' -o /tmp/out.txt",
    "gws drive files export --params '{\"fileId\":\"file-123\"}' --output /tmp/out.txt",
    "gws drive files export --params '{\"fileId\":\"file-123\"}' --output=/tmp/out.txt",
    "gws docs documents get --params '{\"documentId\":\"doc-123\"}' -o=/tmp/out.txt",
    'gws docs documents create --title Test',
    'gws drive files delete --file-id file-123',
    'acli jira workitem view PROJ-412 -w',
    'acli jira workitem view PROJ-412 --web',
    'acli confluence page view --id 12345 --web',
    'acli jira workitem edit PROJ-412',
    'acli confluence page update --id 12345',
    'gws docs documents get --params "{\\"documentId\\":\\"doc-123\\"}"',
  ];
  for (const cmd of blockedExecs) {
    const res = evaluateToolPermission({ kind: 'execute', rawInput: { command: cmd } });
    assert.equal(res.allowed, false, `Expected blocked for "${cmd}"`);
  }

  const prompt = buildDiscoveryPrompt({
    minutes: makeSampleMinutes(),
    calendar: {
      schemaVersion: 'calendar.v1',
      matched: true,
      matchType: 'time-window',
      eventId: 'evt_7a',
      recurringEventId: 'rec_series_7a',
      title: 'AtlasDB Sync',
      startTime: Date.parse('2026-11-10T17:00:00Z'),
      endTime: Date.parse('2026-11-10T18:00:00Z'),
      organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
      attendees: [{ name: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true }],
      description:
        'See https://docs.google.com/document/d/doc-atlas-1/edit, https://example.atlassian.net/wiki/spaces/ENG/pages/42, https://example.atlassian.net/browse/PROJ-412, and https://github.com/example/atlas/pull/9.',
      htmlLink: 'https://www.google.com/calendar/event?eid=7a',
      location: 'Building 2 / Room B',
      attachments: [
        {
          title: 'AtlasDB Spec',
          fileUrl: 'https://docs.google.com/document/d/doc-atlas-1/edit',
          fileId: 'doc-atlas-1',
          mimeType: 'application/vnd.google-apps.document',
        },
      ],
      links: [
        'https://www.google.com/calendar/event?eid=7a',
        'https://meet.google.com/abc-defg-hij',
        'https://docs.google.com/document/d/doc-atlas-1/edit',
      ],
    },
    vaultDir: '/tmp/vault',
  });

  // Excluded explicit Meet/Calendar URLs remain in Exclude
  assert.match(prompt, /Already-Explicit References \(Exclude\)/);
  assert.match(prompt, /https:\/\/www\.google\.com\/calendar\/event\?eid=7a/);
  assert.match(prompt, /https:\/\/meet\.google\.com\/abc-defg-hij/);

  // Active inspection leads & single-quoted --params syntax
  assert.match(prompt, /recurringEventId: rec_series_7a/);
  assert.match(prompt, /location: Building 2 \/ Room B/);
  assert.match(prompt, /AtlasDB Spec/);
  assert.match(prompt, /fileId=doc-atlas-1/);
  assert.match(prompt, /application\/vnd\.google-apps\.document/);
  assert.match(prompt, /https:\/\/example\.atlassian\.net\/wiki\/spaces\/ENG\/pages\/42/);
  assert.match(prompt, /https:\/\/example\.atlassian\.net\/browse\/PROJ-412/);
  assert.match(prompt, /https:\/\/github\.com\/example\/atlas\/pull\/9/);
  assert.match(prompt, /--params '\{"documentId":"doc-atlas-1"\}'/);
  assert.match(prompt, /--params '\{"fileId":"doc-atlas-1","mimeType":"text\/plain"\}'/);
  assert.match(prompt, /single-quoted `--params/);
});
