import { readFile, readdir, writeFile } from 'node:fs/promises'
import { SourceMap, type SourceMapPayload } from 'node:module'
import { basename, join, resolve } from 'node:path'
import type { CDPSession, Locator, Page } from 'playwright'

// Diagnostic-only instrumentation for Notebook scrolling. It attributes main-thread time to
// source files (when the renderer was built with --sourcemap), separates script, style, layout,
// paint, GC and image decoding, and counts virtualizer scroll corrections and row churn.

type ProfileNode = {
  id: number
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }
}
type CpuProfile = { nodes: ProfileNode[]; samples?: number[]; timeDeltas?: number[] }
type TraceEvent = {
  name: string
  ph: string
  dur?: number
  pid: number
  tid: number
  args?: { name?: string }
}

type ProbeFrame = {
  duration: number
  blockingDuration: number
  styleAndLayoutMs: number
  scripts: {
    invoker: string
    source: string
    duration: number
    forcedStyleAndLayoutDuration: number
  }[]
}

export type ScrollProbeResult = {
  frames: number
  frameGapsOver33: number
  frameGapsOver50: number
  maxFrameGapMs: number
  longAnimationFrames: ProbeFrame[]
  programmaticScrollWrites: number
  programmaticScrollDistance: number
  rowsAdded: number
  rowsRemoved: number
  imagesAdded: number
  peakMountedRows: number
  peakDescendants: number
  heapStartMb: number
  heapPeakMb: number
  heapEndMb: number
}

const sourceMaps = new Map<string, SourceMap | null>()

// Resolves a minified renderer position to its original module when a sibling .map exists.
async function originalPosition(
  rendererAssets: string,
  url: string,
  line: number,
  column: number
): Promise<string> {
  const file = basename(url.split('?')[0])
  if (!file.endsWith('.js')) return url || '(native)'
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
  const map = sourceMaps.get(file)
  const entry = map?.findEntry(line, column)
  if (!entry || !('originalSource' in entry) || !entry.originalSource) return file
  return entry.originalSource.replace(/^.*node_modules[\\/]/u, 'npm:').replace(/^.*src[\\/]/u, '')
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
  if (source.startsWith('npm:')) return source.split(/[\\/]/u)[0] + '/' + source.split(/[\\/]/u)[1]
  return source.endsWith('.js') ? 'unmapped bundle' : 'app: other'
}

export async function summarizeCpuProfile(
  profile: CpuProfile,
  rendererAssets: string
): Promise<{ owners: [string, number][]; functions: [string, number][]; totalMs: number }> {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const selfUs = new Map<number, number>()
  profile.samples?.forEach((id, index) => {
    selfUs.set(id, (selfUs.get(id) ?? 0) + (profile.timeDeltas?.[index] ?? 0))
  })
  const owners = new Map<string, number>()
  const functions = new Map<string, number>()
  let totalUs = 0
  for (const [id, us] of selfUs) {
    const frame = nodes.get(id)!.callFrame
    totalUs += us
    const source = frame.url
      ? await originalPosition(rendererAssets, frame.url, frame.lineNumber, frame.columnNumber)
      : '(' + (frame.functionName || 'native') + ')'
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
  return { owners: top(owners, 20), functions: top(functions, 40), totalMs: totalUs / 1000 }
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

// Aggregates complete events by name on the renderer main thread, plus decode work anywhere.
export function summarizeTrace(events: TraceEvent[]): {
  mainThread: [string, number][]
  longTasks: number[]
  imageDecodeMs: number
  gcMs: number
} {
  const mainThreads = new Set(
    events
      .filter((event) => event.name === 'thread_name' && event.args?.name === 'CrRendererMain')
      .map((event) => event.pid + ':' + event.tid)
  )
  const byName = new Map<string, number>()
  const longTasks: number[] = []
  let imageDecodeUs = 0
  let gcUs = 0
  for (const event of events) {
    if (event.ph !== 'X' || typeof event.dur !== 'number') continue
    if (/Decode|ImageDecode/u.test(event.name)) imageDecodeUs += event.dur
    if (!mainThreads.has(event.pid + ':' + event.tid)) continue
    if (/GC|Scavenge|MarkCompact/u.test(event.name)) gcUs += event.dur
    if (event.name === 'RunTask' || event.name === 'ThreadControllerImpl::RunTask') {
      if (event.dur > 50_000) longTasks.push(Math.round(event.dur / 1000))
      continue
    }
    byName.set(event.name, (byName.get(event.name) ?? 0) + event.dur)
  }
  return {
    mainThread: [...byName]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([name, us]) => [name, Math.round(us / 100) / 10]),
    longTasks: longTasks.sort((a, b) => b - a).slice(0, 30),
    imageDecodeMs: Math.round(imageDecodeUs / 1000),
    gcMs: Math.round(gcUs / 1000)
  }
}

export async function startScrollProbe(viewport: Locator): Promise<void> {
  await viewport.evaluate((element) => {
    const megabytes = (): number =>
      ((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ??
        0) / 1048576
    const state = {
      frames: 0,
      frameGapsOver33: 0,
      frameGapsOver50: 0,
      maxFrameGapMs: 0,
      longAnimationFrames: [] as unknown[],
      programmaticScrollWrites: 0,
      programmaticScrollDistance: 0,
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
    // Count writes from code (virtualizer corrections, anchor restores), not user wheel input.
    const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
    const scrollTo = element.scrollTo.bind(element)
    Object.defineProperty(element, 'scrollTop', {
      configurable: true,
      get() {
        return scrollTop.get!.call(element)
      },
      set(value: number) {
        state.programmaticScrollWrites++
        state.programmaticScrollDistance += Math.abs(value - scrollTop.get!.call(element))
        scrollTop.set!.call(element, value)
      }
    })
    element.scrollTo = ((options: ScrollToOptions | number, y?: number) => {
      const top = typeof options === 'number' ? (y ?? 0) : (options?.top ?? element.scrollTop)
      state.programmaticScrollWrites++
      state.programmaticScrollDistance += Math.abs(top - scrollTop.get!.call(element))
      return typeof options === 'number' ? scrollTo(options, y ?? 0) : scrollTo(options)
    }) as typeof element.scrollTo
    const mutations = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue
          if (node.dataset.runId) state.rowsAdded++
          state.imagesAdded +=
            node.querySelectorAll('img').length + (node.tagName === 'IMG' ? 1 : 0)
        }
        for (const node of record.removedNodes)
          if (node instanceof HTMLElement && node.dataset.runId) state.rowsRemoved++
      }
    })
    mutations.observe(element, { subtree: true, childList: true })
    const loaf = new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        duration: number
        blockingDuration: number
        renderStart: number
        styleAndLayoutStart: number
        startTime: number
        scripts: {
          invoker: string
          sourceURL: string
          sourceFunctionName: string
          sourceCharPosition: number
          duration: number
          forcedStyleAndLayoutDuration: number
        }[]
      }[]) {
        state.longAnimationFrames.push({
          duration: Math.round(entry.duration),
          blockingDuration: Math.round(entry.blockingDuration),
          styleAndLayoutMs: Math.round(
            entry.startTime + entry.duration - entry.styleAndLayoutStart
          ),
          scripts: [...entry.scripts]
            .sort((a, b) => b.duration - a.duration)
            .slice(0, 4)
            .map((script) => ({
              invoker: script.invoker,
              source:
                (script.sourceFunctionName || '(anonymous)') +
                ' @ ' +
                script.sourceURL.split('/').at(-1) +
                ':' +
                script.sourceCharPosition,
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
    let last = performance.now()
    let frame = requestAnimationFrame(function tick(now) {
      const gap = now - last
      last = now
      state.frames++
      if (gap > 33) state.frameGapsOver33++
      if (gap > 50) state.frameGapsOver50++
      state.maxFrameGapMs = Math.max(state.maxFrameGapMs, Math.round(gap))
      state.heapPeakMb = Math.max(state.heapPeakMb, megabytes())
      state.peakMountedRows = Math.max(
        state.peakMountedRows,
        element.querySelectorAll('[data-run-id]').length
      )
      if (state.frames % 10 === 0)
        state.peakDescendants = Math.max(
          state.peakDescendants,
          element.getElementsByTagName('*').length
        )
      frame = requestAnimationFrame(tick)
    })
    state.stop = () => {
      cancelAnimationFrame(frame)
      mutations.disconnect()
      loaf.disconnect()
      Reflect.deleteProperty(element, 'scrollTop')
      element.scrollTo = scrollTo
      state.heapEndMb = megabytes()
    }
    Reflect.set(window, '__notebookScrollProbe', state)
  })
}

export async function stopScrollProbe(page: Page): Promise<ScrollProbeResult> {
  return page.evaluate(() => {
    const state = Reflect.get(window, '__notebookScrollProbe') as ScrollProbeResult & {
      stop: () => void
    }
    state.stop()
    Reflect.deleteProperty(window, '__notebookScrollProbe')
    const { stop: _stop, ...result } = state
    void _stop
    const round = (value: number): number => Math.round(value * 10) / 10
    return {
      ...result,
      heapStartMb: round(result.heapStartMb),
      heapPeakMb: round(result.heapPeakMb),
      heapEndMb: round(result.heapEndMb),
      programmaticScrollDistance: Math.round(result.programmaticScrollDistance),
      longAnimationFrames: [...result.longAnimationFrames]
        .sort((a, b) => b.duration - a.duration)
        .slice(0, 25)
    }
  })
}

export const rendererAssetsRoot = (): string => resolve('out/renderer/assets')

export async function rendererHasSourceMaps(): Promise<boolean> {
  return (await readdir(rendererAssetsRoot())).some((file) => file.endsWith('.js.map'))
}
