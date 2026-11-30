import { readFile, readdir, writeFile } from 'node:fs/promises'
import { SourceMap, type SourceMapPayload } from 'node:module'
import { basename, join, resolve } from 'node:path'
import type { CDPSession, Locator, Page } from 'playwright'

// Diagnostic-only instrumentation for Notebook scrolling. It attributes main-thread time to
// source files (when the renderer was built with --sourcemap), separates script, style, layout,
// paint, GC and image decoding, and records what the user sees: dropped frames, visible content
// jumps, blank viewport frames, and which code wrote scrollTop.

type ProfileNode = {
  id: number
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }
}
type CpuProfile = {
  nodes: ProfileNode[]
  startTime?: number
  samples?: number[]
  timeDeltas?: number[]
}
type TraceEvent = {
  name: string
  ph: string
  ts: number
  dur?: number
  pid: number
  tid: number
  args?: { name?: string }
}

type LoafScript = {
  invoker: string
  sourceURL: string
  sourceFunctionName: string
  sourceCharPosition: number
  duration: number
  forcedStyleAndLayoutDuration: number
}
type ProbeFrame = {
  at: number
  duration: number
  blockingDuration: number
  styleAndLayoutMs: number
  scripts: LoafScript[]
}

export const PROBE_START_MARK = 'notebook-scroll-probe:start'
export const PROBE_END_MARK = 'notebook-scroll-probe:end'

export type ScrollProbeResult = {
  startedAt: number
  endedAt: number
  // Main-thread time the probe's own per-frame sampling took; subtract it from script totals.
  probeMs: number
  frames: number
  wheelEvents: number
  frameGapsOver33: number
  frameGapsOver50: number
  maxFrameGapMs: number
  worstGaps: { at: number; gap: number }[]
  // A visible row moved on screen by more than the scroll explains: an estimate correction
  // that was not compensated, or a compensation that was not needed.
  contentJumps: { frames: number; totalPx: number; maxPx: number; worst: JumpSample[] }
  // The compositor showed viewport space with no mounted row behind it.
  blankFrames: { frames: number; maxPx: number }
  longAnimationFrames: ProbeFrame[]
  programmaticScrollWrites: number
  programmaticScrollDistance: number
  scrollWriters: { stack: string[]; count: number; distance: number }[]
  rowsAdded: number
  rowsRemoved: number
  imagesAdded: number
  peakMountedRows: number
  peakDescendants: number
  heapStartMb: number
  heapPeakMb: number
  heapEndMb: number
}
type JumpSample = { at: number; px: number; row: string; direction: number }

const sourceMaps = new Map<string, SourceMap | null>()
const assetTexts = new Map<string, string | null>()

const assetFile = (url: string): string => basename(url.split('?')[0])

async function loadMap(rendererAssets: string, file: string): Promise<SourceMap | null> {
  if (!sourceMaps.has(file)) {
    try {
      const payload = JSON.parse(
        await readFile(join(rendererAssets, file + '.map'), 'utf8')
      ) as SourceMapPayload
      sourceMaps.set(file, new SourceMap(payload))
    } catch {
      sourceMaps.set(file, null)
    }
  }
  return sourceMaps.get(file) ?? null
}

const cleanSource = (source: string): string =>
  source.replace(/^.*node_modules[\\/]/u, 'npm:').replace(/^.*src[\\/]/u, '')

// Resolves a minified renderer position (0-based line and column) to its original module.
async function originalLocation(
  rendererAssets: string,
  url: string,
  line: number,
  column: number,
  withLine: boolean
): Promise<string> {
  const file = assetFile(url)
  if (!file.endsWith('.js')) return url || '(native)'
  const entry = (await loadMap(rendererAssets, file))?.findEntry(line, column)
  if (!entry || !('originalSource' in entry) || !entry.originalSource) return file
  const source = cleanSource(entry.originalSource)
  return withLine ? source + ':' + (entry.originalLine + 1) : source
}

// Long Animation Frame scripts report a character offset into the bundle, not line/column.
async function locateCharPosition(
  rendererAssets: string,
  url: string,
  position: number
): Promise<string> {
  const file = assetFile(url)
  if (!file.endsWith('.js') || position < 0) return url || '(native)'
  if (!assetTexts.has(file)) {
    try {
      assetTexts.set(file, await readFile(join(rendererAssets, file), 'utf8'))
    } catch {
      assetTexts.set(file, null)
    }
  }
  const text = assetTexts.get(file)
  if (!text) return file
  const before = text.slice(0, position)
  const line = before.split('\n').length - 1
  const column = position - (before.lastIndexOf('\n') + 1)
  return originalLocation(rendererAssets, url, line, column, true)
}

// Maps "at fn (url:line:col)" stack lines to original source lines.
async function mapStackLine(rendererAssets: string, line: string): Promise<string> {
  const match = /^at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/u.exec(line)
  if (!match) return line
  const [, name, url, row, column] = match
  const location = await originalLocation(
    rendererAssets,
    url,
    Number(row) - 1,
    Number(column) - 1,
    true
  )
  return (name ?? '(anonymous)') + ' @ ' + location
}

export async function resolveProbe(
  probe: ScrollProbeResult,
  rendererAssets: string
): Promise<ScrollProbeResult> {
  const scrollWriters = await Promise.all(
    probe.scrollWriters.map(async (writer) => ({
      ...writer,
      stack: await Promise.all(writer.stack.map((line) => mapStackLine(rendererAssets, line)))
    }))
  )
  const longAnimationFrames = await Promise.all(
    probe.longAnimationFrames.map(async (frame) => ({
      ...frame,
      scripts: await Promise.all(
        frame.scripts.map(async (script) => ({
          ...script,
          sourceURL:
            (script.sourceFunctionName || '(anonymous)') +
            ' @ ' +
            (await locateCharPosition(rendererAssets, script.sourceURL, script.sourceCharPosition))
        }))
      )
    }))
  )
  return { ...probe, scrollWriters, longAnimationFrames }
}

// Groups a module path into a coarse owner so the top of the report reads as a cause.
const ownerOf = (source: string): string => {
  if (/^\((program|idle|garbage collector|root)\)$/u.test(source)) return source
  if (/npm:(shiki|@shikijs|oniguruma|@streamdown)/u.test(source)) return 'syntax highlighting'
  if (/npm:react-dom|npm:scheduler/u.test(source)) return 'react-dom'
  if (/npm:@tanstack/u.test(source)) return 'tanstack virtual'
  if (/HighlightedCodeLines|notebook-code/u.test(source)) return 'app: code block'
  if (/NotebookRunOutputs|notebook-run-figures/u.test(source)) return 'app: outputs'
  if (/NotebookRunList|NotebookPreview|NotebookRunEvidence/u.test(source)) return 'app: notebook'
  if (/follow-notebook-scroll|use-follow-scroll-bottom/u.test(source)) return 'app: follow scroll'
  if (/components[\\/]streamdown|useUnreadTaskViewSync/u.test(source))
    return 'app: global mutation observers'
  if (source.startsWith('npm:')) return source.split(/[\\/]/u)[0] + '/' + source.split(/[\\/]/u)[1]
  return source.endsWith('.js') ? 'unmapped bundle' : 'app: other'
}

// Self time by owner and function, limited to the probe window when one is given.
export async function summarizeCpuProfile(
  profile: CpuProfile,
  rendererAssets: string,
  window?: { start: number; end: number }
): Promise<{
  owners: [string, number][]
  functions: [string, number][]
  totalMs: number
  busyMs: number
}> {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const selfUs = new Map<number, number>()
  let at = profile.startTime ?? 0
  profile.samples?.forEach((id, index) => {
    const delta = profile.timeDeltas?.[index] ?? 0
    at += delta
    if (window && (at < window.start || at > window.end)) return
    selfUs.set(id, (selfUs.get(id) ?? 0) + delta)
  })
  const owners = new Map<string, number>()
  const functions = new Map<string, number>()
  let totalUs = 0
  let idleUs = 0
  for (const [id, us] of selfUs) {
    const frame = nodes.get(id)!.callFrame
    totalUs += us
    const source = frame.url
      ? await originalLocation(
          rendererAssets,
          frame.url,
          frame.lineNumber,
          frame.columnNumber,
          false
        )
      : '(' + (frame.functionName || 'native') + ')'
    if (source === '(idle)' || source === '(program)') idleUs += us
    const owner = ownerOf(source)
    owners.set(owner, (owners.get(owner) ?? 0) + us)
    const key = (frame.functionName || '(anonymous)') + ' @ ' + source
    functions.set(key, (functions.get(key) ?? 0) + us)
  }
  const top = (values: Map<string, number>, count: number): [string, number][] =>
    [...values]
      .sort((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([key, us]) => [key, Math.round(us / 100) / 10])
  return {
    owners: top(owners, 24),
    functions: top(functions, 50),
    totalMs: Math.round(totalUs / 1000),
    busyMs: Math.round((totalUs - idleUs) / 1000)
  }
}

const TRACE_CATEGORIES = [
  'devtools.timeline',
  'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame',
  'v8',
  'v8.execute',
  'blink',
  'cc',
  'gpu',
  'disabled-by-default-v8.gc',
  'blink.user_timing',
  'loading'
].join(',')

export async function startTrace(cdp: CDPSession): Promise<void> {
  await cdp.send('Tracing.start', {
    transferMode: 'ReturnAsStream',
    traceConfig: {
      includedCategories: TRACE_CATEGORIES.split(','),
      recordMode: 'recordAsMuchAsPossible'
    }
  })
}

export async function stopTrace(cdp: CDPSession, destination: string): Promise<TraceEvent[]> {
  const complete = new Promise<string>((resolveStream) =>
    cdp.once('Tracing.tracingComplete', (event) => resolveStream(event.stream!))
  )
  await cdp.send('Tracing.end')
  const handle = await complete
  let text = ''
  for (;;) {
    const chunk = await cdp.send('IO.read', { handle })
    text += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString('utf8') : chunk.data
    if (chunk.eof) break
  }
  await cdp.send('IO.close', { handle })
  await writeFile(destination, text)
  const parsed = JSON.parse(text) as { traceEvents?: TraceEvent[] } | TraceEvent[]
  return Array.isArray(parsed) ? parsed : (parsed.traceEvents ?? [])
}

// The probe window in trace microseconds, from the user-timing marks the probe places.
export function traceWindow(events: TraceEvent[]): { start: number; end: number } | undefined {
  const start = events.find((event) => event.name === PROBE_START_MARK)?.ts
  const end = events.find((event) => event.name === PROBE_END_MARK)?.ts
  return start !== undefined && end !== undefined ? { start, end } : undefined
}

const round1 = (us: number): number => Math.round(us / 100) / 10

// Aggregates complete events on the renderer main thread inside the probe window, and
// attributes each of the worst dropped frames to the work that overlapped it.
export function summarizeTrace(
  events: TraceEvent[],
  probe: Pick<ScrollProbeResult, 'startedAt' | 'worstGaps'>
): {
  windowed: boolean
  mainThread: [string, number][]
  longTasks: number[]
  imageDecodeMs: number
  gcMs: number
  gaps: { at: number; gap: number; work: [string, number][] }[]
} {
  const mainThreads = new Set(
    events
      .filter((event) => event.name === 'thread_name' && event.args?.name === 'CrRendererMain')
      .map((event) => event.pid + ':' + event.tid)
  )
  const window = traceWindow(events)
  const inWindow = (event: TraceEvent): boolean =>
    !window || (event.ts + (event.dur ?? 0) >= window.start && event.ts <= window.end)
  const main = events.filter(
    (event) =>
      event.ph === 'X' &&
      typeof event.dur === 'number' &&
      mainThreads.has(event.pid + ':' + event.tid)
  )
  const byName = new Map<string, number>()
  const longTasks: number[] = []
  let imageDecodeUs = 0
  let gcUs = 0
  for (const event of events) {
    if (event.ph !== 'X' || typeof event.dur !== 'number' || !inWindow(event)) continue
    if (/Decode|ImageDecode/u.test(event.name)) imageDecodeUs += event.dur
  }
  for (const event of main) {
    if (!inWindow(event)) continue
    if (/GC|Scavenge|MarkCompact/u.test(event.name)) gcUs += event.dur!
    if (event.name === 'RunTask' || event.name === 'ThreadControllerImpl::RunTask') {
      if (event.dur! > 50_000) longTasks.push(Math.round(event.dur! / 1000))
      continue
    }
    byName.set(event.name, (byName.get(event.name) ?? 0) + event.dur!)
  }
  // performance.now() in the probe maps onto trace time through the start mark.
  const toTrace = (now: number): number | undefined =>
    window ? window.start + (now - probe.startedAt) * 1000 : undefined
  const gaps = probe.worstGaps.map(({ at, gap }) => {
    const end = toTrace(at)
    const start = toTrace(at - gap)
    const work = new Map<string, number>()
    if (start !== undefined && end !== undefined) {
      for (const event of main) {
        const overlap = Math.min(end, event.ts + event.dur!) - Math.max(start, event.ts)
        if (overlap <= 0 || event.name === 'RunTask') continue
        work.set(event.name, (work.get(event.name) ?? 0) + overlap)
      }
    }
    return {
      at: Math.round(at),
      gap,
      work: [...work]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 14)
        .map(([name, us]) => [name, round1(us)] as [string, number])
    }
  })
  return {
    windowed: Boolean(window),
    mainThread: [...byName]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 40)
      .map(([name, us]) => [name, round1(us)]),
    longTasks: longTasks.sort((a, b) => b - a).slice(0, 30),
    imageDecodeMs: Math.round(imageDecodeUs / 1000),
    gcMs: Math.round(gcUs / 1000),
    gaps
  }
}

export async function startScrollProbe(viewport: Locator): Promise<void> {
  await viewport.evaluate(
    (element, marks) => {
      const megabytes = (): number =>
        ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory
          ?.usedJSHeapSize ?? 0) / 1048576
      const state = {
        startedAt: 0,
        endedAt: 0,
        probeMs: 0,
        frames: 0,
        wheelEvents: 0,
        frameGapsOver33: 0,
        frameGapsOver50: 0,
        maxFrameGapMs: 0,
        gaps: [] as { at: number; gap: number }[],
        worstGaps: [] as { at: number; gap: number }[],
        jumps: [] as { at: number; px: number; row: string; direction: number }[],
        contentJumps: { frames: 0, totalPx: 0, maxPx: 0, worst: [] as unknown[] },
        blankFrames: { frames: 0, maxPx: 0 },
        longAnimationFrames: [] as unknown[],
        programmaticScrollWrites: 0,
        programmaticScrollDistance: 0,
        frameProgrammaticDelta: 0,
        writers: new Map<string, { stack: string[]; count: number; distance: number }>(),
        scrollWriters: [] as unknown[],
        lastWheelDirection: 0,
        rowsAdded: 0,
        rowsRemoved: 0,
        imagesAdded: 0,
        peakMountedRows: 0,
        peakDescendants: 0,
        heapStartMb: megabytes(),
        heapPeakMb: megabytes(),
        heapEndMb: 0,
        stop: () => {}
      }
      // Count writes from code (virtualizer corrections, anchor restores, follow-bottom), not
      // user wheel input, and keep the caller stack so the writer can be named.
      const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
      const current = (): number => scrollTop.get!.call(element) as number
      const record = (target: number): void => {
        const delta = target - current()
        state.programmaticScrollWrites++
        state.programmaticScrollDistance += Math.abs(delta)
        state.frameProgrammaticDelta += delta
        const limit = Error.stackTraceLimit
        Error.stackTraceLimit = 14
        const stack = (new Error().stack ?? '')
          .split('\n')
          .slice(3)
          .map((line) => line.trim())
          .filter((line) => line.startsWith('at '))
          .slice(0, 8)
        Error.stackTraceLimit = limit
        const key = stack.join('\n')
        const writer = state.writers.get(key) ?? { stack, count: 0, distance: 0 }
        writer.count++
        writer.distance += Math.abs(delta)
        state.writers.set(key, writer)
      }
      const scrollTo = element.scrollTo.bind(element)
      const scrollBy = element.scrollBy.bind(element)
      Object.defineProperty(element, 'scrollTop', {
        configurable: true,
        get() {
          return current()
        },
        set(value: number) {
          record(value)
          scrollTop.set!.call(element, value)
        }
      })
      element.scrollTo = ((options: ScrollToOptions | number, y?: number) => {
        record(typeof options === 'number' ? (y ?? 0) : (options?.top ?? current()))
        return typeof options === 'number' ? scrollTo(options, y ?? 0) : scrollTo(options)
      }) as typeof element.scrollTo
      element.scrollBy = ((options: ScrollToOptions | number, y?: number) => {
        record(current() + (typeof options === 'number' ? (y ?? 0) : (options?.top ?? 0)))
        return typeof options === 'number' ? scrollBy(options, y ?? 0) : scrollBy(options)
      }) as typeof element.scrollBy
      const wheel = (event: Event): void => {
        state.wheelEvents++
        state.lastWheelDirection = Math.sign((event as WheelEvent).deltaY)
      }
      element.addEventListener('wheel', wheel, { passive: true })
      const mutations = new MutationObserver((records) => {
        for (const entry of records) {
          for (const node of entry.addedNodes) {
            if (!(node instanceof HTMLElement)) continue
            if (node.dataset.runId) state.rowsAdded++
            state.imagesAdded +=
              node.querySelectorAll('img').length + (node.tagName === 'IMG' ? 1 : 0)
          }
          for (const node of entry.removedNodes)
            if (node instanceof HTMLElement && node.dataset.runId) state.rowsRemoved++
        }
      })
      mutations.observe(element, { subtree: true, childList: true })
      const loaf = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as unknown as {
          duration: number
          blockingDuration: number
          styleAndLayoutStart: number
          startTime: number
          scripts: LoafScript[]
        }[]) {
          state.longAnimationFrames.push({
            at: Math.round(entry.startTime),
            duration: Math.round(entry.duration),
            blockingDuration: Math.round(entry.blockingDuration),
            styleAndLayoutMs: Math.round(
              entry.startTime + entry.duration - entry.styleAndLayoutStart
            ),
            scripts: [...entry.scripts]
              .sort((a, b) => b.duration - a.duration)
              .slice(0, 5)
              .map((script) => ({
                invoker: script.invoker,
                sourceURL: script.sourceURL,
                sourceFunctionName: script.sourceFunctionName,
                sourceCharPosition: script.sourceCharPosition,
                duration: Math.round(script.duration),
                forcedStyleAndLayoutDuration: Math.round(script.forcedStyleAndLayoutDuration)
              }))
          })
        }
      })
      try {
        loaf.observe({ type: 'long-animation-frame', buffered: false })
      } catch {
        // Older Chromium has no Long Animation Frames; the trace still covers attribution.
      }
      // Virtual rows are positioned by translateY. Read inline transforms and observed sizes so
      // the per-frame sample adds no layout of its own (scrollTop aside, which the frame needs).
      const sizes = new WeakMap<Element, number>()
      const resize = new ResizeObserver((entries) => {
        for (const entry of entries)
          sizes.set(entry.target, entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height)
      })
      const list = element.querySelector<HTMLElement>('[data-run-id]')?.parentElement
      const header = list?.previousElementSibling
      resize.observe(element)
      if (header) resize.observe(header)
      const watched = new WeakSet<Element>()
      let previous: { id: string; y: number } | undefined
      const sampleRows = (now: number): void => {
        const rows = element.querySelectorAll<HTMLElement>('[data-run-id]')
        state.peakMountedRows = Math.max(state.peakMountedRows, rows.length)
        for (const row of rows) {
          if (watched.has(row)) continue
          watched.add(row)
          resize.observe(row)
        }
        const top = current()
        const height = sizes.get(element) ?? 0
        const base = (header && sizes.get(header)) ?? 0
        const total = base + (Number.parseFloat(list?.style.height ?? '') || 0)
        const positions = new Map<string, number>()
        let anchor: { id: string; y: number } | undefined
        for (const row of rows) {
          const match = /translateY\((-?[\d.]+)px\)/u.exec(row.style.transform)
          if (!match) continue
          // Jumps compare list-relative offsets so a late header measurement is not a jump.
          const offset = Number(match[1])
          const y = base + offset
          positions.set(row.dataset.runId!, y)
          if (y <= top && (!anchor || y > base + anchor.y))
            anchor = { id: row.dataset.runId!, y: offset }
        }
        if (previous && positions.has(previous.id)) {
          const px = positions.get(previous.id)! - base - previous.y - state.frameProgrammaticDelta
          if (Math.abs(px) > 4) {
            state.contentJumps.frames++
            state.contentJumps.totalPx += Math.abs(px)
            state.contentJumps.maxPx = Math.max(state.contentJumps.maxPx, Math.abs(px))
            state.jumps.push({
              at: Math.round(now),
              px: Math.round(px),
              row: previous.id,
              direction: state.lastWheelDirection
            })
          }
        }
        state.frameProgrammaticDelta = 0
        previous = anchor
        // Uncovered viewport space: walk mounted rows in order and sum the holes between them.
        // A row ends where the next index starts; only the last row needs its observed size.
        if (height > 0 && total > 0) {
          const spans = [...rows]
            .map((row) => ({
              index: Number(row.dataset.index),
              y: positions.get(row.dataset.runId!),
              h: sizes.get(row)
            }))
            .filter(
              (span): span is { index: number; y: number; h: number | undefined } =>
                Number.isFinite(span.index) && span.y !== undefined
            )
            .sort((a, b) => a.index - b.index)
          const from = Math.max(top, base)
          const to = Math.min(top + height, total)
          let cursor = from
          let blank = 0
          let known = spans.length > 0
          spans.forEach((span, i) => {
            const next = spans[i + 1]
            const end = next?.index === span.index + 1 ? next.y : span.h && span.y + span.h
            if (span.y > cursor && span.y < to) blank += Math.min(span.y, to) - cursor
            if (end === undefined) known = false
            else cursor = Math.max(cursor, Math.min(end, to))
          })
          if (known && cursor < to) blank += to - cursor
          if (blank > 1) {
            state.blankFrames.frames++
            state.blankFrames.maxPx = Math.max(state.blankFrames.maxPx, Math.round(blank))
          }
        }
      }
      performance.mark(marks.start)
      state.startedAt = performance.now()
      let last = state.startedAt
      let frame = requestAnimationFrame(function tick(now) {
        const gap = now - last
        last = now
        state.frames++
        if (gap > 33) state.frameGapsOver33++
        if (gap > 50) state.frameGapsOver50++
        if (gap > 33) state.gaps.push({ at: now, gap: Math.round(gap) })
        state.maxFrameGapMs = Math.max(state.maxFrameGapMs, Math.round(gap))
        state.heapPeakMb = Math.max(state.heapPeakMb, megabytes())
        const probeStart = performance.now()
        sampleRows(now)
        if (state.frames % 10 === 0)
          state.peakDescendants = Math.max(
            state.peakDescendants,
            element.getElementsByTagName('*').length
          )
        state.probeMs += performance.now() - probeStart
        frame = requestAnimationFrame(tick)
      })
      state.stop = () => {
        cancelAnimationFrame(frame)
        performance.mark(marks.end)
        state.endedAt = performance.now()
        resize.disconnect()
        mutations.disconnect()
        loaf.disconnect()
        element.removeEventListener('wheel', wheel)
        Reflect.deleteProperty(element, 'scrollTop')
        element.scrollTo = scrollTo
        element.scrollBy = scrollBy
        state.heapEndMb = megabytes()
      }
      Reflect.set(window, '__notebookScrollProbe', state)
    },
    { start: PROBE_START_MARK, end: PROBE_END_MARK }
  )
}

export async function stopScrollProbe(page: Page): Promise<ScrollProbeResult> {
  return page.evaluate(() => {
    type State = ScrollProbeResult & {
      stop: () => void
      gaps: { at: number; gap: number }[]
      jumps: JumpSample[]
      writers: Map<string, { stack: string[]; count: number; distance: number }>
      frameProgrammaticDelta: number
      lastWheelDirection: number
    }
    const state = Reflect.get(window, '__notebookScrollProbe') as State
    state.stop()
    Reflect.deleteProperty(window, '__notebookScrollProbe')
    const round = (value: number): number => Math.round(value * 10) / 10
    const {
      stop: _stop,
      gaps,
      jumps,
      writers,
      frameProgrammaticDelta: _delta,
      lastWheelDirection: _direction,
      ...result
    } = state
    void _stop
    void _delta
    void _direction
    return {
      ...result,
      worstGaps: [...gaps].sort((a, b) => b.gap - a.gap).slice(0, 12),
      contentJumps: {
        ...result.contentJumps,
        totalPx: Math.round(result.contentJumps.totalPx),
        maxPx: Math.round(result.contentJumps.maxPx),
        worst: [...jumps].sort((a, b) => Math.abs(b.px) - Math.abs(a.px)).slice(0, 12)
      },
      scrollWriters: [...writers.values()].sort((a, b) => b.distance - a.distance).slice(0, 8),
      probeMs: Math.round(result.probeMs),
      heapStartMb: round(result.heapStartMb),
      heapPeakMb: round(result.heapPeakMb),
      heapEndMb: round(result.heapEndMb),
      programmaticScrollDistance: Math.round(result.programmaticScrollDistance),
      longAnimationFrames: [...result.longAnimationFrames]
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 20)
    }
  })
}

export const rendererAssetsRoot = (): string => resolve('out/renderer/assets')

export async function rendererHasSourceMaps(): Promise<boolean> {
  return (await readdir(rendererAssetsRoot())).some((file) => file.endsWith('.js.map'))
}
