/**
 * The add-environment form, drawn as a modal over the configuration page.
 *
 * ## Why the fields are these three, and no more
 *
 * They are exactly `targets_add`'s parameters, which are exactly `TargetRecord`'s
 * identifying fields: a name, the connector that serves it, and the sentence that
 * tells one environment from another. Anything else — a route, a credential — is
 * a separate step that needs what does not exist yet: a route needs a target to
 * hop through, and a credential needs the environment to exist first.
 *
 * ## Why the connector field is a picker and not free text
 *
 * A kind that no installed connector serves creates a row that can never open an
 * edge: it reads `served: false` forever, and the person who typed it has no way
 * to learn that the typo was the cause. Offering only installed kinds makes that
 * state unreachable from this form, which is the same rule `targets_add` applies
 * when it lists kinds instead of accepting any string.
 *
 * ## Why a taken label is an error and not an overwrite
 *
 * `create: true` makes the Host answer `LABEL_TAKEN` rather than replacing the
 * record. Replacing it would delete the routes and the credential filed under
 * that label without a word — the form asks for a new name instead.
 *
 * @module @huaweidevtools/aishell-dsh-connectors/client/AddEnvironment
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Button, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { createTarget, targetKinds, type ConnectorRow } from './api.ts'
import C from './environments.module.css'

/** The bound translator for this plugin's dictionary. */
type Translate = TranslateNS<'aishell-connectors'>

/** Props for the form. */
export interface AddEnvironmentProps {
  readonly open: boolean
  readonly connectors: readonly ConnectorRow[]
  readonly t: Translate
  /**
   * The reader's language, so a connector is named by the words its own package
   * ships.
   *
   * **The kind and the display name are two different facts, and this form shows
   * both.** `kind` is what gets stored and what every later call names; the label
   * is what a person recognises. A menu that showed only the kind asked somebody
   * to choose `huaweicloud` — a package identifier — when the row beside it could
   * have said 华为云.
   */
  readonly resolveText: (text: { readonly en: string; readonly zh?: string }) => string
  readonly onClose: () => void
  /** Called after the Host stored the record, so the page can re-read. */
  readonly onCreated: () => void
}

/**
 * Render the modal form.
 *
 * @param props - see {@link AddEnvironmentProps}.
 * @returns the form, or nothing while it is closed.
 */
export function AddEnvironment({
  open, connectors, t, resolveText, onClose, onCreated,
}: AddEnvironmentProps): ReactNode {
  // **Memoised on the connector list, not recomputed per render.** `targetKinds`
  // builds and sorts a new array every call, so an effect keyed on it fired on
  // every parent render — a dependency that stated "run when the available kinds
  // change" while running on each frame.
  const kinds = useMemo(() => targetKinds(connectors), [connectors])
  const [label, setLabel] = useState('')
  const [kind, setKind] = useState('')
  /**
   * The connector serving the kind in hand.
   *
   * One lookup, used by the trigger and by the menu, so the row a person picks
   * and the row the trigger then shows cannot name different connectors.
   *
   * **Below the state it reads.** A `const` is in its temporal dead zone until
   * its own line runs, so a lookup written above `kind` throws on the first
   * render rather than reading an empty string.
   */
  const shown = connectors.find(row => row.kind === kind)
  /**
   * Whether the connector menu is open.
   *
   * **Owner state, because `Menu` is controlled.** Its rows must also be able to
   * close it — choosing one does — so the open flag cannot live inside the
   * component.
   */
  const [picking, setPicking] = useState(false)
  const [description, setDescription] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)

  // **The first kind is preselected, and a kind that is gone is replaced.** A form
  // that opens with an empty required picker makes the person open it to learn
  // what the options are, then pick the only one — a step that carries no
  // decision when a single connector is installed, which is the common case.
  //
  // **A remembered kind is re-checked, not trusted.** Unloading the connector that
  // supplied it leaves an `<option>` list without it; the `select` would then
  // render with no matching option and submit would post a kind nothing serves,
  // creating the `served: false` row this form's own header says is unreachable
  // from here.
  useEffect(() => {
    if (!open) return
    setKind(current => (current !== '' && kinds.includes(current)) ? current : (kinds[0] ?? ''))
  }, [open, kinds])

  // Reset on close, so a cancelled draft does not come back with the next attempt.
  // `kind` is cleared too: it is a draft like the others, and the effect above
  // re-preselects on the next open.
  useEffect(() => {
    if (open) return
    setLabel('')
    setDescription('')
    setKind('')
    setError(undefined)
  }, [open])

  const submit = useCallback(async () => {
    const trimmed = label.trim()
    if (trimmed === '') { setError(t('add.labelRequired')); return }
    if (kind === '') { setError(t('add.kindRequired')); return }
    setBusy(true)
    setError(undefined)
    const answer = await createTarget({
      label: trimmed,
      kind,
      ...(description.trim() === '' ? {} : { description: description.trim() }),
    })
    setBusy(false)
    if (answer.ok) { onCreated(); onClose(); return }
    // A taken label is the one refusal with a remedy the person can apply in this
    // form; anything else is the Host's own sentence, already written for a reader.
    setError(answer.error.code === 'LABEL_TAKEN'
      ? t('add.labelTaken')
      : (answer.error.message === '' ? answer.error.code : answer.error.message))
  }, [label, kind, description, t, onCreated, onClose])

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={t('add.title')}
      closeLabel={t('add.close')}
      {...(C.dialog === undefined ? {} : { className: C.dialog })}
      footer={(
        <>
          <Button variant="outline" onClick={onClose}>{t('add.cancel')}</Button>
          <Button variant="primary" onClick={() => { void submit() }} disabled={busy || kinds.length === 0}>
            {t('add.submit')}
          </Button>
        </>
      )}
    >
      {kinds.length === 0
        ? <p className={C.formNotice}>{t('add.noConnector')}</p>
        : (
          <div className={C.form}>
            <label className={C.field}>
              <span className={C.fieldLabel}>{t('add.label')}</span>
              <input
                className={C.input}
                data-identifier="true"
                value={label}
                onChange={event => { setLabel(event.target.value) }}
                autoComplete="off"
                spellCheck={false}
                // **`data-modal-autofocus`, not React's `autoFocus`.** `Modal`
                // documents this: `useModalLayer` captures `document.activeElement`
                // in a layout effect to restore it on close, and `autoFocus` runs
                // before that capture, so the return target becomes this input
                // instead of the button that opened the dialog.
                data-modal-autofocus
              />
              <span className={C.fieldHint}>{t('add.labelHint')}</span>
            </label>

            <div className={C.field}>
              <span className={C.fieldLabel}>{t('add.kind')}</span>
              {/*
                **A menu, not a `<select>`, because the options carry a drawing.**
                An `<option>` can hold text and nothing else — an `<svg>` inside it
                is dropped by the rendering engine — so a picker with marks has to
                be built from buttons. The design system's `Menu` is that, and it
                brings the keyboard walk, the dismissal and the anchoring rather
                than an approximation of them.
              */}
              <Menu
                open={picking}
                onClose={() => { setPicking(false) }}
                autoFocus
                selection="fill"
                items={kinds.map(candidate => {
                  const connector = connectors.find(row => row.kind === candidate)
                  return {
                    id: candidate,
                    // **The connector's own name, with the kind as a footnote.**
                    // The label is what a person recognises; the kind is the
                    // string this form actually stores, and printing it beside
                    // the name is what keeps the two from surprising each other
                    // after the record exists.
                    label: (
                      <span className={C.kindOptionLabel}>
                        <span className={C.kindOptionName}>{connector?.label === undefined ? candidate : resolveText(connector.label)}</span>
                        {connector?.label === undefined ? null : <span className={C.kindOptionKind}>{candidate}</span>}
                      </span>
                    ),
                    ...(connector?.icon === undefined ? {} : {
                      icon: (
                        <span className={C.kindOptionIcon}>
                          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                            {connector.icon.paths.map((d, ordinal) => (
                              <path
                                // oxlint-disable-next-line no-array-index-key -- a path's position is its identity
                                key={ordinal}
                                d={d}
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            ))}
                          </svg>
                        </span>
                      ),
                    }),
                  }
                })}
                selectedId={kind}
                onSelect={(id) => { setKind(id); setPicking(false) }}
                anchor={(
                  <button
                    type="button"
                    className={C.kindTrigger}
                    aria-haspopup="menu"
                    aria-expanded={picking}
                    onClick={() => { setPicking(open => !open) }}
                  >
                    {(() => {
                      const chosen = shown
                      return chosen?.icon === undefined ? null : (
                        <span className={C.kindOptionIcon}>
                          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                            {chosen.icon.paths.map((d, ordinal) => (
                              <path
                                // oxlint-disable-next-line no-array-index-key -- a path's position is its identity
                                key={ordinal}
                                d={d}
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            ))}
                          </svg>
                        </span>
                      )
                    })()}
                    <span className={C.kindTriggerLabel}>
                      {shown?.label === undefined
                        ? kind
                        : (
                          <>
                            <span className={C.kindOptionName}>{resolveText(shown.label)}</span>
                            <span className={C.kindOptionKind}>{kind}</span>
                          </>
                        )}
                    </span>
                    <span aria-hidden className={C.kindTriggerChevron}>
                      <svg viewBox="0 0 16 16" focusable="false">
                        <path d="m4.5 6.5 3.5 3.5 3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </span>
                  </button>
                )}
              />
              <span className={C.fieldHint}>{t('add.kindHint')}</span>
            </div>

            <label className={C.field}>
              <span className={C.fieldLabel}>{t('add.description')}</span>
              <textarea
                className={C.textarea}
                value={description}
                onChange={event => { setDescription(event.target.value) }}
                rows={3}
              />
              <span className={C.fieldHint}>{t('add.descriptionHint')}</span>
            </label>

            {error !== undefined && <p className={C.fieldError} role="alert">{error}</p>}
          </div>
        )}
    </Modal>
  )
}
