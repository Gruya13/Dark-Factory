// Strip CSI, OSC, and single-escape ANSI control sequences.
const ANSI_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g;

const SECRET_PATTERNS = [
  [/\bbearer\s+(?=[A-Za-z0-9._\-]*\d)[A-Za-z0-9._\-]{16,}/gi, 'Bearer [REDACTED:bearer-token]'],
  [/\bsk-[A-Za-z0-9._\-]{16,}/g, '[REDACTED:api-key]'],
  [/\bgsk_[A-Za-z0-9._\-]{16,}/g, '[REDACTED:api-key]'],
  [/\bnvapi-[A-Za-z0-9._\-]{16,}/g, '[REDACTED:api-key]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED:aws-key]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED:github-token]'],
  [/(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)\S+/gi, '$1[REDACTED]'],
  [/((?<=:\/\/))[^/\s:@"'\\]+:(?!\[REDACTED\])[^/\s@"'\\]+(?=@)/g, '[REDACTED:creds]'],
];

export function sanitizeSecrets(input) {
  if (input === null || input === undefined) return '';
  let out = String(input);
  for (const [regex, replacement] of SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

const MAX_LINE_CHARS = 400;

const PYTEST_FAILED_RE = /^(?:FAILED|ERROR)\s+\S+/;
const PYTEST_E_LINE_RE = /^E\s+\S/;
const PYTEST_SUMMARY_RE = /(?:^=+\s+.*\b(?:failed|errors?)\b.*=+$|^\d+\s+failed\b)/i;
const EXCEPTION_RE = /\b(?:AssertionError|TypeError|ValueError|KeyError|AttributeError|RuntimeError|ImportError|ModuleNotFoundError|SyntaxError|NameError|ZeroDivisionError|TimeoutError|ConnectionError|ConnectionRefusedError|OSError|FileNotFoundError|JSONDecodeError|PermissionError|httpx\.\w*Error|urllib3\.\w*Error|requests\.\w*Error)\b/;
const DOCKER_ERROR_RE = /(?:^#\d+\s+ERROR\b|^\s*ERROR[:\s\[]|failed to solve|executor failed running|COPY failed|did not complete successfully|docker build failed|Dockerfile:\d+|exit code:\s*[1-9]\d*)/i;
const HTTP_ERROR_RE = /(?:\bHTTP\/\d(?:\.\d)?["']?\s+[45]\d\d\b|\b(?:400|401|403|404|405|409|422|429|500|502|503|504)\s+(?:Bad Request|Unauthorized|Forbidden|Not Found|Method Not Allowed|Conflict|Unprocessable|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b|\bstatus(?:_code)?\s*(?:==|!=|=|:)\s*[45]\d\d\b)/i;

const TRACEBACK_HEADER_RE = /^Traceback \(most recent call last\):/;
const TRACEBACK_FRAME_RE = /^\s*File\s+"[^"]+",\s+line\s+\d+/;
const PYTEST_SECTION_RE = /^_{3,}\s+.+\s+_{3,}$/;
const PYTEST_SOURCE_RE = /^>\s+\S/;
const SERVICE_FAIL_RE = /(?:exited before becoming healthy|failed health check|timed out|connection refused|bind: address already in use)/i;
const NOISE_LINE_RE = /^(?:--- container logs \(.*\) ---|=+\s*short test summary info\s*=+|=+|-+)$/i;

export function stripAnsi(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(ANSI_REGEX, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function truncateLine(line) {
  const trimmedEnd = line.trimEnd();
  if (trimmedEnd.length <= MAX_LINE_CHARS) return trimmedEnd;
  return `${trimmedEnd.slice(0, MAX_LINE_CHARS - 3)}...`;
}

function parseLines(raw) {
  const cleaned = stripAnsi(raw);
  if (!cleaned) return [];
  const rawLines = cleaned.split('\n');
  const entries = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const text = truncateLine(rawLines[i]);
    if (text.trim().length === 0) continue;
    entries.push({ idx: entries.length, text });
  }
  return entries;
}

function classifyLines(entries) {
  const classified = entries.map((entry) => {
    const t = entry.text.trim();
    let priority = 1;
    let isFrame = false;

    if (NOISE_LINE_RE.test(t)) {
      priority = 0;
    } else if (
      PYTEST_FAILED_RE.test(t)
      || PYTEST_E_LINE_RE.test(t)
      || EXCEPTION_RE.test(t)
      || DOCKER_ERROR_RE.test(t)
      || HTTP_ERROR_RE.test(t)
      || PYTEST_SUMMARY_RE.test(t)
    ) {
      priority = 3;
    } else if (
      TRACEBACK_HEADER_RE.test(t)
      || TRACEBACK_FRAME_RE.test(t)
      || PYTEST_SECTION_RE.test(t)
      || PYTEST_SOURCE_RE.test(t)
      || SERVICE_FAIL_RE.test(t)
    ) {
      priority = 2;
      isFrame = TRACEBACK_FRAME_RE.test(t);
    }

    return { ...entry, priority, isFrame };
  });

  // Promote the code line immediately after a traceback frame so traceback tails stay readable.
  for (let i = 0; i < classified.length - 1; i += 1) {
    if (classified[i].isFrame && classified[i + 1].priority === 1) {
      classified[i + 1].priority = 2;
      classified[i + 1].isFrame = true;
    }
  }

  return classified;
}

function selectWithinBudget(classified, budget) {
  if (budget <= 0 || classified.length === 0) return [];

  const chosen = new Set();
  const seenText = new Set();

  const tryAdd = (item) => {
    if (chosen.size >= budget) return false;
    const key = item.text.trim();
    if (seenText.has(key)) return false;
    seenText.add(key);
    chosen.add(item.idx);
    return true;
  };

  // 1. Priority 3 lines: keep FAILED/summary lines first, then E/Assertion/Docker/HTTP in order
  //    (if there are more than budget, take head+tail so both root cause and summary survive).
  const p3 = classified.filter((c) => c.priority === 3);
  if (p3.length <= budget) {
    for (const item of p3) tryAdd(item);
  } else {
    // Prioritize FAILED & summary lines first, then tail of remaining p3 lines.
    const failedAndSummary = p3.filter((c) => {
      const t = c.text.trim();
      return PYTEST_FAILED_RE.test(t) || PYTEST_SUMMARY_RE.test(t);
    });
    const otherP3 = p3.filter((c) => !failedAndSummary.includes(c));
    const reservedForOther = Math.max(0, budget - Math.min(failedAndSummary.length, Math.ceil(budget / 2)));
    if (reservedForOther > 0) {
      for (const item of otherP3.slice(-reservedForOther)) tryAdd(item);
    }
    const remainingForFailed = budget - chosen.size;
    if (remainingForFailed > 0) {
      for (const item of failedAndSummary.slice(-remainingForFailed)) tryAdd(item);
    }
    // Fill any leftover slots from remaining p3 tail.
    for (let i = p3.length - 1; i >= 0 && chosen.size < budget; i -= 1) {
      tryAdd(p3[i]);
    }
  }

  // 2. Priority 2 lines: prefer tail (closest traceback frames to exception).
  if (chosen.size < budget) {
    const p2 = classified.filter((c) => c.priority === 2 && !chosen.has(c.idx));
    for (let i = p2.length - 1; i >= 0 && chosen.size < budget; i -= 1) {
      tryAdd(p2[i]);
    }
  }

  // Return in original chronological order.
  return classified.filter((c) => chosen.has(c.idx));
}

function selectFallbackTail(classified, existingIdxSet, existingTexts, remaining) {
  if (remaining <= 0) return [];
  const picked = [];
  for (let i = classified.length - 1; i >= 0 && picked.length < remaining; i -= 1) {
    const item = classified[i];
    if (item.priority === 0 || existingIdxSet.has(item.idx)) continue;
    const key = item.text.trim();
    if (existingTexts.has(key)) continue;
    existingTexts.add(key);
    picked.push(item);
  }
  picked.reverse();
  return picked;
}

/**
 * Distill verbose test / build / container failure logs into a high-signal summary
 * capped strictly at <= maxLines non-empty lines for small-context LLMs.
 */
export function distillFailureLogs({ text = '', containerLogs = '', maxLines = 25 } = {}) {
  const cap = Number.isInteger(maxLines) ? maxLines : Number(maxLines);
  if (!Number.isFinite(cap) || cap <= 0) return '';
  const limit = Math.floor(cap);

  const textEntries = classifyLines(parseLines(text));
  const containerEntries = classifyLines(parseLines(containerLogs));

  if (textEntries.length === 0 && containerEntries.length === 0) return '';

  const hasBoth = textEntries.length > 0 && containerEntries.length > 0;
  const containerHighSignal = containerEntries.filter((c) => c.priority >= 2);

  let containerBudget = 0;
  if (containerEntries.length > 0) {
    if (textEntries.length === 0) {
      containerBudget = limit;
    } else if (containerHighSignal.length > 0) {
      containerBudget = Math.min(
        containerHighSignal.length,
        Math.max(2, Math.floor(limit / 4)),
        Math.max(1, limit - 1),
      );
    }
  }

  const chosenContainer = containerBudget > 0
    ? selectWithinBudget(containerEntries, containerBudget)
    : [];

  const textBudget = limit - chosenContainer.length;
  const chosenText = selectWithinBudget(textEntries, textBudget);

  const usedTextIdx = new Set(chosenText.map((c) => c.idx));
  const usedContainerIdx = new Set(chosenContainer.map((c) => c.idx));
  const seenTexts = new Set([
    ...chosenText.map((c) => c.text.trim()),
    ...chosenContainer.map((c) => c.text.trim()),
  ]);

  let remaining = limit - (chosenText.length + chosenContainer.length);
  const fallbackText = remaining > 0
    ? selectFallbackTail(textEntries, usedTextIdx, seenTexts, remaining)
    : [];
  remaining -= fallbackText.length;

  const fallbackContainer = remaining > 0
    ? selectFallbackTail(containerEntries, usedContainerIdx, seenTexts, remaining)
    : [];

  const finalTextItems = [...chosenText, ...fallbackText].sort((a, b) => a.idx - b.idx);
  const finalContainerItems = [...chosenContainer, ...fallbackContainer].sort((a, b) => a.idx - b.idx);

  const lines = [
    ...finalTextItems.map((c) => sanitizeSecrets(c.text)),
    ...finalContainerItems.map((c) => sanitizeSecrets(hasBoth ? `[container] ${c.text}` : c.text)),
  ]
    .filter((l) => l.trim().length > 0)
    .slice(0, limit);

  return lines.join('\n');
}

/**
 * Classify a verification or sealing failure using only observed evidence,
 * distinguishing application bugs, likely test assumptions, infrastructure faults, and stale inputs.
 */
export function diagnoseFailure({
  failurePhase = null,
  resultCode = null,
  text = '',
  containerLogs = '',
  suites = [],
  officialRes = null,
  stage = null,
  commitSha = null,
  specTestsSha256 = null,
  error = '',
  maxLines = 25,
} = {}) {
  const combinedParts = [];
  if (error) combinedParts.push(error);
  if (text) combinedParts.push(text);
  for (const s of Array.isArray(suites) ? suites : []) {
    if (s && s.passed === false) {
      if (s.stdout) combinedParts.push(s.stdout);
      if (s.stderr) combinedParts.push(s.stderr);
    }
  }
  if (officialRes && !officialRes.ok) {
    if (officialRes.startupLog) combinedParts.push(officialRes.startupLog);
    for (const logText of Object.values(officialRes.logsByStage || {})) {
      if (logText) combinedParts.push(logText);
    }
    if (officialRes.stdout) combinedParts.push(officialRes.stdout);
    if (officialRes.stderr) combinedParts.push(officialRes.stderr);
  }

  const rawCombined = combinedParts.join('\n');
  const distilledLogs = distillFailureLogs({
    text: rawCombined,
    containerLogs,
    maxLines,
  });
  const sanitizedCombined = sanitizeSecrets(rawCombined);

  const failingSuite = (Array.isArray(suites) ? suites : []).find((s) => s && s.passed === false)?.stage ?? null;
  const failingTests = [];
  const seenTests = new Set();
  for (const line of sanitizedCombined.split('\n')) {
    const m = /^(?:FAILED|ERROR)\s+([^\s]+)/.exec(line.trim());
    if (m && !seenTests.has(m[1])) {
      seenTests.add(m[1]);
      failingTests.push(m[1]);
    }
  }

  const stageLabel = Number.isInteger(stage) ? `stage-${stage}` : 'stage';
  let category = 'UNKNOWN';
  let affectedArtifact = stageLabel;
  let recommendedAction = 'Inspect distilled evidence lines before modifying code or tests.';

  if (resultCode === 'STALE_RESULT' || failurePhase === 'stale_inputs') {
    category = 'STALE_INPUT';
    affectedArtifact = 'verification_proof';
    recommendedAction = `Inputs changed (${commitSha ? commitSha.slice(0, 12) : 'commit'}, ${specTestsSha256 ? specTestsSha256.slice(0, 12) : 'tests'}); re-run dfmcp_verify against current inputs.`;
  } else if (resultCode === 'TIMEOUT' || failurePhase === 'timeout' || failurePhase === 'official_harness_timeout') {
    category = 'INFRASTRUCTURE_FAILURE';
    affectedArtifact = `${stageLabel} verification budget`;
    recommendedAction = 'Check for blocking I/O (e.g. fsync/locks/deadlocks), confirm cleanup completed, and notify Coordinator before any bounded recovery retry.';
  } else if (resultCode === 'INFRASTRUCTURE_ERROR' || resultCode === 'INTERRUPTED' || failurePhase === 'network' || failurePhase === 'watchdog_recovery' || failurePhase === 'docker' || failurePhase === 'official_harness_infra') {
    category = 'INFRASTRUCTURE_FAILURE';
    affectedArtifact = 'docker_environment';
    recommendedAction = 'Verify Docker daemon, image runner, and offline network setup, reconcile stale containers, and notify Coordinator for bounded recovery retry.';
  } else if (resultCode === 'BUILD_FAILURE' || failurePhase === 'build' || failurePhase === 'prerequisites' || failurePhase === 'official_harness_build') {
    category = 'APPLICATION_ERROR';
    affectedArtifact = `${stageLabel}/Dockerfile`;
    recommendedAction = `Fix Dockerfile or missing artifacts in ${stageLabel}/ using dfmcp_write_file (no network installs), commit via dfmcp_commit, and re-verify.`;
  } else if (resultCode === 'HEALTH_FAILURE' || failurePhase === 'health' || failurePhase === 'start' || failurePhase === 'official_harness_health') {
    category = 'APPLICATION_ERROR';
    affectedArtifact = `${stageLabel} container /health`;
    recommendedAction = `Fix startup crash, PORT binding, or GET /health 200 JSON {"status":"ok"} in ${stageLabel}/, commit via dfmcp_commit, and re-verify.`;
  } else if (failurePhase === 'seal' || resultCode === 'SEAL_HYGIENE_FAILED') {
    category = 'APPLICATION_ERROR';
    affectedArtifact = `${stageLabel} submission hygiene`;
    recommendedAction = 'Fix the hygiene violation in Builder stageDir, commit via dfmcp_commit, re-verify, and seal.';
  } else if (
    /(?:fixture\s+['"][^'"]+['"]\s+not found|AttributeError:.*\b(?:status|page)\b|SyntaxError:.*test_|NameError:\s*name\s+['"]expect['"]|file or directory not found:\s*test_)/i.test(sanitizedCombined)
  ) {
    category = 'POTENTIAL_TEST_ASSUMPTION';
    affectedArtifact = failingSuite ? `checks/stage-${failingSuite}` : `checks/${stageLabel}`;
    recommendedAction = 'Distilled traceback indicates a pytest/Playwright test issue; Coordinator should instruct Spec-Auditor to fix the test while preserving Builder code if spec-compliant.';
  } else if (resultCode === 'TEST_FAILURE' || failurePhase === 'suites' || failurePhase === 'official_harness') {
    category = 'APPLICATION_ERROR';
    affectedArtifact = failingSuite && failingSuite !== stage ? `${stageLabel} (regression in stage-${failingSuite} suite)` : `${stageLabel} application`;
    recommendedAction = 'Builder should fix the failing behavior against the stage specification and commit via dfmcp_commit; if a test contradicts the spec, escalate to Coordinator.';
  }

  return {
    category,
    result_code: resultCode || null,
    failing_phase: failurePhase || null,
    affected_artifact: affectedArtifact,
    failing_suite: failingSuite,
    failing_tests: failingTests,
    evidence: distilledLogs ? distilledLogs.split('\n').filter(Boolean) : [],
    recommended_action: recommendedAction,
    distilled_logs: distilledLogs,
  };
}
