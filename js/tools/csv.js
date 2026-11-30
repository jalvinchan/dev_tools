// Pure CSV helpers, exposed for tests.
window.CsvCore = (function() {
    const CANDIDATES = [',', '\t', ';', '|'];

    // Count delimiter candidates per line (outside quotes) over the first lines;
    // pick the one that appears on every line, most often. Defaults to comma.
    function detectDelimiter(text) {
        const sample = text.slice(0, 64 * 1024);
        const lines = [];
        let counts = {};
        let inQuotes = false;
        for (let i = 0; i < sample.length && lines.length < 20; i++) {
            const ch = sample[i];
            if (ch === '"') inQuotes = !inQuotes;
            else if (!inQuotes && (ch === '\n' || ch === '\r')) {
                if (ch === '\r' && sample[i + 1] === '\n') i++;
                lines.push(counts); counts = {};
            } else if (!inQuotes && CANDIDATES.includes(ch)) counts[ch] = (counts[ch] || 0) + 1;
        }
        // Skip a final line cut off by the sample limit.
        if (Object.keys(counts).length && sample.length === text.length) lines.push(counts);
        let best = ',', bestScore = 0;
        for (const d of CANDIDATES) {
            const min = lines.length ? Math.min(...lines.map(c => c[d] || 0)) : 0;
            if (min > bestScore) { best = d; bestScore = min; }
        }
        return best;
    }

    // RFC 4180 parser: quoted fields, "" escapes, CRLF/LF/CR, line breaks in quotes.
    function parse(text, delimiter) {
        const meta = { bom: false, eol: '\n', trailingNewline: false };
        if (text.charCodeAt(0) === 0xFEFF) { meta.bom = true; text = text.slice(1); }
        const d = delimiter || detectDelimiter(text);
        meta.delimiter = d;
        const crlf = text.indexOf('\r\n');
        const lf = text.indexOf('\n');
        if (crlf !== -1 && crlf === lf - 1) meta.eol = '\r\n';
        meta.trailingNewline = /[\r\n]$/.test(text);

        const rows = [];
        let row = [], field = '', i = 0, inQuotes = false;
        const n = text.length;
        while (i < n) {
            const ch = text[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
                    inQuotes = false; i++; continue;
                }
                field += ch; i++; continue;
            }
            if (ch === '"' && field === '') { inQuotes = true; i++; continue; }
            if (ch === d) { row.push(field); field = ''; i++; continue; }
            if (ch === '\r' || ch === '\n') {
                row.push(field); rows.push(row); row = []; field = '';
                i += (ch === '\r' && text[i + 1] === '\n') ? 2 : 1;
                continue;
            }
            field += ch; i++;
        }
        if (field !== '' || row.length) { row.push(field); rows.push(row); }
        return { rows, meta };
    }

    function serialize(rows, meta) {
        const d = meta.delimiter || ',';
        const eol = meta.eol || '\n';
        const out = rows.map(r => r.map(v => {
            v = v == null ? '' : String(v);
            return v.includes(d) || /["\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
        }).join(d)).join(eol);
        return (meta.bom ? '﻿' : '') + out + (meta.trailingNewline && rows.length ? eol : '');
    }

    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    // Numbers sort numerically, empty cells last, everything else by natural text order.
    function compareCells(a, b) {
        a = a == null ? '' : a; b = b == null ? '' : b;
        if (a === '' || b === '') return a === b ? 0 : (a === '' ? 1 : -1);
        const na = Number(a), nb = Number(b);
        if (a.trim() !== '' && b.trim() !== '' && !isNaN(na) && !isNaN(nb)) return na - nb;
        return collator.compare(a, b);
    }

    return { detectDelimiter, parse, serialize, compareCells };
})();

window.registerTool('csv', {
    title: 'CSV',
    template: `
  <div class="csv-tool" id="csv-root">
    <div class="csv-bar">
      <button class="btn" id="csv-open">Open</button>
      <button class="btn" id="csv-save" disabled>Save</button>
      <button class="btn" id="csv-download" disabled>Download</button>
      <select class="btn" id="csv-delim" title="Delimiter">
        <option value="">Auto</option>
        <option value=",">Comma</option>
        <option value="&#9;">Tab</option>
        <option value=";">Semicolon</option>
        <option value="|">Pipe</option>
      </select>
      <input class="input csv-filter" id="csv-filter" placeholder="Filter rows">
      <button class="btn" id="csv-add" disabled>Add row</button>
      <button class="btn" id="csv-del" disabled>Delete row</button>
      <button class="btn" id="csv-clear">Clear</button>
      <input type="file" id="csv-file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values" hidden>
    </div>
    <div class="csv-status" id="csv-status"></div>
    <div class="csv-scroll" id="csv-scroll">
      <div class="csv-empty" id="csv-empty">Drop a CSV file here, click Open, or paste CSV text (⌘V / Ctrl+V).</div>
      <table class="csv-table" id="csv-table" hidden><colgroup></colgroup><thead></thead><tbody></tbody></table>
    </div>
  </div>
    `,
    init: function() {
        const Core = window.CsvCore;
        const RENDER_LIMIT = 10000;
        const STORE_LIMIT = 2 * 1024 * 1024;
        const textKey = 'csv_text_v1';
        const nameKey = 'csv_name_v1';
        const $ = id => document.getElementById(id);
        const root = $('csv-root'), scroll = $('csv-scroll'), table = $('csv-table'), empty = $('csv-empty');
        const statusEl = $('csv-status'), filterEl = $('csv-filter'), delimEl = $('csv-delim');
        const saveBtn = $('csv-save'), downloadBtn = $('csv-download'), addBtn = $('csv-add'), delBtn = $('csv-del');
        const colgroup = table.querySelector('colgroup'), thead = table.querySelector('thead'), tbody = table.querySelector('tbody');

        let doc = null;      // { header, rows, meta, name, handle }
        let rawText = '';
        let sort = { col: -1, dir: 1 };
        let selected = -1;   // index into doc.rows
        let dirty = false;
        let widths = [];
        let message = '';
        let counts = { matched: 0, shown: 0 };

        const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const colCount = () => doc.rows.reduce((m, r) => Math.max(m, r.length), Math.max(doc.header.length, 1));

        // keepDelim: re-parse with the chosen delimiter; otherwise new input starts on Auto.
        function load(text, name, handle, keepDelim) {
            if (!keepDelim) delimEl.value = delimEl.dataset.prev = '';
            rawText = text;
            const { rows, meta } = Core.parse(text, delimEl.value || undefined);
            doc = { header: rows[0] || [], rows: rows.slice(1), meta, name: name || '', handle: handle || null };
            sort = { col: -1, dir: 1 }; selected = -1; dirty = false; message = '';
            measure();
            render();
            persist(text, name);
        }

        function persist(text, name) {
            try {
                if (text.length <= STORE_LIMIT) { localStorage.setItem(textKey, text); localStorage.setItem(nameKey, name || ''); }
                else { localStorage.removeItem(textKey); localStorage.removeItem(nameKey); }
            } catch (e) { }
        }

        // Size columns from the header and a sample of rows; user can drag to resize.
        function measure() {
            const n = colCount();
            widths = [];
            // Up to ~1,000 rows spread across the file, so long values deep in it count.
            const step = Math.max(1, Math.floor(doc.rows.length / 1000));
            const sample = [];
            for (let r = 0; r < doc.rows.length; r += step) sample.push(r);
            for (let c = 0; c < n; c++) {
                let len = String(doc.header[c] || '').length + 2;
                for (const r of sample) {
                    const v = doc.rows[r][c];
                    if (v) len = Math.max(len, v.split(/\r?\n/)[0].length);
                }
                widths.push(Math.min(Math.max(len * 7.5 + 20, 60), 400));
            }
        }

        function viewIndices() {
            const q = filterEl.value.trim().toLowerCase();
            let idx = [];
            for (let i = 0; i < doc.rows.length; i++) {
                if (!q || doc.rows[i].some(v => v && v.toLowerCase().includes(q))) idx.push(i);
            }
            if (sort.col >= 0) {
                const c = sort.col, dir = sort.dir;
                idx.sort((a, b) => Core.compareCells(doc.rows[a][c], doc.rows[b][c]) * dir || a - b);
            }
            return idx;
        }

        function render() {
            const has = !!doc;
            empty.hidden = has; table.hidden = !has;
            [saveBtn, downloadBtn, addBtn].forEach(b => b.disabled = !has);
            delBtn.disabled = !has || selected < 0;
            if (!has) { statusEl.textContent = ''; return; }
            const n = widths.length;
            const rnWidth = Math.max(String(doc.rows.length).length * 8 + 20, 44);
            colgroup.innerHTML = `<col style="width:${rnWidth}px">` + widths.map(w => `<col style="width:${w}px">`).join('');
            table.style.width = (rnWidth + widths.reduce((a, b) => a + b, 0)) + 'px';
            let h = '<tr><th class="csv-rn csv-corner"></th>';
            for (let c = 0; c < n; c++) {
                const label = doc.header[c] || '';
                const arrow = sort.col === c ? (sort.dir > 0 ? ' ▲' : ' ▼') : '';
                h += `<th data-c="${c}" title="${esc(label)}"><span class="csv-th-label">${label ? esc(label) : '<i>(blank)</i>'}${arrow}</span><span class="csv-resize" data-c="${c}"></span></th>`;
            }
            thead.innerHTML = h + '</tr>';
            const idx = viewIndices();
            const shown = idx.length > RENDER_LIMIT ? idx.slice(0, RENDER_LIMIT) : idx;
            const parts = [];
            for (const i of shown) {
                const r = doc.rows[i];
                let s = `<tr data-i="${i}"${i === selected ? ' class="csv-sel"' : ''}><th class="csv-rn">${i + 1}</th>`;
                for (let c = 0; c < n; c++) s += '<td>' + esc(r[c] == null ? '' : r[c]) + '</td>';
                parts.push(s + '</tr>');
            }
            tbody.innerHTML = parts.join('');
            counts = { matched: idx.length, shown: shown.length };
            updateStatus();
        }

        function updateStatus() {
            const { matched, shown } = counts;
            const total = doc.rows.length;
            const delimName = { ',': 'comma', '\t': 'tab', ';': 'semicolon', '|': 'pipe' }[doc.meta.delimiter] || doc.meta.delimiter;
            let s = (doc.name ? doc.name + ' · ' : '') + `${widths.length} columns · `;
            s += matched === total ? `${total.toLocaleString()} rows` : `${matched.toLocaleString()} of ${total.toLocaleString()} rows`;
            s += ` · ${delimName}`;
            if (shown < matched) s += ` · showing first ${shown.toLocaleString()}; use the filter to narrow`;
            if (dirty) s += ' · edited';
            if (message) s += ' · ' + message;
            statusEl.textContent = s;
        }

        function markDirty() {
            dirty = true; message = '';
            render();
        }

        function currentText() {
            return Core.serialize([doc.header, ...doc.rows], doc.meta);
        }

        // ---- Open / drop / paste ----
        async function openFile() {
            if (window.showOpenFilePicker) {
                try {
                    const [handle] = await window.showOpenFilePicker({ types: [{ description: 'CSV', accept: { 'text/csv': ['.csv', '.tsv', '.txt'] } }] });
                    const file = await handle.getFile();
                    load(await file.text(), file.name, handle);
                } catch (e) { if (e.name !== 'AbortError') { message = String(e.message || e); doc ? render() : (statusEl.textContent = message); } }
            } else {
                $('csv-file').click();
            }
        }
        $('csv-open').addEventListener('click', openFile);
        $('csv-file').addEventListener('change', async (e) => {
            const file = e.target.files[0];
            if (file) load(await file.text(), file.name, null);
            e.target.value = '';
        });

        root.addEventListener('dragover', (e) => { e.preventDefault(); root.classList.add('csv-drag'); });
        root.addEventListener('dragleave', (e) => { if (!root.contains(e.relatedTarget)) root.classList.remove('csv-drag'); });
        root.addEventListener('drop', async (e) => {
            e.preventDefault();
            root.classList.remove('csv-drag');
            const item = e.dataTransfer.items && e.dataTransfer.items[0];
            let handle = null;
            if (item && item.getAsFileSystemHandle) {
                try { const h = await item.getAsFileSystemHandle(); if (h && h.kind === 'file') handle = h; } catch (err) { }
            }
            const file = handle ? await handle.getFile() : e.dataTransfer.files[0];
            if (file) { load(await file.text(), file.name, handle); return; }
            const text = e.dataTransfer.getData('text/plain');
            if (text) load(text, '', null);
        });

        document.addEventListener('paste', (e) => {
            if (root.parentElement.style.display !== 'block') return;
            const t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
            const text = e.clipboardData.getData('text/plain');
            if (!text) return;
            if (dirty && !confirm('Replace the edited table with the pasted text?')) return;
            e.preventDefault();
            load(text, '', null);
        });

        // ---- Save / download ----
        function download() {
            const blob = new Blob([currentText()], { type: 'text/csv;charset=utf-8' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = doc.name || 'data.csv';
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        }
        downloadBtn.addEventListener('click', download);

        saveBtn.addEventListener('click', async () => {
            try {
                let handle = doc.handle;
                if (!handle && window.showSaveFilePicker) {
                    handle = await window.showSaveFilePicker({ suggestedName: doc.name || 'data.csv', types: [{ description: 'CSV', accept: { 'text/csv': ['.csv', '.tsv', '.txt'] } }] });
                }
                if (!handle) { download(); return; }
                const text = currentText();
                const w = await handle.createWritable();
                await w.write(text);
                await w.close();
                rawText = text;
                doc.handle = handle; doc.name = handle.name; dirty = false; message = 'saved';
                persist(text, doc.name);
                render();
            } catch (e) {
                if (e.name === 'AbortError') return;
                message = 'save failed: ' + (e.message || e);
                render();
            }
        });

        // ---- Sort / resize / select ----
        thead.addEventListener('click', (e) => {
            if (e.target.classList.contains('csv-resize')) return;
            const th = e.target.closest('th[data-c]');
            if (!th) return;
            const c = Number(th.dataset.c);
            if (sort.col !== c) sort = { col: c, dir: 1 };
            else if (sort.dir === 1) sort.dir = -1;
            else sort = { col: -1, dir: 1 };
            render();
        });

        thead.addEventListener('mousedown', (e) => {
            if (!e.target.classList.contains('csv-resize')) return;
            e.preventDefault();
            const c = Number(e.target.dataset.c);
            const startX = e.clientX, startW = widths[c];
            const col = colgroup.children[c + 1];
            const baseTable = table.offsetWidth - startW;
            document.body.style.cursor = 'col-resize';
            const move = (ev) => {
                widths[c] = Math.max(40, startW + ev.clientX - startX);
                col.style.width = widths[c] + 'px';
                table.style.width = (baseTable + widths[c]) + 'px';
            };
            const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); document.body.style.cursor = ''; };
            document.addEventListener('mousemove', move);
            document.addEventListener('mouseup', up);
        });

        tbody.addEventListener('click', (e) => {
            const rn = e.target.closest('th.csv-rn');
            if (!rn) return;
            const i = Number(rn.parentElement.dataset.i);
            selected = selected === i ? -1 : i;
            tbody.querySelectorAll('tr.csv-sel').forEach(tr => tr.classList.remove('csv-sel'));
            if (selected >= 0) rn.parentElement.classList.add('csv-sel');
            delBtn.disabled = selected < 0;
        });

        // Show full text on hover only when the cell is truncated.
        tbody.addEventListener('mouseover', (e) => {
            const td = e.target.closest('td');
            if (td && !td.title && td.scrollWidth > td.clientWidth) td.title = td.textContent;
        });

        // ---- Edit ----
        tbody.addEventListener('dblclick', (e) => {
            const td = e.target.closest('td');
            if (!td || td.isContentEditable) return;
            const i = Number(td.parentElement.dataset.i);
            const c = td.cellIndex - 1;
            const original = doc.rows[i][c] == null ? '' : doc.rows[i][c];
            td.contentEditable = 'plaintext-only';
            td.classList.add('csv-editing');
            td.focus();
            const range = document.createRange(); range.selectNodeContents(td);
            const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
            let done = false;
            const finish = (commit) => {
                if (done) return; done = true;
                td.removeEventListener('keydown', onKey);
                td.removeEventListener('blur', onBlur);
                td.contentEditable = 'false';
                td.classList.remove('csv-editing');
                const value = td.innerText.replace(/\n$/, '');
                if (commit && value !== original) {
                    const row = doc.rows[i];
                    while (row.length < c) row.push('');
                    row[c] = value;
                    td.title = '';
                    td.textContent = value;
                    dirty = true; message = '';
                    updateStatus();
                } else {
                    td.textContent = original;
                }
            };
            const onKey = (ev) => {
                if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); finish(true); }
                else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
            };
            const onBlur = () => finish(true);
            td.addEventListener('keydown', onKey);
            td.addEventListener('blur', onBlur);
        });

        addBtn.addEventListener('click', () => {
            const at = selected >= 0 ? selected + 1 : doc.rows.length;
            doc.rows.splice(at, 0, new Array(widths.length).fill(''));
            selected = at;
            filterEl.value = '';
            markDirty();
            const tr = tbody.querySelector(`tr[data-i="${at}"]`);
            if (tr) tr.scrollIntoView({ block: 'nearest' });
        });

        delBtn.addEventListener('click', () => {
            if (selected < 0) return;
            doc.rows.splice(selected, 1);
            selected = -1;
            markDirty();
        });

        // ---- Filter / delimiter / clear ----
        let filterTimer = null;
        filterEl.addEventListener('input', () => {
            clearTimeout(filterTimer);
            filterTimer = setTimeout(() => { if (doc) { render(); scroll.scrollTop = 0; } }, 150);
        });

        delimEl.addEventListener('change', () => {
            if (!doc) return;
            if (dirty && !confirm('Re-parsing discards your edits. Continue?')) { delimEl.value = delimEl.dataset.prev || ''; return; }
            delimEl.dataset.prev = delimEl.value;
            load(rawText, doc.name, doc.handle, true);
        });

        $('csv-clear').addEventListener('click', () => {
            if (dirty && !confirm('Discard your edits?')) return;
            doc = null; rawText = ''; dirty = false; filterEl.value = '';
            try { localStorage.removeItem(textKey); localStorage.removeItem(nameKey); } catch (e) { }
            render();
        });

        window.addEventListener('beforeunload', (e) => { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

        try {
            const saved = localStorage.getItem(textKey);
            if (saved) load(saved, localStorage.getItem(nameKey) || '', null);
        } catch (e) { }
        render();
    }
});
