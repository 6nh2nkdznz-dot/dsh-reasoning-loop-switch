// Per-step bounded retries. No session writes or changes to model selection.
// targetLanguage and directive exports remain for compatibility only.
/** 插件名；同时用作注入内容的标记。 */
export const name = 'reasoning-loop-switch'

/** 只订阅事件，不依赖任何 Service。 */
export const inject = []

/** 熔断专用的 failure code，用来在 `agent/request-error` 里认出自己的请求。 */
const LOOP_CODE = 'REASONING_LOOP_SWITCH'

/** 注入消息的文本前缀，方便在会话日志里识别来源。 */
const TAG = '[reasoning-loop-switch]'

/** 已经是拉丁文推理时没有可切换的目标语言；低于该 CJK 占比即视为已在用英文。 */
const CJK_FLOOR = 0.06

/** 判定"翻译后仍是同一段话"的 CJK 正则（中日韩统一表意文字 + 假名 + 谚文）。 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g

/** 默认配置。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  minChars: 1200,
  windowChars: 8000,
  checkEvery: 400,
  gramSize: 48,
  repeatChars: 320,
  uniqueFloor: 0.45,
  dupFloor: 0.42,
  confirmCount: 2,
  retryBudget: 2,
  semanticGuard: true,
  targetLanguage: 'en',
})

/** 允许的切换目标语言：只列真正换了书写系统的几种。 */
const LANGUAGES = Object.freeze(['en', 'ja', 'ko', 'ru', 'fr', 'de', 'es'])

const LANGUAGE_LABEL = Object.freeze({
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  ru: 'русский',
  fr: 'français',
  de: 'Deutsch',
  es: 'español',
})

const int = (value, fallback, min, max) => (
  Number.isInteger(value) && value >= min && value <= max ? value : fallback
)

const ratio = (value, fallback) => (
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback
)

/**
 * Standard-schema 配置契约：同步 validate，无依赖。
 */
export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-reasoning-loop-switch',
    validate(value) {
      const raw = value ?? {}
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return { issues: [{ message: 'config must be an object' }] }
      }
      const known = new Set(Object.keys(DEFAULTS))
      const issues = []
      for (const key of Object.keys(raw)) {
        if (!known.has(key)) issues.push({ message: `unknown config key: ${key}`, path: [key] })
      }
      const settings = {
        enabled: raw.enabled === undefined ? DEFAULTS.enabled : raw.enabled === true,
        minChars: int(raw.minChars, DEFAULTS.minChars, 200, 200000),
        windowChars: int(raw.windowChars, DEFAULTS.windowChars, 800, 400000),
        checkEvery: int(raw.checkEvery, DEFAULTS.checkEvery, 40, 20000),
        gramSize: int(raw.gramSize, DEFAULTS.gramSize, 16, 256),
        repeatChars: int(raw.repeatChars, DEFAULTS.repeatChars, 64, 20000),
        uniqueFloor: ratio(raw.uniqueFloor, DEFAULTS.uniqueFloor),
        dupFloor: ratio(raw.dupFloor, DEFAULTS.dupFloor),
        confirmCount: int(raw.confirmCount, DEFAULTS.confirmCount, 1, 10),
        semanticGuard: raw.semanticGuard === undefined || raw.semanticGuard === true,
        retryBudget: int(raw.retryBudget, DEFAULTS.retryBudget, 0, 8),
        targetLanguage: LANGUAGES.includes(raw.targetLanguage) ? raw.targetLanguage : DEFAULTS.targetLanguage,
      }
      if (settings.minChars > settings.windowChars) {
        issues.push({ message: 'minChars must not exceed windowChars', path: ['minChars'] })
      }
      if (settings.repeatChars * 2 > settings.windowChars) {
        issues.push({ message: 'repeatChars*2 must not exceed windowChars', path: ['repeatChars'] })
      }
      if (settings.repeatChars <= settings.gramSize) {
        issues.push({ message: 'repeatChars must exceed gramSize', path: ['repeatChars'] })
      }
      if (settings.minChars < settings.gramSize * 4) {
        issues.push({ message: 'minChars must be at least gramSize*4', path: ['minChars'] })
      }
      if (issues.length > 0) return { issues }
      return { value: settings }
    },
  }),
})

// ── 判重：字符级统计，不含关键词表 ─────────────────────────────────────────

/**
 * 统计 CJK 字符占比。
 * @param {string} text 待测文本
 * @returns {number} 0..1
 */
export function cjkRatio(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  const matches = text.match(CJK)
  return matches === null ? 0 : matches.length / text.length
}

/**
 * 固定长度切片滚动哈希。
 *
 * 用 32 位多项式哈希，配合 `Math.imul` 的自动取模，可以在 O(1) 时间内从上一个
 * 切片的哈希推出下一个切片的哈希，不必为每个位置切一次子串。
 *
 * @param {string} text 输入文本
 * @param {number} gram 切片长度
 * @param {(index: number, hash: number) => void} visit 访问每个切片
 */
export function rollingGrams(text, gram, visit) {
  const n = text.length
  if (n < gram || gram <= 0) return
  const B = 0x01000193 | 0
  let power = 1
  for (let i = 0; i < gram - 1; i += 1) power = Math.imul(power, B)
  let hash = 0
  for (let i = 0; i < gram; i += 1) hash = (Math.imul(hash, B) + text.charCodeAt(i)) | 0
  visit(0, hash)
  for (let i = 1; i + gram <= n; i += 1) {
    hash = (Math.imul(hash - Math.imul(text.charCodeAt(i - 1), power), B) + text.charCodeAt(i + gram - 1)) | 0
    visit(i, hash)
  }
}

/**
 * 一次性算出窗口的两个判重指标。
 *
 * - `unique`：切片唯一率。整体复读会让它快速下跌。
 * - `coverage`：被"出现过两次以上"的切片覆盖的字符比例。它不关心重复发生在
 *   哪里，因此同时覆盖尾部连续复读和"每隔几句重复一遍"的间歇循环。
 *
 * @param {string} text 窗口文本
 * @param {number} gram 切片长度
 * @returns {{ unique: number, coverage: number }}
 */
export function analyzeWindow(text, gram) {
  const n = text.length
  if (n < gram * 2) return { unique: 1, coverage: 0 }

  const counts = new Map()
  let total = 0
  rollingGrams(text, gram, (_i, hash) => {
    counts.set(hash, (counts.get(hash) ?? 0) + 1)
    total += 1
  })
  if (total === 0) return { unique: 1, coverage: 0 }

  const diff = new Int32Array(n + 1)
  let repeated = 0
  rollingGrams(text, gram, (i, hash) => {
    if (counts.get(hash) < 2) return
    diff[i] += 1
    diff[i + gram] -= 1
    repeated += 1
  })

  let covered = 0
  let run = 0
  for (let i = 0; i < n; i += 1) {
    run += diff[i]
    if (run > 0) covered += 1
  }

  return {
    unique: counts.size / total,
    coverage: repeated === 0 ? 0 : covered / n,
  }
}

/**
 * 尾部逐字重复：窗口末尾 `probe` 个字符是否在窗口前部原样出现过。
 *
 * @param {string} text 窗口文本
 * @param {number} probe 探测长度
 * @returns {boolean}
 */
export function tailRepeats(text, probe) {
  const n = text.length
  if (n < probe * 2) return false
  return text.slice(0, n - probe).includes(text.slice(n - probe))
}

/**
 * 判定当前窗口是否在循环。
 *
 * @param {string} text 累积的推理文本
 * @param {typeof DEFAULTS} settings 生效配置
 * @returns {{ hit: boolean, latin: boolean, unique: number, coverage: number, tail: boolean, chars: number } | null}
 */
export function examine(text, settings) {
  if (typeof text !== 'string' || text.length < settings.minChars) return null
  const window = text.length > settings.windowChars ? text.slice(-settings.windowChars) : text
  const latin = cjkRatio(window) < CJK_FLOOR

  // Check several parts of the newest span. Old repetition alone must not
  // confirm a streak after the model has started making progress.
  const n = window.length
  const width = settings.gramSize
  const span = Math.min(n, Math.max(width, settings.checkEvery))
  let recurring = 0
  let repeated = 0
  for (let i = 0; i < 5; i++) {
    const pos = n - span + Math.floor((span - width) * i / 4)
    const key = window.slice(pos, pos + width)
    const first = window.indexOf(key)
    if (first + width > pos) continue
    repeated++
    const second = window.indexOf(key, first + width)
    if (second >= 0 && second + width <= pos) recurring++
  }
  const tail = tailRepeats(window, settings.repeatChars)
  const { unique, coverage } = analyzeWindow(window, width)
  // One quotation printed twice is not evidence of an endless loop.
  const hit = (recurring >= 2 && (tail || coverage >= settings.dupFloor)) ||
    (repeated >= 3 && unique <= settings.uniqueFloor)
  return { hit, latin, unique, coverage, tail, chars: n }
}

// ── 语言指令 ───────────────────────────────────────────────────────────────

/**
 * 旧版兼容函数，插件不再调用。
 * @param {{ unique: number, coverage: number, tail: boolean }} report 命中时的指标
 * @param {typeof DEFAULTS} settings 生效配置
 * @returns {string}
 */
export function switchDirective(report, settings) {
  const label = LANGUAGE_LABEL[settings.targetLanguage] ?? settings.targetLanguage
  const evidence = report.tail
    ? '尾部逐字复读'
    : report.coverage >= settings.dupFloor
      ? `重复片段覆盖 ${Math.round(report.coverage * 100)}% 窗口`
      : `切片唯一率 ${Math.round(report.unique * 100)}%`
  return [
    `${TAG} 系统通知：本次推理被判定为循环输出（${evidence}），当前这次尝试已当场中止。`,
    `从现在起直到本轮结束，请改用 ${label} 完成全部内部推理，然后继续原来的任务。`,
    '不要复述这段通知，也不要因此重新开始任务；已经完成的工作保持有效。',
  ].join('\n')
}

/**
 * 旧版兼容函数，插件不再调用。
 * @returns {string}
 */
export function resumeDirective() {
  return `${TAG} 系统通知：上一轮已结束，本轮的推理语言限制解除，请按默认语言继续。`
}


// Conservative local proxy for semantic recurrence. Disjoint frames only.
// Remove deliberation boilerplate BEFORE matching topics, not as evidence of overlap.
const doubt = /不对|等等|不一定|未必|似乎有误|可能错了|说不通|不能确定|不太确定|有疑问|不确定|未必成立|好像不妥|\b(?:wait|uncertain|not sure|might be wrong|doesn't follow|not necessarily|may be mistaken)\b/gi
const revisit = /再想想|重新(?:考虑|检查|判断|审视|分析|梳理|思考|推敲)|再(?:检查|确认|考虑|分析)一次|回到(?:最初|之前|原来|刚才|前面|起点)|从头(?:再|来)|换个角度|\b(?:reconsider|revisit|rethink|start over|go back|check again|think again)\b/gi
const evidence = /[0-9０-９`=<>→{}\\]|[a-z]+[._/][a-z]+|验证(?:了|通过|失败)|推导出|反例|实测|由此可得|日志显示|结果表明|证明了|排除了|下一步|新证据|\b(?:measured|confirmed|counterexample|therefore|proved|ruled out|test results?|next step)\b/i
function topic(frame, tail = false) {
  const t = frame.normalize('NFKC').toLowerCase()
  if (evidence.test(t) || (!tail && ((t.match(doubt)?.length ?? 0) < 2 ||
      (t.match(revisit)?.length ?? 0) < 2))) return null
  const words = new Set()
  const clean = t.replace(doubt, ' ').replace(revisit, ' ')
    .replace(/(?:结论|判断|看法|观点)/g,' 观点 ')
    .replace(/(?:假设|猜测|推测|猜想)/g,' 假设 ')
    .replace(/\b(?:assumption|hypothesis|supposition)\b/g,' assumption ')
  for (const [word] of clean.matchAll(/[\p{Script=Han}]+|[a-z]{4,}/gu)) {
    if (/^[a-z]/.test(word)) {
      if (!/^(this|that|with|from|have|should|could|would|about|again|there|what|which|then|when|before|after|because|maybe|still|need|think|same)$/.test(word)) words.add(word)
    } else {
      for (let i=1; i<word.length; i++) words.add(word.slice(i-1,i+1))
    }
  }
  return words.size >= (tail ? 4 : 12) ? words : null
}

function stalled(frames, buffer) {
  if (frames.length !== 4 || frames.some(x => !x)) return false
  const [a,b,c,d] = frames
  // Recurring themes may alternate. Require both halves to match and
  // almost no new vocabulary in either of the last two frames.
  const overlap = (x,y) => {
    let n=0
    for (const token of x) if (y.has(token)) n++
    return n / x.size
  }
  const early = new Set([...a,...b])
  const recent = topic(buffer.slice(-160), true)
  if (!recent || overlap(recent, early) < .85) return false
  return overlap(c,early) >= .88 && overlap(d,early) >= .88 &&
    overlap(c,a) >= .62 && overlap(d,b) >= .62 &&
    overlap(a,c) >= .55 && overlap(b,d) >= .55
}


// A changing record is not a loop. Prefer missing a loop to interrupting data.
function repeatedProse(buffer, settings) {
  const width = Math.max(400, settings.checkEvery, settings.repeatChars)
  if (buffer.length < 3 * width) return false
  const tail = buffer.slice(-width)
  if (/0x[\da-f]+|\b[\da-f]{8,}\b|(?:\b[\da-f]{2}\s+){4}|\d\s*(?:[kmgt]i?b|bytes?|字节)|\b(?:rss|vss|pss|uss|memfree|memavailable)\b|内存|地址|偏移|[|\t{}]|\x60\x60\x60/i.test(tail)) return false
  if ((tail.match(/\d+/g)?.length ?? 0) >= 4 || (tail.match(/\n/g)?.length ?? 0) >= 6) return false
  if ((tail.match(/\p{L}/gu)?.length ?? 0) < width * .5) return false
  const first = buffer.indexOf(tail)
  if (first + width * 3 > buffer.length) return false
  const second = buffer.indexOf(tail, first + width)
  return second >= 0 && second + width * 2 <= buffer.length
}

// Each stream owns its own buffer; only retry counts survive across attempts.
export async function* guard(upstream, state, settings) {
  let buffer = ''
  let pending = 0
  let streak = 0
  let visible = false
  state.providerRetry = false
  const frames = []
  let semanticPending = 0
  const span = Math.ceil(Math.max(800, settings.minChars / 4) / settings.checkEvery) * settings.checkEvery
  const monitor = settings.semanticGuard && span <= settings.windowChars &&
    !state.retries && settings.retryBudget > 0
  for await (const chunk of await upstream) {
    if (chunk?.type === 'text-delta' && chunk.text ||
        chunk?.type === 'tool-call-delta' ||
        chunk?.type === 'block-start' && chunk.blockType === 'tool-call' ||
        chunk?.type === 'block-end' && ['text', 'tool-call'].includes(chunk.block?.type)) visible = true
    // Preserve the original failure; only the host's request-error hook retries.
    if (chunk?.type === 'finish' && chunk.reason?.kind === 'error' &&
        !visible && !state.retries && !state.signal?.aborted &&
        providerRepetition(chunk.reason.failure)) state.providerRetry = true
    if (visible || state.retries || chunk?.type !== 'reasoning-delta' || typeof chunk.text !== 'string') {
      yield chunk
      continue
    }
    // Split large deltas at exact scan boundaries, independent of window trims.
    for (let offset = 0; offset < chunk.text.length;) {
      const take = Math.min(settings.checkEvery - pending, chunk.text.length - offset)
      buffer = (buffer + chunk.text.slice(offset, offset + take)).slice(-settings.windowChars)
      offset += take
      pending += take
      if (pending < settings.checkEvery) break
      pending = 0
      const report = examine(buffer, settings)
      streak = report?.hit && repeatedProse(buffer, settings) ? streak + 1 : 0
      let semantic = false
      if (monitor && (semanticPending += settings.checkEvery) >= span) {
        semanticPending = 0
        frames.push(topic(buffer.slice(-span)))
        if (frames.length > 4) frames.shift()
        semantic = stalled(frames, buffer)
      }
      // Semantics may confirm sustained verbatim repetition, never trip alone.
      if (streak < Math.max(settings.confirmCount, semantic ? 4 : 5) ||
          state.retries || !settings.retryBudget) continue
      state.retries = 1
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: LOOP_CODE, message: 'Sustained verbatim reasoning loop; retrying once',
      } } }
      return
    }
    yield chunk
  }
}

function providerRepetition(failure) {
  return failure?.code === 'PI_AI_ERROR' &&
    failure.message?.trim() === 'Provider finish_reason: repetition'
}

export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...config }
  if (!settings.enabled || settings.retryBudget === 0) return
  // A cancelled turn may never emit turn-stopping. Do not retain its signal.
  const bySignal = new WeakMap()
  const legacy = new Map()
  function forSignal(signal) {
    if (!signal) return legacy
    if (!bySignal.has(signal)) bySignal.set(signal, new Map())
    return bySignal.get(signal)
  }
  ctx.on('agent/pre-step', ({ agent, turn, step, signal }, next) => {
    const id = agent?.session?.id
    if (typeof id === 'string' && id) {
      const states = forSignal(signal)
      const prev = states.get(id)
      if (!prev || prev.turn !== turn || prev.step !== step || prev.signal !== signal) {
        states.set(id, { turn, step, signal, retries: 0 })
      }
    }
    return next()
  })
  ctx.on('llm/stream', (options, next) => {
    const state = forSignal(options?.signal).get(options?.sessionId)
    if (!state || state.signal?.aborted || state.signal !== options.signal) return next()
    return guard(next(), state, settings)
  })
  ctx.on('agent/request-error', ({ failure, signal, agent, turn, step }, next) => {
    if (signal && !signal.aborted && providerRepetition(failure)) {
      const map = bySignal.get(signal)
      const state = agent?.session?.id ? map?.get(agent.session.id) :
        map?.size === 1 ? map.values().next().value : undefined
      if (state?.providerRetry && !state.retries && state.turn === turn && state.step === step) {
        state.providerRetry = false
        state.retries = 1
        return Promise.resolve({ kind: 'retry' })
      }
    }
    if (failure?.code === LOOP_CODE && !signal?.aborted) return Promise.resolve({ kind: 'retry' })
    return next()
  })
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    const states = forSignal(signal)
    const id = agent?.session?.id
    if (states.get(id)?.turn === turn) states.delete(id)
  })
}
