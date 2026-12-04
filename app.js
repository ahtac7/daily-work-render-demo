const main = document.querySelector('#main')
const nav = document.querySelector('#navigation')
const side = document.querySelector('#side')
const toggle = document.querySelector('#nav-toggle')
const notice = document.querySelector('#notice')
const schema = await fetch('/schema.json').then(response => response.json())
const { types, labels, reports } = schema
let state
let page = null
let activeReport = 0
let query = ''
let sortKey = 'date'
let descending = true
const reportLayouts = new Map()
let noticeTimer
let navigation = 0

function html(value = '') {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char])
}

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  }
  const response = await fetch(path, options)
  if (!response.ok) throw new Error((await response.json()).error || 'Request failed.')
  return response
}
const json = async (path, body) => (await api(path, body)).json()
const refresh = async () => { state = await json('/api/board') }
const today = () => {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}
const byId = selector => main.querySelector(selector)

function showNotice(message) {
  notice.textContent = message
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.textContent = '' }, 5000)
}
function setNav(open) {
  side.classList.toggle('open', open)
  toggle.setAttribute('aria-expanded', String(open))
}
toggle.onclick = () => setNav(!side.classList.contains('open'))

function menu(selected) {
  const button = (key, caption) => `<button data-nav="${key}" aria-current="${key === selected}">${html(caption)}</button>`
  nav.innerHTML = '<p class="nav-title">New item</p>' +
    Object.entries(types).map(([key, spec]) => button(key, '+ ' + spec.label)).join('') +
    '<p class="nav-title">Reports</p>' + reports.map(([name], index) => button(index, name)).join('') +
    '<p class="nav-title">Database</p>' + button('excel', 'Excel import / export') + button('lookups', 'Edit lookup lists')
}

function canNavigate() {
  return !page?.busy && (!page?.dirty || confirm('Discard unsaved changes?'))
}

nav.onclick = event => {
  const key = event.target.closest('[data-nav]')?.dataset.nav
  if (key === undefined || !canNavigate()) return
  setNav(false)
  if (key === 'excel') return showExcel()
  if (key === 'lookups') return showLookups()
  if (key in types) return showForm({ kind: key })
  if (activeReport !== Number(key)) {
    activeReport = Number(key)
    query = ''
    sortKey = 'date'
    descending = true
  }
  showReport()
}

function visibleRows() {
  const [, kind, openOnly] = reports[activeReport]
  const columns = types[kind].columns.split(' ')
  const sort = types[kind].sort.split(' ')
  const keys = sortKey ? [sortKey, ...sort.filter(key => key !== sortKey)] : sort
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  return state.records.filter(row => row.kind === kind &&
    (!openOnly || ['open', 'working', 'parking'].includes(row.status.toLowerCase())) &&
    columns.some(key => String(row[key] ?? '').toLowerCase().includes(query.trim().toLowerCase()))
  ).sort((left, right) => {
    for (const key of keys) {
      const result = collator.compare(left[key] ?? '', right[key] ?? '')
      if (result) return result * (key === sortKey && descending ? -1 : 1)
    }
    return left.id - right.id
  })
}

function badge(value) {
  return `<span class="badge" data-status="${html(value.toLowerCase())}">${html(value)}</span>`
}

function reportLayout() {
  if (!reportLayouts.has(activeReport)) {
    let saved
    try { saved = JSON.parse(localStorage.getItem('dailywork-layout-' + activeReport)) } catch {}
    const columns = types[reports[activeReport][1]].columns.split(' ')
    reportLayouts.set(activeReport, {
      columns: Array.isArray(saved?.columns) && saved.columns.length === columns.length &&
        saved.columns.every(value => Number.isInteger(value) && value >= 64) ? saved.columns : []
    })
  }
  return reportLayouts.get(activeReport)
}

function saveReportLayout() {
  try { localStorage.setItem('dailywork-layout-' + activeReport, JSON.stringify(reportLayout())) } catch {}
}

function applyColumnWidths(grid, { columns }) {
  const table = grid.querySelector('table')
  if (!table) return
  if (columns.length) table.style.setProperty('--column-total', columns.reduce((a, b) => a + b, 0) + 'px')
  else table.style.removeProperty('--column-total')
  table.querySelectorAll('col').forEach((col, index) => {
    col.style.setProperty('--column-width', columns[index] ? columns[index] + 'px' : 'auto')
  })
}

function resizeColumns(grid, getLayout, saveLayout) {
  let drag
  const getWidths = () => [...grid.querySelectorAll('th')].map(th =>
    Math.max(64, Math.round(th.getBoundingClientRect().width)))
  const resize = (widths, index, change) => {
    const columns = [...widths]
    columns[index] = Math.max(64, columns[index] + change)
    getLayout().columns = columns
    applyColumnWidths(grid, getLayout())
  }
  grid.onpointerdown = event => {
    const handle = event.target.closest('[data-resize]')
    if (!handle || event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    handle.focus()
    handle.setPointerCapture(event.pointerId)
    drag = { handle, pointer: event.pointerId, start: event.clientX, widths: getWidths() }
  }
  grid.onpointermove = event => {
    if (drag?.pointer === event.pointerId) {
      const change = Math.round(event.clientX - drag.start)
      if (change || drag.changed) {
        resize(drag.widths, Number(drag.handle.dataset.resize), change)
        drag.changed = true
      }
    }
  }
  grid.onlostpointercapture = event => {
    if (drag?.pointer !== event.pointerId) return
    if (drag.changed) saveLayout()
    drag = undefined
  }
  grid.onkeydown = event => {
    const handle = event.target.closest('[data-resize]')
    if (!handle || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    resize(getWidths(), Number(handle.dataset.resize), event.key === 'ArrowRight' ? 16 : -16)
    saveLayout()
  }
  grid.ondblclick = event => {
    if (!event.target.closest('[data-resize]')) return
    getLayout().columns = []
    applyColumnWidths(grid, getLayout())
    saveLayout()
  }
}

function renderRows() {
  const rows = visibleRows()
  const columns = types[reports[activeReport][1]].columns.split(' ')
  byId('#count').textContent = `${rows.length} ${rows.length === 1 ? 'record' : 'records'}`
  byId('#grid').innerHTML = rows.length ? `<table aria-label="${html(reports[activeReport][0])}"><colgroup>${columns.map(() => '<col>').join('')}</colgroup><thead><tr>` +
    columns.map((key, index) => `<th scope="col" aria-sort="${key === sortKey ? (descending ? 'descending' : 'ascending') : 'none'}"><button data-sort="${key}">${labels[key]}${key === sortKey ? (descending ? ' ↓' : ' ↑') : ''}</button><button type="button" class="resize-column" data-resize="${index}" aria-label="Resize ${labels[key]} column. Use left and right arrow keys."></button></th>`).join('') +
    '</tr></thead><tbody>' + rows.map(row => `<tr data-id="${row.id}">` + columns.map((key, index) => {
      const value = html(row[key]) || '–'
      const open = index === 1 ? `<button class="row-link" aria-label="Open ${html(row[key] || row.date)}">${value}</button>` : value
      return `<td data-label="${labels[key]}">${key === 'status' && row[key] ? badge(row[key]) : `<span class="cell-value">${open}</span>`}</td>`
    }).join('') + '</tr>').join('') + '</tbody></table>' : '<p class="empty">No matching records.</p>'
  applyColumnWidths(byId('#grid'), reportLayout())
  byId('#mobile-sort').value = sortKey
  byId('#sort-direction').textContent = descending ? '↓' : '↑'
}

async function downloadExcel(all) {
  try {
    const response = await api('/api/export', all ? { all: true } : {
      report: activeReport, ids: visibleRows().map(row => row.id)
    })
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = (all ? 'Daily Work — All Data' : reports[activeReport][0]) + '.xlsx'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (error) { showNotice(error.message) }
}

function showReport() {
  const [name, kind] = reports[activeReport]
  navigation++
  page = null
  menu(String(activeReport))
  main.innerHTML = `<h1>${html(name)}</h1><p class="summary" id="count"></p>
    <div class="toolbar">
      <input type="search" id="search" aria-label="Search report" placeholder="Search this report" value="${html(query)}">
      <select id="mobile-sort" class="sort-mobile" aria-label="Sort by">
        ${types[kind].columns.split(' ').map(key => `<option value="${key}">${labels[key]}</option>`).join('')}
      </select>
      <button type="button" id="sort-direction" class="basic sort-mobile" aria-label="Reverse sort direction"></button>
      <button type="button" class="basic" id="excel">Export Excel</button>
      <button type="button" class="basic" id="pdf">Print / PDF</button>
      <button type="button" class="primary" id="new">New ${html(types[kind].label)}</button>
    </div>
    <div class="grid" id="grid"></div>`
  byId('#search').oninput = event => { query = event.target.value; renderRows() }
  byId('#mobile-sort').onchange = event => { sortKey = event.target.value; descending = sortKey === 'date'; renderRows() }
  byId('#sort-direction').onclick = () => {
    descending = !descending
    renderRows()
  }
  byId('#grid').onclick = event => {
    const key = event.target.closest('[data-sort]')?.dataset.sort
    if (key) {
      descending = key === sortKey ? !descending : key === 'date'
      sortKey = key
      renderRows()
      byId(`[data-sort="${key}"]`)?.focus()
      return
    }
    const id = event.target.closest('[data-id]')?.dataset.id
    if (id) openRecord(id)
  }
  resizeColumns(byId('#grid'), reportLayout, saveReportLayout)
  byId('#excel').onclick = () => downloadExcel(false)
  byId('#pdf').onclick = () => window.print()
  byId('#new').onclick = () => showForm({ kind })
  renderRows()
}

async function openRecord(id, discard = false) {
  const request = ++navigation
  const edits = page?.edits
  try {
    const entry = await json('/api/record/' + id)
    if (request === navigation && !page?.busy && (discard ? edits === page?.edits : !page?.dirty)) showForm(entry)
  } catch (error) {
    if (request === navigation) showNotice(error.message)
  }
}

const longFields = ['description', 'target', 'remark', 'action', 'minutes']
function inputField(key, entry, requiredKey) {
  const value = entry[key] ?? (key === 'date' ? today() : key === 'status' ? 'Open' : '')
  const required = key === 'date' || key === requiredKey || key === 'status' ? ' required' : ''
  let control
  if (key in state.lookups) {
    const options = [...new Set([...(value ? [value] : []), ...state.lookups[key]])]
    control = `<select name="${key}"${required}>${required ? '' : '<option value="">Select…</option>'}${options.map(option =>
      `<option value="${html(option)}"${option === value ? ' selected' : ''}>${html(option)}</option>`).join('')}</select>`
  } else if (longFields.includes(key)) {
    const rows = {description: 4, minutes: 6, action: 4}[key] || 2
    control = `<textarea name="${key}" rows="${rows}"${required}>${html(value)}</textarea>`
  } else {
    const type = ['date', 'start', 'end'].includes(key) ? 'date' : 'text'
    const history = ['company','name','part'].includes(key)
    const options = history ? [...new Set(state.records.map(row => row[key]).filter(Boolean))].sort() : []
    control = `<input type="${type}" name="${key}" value="${html(value)}"${required}${history ? ` list="past-${key}"` : ''}>` +
      (history ? `<datalist id="past-${key}">${options.map(option => `<option value="${html(option)}"></option>`).join('')}</datalist>` : '')
  }
  return `<label class="${longFields.includes(key) ? 'wide' : ''}">${labels[key]}${control}<span class="print-value"></span></label>`
}

function entryTable(id, heading, label, columns) {
  return `<section class="panel child-section"><div class="section-heading"><h2>${heading}</h2>
    <button type="button" class="basic no-print" id="add-${id}">${label}</button></div>
    <div class="child-grid"><table class="entry-table" aria-label="${heading}"><colgroup>${columns.map(() => '<col>').join('')}</colgroup><thead><tr>
      ${columns.map((column, index) => `<th scope="col">${column}<button type="button" class="resize-column" data-resize="${index}" aria-label="Resize ${column} column. Use left and right arrow keys."></button></th>`).join('')}
    </tr></thead><tbody id="${id}-rows"></tbody></table></div></section>`
}

function setupEntries(form, kind, saved, pending) {
  const isAction = kind === 'action'
  const label = isAction ? 'Add action' : 'Add log'
  const dialog = byId('#entry-dialog')
  const editor = dialog.querySelector('form')
  const rows = byId('#' + kind + '-rows')
  const grid = rows.closest('.child-grid')
  const key = 'dailywork-entry-layout-' + kind
  const layout = { columns: [] }
  try {
    const savedWidths = JSON.parse(localStorage.getItem(key))
    if (Array.isArray(savedWidths) && savedWidths.length === grid.querySelectorAll('th').length &&
        savedWidths.every(width => Number.isInteger(width) && width >= 64)) layout.columns = savedWidths
  } catch {}
  resizeColumns(grid, () => layout, () => {
    try { localStorage.setItem(key, JSON.stringify(layout.columns)) } catch {}
  })
  applyColumnWidths(grid, layout)
  const render = () => {
    rows.innerHTML = [...saved, ...pending].map((item, index) => {
      const queued = index >= saved.length
      const remove = queued ? ` <button type="button" class="row-link no-print" data-unqueue="${index - saved.length}">Remove draft</button>` : ''
      const title = isAction && !queued
        ? `<button type="button" class="row-link" data-action="${item.id}">${html(item.title)}</button>`
        : html(item.title || item.note)
      return `<tr><td>${html(isAction ? item.date : item.day)}</td><td>${title}${remove}</td>
        ${isAction ? `<td>${html(item.action)}</td><td>${badge(item.status)}</td>` : ''}</tr>`
    }).join('') || `<tr><td colspan="${isAction ? 4 : 2}">No ${isAction ? 'actions' : 'logs'} yet.</td></tr>`
  }
  byId('#add-' + kind).onclick = () => {
    if (page.busy) return
    editor.innerHTML = `<h2 id="entry-heading">${label}</h2>
      <label>Date<input name="${isAction ? 'date' : 'day'}" type="date" value="${today()}" required></label>
      ${isAction ? `<label>Title<input name="title" required></label><label>Action<textarea name="action" rows="4"></textarea></label>
      ${inputField('status', {kind}, 'title')}` : '<label>Log<textarea name="note" required></textarea></label>'}
      <div class="toolbar"><button class="primary">${label}</button><button type="button" class="basic" data-cancel>Cancel</button></div>`
    editor.querySelector('[data-cancel]').onclick = () => dialog.close()
    editor.onsubmit = event => {
      event.preventDefault()
      const values = Object.fromEntries(new FormData(editor))
      const content = isAction ? 'title' : 'note'
      if (!values[content].trim()) {
        editor.elements[content].focus()
        return
      }
      pending.push(values)
      form.dispatchEvent(new Event('input'))
      render()
      dialog.close()
    }
    dialog.showModal()
  }
  rows.onclick = event => {
    if (page.busy) return
    const remove = event.target.closest('[data-unqueue]')
    if (remove) {
      pending.splice(Number(remove.dataset.unqueue), 1)
      form.dispatchEvent(new Event('input'))
      render()
    }
    const action = event.target.closest('[data-action]')
    if (action && canNavigate()) openRecord(action.dataset.action, true)
  }
  render()
}

function showForm(entry) {
  navigation++
  const spec = types[entry.kind]
  const features = spec.features
  const required = { org: 'company', leave: 'name' }[entry.kind] || 'title'
  const files = []
  const actions = []
  const logs = []
  const field = key => inputField(key, entry, required)
  page = { dirty: false, busy: false, edits: 0 }
  menu(entry.id ? '' : entry.kind)
  main.innerHTML = `<div class="toolbar"><button class="basic" id="back">← ${entry.parent ? 'Parent record' : html(reports[activeReport][0])}</button>
    <button class="basic" id="print-record">Print / PDF</button></div>
    <h1>${entry.id ? html(entry.title || entry.company || entry.name || spec.label) : 'New ' + html(spec.label)}</h1>
    ${entry.id ? `<p class="summary">${html(spec.label)} · Record #${entry.id}</p>` : ''}
    <form id="record">
      <section class="panel form-grid" aria-label="Record fields">${entry.kind === 'leave'
        ? `${['date','name','type2'].map(field).join('')}<div class="leave-dates wide">
          ${field('start')}${field('end')}<label>Total days<output id="total-days">–</output></label></div>${field('remark')}`
        : spec.fields.split(' ').map(field).join('')}</section>
      ${features.includes('logs') ? entryTable('log', 'Log', 'Add log', ['Date','Log']) : ''}
      ${features.includes('actions') ? entryTable('action', 'Action', 'Add action', ['Date','Title','Action','Status']) : ''}
      ${features.includes('files') ? `<section class="panel"><h2>Attachments</h2>
        <div class="drop no-print" id="drop">Drop files here or paste a picture. Up to 15 MB per file.
          <input type="file" id="files" multiple aria-label="Choose attachments">
        </div><div id="pending" class="no-print"></div>
        ${(entry.files || []).map(file => `<div class="file-row"><a href="/api/file/${file.id}">${html(file.name)}</a> · ${Math.max(1, Math.ceil(file.size / 1024))} KB</div>`).join('')}
      </section>` : ''}
      <div class="toolbar"><button class="primary" id="save">Save record</button>
        ${entry.id ? '<button type="button" class="basic danger" id="delete-record">Delete record</button>' : ''}</div>
      <p class="form-error" role="alert" id="error"></p>
    </form><dialog id="entry-dialog" aria-labelledby="entry-heading"><form></form></dialog>`
  const form = byId('#record')
  form.oninput = () => { page.dirty = true; page.edits++ }
  byId('#back').onclick = () => {
    if (!canNavigate()) return
    if (entry.parent) openRecord(entry.parent, true)
    else showReport()
  }
  byId('#print-record').onclick = () => window.print()
  if (features.includes('actions')) setupEntries(form, 'action', entry.actions || [], actions)
  if (features.includes('logs')) setupEntries(form, 'log', entry.logs || [], logs)
  if (entry.kind === 'leave') {
    const start = form.elements.start
    const end = form.elements.end
    const updateTotal = () => {
      const days = (end.valueAsNumber - start.valueAsNumber) / 86400000 + 1
      byId('#total-days').value = Number.isFinite(days) && days >= 1 ? String(days) : '–'
    }
    start.addEventListener('input', updateTotal)
    end.addEventListener('input', updateTotal)
    updateTotal()
  }

  if (features.includes('files')) {
    const pending = byId('#pending')
    const setPending = () => {
      pending.innerHTML = files.map((file, index) => `<div class="file-row">${html(file.name)}
        <button type="button" class="basic" data-remove="${index}">Remove</button></div>`).join('')
    }
    pending.onclick = event => {
      const index = event.target.closest('[data-remove]')?.dataset.remove
      if (index !== undefined && !page.busy) { files.splice(Number(index), 1); page.edits++; setPending() }
    }
    const add = incoming => {
      if (page.busy) return
      for (const file of incoming) {
        if (file.size > 15 * 1024 * 1024) showNotice(file.name + ' exceeds 15 MB.')
        else { files.push(file); page.dirty = true; page.edits++ }
      }
      setPending()
    }
    const drop = byId('#drop')
    drop.ondragover = event => { event.preventDefault(); drop.classList.add('active') }
    drop.ondragleave = () => drop.classList.remove('active')
    drop.ondrop = event => {
      event.preventDefault()
      drop.classList.remove('active')
      if (event.dataTransfer.files.length) add(event.dataTransfer.files)
      else showNotice('No file was received. Save the Outlook item to a folder and drop it from there.')
    }
    byId('#files').onchange = event => { add(event.target.files); event.target.value = '' }
    form.onpaste = event => {
      const images = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'))
      if (images.length) { event.preventDefault(); add(images) }
    }
  }

  const deleteButton = byId('#delete-record')
  if (deleteButton) deleteButton.onclick = async () => {
    if (page.busy) return
    const related = features.map(feature => feature === 'files' ? 'attachments' : feature).join(', ')
    const scope = related ? ` This also deletes any associated ${related}.` : ''
    if (!confirm(`Permanently delete this ${spec.label} record?${scope}`)) return
    page.busy = true
    deleteButton.disabled = true
    byId('#error').textContent = ''
    try {
      await json('/api/record/delete', { id: entry.id, revision: entry.revision })
    } catch (error) {
      byId('#error').textContent = error.message
      page.busy = false
      deleteButton.disabled = false
      return
    }
    let message = 'Record deleted.'
    try { await refresh() } catch {
      state.records = state.records.filter(row => row.id !== entry.id && row.parent !== entry.id)
      message += ' Refresh the browser to reload the reports.'
    }
    showReport()
    if (entry.parent) openRecord(entry.parent)
    showNotice(message)
  }

  form.onsubmit = async event => {
    event.preventDefault()
    if (page.busy) return
    page.busy = true
    byId('#error').textContent = ''
    const fields = Object.fromEntries(new FormData(form))
    const controls = form.querySelectorAll('input, select, textarea, #save')
    controls.forEach(control => { control.disabled = true })
    try {
      if (files.reduce((total, file) => total + file.size, 0) > 32 * 1024 * 1024) {
        throw new Error('Save up to 32 MB of attachments at a time.')
      }
      const attachments = await Promise.all(files.map(file => new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve({ name: file.name, data: reader.result.split(',')[1] })
        reader.onerror = () => reject(new Error('Could not read ' + file.name))
        reader.readAsDataURL(file)
      })))
      const saved = await json('/api/record', {
        id: entry.id, kind: entry.kind, parent: entry.parent, revision: entry.revision,
        fields, actions, logs, files: attachments
      })
      let message = 'Record saved.'
      try { await refresh() } catch (error) { message = 'Record saved. Refresh the page to update reports.' }
      showForm(saved)
      showNotice(message)
    } catch (error) {
      byId('#error').textContent = error.message
      page.busy = false
      controls.forEach(control => { control.disabled = false })
    }
  }
}

function showExcel() {
  navigation++
  page = { dirty: false, busy: false, edits: 0 }
  menu('excel')
  main.innerHTML = `<h1>Excel import / export</h1>
    <form id="excel-form" class="panel">
      <p>Export from this app, edit the workbook, and upload it here. Keep the sheet names, column headings, IDs, and revisions as exported.</p>
      <p>Add rows with blank ID and Revision cells. Removing a row from Excel leaves its database record in place.</p>
      <label>Edited Excel workbook<input type="file" id="workbook" accept=".xlsx" required></label>
      <div class="toolbar excel-toolbar">
        <button class="primary" id="upload-excel">Import workbook</button>
        <button type="button" class="basic" id="export-all">Export all data</button>
      </div>
      <p class="form-error" role="alert" id="error"></p><p role="status" id="import-result"></p>
    </form>`
  byId('#export-all').onclick = () => downloadExcel(true)
  byId('#excel-form').onsubmit = async event => {
    event.preventDefault()
    if (page.busy) return
    const input = byId('#workbook')
    const file = input.files[0]
    const errorOutput = byId('#error')
    const resultOutput = byId('#import-result')
    errorOutput.textContent = ''
    resultOutput.textContent = ''
    if (!file || !file.name.toLowerCase().endsWith('.xlsx') || file.size > 8 * 1024 * 1024) {
      errorOutput.textContent = 'Choose an Excel .xlsx file up to 8 MB.'
      return
    }
    const button = byId('#upload-excel')
    page.busy = true
    input.disabled = button.disabled = true
    try {
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result.split(',')[1])
        reader.onerror = () => reject(new Error('Could not read the workbook.'))
        reader.readAsDataURL(file)
      })
      const result = await json('/api/import', { data })
      let message = result.alreadyImported
        ? 'This workbook has already been imported.'
        : `Imported ${result.added} new, updated ${result.updated}, and left ${result.unchanged} unchanged.`
      try { await refresh() } catch { message += ' Refresh the browser to reload the reports.' }
      resultOutput.textContent = message
      input.value = ''
    } catch (error) {
      errorOutput.textContent = error.message
    } finally {
      input.disabled = button.disabled = false
      page.busy = false
    }
  }
}

function showLookups() {
  navigation++
  page = { dirty: false, busy: false, edits: 0 }
  menu('lookups')
  main.innerHTML = `<h1>Edit lookup lists</h1><p class="summary">Enter one option per line. Keep Open as the default for new records.</p>
    <form id="lookup"><section class="panel form-grid">${Object.entries(state.lookups).map(([key,options]) =>
      `<label>${labels[key]}<textarea name="${key}" rows="8" required>${html(options.join('\n'))}</textarea></label>`).join('')}
    </section><div class="toolbar"><button class="primary">Save lists</button>
    <button type="button" id="all-excel" class="basic">Export all data to Excel</button></div><p id="error" class="form-error" role="alert"></p></form>`
  const form = byId('#lookup')
  form.oninput = () => { page.dirty = true; page.edits++ }
  byId('#all-excel').onclick = () => downloadExcel(true)
  form.onsubmit = async event => {
    event.preventDefault()
    if (page.busy) return
    page.busy = true
    try {
      const body = Object.fromEntries([...new FormData(form)].map(([key,value]) => [key,value.split('\n')]))
      state.lookups = await json('/api/lookups', body)
      showLookups()
      showNotice('Lookup lists saved.')
    } catch (error) { byId('#error').textContent = error.message; page.busy = false }
  }
}

window.addEventListener('beforeprint', () => {
  main.querySelectorAll('.form-grid .print-value').forEach(output => {
    output.textContent = output.previousElementSibling?.value ??
      output.parentElement.querySelector('[name]')?.value ?? ''
  })
})

window.addEventListener('beforeunload', event => {
  if (page?.dirty) { event.preventDefault(); event.returnValue = true }
})

try {
  await refresh()
  showReport()
} catch (error) {
  main.textContent = 'Database could not load. ' + error.message
}
