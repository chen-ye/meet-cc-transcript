import type { MeetingFrontmatterIdentity, SinkSessionDetail } from './types';

export function normalizeVaultPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}

/**
 * Extract the target path from an Obsidian wikilink like `"[[Meetings/_artifacts/id-summary]]"`
 * or `"[[Meetings/_artifacts/id-summary|Alias]]"`.
 */
export function extractWikilinkPath(rawValue: string | null | undefined): string | null {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  const match = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/.exec(trimmed);
  if (match && match[1]) {
    return normalizeVaultPath(match[1].trim());
  }
  return null;
}

/**
 * Unwrap an Obsidian wikilink (`[[target#subpath|alias]]`) into `target#subpath`
 * suitable for `app.workspace.openLinkText(...)`.
 */
export function unwrapLinkText(rawLink: string): string {
  const trimmed = rawLink.trim();
  const unwrapped =
    trimmed.startsWith('[[') && trimmed.endsWith(']]')
      ? trimmed.slice(2, -2)
      : trimmed;
  const pipeIndex = unwrapped.indexOf('|');
  const target = pipeIndex >= 0 ? unwrapped.slice(0, pipeIndex) : unwrapped;
  return target.trim();
}

function dirnamePosix(posixPath: string): string {
  const normalized = normalizeVaultPath(posixPath);
  const idx = normalized.lastIndexOf('/');
  return idx === -1 ? '' : normalized.slice(0, idx);
}

function stripAbsoluteVaultBase(absPath: string, vaultBasePath: string): string | null {
  if (!absPath || !vaultBasePath) return null;
  const normAbs = absPath.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const normBase = vaultBasePath.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!normBase) return null;

  const candidates = [normBase];
  if (normBase.startsWith('/private/')) {
    candidates.push(normBase.slice('/private'.length));
  } else if (normBase.startsWith('/var/')) {
    candidates.push(`/private${normBase}`);
  }

  const absCandidates = [normAbs];
  if (normAbs.startsWith('/private/')) {
    absCandidates.push(normAbs.slice('/private'.length));
  } else if (normAbs.startsWith('/var/')) {
    absCandidates.push(`/private${normAbs}`);
  }

  for (const base of candidates) {
    const prefix = `${base}/`;
    for (const candidateAbs of absCandidates) {
      if (candidateAbs.startsWith(prefix)) {
        return normalizeVaultPath(candidateAbs.slice(prefix.length));
      }
    }
  }
  return null;
}

function isRelativePath(p: string): boolean {
  const trimmed = p.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) {
    return false;
  }
  return true;
}

/**
 * Derive the vault-relative artifacts directory (e.g. `Meetings/_artifacts` or
 * `Work/Meetings/_artifacts`) from session metadata or frontmatter wikilinks.
 */
export function resolveArtifactsRelDir(params: {
  session?: SinkSessionDetail | null;
  identity?: MeetingFrontmatterIdentity | null;
  notePath?: string | null;
}): string {
  const { session, identity, notePath } = params;

  const sessionRelCandidates = [
    session?.summaryRelPath,
    session?.minutesRelPath,
    session?.transcriptRelPath,
  ];
  for (const rel of sessionRelCandidates) {
    if (typeof rel === 'string' && rel.trim()) {
      const dir = dirnamePosix(rel);
      if (dir) return dir;
    }
  }

  const frontmatterCandidates = [
    identity?.summaryTarget,
    identity?.minutesTarget,
    identity?.transcriptTarget,
  ];
  for (const rawLink of frontmatterCandidates) {
    const target = extractWikilinkPath(rawLink);
    if (target) {
      const dir = dirnamePosix(target);
      if (dir) return dir;
    }
  }

  if (typeof notePath === 'string' && notePath.trim()) {
    const noteDir = dirnamePosix(notePath);
    return noteDir ? `${noteDir}/_artifacts` : '_artifacts';
  }

  return 'Meetings/_artifacts';
}

export function resolveArtifactRelPath(params: {
  explicitRelPath?: string | null;
  explicitAbsPath?: string | null;
  vaultBasePath?: string | null;
  fallbackRelPath: string;
}): string {
  const { explicitRelPath, explicitAbsPath, vaultBasePath, fallbackRelPath } = params;

  if (typeof explicitRelPath === 'string' && isRelativePath(explicitRelPath)) {
    return normalizeVaultPath(explicitRelPath);
  }

  if (typeof explicitAbsPath === 'string' && explicitAbsPath.trim()) {
    if (isRelativePath(explicitAbsPath)) {
      return normalizeVaultPath(explicitAbsPath);
    }
    if (typeof vaultBasePath === 'string' && vaultBasePath.trim()) {
      const stripped = stripAbsoluteVaultBase(explicitAbsPath.trim(), vaultBasePath.trim());
      if (stripped) {
        return stripped;
      }
    }
  }

  return normalizeVaultPath(fallbackRelPath);
}

export function resolveLinksJsonRelPath(params: {
  sessionId: string;
  session?: SinkSessionDetail | null;
  identity?: MeetingFrontmatterIdentity | null;
  notePath?: string | null;
  vaultBasePath?: string | null;
}): string {
  const artifactsDir = resolveArtifactsRelDir({
    session: params.session,
    identity: params.identity,
    notePath: params.notePath,
  });
  return resolveArtifactRelPath({
    explicitAbsPath: params.session?.linksJsonAbsPath,
    vaultBasePath: params.vaultBasePath,
    fallbackRelPath: `${artifactsDir}/${params.sessionId}-links.json`,
  });
}

export function resolveCandidateSummaryRelPath(params: {
  sessionId: string;
  session?: SinkSessionDetail | null;
  identity?: MeetingFrontmatterIdentity | null;
  notePath?: string | null;
  vaultBasePath?: string | null;
}): string {
  const artifactsDir = resolveArtifactsRelDir({
    session: params.session,
    identity: params.identity,
    notePath: params.notePath,
  });
  return resolveArtifactRelPath({
    explicitRelPath: params.session?.enrichment?.candidateSummaryRelPath,
    explicitAbsPath: params.session?.enrichment?.candidateSummaryPath,
    vaultBasePath: params.vaultBasePath,
    fallbackRelPath: `${artifactsDir}/.enrich/${params.sessionId}-candidate-summary.md`,
  });
}

export function resolveSummaryRelPath(params: {
  sessionId: string;
  session?: SinkSessionDetail | null;
  identity?: MeetingFrontmatterIdentity | null;
  notePath?: string | null;
}): string {
  if (params.session?.summaryRelPath && isRelativePath(params.session.summaryRelPath)) {
    return normalizeVaultPath(params.session.summaryRelPath);
  }
  const fromLink = extractWikilinkPath(params.identity?.summaryTarget);
  if (fromLink) {
    return fromLink.endsWith('.md') ? fromLink : `${fromLink}.md`;
  }
  const artifactsDir = resolveArtifactsRelDir(params);
  return normalizeVaultPath(`${artifactsDir}/${params.sessionId}-summary.md`);
}

export function resolveMinutesRelPath(params: {
  sessionId: string;
  session?: SinkSessionDetail | null;
  identity?: MeetingFrontmatterIdentity | null;
  notePath?: string | null;
}): string {
  if (params.session?.minutesRelPath && isRelativePath(params.session.minutesRelPath)) {
    return normalizeVaultPath(params.session.minutesRelPath);
  }
  const fromLink = extractWikilinkPath(params.identity?.minutesTarget);
  if (fromLink) {
    return fromLink.endsWith('.md') ? fromLink : `${fromLink}.md`;
  }
  const artifactsDir = resolveArtifactsRelDir(params);
  return normalizeVaultPath(`${artifactsDir}/${params.sessionId}-minutes.md`);
}
