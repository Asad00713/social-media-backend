import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Every service `MaestroService` injects must be reachable from
 * `MaestroModule` — in its own `providers`, or exported by a module it
 * imports, directly or transitively.
 *
 * ## The hazard this exists for
 *
 * `MaestroService`'s constructor takes **30** services. Adding the 31st is a
 * one-line edit in two files, and forgetting the second one compiles
 * perfectly: `nest build` type-checks the constructor without knowing
 * anything about DI. Every unit test passes too, because they all construct
 * the service by hand with stubs. The failure surfaces only when Nest builds
 * the container — at BOOT, in production, as "Nest can't resolve
 * dependencies of the MaestroService".
 *
 * That is the shape of the `workspacePurge` bug `cron-providers.spec.ts`
 * exists for: correct code, compiling, tested, never wired up. Same remedy —
 * walk the source rather than boot the container, which here would need a
 * live DB and Redis.
 *
 * ⚠ Reachability has three forms in this codebase, and all three are real:
 *   1. the name is in `MaestroModule`'s own `providers` (the dependency-free
 *      ones: `SlackService`, `TurnTraceService`, …);
 *   2. an imported module lists it in `exports`;
 *   3. an imported module re-exports a MODULE, or spreads a `Provider[]`
 *      constant into its `exports` (`WorkspaceMembersModule` exports
 *      `WorkspaceRoleModule`; `InboxModule` spreads
 *      `CONVERSATION_API_EXPORTS`).
 * A checker that handles only (1) and (2) reports five false failures here,
 * so it follows both indirections.
 */
const MAESTRO = __dirname;
const SRC = join(__dirname, '..');

/**
 * Read a file that is expected to be ABSENT or present — a missing file is a
 * legitimate answer (`resolve` probes candidate paths that may not exist).
 *
 * ⚠ It does NOT swallow other errors. This guard performs ~420 reads while
 * walking the module graph, and a blanket `catch { return null }` would turn a
 * transient read failure (EMFILE under a full-suite run's parallel workers,
 * a permissions blip) into "that service is not wired up" — a FALSE ALARM
 * about production DI, reported as a plain assertion failure with nothing to
 * say it was really an I/O problem. Same fail-open shape as `overCap` in
 * `trace/truncate.ts`: when a guard cannot measure, it must not report "fine"
 * OR "broken" — it must say it could not measure.
 */
export function read(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw new Error(
      `maestro-di guard could not read ${path} (${code ?? 'unknown'}). ` +
        'This is an I/O failure, NOT a dependency-injection problem — do not ' +
        'read it as a missing provider.',
      { cause: err },
    );
  }
}

/** Resolve an import specifier as written inside `fromFile`'s directory. */
function resolve(fromDir: string, spec: string): string | null {
  const base = spec.startsWith('.')
    ? join(fromDir, spec)
    : join(SRC, spec.replace(/^src\//, ''));
  return read(`${base}.ts`) !== null ? `${base}.ts` : null;
}

/** The capitalised identifiers inside a named array property, e.g. `exports: [...]`. */
function namesIn(src: string, key: string): string[] {
  const start = src.indexOf(`${key}: [`);
  if (start === -1) return [];
  const open = src.indexOf('[', start);
  let depth = 0;
  let end = open;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++;
    else if (src[i] === ']' && --depth === 0) {
      end = i;
      break;
    }
  }
  return [...src.slice(open, end).matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)].map(
    (m) => m[1],
  );
}

/** Map an identifier used in a file to the file it was imported from. */
function importSources(file: string, src: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = join(file, '..');
  for (const m of src.matchAll(
    /import\s*(?:type\s*)?\{([^}]+)\}\s*from\s*'([^']+)'/g,
  )) {
    const target = resolve(dir, m[2]);
    if (!target) continue;
    for (const raw of m[1].split(',')) {
      const name = raw
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim();
      if (name) out.set(name, target);
    }
  }
  return out;
}

/**
 * Every provider name reachable by importing the module (or spreading the
 * `Provider[]` constant) declared in `file`.
 */
function exportedBy(file: string, seen = new Set<string>()): Set<string> {
  const found = new Set<string>();
  if (seen.has(file)) return found;
  seen.add(file);
  const src = read(file);
  if (!src) return found;
  const imports = importSources(file, src);

  // A `Provider[]` constant file: every class it names is provided.
  const isModule = /@Module\(/.test(src);
  const names = isModule
    ? namesIn(src, 'exports')
    : [...src.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)].map((m) => m[1]);

  for (const name of names) {
    found.add(name);
    // A re-exported module, or a spread constant: follow it.
    const target = imports.get(name);
    if (!target) continue;
    if (/Module$/.test(name) || /\.providers\.ts$/.test(target)) {
      for (const inner of exportedBy(target, seen)) found.add(inner);
    }
  }
  return found;
}

const modulePath = join(MAESTRO, 'maestro.module.ts');
const moduleSrc = read(modulePath) ?? '';

describe('MaestroService dependency injection', () => {
  const serviceSrc =
    read(join(MAESTRO, 'services', 'maestro.service.ts')) ?? '';
  const start = serviceSrc.indexOf('  constructor(');
  const end = serviceSrc.indexOf('  ) {}', start);
  const injected = [
    ...serviceSrc.slice(start, end).matchAll(/private readonly \w+:\s*(\w+)/g),
  ].map((m) => m[1]);

  const direct = namesIn(moduleSrc, 'providers');
  const imports = importSources(modulePath, moduleSrc);
  const viaImports = new Set<string>();
  for (const imported of namesIn(moduleSrc, 'imports')) {
    const target = imports.get(imported);
    if (target) for (const n of exportedBy(target)) viaImports.add(n);
  }

  it('parsed a plausible constructor', () => {
    // Guards the parse itself: a refactor that changes the constructor's shape
    // must not turn this whole suite into a silent no-op that passes.
    expect(start).toBeGreaterThan(-1);
    expect(injected.length).toBeGreaterThan(20);
  });

  it('parsed the module', () => {
    expect(direct.length).toBeGreaterThan(5);
    expect(viaImports.size).toBeGreaterThan(5);
  });

  it.each(injected)('%s is reachable from MaestroModule', (type) => {
    expect(direct.includes(type) || viaImports.has(type)).toBe(true);
  });

  it('provides TurnTraceService directly', () => {
    // It only needs the global DRIZZLE provider, so it is provided here rather
    // than through a module of its own — and a trace service the container
    // never builds would silently record nothing at all.
    expect(direct).toContain('TurnTraceService');
  });
});

describe('the file reads the guard itself performs', () => {
  it('treats a missing file as simply absent', () => {
    // `resolve` probes candidate paths; most do not exist, and that is an
    // answer, not a failure.
    expect(read(join(MAESTRO, 'does-not-exist-at-all.ts'))).toBeNull();
  });

  it('THROWS on a read failure rather than reporting "not wired up"', () => {
    // ⚠ The invariant this whole fix exists for. A blanket
    // `catch { return null }` made every I/O failure indistinguishable from a
    // missing provider: the guard does ~420 reads, so one EMFILE under a full
    // suite's parallel workers produced a false "service is not reachable".
    // Reading a DIRECTORY is a real non-ENOENT error (EISDIR), so this needs
    // no mocking of fs.
    expect(() => read(MAESTRO)).toThrow(/NOT a dependency-injection problem/);
  });

  it('names the path it could not read', () => {
    // The message has to be actionable: an operator seeing this in CI needs to
    // know WHICH read died, since the guard walks ~100 files.
    expect(() => read(MAESTRO)).toThrow(/maestro-di guard could not read/);
  });
});
