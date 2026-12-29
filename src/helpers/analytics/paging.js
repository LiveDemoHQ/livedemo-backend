// Pagination, sorting and chart buckets shared by the analytics list endpoints.

const DAY_MS = 24 * 60 * 60 * 1000

export function pageOf(query = {}, { size = 10, max = 100, prefix = '' } = {}) {
    const read = name => parseInt(query[prefix ? `${prefix}${name[0].toUpperCase()}${name.slice(1)}` : name], 10)
    const page = Math.min(Math.max(read('page') || 1, 1), 100000)
    const limit = Math.min(Math.max(read('limit') || size, 1), max)
    return { page, limit, skip: (page - 1) * limit }
}

export const metaOf = ({ page, limit }, total) => ({ page, limit, total, totalPages: Math.ceil(total / limit) })

export const slicePage = (list, paging) => ({ rows: list.slice(paging.skip, paging.skip + paging.limit), meta: metaOf(paging, list.length) })

// ?sort=&order=asc|desc, only for the keys a list allows
export function sortOf(query = {}, allowed, fallback) {
    const key = allowed.includes(query.sort) ? query.sort : fallback
    return { key, dir: query.order === 'asc' ? 1 : -1 }
}

export function sortRows(rows, { key, dir }) {
    return rows.sort((a, b) => {
        const x = a[key] ?? 0
        const y = b[key] ?? 0
        if (typeof x === 'string' || typeof y === 'string') return dir * String(x).localeCompare(String(y))
        return dir * (x - y)
    })
}

export function timeZoneOf(query = {}) {
    try {
        if (typeof query.tz === 'string' && query.tz) {
            new Intl.DateTimeFormat('en-US', { timeZone: query.tz })
            return query.tz
        }
    } catch (err) {
        // unknown zone name
    }
    return 'UTC'
}

export function bucketUnit({ days }) {
    if (days <= 2) return 'hour'
    return days <= 31 ? 'day' : 'week'
}

// $group stage counting documents per chart bucket. dateExpr must evaluate to a Date.
export function bucketStages(dateExpr, range, timezone) {
    return [
        {
            $group: {
                _id: { $dateTrunc: { date: dateExpr, unit: bucketUnit(range), timezone, startOfWeek: 'monday' } },
                count: { $sum: 1 }
            }
        },
        { $sort: { _id: 1 } }
    ]
}

export const chartOf = (rows, range) => ({
    unit: bucketUnit(range),
    start: range.start,
    end: range.end ?? range.start + range.days * DAY_MS,
    points: rows.filter(row => row._id).map(row => ({ at: new Date(row._id).getTime(), count: row.count }))
})
