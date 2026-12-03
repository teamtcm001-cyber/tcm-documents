import { useEffect, useRef, useState } from 'react'
import Dialog from './ui/Dialog.jsx'
import Icon from './Icon.jsx'
import { changeDocumentType, fetchNamesInType } from '../api/supabase.js'
import { TYPE_KEYS, TYPE_LABEL } from '../utils/format.js'

// errors that would make every further document fail the same way
const STOP_CODES = new Set(['no_access', 'forbidden', 'unauthorized', 'network', 'auth_unavailable', 'account_disabled', 'password_change_required'])

// "เปลี่ยนประเภทเอกสาร". `docs` = one entry per DOCUMENT (version history):
// { key, fileId, ids, baseName, type, versions }. `allDocs` = every history on screen (to warn about merges; the
// server is asked too, because the list may be capped or stale).
export default function ChangeTypeDialog({ projectId, docs, allDocs, onClose, onDone }) {
  const sameType = docs.every((d) => d.type === docs[0].type) ? docs[0].type : null
  const [toType, setToType] = useState('')
  const [busy, setBusy] = useState(false)
  const [finished, setFinished] = useState(false) // a run ended with problems: only "ปิด" (the list is out of date)
  const [progress, setProgress] = useState(0)
  const [problem, setProblem] = useState('')
  const [check, setCheck] = useState({ type: '', names: [], error: '' }) // names already in the target type (server)
  const lock = useRef(false)
  const closeRef = useRef(null)
  // the confirm button disappears after a failed run: keep keyboard focus (and Escape) inside the dialog
  useEffect(() => {
    if (finished) closeRef.current?.focus()
  }, [finished])

  const moving = toType ? docs.filter((d) => d.type !== toType) : []
  const baseKey = moving.map((d) => d.baseName).join('\n')

  useEffect(() => {
    if (!toType || !baseKey) return undefined
    let alive = true
    fetchNamesInType(projectId, toType, baseKey.split('\n'))
      .then((names) => alive && setCheck({ type: toType, names, error: '' }))
      .catch((err) => alive && setCheck({ type: toType, names: [], error: err?.message || 'ตรวจสอบประเภทปลายทางไม่สำเร็จ' }))
    return () => {
      alive = false
    }
  }, [projectId, toType, baseKey])

  const checking = !!toType && moving.length > 0 && check.type !== toType
  const checkError = check.type === toType ? check.error : ''
  // a document of the same name already in the target type (or two of the chosen ones share a name): they merge
  const mergeNames = toType
    ? [
        ...new Set(
          moving
            .filter(
              (d) =>
                (check.type === toType && check.names.includes(d.baseName)) ||
                allDocs.some((o) => o.type === toType && o.baseName === d.baseName) ||
                moving.some((o) => o.key !== d.key && o.baseName === d.baseName),
            )
            .map((d) => d.baseName),
        ),
      ]
    : []
  const ready = moving.length > 0 && !checking && !checkError

  const run = async () => {
    if (lock.current || !ready) return
    lock.current = true // released only if the dialog stays usable: it never does after a run
    setBusy(true)
    setProblem('')
    let ok = 0
    let versions = 0
    const failed = []
    const warnings = []
    for (let i = 0; i < moving.length; i++) {
      setProgress(i + 1)
      const d = moving[i]
      try {
        const r = await changeDocumentType(d.fileId, toType, { allowMerge: mergeNames.includes(d.baseName), versionIds: d.ids })
        ok++
        versions += r.changed
        if (r._warning) warnings.push(`${d.baseName}: ${r._warning}`)
      } catch (err) {
        failed.push(`${d.baseName}: ${err?.message || 'ไม่สำเร็จ'}`)
        if (STOP_CODES.has(err?.code)) {
          const rest = moving.length - i - 1
          if (rest > 0) failed.push(`อีก ${rest} เอกสารยังไม่ได้เปลี่ยน`)
          break
        }
      }
    }
    try {
      await onDone({ ok, versions, failed, warnings, toType })
    } finally {
      setBusy(false)
      if (failed.length) {
        setFinished(true)
        setProblem(`${ok ? `เปลี่ยนสำเร็จ ${ok} เอกสาร · ` : ''}ไม่สำเร็จ:\n${failed.join('\n')}`)
      } else onClose()
    }
  }

  return (
    <Dialog
      title="เปลี่ยนประเภทเอกสาร"
      onClose={onClose}
      closable={!busy}
      size="md"
      footer={
        <>
          {busy && (
            <span className="muted small" style={{ marginRight: 'auto' }} aria-live="polite">
              กำลังเปลี่ยน {progress}/{moving.length}…
            </span>
          )}
          <button ref={closeRef} type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            {finished ? 'ปิด' : 'ยกเลิก'}
          </button>
          {!finished && (
            // aria-disabled while running (not `disabled`): keyboard focus stays inside the dialog
            <button type="button" className="btn btn-primary" onClick={run} disabled={!busy && !ready} aria-disabled={busy || undefined} data-testid="retype-confirm">
              <Icon name="check" size={14} />
              {checking ? 'กำลังตรวจสอบ…' : mergeNames.length ? 'รวมและเปลี่ยนประเภท' : 'เปลี่ยนประเภท'}
            </button>
          )}
        </>
      }
    >
      <div className="modal-body">
        <ul className="retype-list" data-testid="retype-list">
          {docs.map((d) => (
            <li key={d.key}>
              <b>{d.baseName}</b>
              <span className="muted">
                {' '}
                · {TYPE_LABEL[d.type] || d.type} · {d.versions} เวอร์ชัน
              </span>
            </li>
          ))}
        </ul>

        <label className="field" style={{ marginBottom: 8 }}>
          <span>ประเภทใหม่</span>
          <select value={toType} onChange={(e) => setToType(e.target.value)} disabled={busy || finished} data-testid="retype-select">
            <option value="">— เลือกประเภท —</option>
            {TYPE_KEYS.map((k) => (
              <option key={k} value={k} disabled={k === sameType}>
                {TYPE_LABEL[k]}
                {k === sameType ? ' (ปัจจุบัน)' : ''}
              </option>
            ))}
          </select>
        </label>
        <p className="muted small">ทุกเวอร์ชันของเอกสารเดียวกันจะย้ายประเภทไปพร้อมกัน ตัวไฟล์ไม่ถูกแก้ไข</p>

        {!finished && mergeNames.length > 0 && (
          <div className="retype-warn" role="alert" data-testid="retype-merge">
            ประเภท "{TYPE_LABEL[toType]}" จะมีเอกสารชื่อเดียวกัน: <b>{mergeNames.join(', ')}</b>
            <br />
            ระบบจะรวมเป็นประวัติเวอร์ชันชุดเดียว (ฉบับที่อัปโหลดใหม่สุดเป็น "ล่าสุด") และ<b>แยกกลับเองไม่ได้</b> · ไฟล์เก่าที่แนบในเช็กลิสต์งวดเบิกจะขึ้นว่ามีเวอร์ชันใหม่กว่า
          </div>
        )}
        {!finished && checkError && (
          <div className="retype-warn retype-err" role="alert">
            {checkError} — เลือกประเภทใหม่อีกครั้ง หรือปิดแล้วลองใหม่
          </div>
        )}
        {problem && (
          <div className="retype-warn retype-err" role="alert" style={{ whiteSpace: 'pre-line' }} data-testid="retype-problem">
            {problem}
          </div>
        )}
      </div>
    </Dialog>
  )
}
