import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PY_AST_SCRIPT = String.raw`
import ast
import json
import os
import re
import sys

stage = int(sys.argv[1])
stage_prefix = sys.argv[2]
stage_dir = sys.argv[3]
rel_paths = sys.argv[4:]

sources = []
for rel in rel_paths:
    full = os.path.join(stage_dir, rel)
    try:
        with open(full, "r", encoding="utf-8") as f:
            sources.append((rel, f.read()))
    except OSError:
        continue

warnings = []

def check_oversized_funcs(nodes, rel, prefix_funcs):
    for node in nodes:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            end_ln = getattr(node, "end_lineno", None)
            span = (end_ln - node.lineno + 1) if end_ln is not None else 0
            if span > 250:
                prefix_funcs.append(
                    f"{stage_prefix}/{rel}:{node.lineno} function '{node.name}' spans {span} lines (> 250); consider decomposing into smaller helpers for clarity."
                )
            else:
                check_oversized_funcs(node.body, rel, prefix_funcs)
        elif isinstance(node, ast.ClassDef):
            check_oversized_funcs(node.body, rel, prefix_funcs)

for rel, src in sources:
    try:
        tree = ast.parse(src, filename=rel)
    except SyntaxError:
        continue

    if stage > 1:
        doc = ast.get_docstring(tree, clean=False) or ""
        nums = [int(x) for x in re.findall(r"\bstage[\s_-]*([1-8])\b", doc, re.I)]
        if nums and stage not in nums and all(n < stage for n in nums):
            warnings.append(
                f"{stage_prefix}/{rel} module docstring references Stage {min(nums)} instead of Stage {stage}; update docstring for Stage {stage}."
            )

    mut_count = 0
    bare_count = 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if mut_count < 3:
                defaults = list(node.args.defaults) + [d for d in node.args.kw_defaults if d is not None]
                if any(isinstance(d, (ast.List, ast.Dict, ast.Set)) for d in defaults):
                    mut_count += 1
                    warnings.append(
                        f"{stage_prefix}/{rel}:{node.lineno} function '{node.name}' uses a mutable default argument (list/dict/set); default to None and initialize inside the function."
                    )
        elif isinstance(node, ast.ExceptHandler):
            if bare_count < 3 and node.type is None and node.body:
                is_empty_swallow = all(
                    isinstance(s, ast.Pass)
                    or (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant) and s.value.value is Ellipsis)
                    for s in node.body
                )
                if is_empty_swallow:
                    bare_count += 1
                    warnings.append(
                        f"{stage_prefix}/{rel}:{node.lineno} uses bare 'except: pass', which swallows system and assertion errors; catch specific exceptions."
                    )

    if stage >= 2:
        fn_warnings = []
        check_oversized_funcs(tree.body, rel, fn_warnings)
        warnings.extend(fn_warnings[:3])

all_texts = [src for _, src in sources]
has_nagle_disable = any(("disable_nagle_algorithm" in s or "TCP_NODELAY" in s) for s in all_texts)
if not has_nagle_disable:
    for rel, src in sources:
        if "BaseHTTPRequestHandler" in src and re.search(r"""protocol_version\s*=\s*['"]HTTP/1\.1['"]""", src):
            warnings.append(
                f"{stage_prefix}/{rel} enables HTTP/1.1 on BaseHTTPRequestHandler without disable_nagle_algorithm = True (TCP_NODELAY), risking 40ms delayed-ACK stalls."
            )

has_sqlite_timeout = any(
    ("busy_timeout" in s or re.search(r"sqlite3\.connect\([^)]*\btimeout\s*=", s, re.S))
    for s in all_texts
)
if not has_sqlite_timeout:
    for rel, src in sources:
        if "sqlite3.connect(" in src:
            warnings.append(
                f"{stage_prefix}/{rel} calls sqlite3.connect() without configuring PRAGMA busy_timeout (or timeout=), risking lock errors under concurrency."
            )
            break

print(json.dumps(warnings))
`;

function collectFilesByExtension(stageDir, skipDirs) {
  const results = [];
  const walk = (dir, relPrefix = '') => {
    const entries = fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (entry === '.git' || entry === '__pycache__' || entry === '.pytest_cache' || skipDirs.has(entry)) {
          continue;
        }
        walk(fullPath, relPrefix ? `${relPrefix}/${entry}` : entry);
      } else if (stat.isFile()) {
        const relPath = relPrefix ? `${relPrefix}/${entry}` : entry;
        results.push({ fullPath, relPath, ext: path.extname(entry).toLowerCase() });
      }
    }
  };
  if (fs.existsSync(stageDir) && fs.statSync(stageDir).isDirectory()) {
    walk(stageDir);
  }
  return results;
}

/**
 * Run shift-left static quality checks across Python (AST) and HTML/JS/CSS files
 * inside `stageDir`, returning non-blocking `hygiene_warnings`.
 */
export function collectCodeQualityWarnings({ stageDir, stagePrefix, stage, skipDirs = new Set() }) {
  const warnings = [];
  const files = collectFilesByExtension(stageDir, skipDirs);

  const pyRelPaths = [];
  const htmlFiles = [];
  const uiDomFiles = [];
  let hasCssOverflowX = false;

  for (const item of files) {
    if (item.ext === '.py') {
      pyRelPaths.push(item.relPath);
    } else if (item.ext === '.css') {
      try {
        const css = fs.readFileSync(item.fullPath, 'utf8');
        if (/overflow-x\s*:/i.test(css)) hasCssOverflowX = true;
      } catch {
        // Ignore unreadable CSS files.
      }
    } else if (item.ext === '.html' || item.ext === '.htm') {
      htmlFiles.push(item);
      uiDomFiles.push(item);
    } else if (item.ext === '.js' || item.ext === '.mjs') {
      uiDomFiles.push(item);
    }
  }

  for (const item of uiDomFiles) {
    let text;
    try {
      text = fs.readFileSync(item.fullPath, 'utf8');
    } catch {
      continue;
    }
    if (/\.(?:innerHTML|outerHTML)\s*\+?=/.test(text) || /\.insertAdjacentHTML\s*\(/.test(text)) {
      warnings.push(
        `${stagePrefix}/${item.relPath} uses innerHTML/outerHTML/insertAdjacentHTML; build DOM nodes safely with createElement and textContent.`,
      );
    }
  }

  for (const item of htmlFiles) {
    let text;
    try {
      text = fs.readFileSync(item.fullPath, 'utf8');
    } catch {
      continue;
    }
    if (stage > 1) {
      const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      if (titleMatch) {
        const nums = [...titleMatch[1].matchAll(/\bstage[\s_-]*([1-8])\b/gi)].map((m) => Number(m[1]));
        if (nums.length > 0 && !nums.includes(stage) && nums.every((n) => n < stage)) {
          warnings.push(
            `${stagePrefix}/${item.relPath} <title> references Stage ${Math.min(...nums)} instead of Stage ${stage}; update <title> for Stage ${stage}.`,
          );
        }
      }
    }
    if (/<table\b/i.test(text) && !/overflow-x\s*:/i.test(text) && !hasCssOverflowX) {
      warnings.push(
        `${stagePrefix}/${item.relPath} contains a <table> without overflow-x horizontal scroll protection for narrow viewports.`,
      );
    }
  }

  if (pyRelPaths.length > 0) {
    const pyEnv = { ...process.env };
    delete pyEnv.PYTHONHOME;
    delete pyEnv.PYTHONPATH;
    try {
      const stdout = execFileSync(
        'python3',
        ['-B', '-c', PY_AST_SCRIPT, String(stage), stagePrefix, stageDir, ...pyRelPaths],
        {
          encoding: 'utf8',
          env: pyEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const astWarnings = JSON.parse(stdout.trim() || '[]');
      if (Array.isArray(astWarnings)) {
        for (const w of astWarnings) {
          if (typeof w === 'string' && w.length > 0) warnings.push(w);
        }
      }
    } catch {
      // Syntax errors are already handled deterministically by validateSubmissionHygiene.
    }
  }

  return warnings;
}

/**
 * Validate Spec-Auditor black-box pytest files statically and via `python3 -B -m py_compile`.
 */
export function validateAuditorTestSuite({
  sourceDir,
  sourcePyFiles,
  sourceTestFiles,
  stage,
  sanitizeFn = (s) => s,
}) {
  const hasDef = sourceTestFiles.some((rel) => {
    const content = fs.readFileSync(path.join(sourceDir, rel), 'utf8');
    return content.includes('def test_');
  });
  if (!hasDef) {
    return {
      ok: false,
      earlyPayload: {
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage,
        error: `Test files in ${sourceDir} must contain at least one synchronous "def test_" definition`,
      },
    };
  }

  let totalTestDefs = 0;
  let totalAsserts = 0;
  let usesBaseUrl = false;

  for (const rel of sourceTestFiles) {
    const fullPath = path.join(sourceDir, rel);
    const content = fs.readFileSync(fullPath, 'utf8');

    if (/\basync\s+def\s+test_|pytest\.mark\.asyncio/.test(content)) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} uses async def / pytest.mark.asyncio, which is NOT supported (pytest-asyncio is not installed in the runner). Rewrite ${fullPath} using SYNCHRONOUS def test_*() functions with httpx.Client and concurrent.futures.ThreadPoolExecutor, then call dfmcp_register_tests again.`,
        },
      };
    }

    if (!/\bplaywright\b/.test(content) && /\b(?:resp|response|res|r)\.status\b(?!_code)/.test(content)) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} uses .status on an httpx response, which raises AttributeError. httpx uses .status_code (NOT .status)! Replace .status with .status_code in ${fullPath} and call dfmcp_register_tests again.`,
        },
      };
    }

    if (/\bpage\.status\b/.test(content)) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} uses page.status, which raises AttributeError in Playwright (use resp = page.goto(...); resp.status, or remove Playwright if the stage is API-only). Fix ${fullPath} and call dfmcp_register_tests again.`,
        },
      };
    }

    if (/\bpytest\.(?:skip|xfail)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b/.test(content)) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} uses pytest.skip / xfail markers, which can turn failing or broken checks into false passes. Remove pytest.skip, pytest.xfail, and skip/xfail decorators in ${fullPath} so assertions actually run and fail loudly, then call dfmcp_register_tests again.`,
        },
      };
    }

    if (/\bexpect\s*\(/.test(content) && !/(?:from\s+playwright\.sync_api\s+import\b[^\n]*\bexpect\b|import\s+[^\n]*\bexpect\b)/.test(content)) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} calls expect(...) without importing expect from playwright.sync_api. Import "from playwright.sync_api import sync_playwright, expect" in ${fullPath} and call dfmcp_register_tests again.`,
        },
      };
    }

    if (
      /\brandom\.(?:randint|randrange|choice|choices|sample|shuffle|random|uniform)\s*\(/.test(content)
      && !/\brandom\.(?:Random|seed)\s*\(/.test(content)
    ) {
      return {
        ok: false,
        earlyPayload: {
          ok: false,
          code: 'PRECONDITION_FAILED',
          stage,
          error: `ACTION_REQUIRED: ${rel} calls unseeded global random.* functions, making verification non-deterministic. Use a seeded RNG instance such as rng = random.Random(seed) (or random.seed(...)) in ${fullPath}, then call dfmcp_register_tests again.`,
        },
      };
    }

    totalTestDefs += (content.match(/^\s*def\s+test_\w+\s*\(/gm) || []).length;
    totalAsserts += (content.match(/\bassert\b/g) || []).length;
    if (/\b(?:BASE_URL|base_url)\b/.test(content)) {
      usesBaseUrl = true;
    }
  }

  if (totalTestDefs < 2 || totalAsserts < 3 || !usesBaseUrl) {
    return {
      ok: false,
      earlyPayload: {
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage,
        error: `ACTION_REQUIRED: Test suite in ${sourceDir} is too thin (found ${totalTestDefs} def test_ functions, ${totalAsserts} assert statements, usesBaseUrl=${usesBaseUrl}). Write at least 2 synchronous def test_*() functions with at least 3 assert statements exercising real HTTP endpoints via os.environ["BASE_URL"], then call dfmcp_register_tests again.`,
      },
    };
  }

  const pyCompileEnv = { ...process.env };
  delete pyCompileEnv.PYTHONHOME;
  delete pyCompileEnv.PYTHONPATH;
  try {
    execFileSync(
      'python3',
      ['-B', '-m', 'py_compile', ...sourcePyFiles.map((rel) => path.join(sourceDir, rel))],
      {
        encoding: 'utf8',
        env: pyCompileEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (err) {
    const syntaxDetail = sanitizeFn(String(err.stderr || err.stdout || err.message).trim());
    return {
      ok: false,
      earlyPayload: {
        ok: false,
        code: 'PRECONDITION_FAILED',
        stage,
        error: `ACTION_REQUIRED: Python syntax error in ${sourceDir} (${syntaxDetail}). Rewrite the failing test file cleanly using Python '#' comments only via dfmcp_write_file, then call dfmcp_register_tests again.`,
      },
    };
  }

  return { ok: true, totalTestDefs, totalAsserts };
}
