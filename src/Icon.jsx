import React from 'react'

const ring = 'M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18'
const icons = {
  stack: ['#636672', 'M3 7l9-5 9 5-9 5z M3 12l9 5 9-5 M3 17l9 5 9-5'],
  repo: ['#70727d', 'M5 19V5q0-2 2-2h12v14H7a2 2 0 0 0 0 4h12v-4 M9 7h6'],
  down: ['#83858e', 'M7 10l5 5 5-5'],
  close: ['#70727d', 'M6 6l12 12M18 6L6 18'],
  child: ['#888a95', 'M6 4v9q0 3 3 3h10m-5-5 5 5-5 5'],
  person: ['#999ba4', 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M5 21a7 7 0 0 1 14 0'],
  copy: ['#70727d', 'M9 9h12v12H9Z M15 6V3H3v12h3'],
  check: ['#777985', 'M4 13l5 5L20 6'],
  lock: ['#858791', 'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3'],
  bars: ['#999ba4', 'M5 17v-2m5 2v-5m5 5V9m5 8V6'],
  Backlog: [
    '#81818d',
    'M10 3.22a9 9 0 0 1 4 0 M17 4.52a9 9 0 0 1 2.48 2.48 M20.78 10a9 9 0 0 1 0 4 M19.48 17A9 9 0 0 1 17 19.48 M14 20.78a9 9 0 0 1-4 0 M7 19.48A9 9 0 0 1 4.52 17 M3.22 14a9 9 0 0 1 0-4 M4.52 7A9 9 0 0 1 7 4.52',
  ],
  Todo: ['#6b7280', ring],
  'In Progress': ['#c18a10', ring, 'M12 5.8a6.2 6.2 0 0 1 0 12.4Z'],
  Blocked: ['#d44646', ring + ' M5.7 5.7l12.6 12.6'],
  Review: ['#8154c8', 'M2 12Q12-3 22 12Q12 27 2 12Z M12 8.8a3.2 3.2 0 1 1 0 6.4a3.2 3.2 0 1 1 0-6.4'],
  Done: ['#218968', ring + ' M8 12l2.7 2.7 5.5-5.5'],
  search: ['#777884', 'M10 3a7 7 0 1 1 0 14a7 7 0 1 1 0-14 M15 15l6 6'],
  sync: ['#70727d', 'M20 10a8 8 0 0 0-14-3L4 10 M4 5v5h5 M4 14a8 8 0 0 0 14 3l2-3 M20 19v-5h-5'],
}
export function Icon({ name }) {
  const [color, path, fill] = icons[name]
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
      <path d={path} stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      {fill && <path d={fill} fill={color} />}
    </svg>
  )
}
