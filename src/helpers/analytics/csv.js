// RFC 4180 CSV with a formula-injection guard: visitor-typed text that starts with = + - @ (or a tab / CR)
// is prefixed with ' so Excel and Sheets show it as text instead of running it.

export function csvCell(value) {
    if (value === null || value === undefined) return ''
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
    if (typeof value === 'boolean') return value ? 'true' : 'false'
    let text = value instanceof Date ? value.toISOString() : String(value)
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
    if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`
    return text
}

// columns: [{ label, value: row => any }]. CRLF line ends; BOM so Excel reads UTF-8.
export function toCsv(columns, rows) {
    const lines = [columns.map(column => csvCell(column.label)).join(',')]
    for (const row of rows) lines.push(columns.map(column => csvCell(column.value(row))).join(','))
    return `﻿${lines.join('\r\n')}\r\n`
}
