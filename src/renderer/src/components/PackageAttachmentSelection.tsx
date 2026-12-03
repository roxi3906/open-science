import { ChevronDown, FileText, Folder, FolderPlus, Paperclip, Upload } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as Dialog from './ui/dialog'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover'
import { Textarea } from './ui/textarea'
import { FieldHelp } from './FieldHelp'
import { ErrorNotice } from './error-notice'
import { InlineNotice } from './ui/inline-notice'
import { AgentMarkdown } from './streamdown/AgentMarkdown'
import { stageUploadFile } from '@/lib/upload-transfer'
import {
  PACKAGE_NOTE_INLINE_BYTES,
  type PackageNotePage,
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentDraft
} from '../../../shared/package-attachment'
import type { PackageSelectionSummary } from '../../../shared/session-package'

type Selection = NonNullable<PackageSelectionSummary['packageAttachments']>
type Row = PackageAttachmentDraft['files'][number]
type Intake = { file: File; folder?: string }
const initial = (selection: Selection): PackageAttachmentDraft => ({
  baseRevision: selection.index?.revision ?? 0,
  categories: selection.index?.categories.map(({ id, name }) => ({ id, name })) ?? [],
  files:
    selection.index?.files.map(({ id, originalName, size, categoryId }) => ({
      id,
      originalName,
      size,
      categoryId
    })) ?? []
})
async function droppedFiles(transfer: DataTransfer): Promise<{ items: Intake[]; skipped: number }> {
  const nativeRoots = Array.from(transfer.files)

  const items: Intake[] = []
  let skipped = 0
  const entries = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.()).filter(
    (e): e is FileSystemEntry => !!e
  )
  const allowed = await window.api.packageAttachments?.expandDroppedPaths?.(nativeRoots)
  if (!entries.length)
    return {
      items: nativeRoots.flatMap((file, i) =>
        !allowed || allowed.files.some((f) => f.root === i && !f.relative) ? [{ file }] : []
      ),
      skipped: allowed?.skipped ?? 0
    }
  const names = allowed ? new Set(allowed.files.map((f) => `${f.root}:${f.relative}`)) : undefined
  const visit = async (
    entry: FileSystemEntry,
    root: number,
    relative: string,
    folder?: string
  ): Promise<void> => {
    if (folder && (entry.name.startsWith('.') || entry.name.toLowerCase() === 'thumbs.db')) {
      skipped++
      return
    }
    if (entry.isFile) {
      if (names && !names.has(`${root}:${relative}`)) return
      items.push({
        file: await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)),
        folder
      })
      return
    }
    if (
      names &&
      entry.isDirectory &&
      !allowed!.files.some(
        (f) => f.root === root && (!relative || f.relative.startsWith(relative + '/'))
      )
    )
      return
    if (!entry.isDirectory) {
      skipped++
      return
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader()
    for (;;) {
      const children = await new Promise<FileSystemEntry[]>((ok, fail) =>
        reader.readEntries(ok, fail)
      )
      if (!children.length) break
      for (const child of children)
        await visit(
          child,
          root,
          relative ? `${relative}/${child.name}` : child.name,
          folder ?? entry.name
        )
    }
  }
  for (const [i, entry] of entries.entries()) await visit(entry, i, '')
  return { items, skipped: allowed?.skipped ?? skipped }
}
export function PackageAttachmentSelection({
  operationId,
  selection,
  saved,
  onSize,
  onBusy
}: {
  operationId: string
  selection: Selection
  saved?: PackageAttachmentDraft
  onSize: (size: number) => void
  onBusy: (busy: boolean) => void
}): React.JSX.Element {
  const { t } = useTranslation()
  const attachmentsId = useId()
  const markdownId = useId()
  const [expanded, setExpanded] = useState(true)
  const [categoryOpen, setCategoryOpen] = useState(false)
  const [draft, setDraft] = useState(() => saved ?? initial(selection))
  const [positions, setPositions] = useState([0])
  const [loadedPage, setPage] = useState<{ pendingId?: string; page: PackageNotePage }>()
  const [category, setCategory] = useState('')
  const [preview, setPreview] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<number | null>(null)
  const [skipped, setSkipped] = useState(0)

  const [conflicts, setConflicts] = useState<{
    names: string[]
    choices: boolean[]
    resolve: (choices: boolean[]) => void
  }>()
  const controller = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const draftRef = useRef(draft)
  const tail = useRef(Promise.resolve())
  const [showRetry, setShowRetry] = useState(false)
  const saveFailed = useRef(false)
  const pendingWrites = useRef(0)
  useEffect(() => () => controller.current?.abort(), [])
  const update = (next: PackageAttachmentDraft): void => {
    draftRef.current = next
    setDraft(next)
    onBusy(true)
    pendingWrites.current++
    tail.current = tail.current
      .then(async () => {
        await window.api.sessions.packageOperation({
          action: 'update-attachment-draft',
          operationId,
          draft: next
        })
        saveFailed.current = false
        setShowRetry(false)
      })
      .catch((e) => {
        saveFailed.current = true
        setShowRetry(true)
        setError(String(e))
      })
      .finally(() => {
        pendingWrites.current--
        onBusy(saveFailed.current || !!controller.current || pendingWrites.current > 0)
      })
  }
  const key = (row: Row): string =>
    packageAttachmentKey(safePackageAttachmentName(row.originalName))
  const accept = async (items: Intake[], target: string | null): Promise<void> => {
    if (controller.current || selection.readOnly) return
    const abort = new AbortController()
    controller.current = abort
    onBusy(true)
    setError('')
    setProgress(0)
    try {
      const current = draftRef.current
      const existing = new Map(current.files.filter((f) => !f.deleted).map((f) => [key(f), f]))
      if (current.markdown === '') existing.delete('attachment.md')
      if (current.markdown && !existing.has('attachment.md'))
        existing.set('attachment.md', { originalName: 'attachment.md', size: 0, categoryId: null })
      const chosen = new Map<string, Intake>()
      const seen = new Set(existing.keys())
      const collisions: string[] = []
      const names = items.map(({ file }) =>
        packageAttachmentKey(safePackageAttachmentName(file.name))
      )
      if (names.includes('attachment.json'))
        throw new Error(t('attachment.json is reserved. Rename the file and try again.'))
      for (const [i, name] of names.entries()) {
        if (seen.has(name)) collisions.push(items[i].file.name)
        seen.add(name)
      }
      if (seen.size > 50)
        throw new Error(
          t('Too many attachments. You can add {{count}} more.', {
            count: 50 - existing.size,
            defaultValue_one: 'Too many attachments. You can add {{count}} more.'
          })
        )
      const choices = collisions.length
        ? await new Promise<boolean[]>((resolve) =>
            setConflicts({ names: collisions, choices: collisions.map(() => false), resolve })
          )
        : []
      const visited = new Set(existing.keys())
      let choice = 0
      names.forEach((name, i) => {
        if (!visited.has(name) || choices[choice++]) chosen.set(name, items[i])
        visited.add(name)
      })
      let next = structuredClone(current)
      for (const [name, { file, folder }] of chosen) {
        abort.signal.throwIfAborted()
        let categoryId = target
        if (folder && name !== 'attachment.md') {
          let c = next.categories.find(
            (c) => packageAttachmentKey(c.name) === packageAttachmentKey(folder.trim())
          )
          if (!c) {
            c = { id: `cat_${crypto.randomUUID()}`, name: folder.trim() }
            next.categories.push(c)
          }
          categoryId = c.id
        }
        const transferId = `pkg-${operationId}-${crypto.randomUUID()}`
        const pending = await stageUploadFile(file, window.api.uploads, {
          transferId,
          name: file.name,
          signal: abort.signal,
          onProgress: (p) =>
            setProgress(p.totalBytes ? Math.floor((100 * p.receivedBytes) / p.totalBytes) : 100)
        })
        await window.api.uploads.claimLocalFile?.({ transferId })
        const old = existing.get(name) ?? next.files.find((f) => f.id && key(f) === name)
        next.files = next.files.filter((f) => key(f) !== name)
        next.files.push({
          id: old?.id,
          pendingId: pending.id,
          categoryId: name === 'attachment.md' ? null : categoryId,
          originalName: pending.originalName,
          size: pending.size
        })
        if (name === 'attachment.md') {
          delete next.markdownPages
          setPositions([0])
          delete next.markdown
          next.uploadedMarkdown =
            file.size <= PACKAGE_NOTE_INLINE_BYTES ? await file.text() : undefined
        }
        update(next)
        next = structuredClone(next)
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(e instanceof Error ? e.message : String(e))
    } finally {
      controller.current = null
      setProgress(null)
      onBusy(saveFailed.current || pendingWrites.current > 0)
    }
  }
  const note = draft.files.find((f) => !f.deleted && key(f) === 'attachment.md')
  const large = !!note && note.size > PACKAGE_NOTE_INLINE_BYTES && draft.markdown === undefined
  const offset = positions[positions.length - 1]
  const pendingId = note?.pendingId
  const page =
    loadedPage && loadedPage.pendingId === pendingId && loadedPage.page.offset === offset
      ? loadedPage.page
      : undefined
  useEffect(() => {
    if (!large) return
    let live = true
    void window.api.sessions
      .packageOperation({ action: 'read-attachment-note-page', operationId, pendingId, offset })
      .then(
        (result) => {
          if (live && result?.packageNotePage) setPage({ pendingId, page: result.packageNotePage })
        },
        (reason) => {
          if (live) setError(String(reason))
        }
      )
    return () => {
      live = false
    }
  }, [large, operationId, pendingId, offset])
  const markdown = large
    ? (draft.markdownPages?.find((p) => p.offset === offset)?.text ?? page?.text ?? '')
    : (draft.markdown ?? draft.uploadedMarkdown ?? selection.markdown ?? '')
  const files = draft.files.filter(
    (f) => !f.deleted && (key(f) !== 'attachment.md' || draft.markdown === undefined)
  )
  const size =
    files.reduce((sum, f) => sum + f.size, 0) +
    new TextEncoder().encode(draft.markdown ?? '').length +
    (draft.markdownPages ?? []).reduce(
      (sum, p) => sum + new TextEncoder().encode(p.text).length - (p.end - p.offset),
      0
    )
  useEffect(() => onSize(size), [onSize, size])
  const move = (row: Row, categoryId: string | null): void =>
    update({ ...draft, files: draft.files.map((f) => (f === row ? { ...f, categoryId } : f)) })
  const drop = (event: React.DragEvent, target: string | null): void => {
    event.preventDefault()
    event.stopPropagation()
    if (selection.readOnly || controller.current) return
    const id = event.dataTransfer.getData('application/x-package-attachment')
    if (id) {
      const row = draft.files.find((f) => (f.pendingId ?? f.id) === id)
      if (row) move(row, target)
      return
    }
    void droppedFiles(event.dataTransfer)
      .then(({ items, skipped }) => {
        setSkipped(skipped)
        return accept(items, target)
      })
      .catch((e) => setError(String(e)))
  }
  const editingDisabled = selection.readOnly || progress !== null
  const categoryName = category.trim()
  const canCreateCategory =
    categoryName &&
    !editingDisabled &&
    draft.categories.length < 50 &&
    !draft.categories.some(
      (c) => packageAttachmentKey(c.name) === packageAttachmentKey(categoryName)
    )
  const uploadLabel = t('Upload files')

  return (
    <section className="@container rounded-lg border border-border text-sm">
      <h3>
        <Button
          type="button"
          variant="ghost"
          className="h-auto min-h-10 w-full justify-start gap-2 px-3 py-2 text-start whitespace-normal aria-expanded:rounded-b-none aria-expanded:bg-transparent"
          aria-expanded={expanded}
          aria-controls={attachmentsId}
          onClick={() => setExpanded((value) => !value)}
        >
          <Paperclip className="size-4 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">{t('Attachments (optional)')}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {files.length + Number(!!draft.markdown)}/50
          </span>
          <ChevronDown
            className="size-4 text-muted-foreground transition-transform group-aria-expanded/button:rotate-180"
            aria-hidden="true"
          />
        </Button>
      </h3>
      {error && (
        <div className="px-3 pb-3">
          <ErrorNotice
            inline
            role="alert"
            description={error}
            primaryButton={
              showRetry ? { label: t('Retry'), onClick: () => update(draftRef.current) } : undefined
            }
          />
        </div>
      )}
      <div id={attachmentsId} hidden={!expanded} className="border-t border-border p-3">
        <div className="grid min-w-0 gap-4 @2xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="min-w-0 space-y-2">
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-2">
              <div className="flex items-center gap-1">
                <span id={markdownId} className="font-mono text-xs font-medium">
                  {'attachment.md'}
                </span>
                <FieldHelp
                  label="attachment.md"
                  content={t(
                    'Use attachment.md to describe the supplemental materials. Readers can open it from the attachment list above the imported conversation.'
                  )}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setPreview((value) => !value)}
              >
                {preview ? t('Source') : t('Preview')}
              </Button>
            </div>
            {preview ? (
              <div
                className="h-60 overflow-auto overscroll-contain rounded-lg border border-input bg-background p-3"
                tabIndex={0}
                aria-label={t('Preview')}
                role="region"
              >
                <AgentMarkdown content={markdown} />
              </div>
            ) : (
              <Textarea
                aria-labelledby={markdownId}
                className="h-60 resize-none bg-background font-mono leading-relaxed"
                value={markdown}
                readOnly={editingDisabled || (large && !page)}
                onChange={(e) => {
                  if (large && page) {
                    const pages = (draft.markdownPages ?? []).filter((p) => p.offset !== offset)
                    if (e.target.value !== page.text) pages.push({ ...page, text: e.target.value })
                    update({ ...draft, markdownPages: pages })
                  } else update({ ...draft, markdown: e.target.value })
                }}
              />
            )}
            {large && (
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={positions.length === 1}
                  onClick={() => setPositions(positions.slice(0, -1))}
                >
                  {t('Previous page')}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!page || page.end >= note.size}
                  onClick={() => page && setPositions([...positions, page.end])}
                >
                  {t('Next page')}
                </Button>
              </div>
            )}
          </div>
          <div
            className="flex min-h-44 min-w-0 flex-col rounded-lg border border-border bg-muted/30"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => drop(e, null)}
          >
            <div className="flex items-start gap-1 border-b border-border p-2">
              <div className="flex min-w-0 flex-1 flex-wrap gap-2">
                <Button
                  type="button"
                  className="h-auto min-h-8 max-w-full whitespace-normal"
                  disabled={editingDisabled}
                  onClick={() => input.current?.click()}
                >
                  <Upload aria-hidden="true" />
                  {uploadLabel}
                </Button>
                <Popover open={categoryOpen} onOpenChange={setCategoryOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-8 max-w-full whitespace-normal"
                      disabled={editingDisabled || draft.categories.length >= 50}
                    >
                      <FolderPlus aria-hidden="true" />
                      {t('New category')}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="start" className="w-64">
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(event) => {
                        event.preventDefault()
                        if (!canCreateCategory) return
                        update({
                          ...draft,
                          categories: [
                            ...draft.categories,
                            { id: `cat_${crypto.randomUUID()}`, name: categoryName }
                          ]
                        })
                        setCategory('')
                        setCategoryOpen(false)
                      }}
                    >
                      <Input
                        aria-label={t('Category')}
                        placeholder={t('Category')}
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                        maxLength={64}
                        disabled={editingDisabled}
                      />
                      <Button type="submit" disabled={!canCreateCategory}>
                        {t('Create')}
                      </Button>
                    </form>
                  </PopoverContent>
                </Popover>
              </div>
              <FieldHelp
                label={uploadLabel}
                content={t('You can drop folders here. Each folder name becomes a category name.')}
              />
            </div>
            <fieldset
              disabled={editingDisabled}
              className="min-w-0 flex-1 max-h-52 divide-y divide-border overflow-y-auto overscroll-contain"
            >
              {[...draft.categories, { id: null, name: t('Uncategorized') }].map((c) => (
                <div key={c.id ?? ''} className="space-y-1 p-2" onDrop={(e) => drop(e, c.id)}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    {!c.id && <strong className="min-w-0 font-medium">{c.name}</strong>}
                    {c.id && (
                      <>
                        <Input
                          aria-label={t('Rename category')}
                          className="h-7 min-w-24 flex-1 text-xs"
                          key={c.name}
                          defaultValue={c.name}
                          maxLength={64}
                          onBlur={(e) => {
                            const name = e.currentTarget.value.trim()
                            if (
                              name &&
                              name !== c.name &&
                              !draft.categories.some(
                                (other) =>
                                  other.id !== c.id &&
                                  packageAttachmentKey(other.name) === packageAttachmentKey(name)
                              )
                            ) {
                              update({
                                ...draft,
                                categories: draft.categories.map((o) =>
                                  o.id === c.id ? { ...o, name } : o
                                )
                              })
                            } else {
                              e.currentTarget.value = c.name
                            }
                          }}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          title={
                            files.some((f) => f.categoryId === c.id)
                              ? t('Move or delete the files in this category first.')
                              : undefined
                          }
                          disabled={files.some((f) => f.categoryId === c.id)}
                          onClick={() =>
                            update({
                              ...draft,
                              categories: draft.categories.filter((o) => o.id !== c.id)
                            })
                          }
                        >
                          {t('Delete category')}
                        </Button>
                      </>
                    )}
                  </div>
                  {draft.files
                    .filter((f) => f.categoryId === c.id && key(f) !== 'attachment.md')
                    .map((f) => (
                      <div
                        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md bg-background px-2 py-1 text-xs"
                        key={f.id ?? f.pendingId}
                        draggable={!selection.readOnly && !f.deleted}
                        onDragStart={(e) =>
                          e.dataTransfer.setData(
                            'application/x-package-attachment',
                            f.pendingId ?? f.id!
                          )
                        }
                      >
                        <FileText
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 break-all">{f.originalName}</span>
                        {f.pendingId && (
                          <span className="text-muted-foreground">{t('Pending export')}</span>
                        )}
                        {f.deleted ? (
                          t('Delete on export')
                        ) : (
                          <>
                            <select
                              aria-label={t('Move to category')}
                              value={f.categoryId ?? ''}
                              onChange={(e) => move(f, e.target.value || null)}
                            >
                              <option value="">{t('Uncategorized')}</option>
                              {draft.categories.map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.name}
                                </option>
                              ))}
                            </select>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                update({
                                  ...draft,
                                  files: draft.files.flatMap((o) =>
                                    o !== f
                                      ? [o]
                                      : o.id
                                        ? [{ ...o, deleted: true, pendingId: undefined }]
                                        : []
                                  )
                                })
                              }
                            >
                              {t('Remove')}
                            </Button>
                          </>
                        )}
                      </div>
                    ))}
                </div>
              ))}
              <input
                type="file"
                multiple
                hidden
                ref={input}
                onChange={(e) => {
                  void accept(
                    Array.from(e.target.files ?? [], (file) => ({ file })),
                    null
                  )
                  e.target.value = ''
                }}
              />
            </fieldset>
          </div>
        </div>
      </div>
      {progress !== null && (
        <div className="flex items-center gap-2 px-3 py-2">
          <progress aria-label={t('Upload progress')} max="100" value={progress} />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              controller.current?.abort()
              conflicts?.resolve([])
              setConflicts(undefined)
            }}
          >
            {t('Cancel')}
          </Button>
        </div>
      )}
      {skipped > 0 && (
        <div className="px-3 pb-3">
          <InlineNotice>
            {t('{{count}} items were skipped (hidden files, system files or links)', {
              count: skipped,
              defaultValue_one: '{{count}} item was skipped (hidden files, system files or links)'
            })}
          </InlineNotice>
        </div>
      )}
      {conflicts && (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) {
              controller.current?.abort()
              conflicts.resolve([])
              setConflicts(undefined)
            }
          }}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 bg-black/40" />
            <Dialog.Content
              aria-describedby={undefined}
              className="fixed left-1/2 top-1/2 max-h-[80vh] w-96 max-w-[90vw] -translate-x-1/2 -translate-y-1/2 space-y-3 overflow-auto rounded-lg border bg-background p-4 shadow-lg"
            >
              <Dialog.Title className="font-medium">{t('These files already exist')}</Dialog.Title>
              {(draft.markdown !== undefined || !!draft.markdownPages?.length) &&
                conflicts.names.some((n) => packageAttachmentKey(n) === 'attachment.md') && (
                  <InlineNotice>
                    {t('Replacing attachment.md discards your edits to the description.')}
                  </InlineNotice>
                )}
              {conflicts.names.map((name, i) => (
                <label key={i} className="block">
                  {name}{' '}
                  <select
                    value={Number(conflicts.choices[i])}
                    onChange={(e) =>
                      setConflicts({
                        ...conflicts,
                        choices: conflicts.choices.map((v, j) =>
                          j === i ? !!Number(e.target.value) : v
                        )
                      })
                    }
                  >
                    <option value={0}>{t('Skip')}</option>
                    <option value={1}>{t('Replace')}</option>
                  </select>
                </label>
              ))}
              <Button
                onClick={() => {
                  conflicts.resolve(conflicts.choices)
                  setConflicts(undefined)
                }}
              >
                {t('Confirm')}
              </Button>
              <Dialog.Close asChild>
                <Button variant="ghost">{t('Cancel')}</Button>
              </Dialog.Close>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </section>
  )
}
