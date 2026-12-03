import { useState, useEffect, useRef } from 'react'
import Icon from './Icon.jsx'
import { useToast } from './Toast.jsx'
import { fetchProjects, uploadFile, logActivity, fetchFamilyTypes } from '../api/supabase.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { fmtSize, detectType, detectVersion, storedBaseName, TYPE_LABEL, TYPE_COLOR, TYPE_KEYS } from '../utils/format.js'
import { extractTextDetailed, RESULT } from '../utils/textExtract.js'

// errors that make every further file in this batch fail too (no access, session over, server unreachable, throttled)
const STOP_CODES = new Set([
  'unauthorized', 'forbidden', 'no_access', 'rate_limited', 'auth_unavailable', 'password_change_required', 'account_disabled', 'unsure_outcome',
])
// NOT in the list on purpose (they only concern the one file, the next one may well work): 'file_too_large',
// 'upstream_error' (Google Drive hiccup), 'network', 'drive'.

// The bar: 0-30 reading the file, 30-70 text extraction, 70-95 the real byte upload to Google Drive, 100 saved.
const UPLOAD_FROM = 70
const UPLOAD_SPAN = 25

export default function UploadModal({ onClose, onUploaded }) {
  const { canEditProject } = useAuth()
  const [projects, setProjects] = useState([])
  const [projId, setProjId] = useState('')
  const [type, setType] = useState('auto')
  const [items, setItems] = useState([])
  const [drag, setDrag] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const fileRef = useRef(null)
  const toast = useToast()

  useEffect(() => {
    // only projects the person may write to (RLS rejects the rest anyway)
    fetchProjects().then((all) => {
      const data = all.filter((p) => canEditProject(p.id))
      setProjects(data)
      if (data.length > 0) setProjId(data[0].id)
    })
  }, [])

  const handleFiles = (fileList) => {
    const arr = Array.from(fileList).map((f) => ({
      id: Math.random().toString(36).slice(2),
      file: f,
      name: f.name,
      size: Math.round(f.size / 1024),
      type: type === 'auto' ? detectType(f.name) : type,
      manual: type !== 'auto', // chosen by the person: never re-classified
      inherited: '', // auto: id of the project whose earlier version gave this type ('' = detected from the name)
      version: detectVersion(f.name),
      progress: 0,
      done: false,
    }))
    setItems((prev) => [...prev, ...arr])
  }

  // the global choice applies to every file not uploaded yet
  const changeGlobalType = (value) => {
    setType(value)
    setItems((prev) =>
      prev.map((x) =>
        x.done ? x : { ...x, type: value === 'auto' ? detectType(x.name) : value, manual: value !== 'auto', inherited: '' },
      ),
    )
  }
  const changeItemType = (id, value) => {
    setItems((prev) => prev.map((x) => (x.id === id ? { ...x, type: value, manual: true, inherited: '' } : x)))
  }

  // "auto" files: a newer version of a document already in the project keeps that document's type
  // (otherwise a corrected type would be lost and the versions would split into two histories)
  const autoKey = items.filter((x) => !x.manual && !x.done).map((x) => x.name).join('\n')
  useEffect(() => {
    if (!projId || !autoKey || submitting) return undefined // while uploading the loop decides the types
    let alive = true
    // a type taken from ANOTHER project's documents must not survive a project change
    setItems((prev) => prev.map((x) => (x.inherited && x.inherited !== projId ? { ...x, type: detectType(x.name), inherited: '' } : x)))
    fetchFamilyTypes(projId, autoKey.split('\n'))
      .then((found) => {
        if (!alive) return
        setItems((prev) =>
          prev.map((x) => {
            if (x.manual || x.done) return x
            const t = found[x.name]
            return { ...x, type: t || detectType(x.name), inherited: t ? projId : '' }
          }),
        )
      })
      .catch((e) => console.warn('existing document types unavailable:', e?.message))
    return () => {
      alive = false
    }
  }, [projId, autoKey, submitting])

  const onDrop = (e) => {
    e.preventDefault()
    setDrag(false)
    handleFiles(e.dataTransfer.files)
  }

  const removeItem = (id) => {
    setItems((prev) => prev.filter((x) => x.id !== id))
  }

  const onSubmit = async () => {
    if (!items.length) {
      toast('กรุณาเลือกไฟล์ก่อน', 'err')
      return
    }
    if (!projId) {
      toast('กรุณาเลือกโครงการ', 'err')
      return
    }
    setSubmitting(true)
    let ok = 0
    let fail = 0
    // settle the "auto" types once more (the person may have pressed confirm before the lookup answered)
    let found = null
    const autoNames = items.filter((x) => !x.manual && !x.done).map((x) => x.name)
    try {
      found = await fetchFamilyTypes(projId, autoNames)
    } catch (e) {
      console.warn('existing document types unavailable:', e?.message)
      toast('ตรวจประเภทของเวอร์ชันเดิมไม่สำเร็จ — ใช้ประเภทที่แสดงในรายการ กรุณาตรวจหลังอัปโหลด', 'err')
    }
    // a later version in the SAME batch follows the type just saved for the same name + extension
    const batch = new Map()
    const versionKey = (name) => `${storedBaseName(name)}|${name.split('.').pop().toLowerCase()}`
    const finalType = (x) => {
      if (x.manual) return x.type
      if (batch.has(versionKey(x.name))) return batch.get(versionKey(x.name))
      if (found) return found[x.name] || detectType(x.name)
      return x.inherited === projId ? x.type : detectType(x.name)
    }
    // show what will really be saved
    setItems((prev) => prev.map((x) => (x.done ? x : { ...x, type: finalType(x), inherited: !x.manual && (found ? found[x.name] : x.inherited === projId) ? projId : '' })))
    for (const it of items) {
      try {
        // An empty file cannot be uploaded (the server refuses size 0): say so plainly, before any extraction/upload.
        // Per-file and non-stop - the next files are unaffected.
        if (it.file.size === 0) {
          const e = new Error('ไฟล์ว่าง (0 ไบต์) อัปโหลดไม่ได้')
          e.code = 'empty_file'
          throw e
        }
        // Extract text content for searching (PDF/DOCX/XLSX/TXT)
        // Scanned PDFs / photos: OCR (in the browser, free) - can take a few seconds per page; the bar moves 30 -> 70.
        let contentText = null
        let note = ''
        try {
          setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, progress: 30 } : x)))
          const onOcrProgress = ({ page, pages }) =>
            setItems((prev) =>
              prev.map((x) =>
                x.id === it.id
                  ? { ...x, progress: 30 + Math.round(((page - 1) * 40) / Math.max(1, pages)), note: `กำลังอ่านข้อความจากภาพ (OCR) หน้า ${page}/${pages}` }
                  : x,
              ),
            )
          const r = await extractTextDetailed(it.file, it.name, { ocr: true, onOcrProgress })
          if (r.status === RESULT.SUCCESS) {
            contentText = r.text
            if (r.ocr) note = 'อ่านข้อความด้วย OCR แล้ว'
          } else if (r.ocr) {
            if (r.storeText) contentText = r.storeText // "OCR found nothing": a re-index will not OCR it again
            note = r.status === RESULT.EMPTY ? 'ไม่พบข้อความในภาพ — ค้นหาได้จากชื่อไฟล์' : `${r.error || 'OCR ไม่สำเร็จ'} — ค้นหาได้จากชื่อไฟล์ (Re-index ภายหลังได้)`
          }
        } catch (e) {
          console.warn('Text extraction failed:', e)
        }
        setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, progress: 70, note } : x)))

        let lastPct = -1
        const onProgress = (pct) => {
          const p = UPLOAD_FROM + Math.round((Math.max(0, Math.min(100, pct)) * UPLOAD_SPAN) / 100)
          if (p === lastPct) return
          lastPct = p
          setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, progress: p } : x)))
        }
        const savedType = finalType(it)
        setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, type: savedType } : x)))
        const saved = await uploadFile(projId, it.file, savedType, null, contentText, onProgress)
        batch.set(versionKey(it.name), savedType)
        // saved, but the "latest version" bookkeeping could not be completed: warn, do not fail the upload
        if (saved?._warning) toast(`${it.name}: ${saved._warning}`, 'err')
        try {
          await logActivity(projId, 'upload', `อัปโหลด ${it.name}`)
        } catch (_) {}
        setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, progress: 100, done: true } : x)))
        ok++
      } catch (err) {
        fail++
        setItems((prev) => prev.map((x) => (x.id === it.id ? { ...x, progress: 0 } : x)))
        // 'unsure_outcome' is not a known failure: the message itself tells the person what to check
        toast(err?.code === 'unsure_outcome' ? `${it.name}: ${err.message}` : `อัปโหลด ${it.name} ไม่สำเร็จ: ${err.message}`, 'err')
        // the next files would hit the same wall: stop and tell the person once
        if (STOP_CODES.has(err?.code)) {
          if (items.length > fail + ok) toast('หยุดการอัปโหลดไฟล์ที่เหลือ — แก้ไขปัญหาข้างต้นแล้วลองใหม่', 'err')
          break
        }
      }
    }
    setSubmitting(false)
    if (ok > 0) {
      toast(`อัปโหลด ${ok} ไฟล์สำเร็จ${fail > 0 ? ` (ล้มเหลว ${fail})` : ''}`)
      onUploaded?.()
      onClose()
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => { if (!submitting) onClose() }}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>อัปโหลดเอกสารใหม่</h3>
          <button className="icon-btn" onClick={onClose} disabled={submitting} aria-label="ปิด">
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="modal-body">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: 12 }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>โครงการ</label>
              {projects.length === 0 ? (
                <div className="muted small" style={{ padding: '10px 12px', background: 'var(--gray-100)', borderRadius: 8 }}>
                  ไม่มีโครงการที่คุณมีสิทธิ์อัปโหลด
                </div>
              ) : (
                <select value={projId} onChange={(e) => setProjId(e.target.value)} disabled={submitting}>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.code})
                    </option>
                  ))}
                </select>
              )}
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>ประเภทเอกสาร</label>
              <select value={type} onChange={(e) => changeGlobalType(e.target.value)} disabled={submitting} data-testid="upload-type-all">
                <option value="auto">🤖 จัดประเภทอัตโนมัติ</option>
                {TYPE_KEYS.map((k) => (
                  <option key={k} value={k}>
                    {TYPE_LABEL[k]}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ height: 14 }} />

          <label
            className={`dropzone ${drag ? 'drag' : ''}`}
            onDragOver={(e) => {
              e.preventDefault()
              setDrag(true)
            }}
            onDragLeave={() => setDrag(false)}
            onDrop={onDrop}
          >
            <input
              ref={fileRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={(e) => handleFiles(e.target.files)}
            />
            <div className="ic">
              <Icon name="upload" size={32} />
            </div>
            <div className="t">ลากไฟล์มาวางที่นี่ หรือคลิกเลือก</div>
            <div className="s">รองรับ PDF, Word, Excel, JPG, PNG, ZIP</div>
            <div className="s" style={{ marginTop: 2 }}>PDF สแกนและรูปภาพ ระบบอ่านข้อความให้อัตโนมัติ (OCR) เพื่อค้นหาและให้ AI อ่านได้ — ใช้เวลาหน้าละไม่กี่วินาที</div>
            <div className="s" style={{ marginTop: 2 }}>ไฟล์ ZIP เก็บไว้เป็นไฟล์และค้นหาจากชื่อได้ (ระบบยังไม่อ่านเนื้อหาข้างใน)</div>
          </label>

          {items.length > 0 && (
            <div className="upload-list">
              {items.map((it) => (
                <div className="upload-item" key={it.id}>
                  <div
                    className="file-ico"
                    style={{ width: 24, height: 24, fontSize: 9, background: TYPE_COLOR[it.type], color: 'white' }}
                  >
                    {(TYPE_LABEL[it.type] || it.type).slice(0, 3)}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        fontWeight: 500,
                        color: 'var(--navy)',
                        fontSize: 13,
                      }}
                    >
                      {it.name}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--gray-500)' }}>
                      {it.version ? `${it.version} · ` : ''}{fmtSize(it.size)}
                    </div>
                    <div className="upload-type">
                      <select
                        value={it.type}
                        onChange={(e) => changeItemType(it.id, e.target.value)}
                        disabled={submitting || it.done}
                        aria-label={`ประเภทเอกสารของ ${it.name}`}
                        data-testid="upload-item-type"
                      >
                        {TYPE_KEYS.map((k) => (
                          <option key={k} value={k}>
                            {TYPE_LABEL[k]}
                          </option>
                        ))}
                      </select>
                      {it.inherited && <span className="muted">ตามเวอร์ชันเดิม</span>}
                    </div>
                    {it.note && (
                      <div style={{ fontSize: 11, color: 'var(--gray-500)' }} data-testid="upload-note" aria-live="polite">
                        {it.note}
                      </div>
                    )}
                  </div>
                  <div className="bar" style={{ width: 80 }}>
                    <div className="fill" style={{ width: `${it.progress}%` }} />
                  </div>
                  {it.done ? (
                    <Icon name="check" size={14} style={{ color: 'var(--green)' }} />
                  ) : (
                    <button className="icon-btn" onClick={() => removeItem(it.id)} disabled={submitting}>
                      <Icon name="close" size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="modal-foot">
          {submitting && <span className="muted small" style={{ marginRight: 'auto' }}>กำลังอัปโหลด อย่าปิดหน้านี้</span>}
          <button className="btn btn-ghost" onClick={onClose} disabled={submitting}>
            ยกเลิก
          </button>
          <button className="btn btn-primary" onClick={onSubmit} disabled={submitting || items.length === 0 || !projId}>
            <Icon name="check" size={14} />
            {submitting ? 'กำลังอัปโหลด...' : `ยืนยันอัปโหลด (${items.length})`}
          </button>
        </div>
      </div>
    </div>
  )
}
