/**
 * Messages screen-share picker: shows the screens and windows the shell offers and answers with one of their ids.
 * Nothing is selected at first, so Enter shares nothing until the person picks a source; Escape cancels.
 */
const api = window.dshSharePicker
const share = document.getElementById('share')
const cancel = document.getElementById('cancel')
let tiles = []
let selected = -1
let answered = false

function answer(id) {
  if (answered) return
  answered = true
  void api.choose(id).catch(() => { answered = false })
}

function select(index, focus = true) {
  if (index < 0 || index >= tiles.length) return
  selected = index
  for (const [position, tile] of tiles.entries()) {
    tile.setAttribute('aria-selected', String(position === index))
    tile.tabIndex = position === index ? 0 : -1
  }
  share.disabled = false
  if (focus) tiles[index].focus()
  tiles[index].scrollIntoView({ block: 'nearest' })
}

/** The nearest tile in the row above (-1) or below (1) the selected one, by the horizontal centre. */
function vertical(direction) {
  const from = tiles[selected].getBoundingClientRect()
  const centre = from.left + from.width / 2
  let best = -1
  let bestRow = Infinity
  let bestDistance = Infinity
  for (const [index, tile] of tiles.entries()) {
    const box = tile.getBoundingClientRect()
    const row = direction > 0 ? box.top - from.bottom : from.top - box.bottom
    if (row < -1) continue
    const distance = Math.abs(box.left + box.width / 2 - centre)
    if (row < bestRow - 1 || (Math.abs(row - bestRow) <= 1 && distance < bestDistance)) {
      best = index
      bestRow = row
      bestDistance = distance
    }
  }
  return best
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') { event.preventDefault(); answer(null); return }
  const focused = tiles.indexOf(document.activeElement)
  // Space, or Enter on a tile that is not selected yet, selects it; Enter on the selection shares it.
  if (focused >= 0 && (event.key === ' ' || (event.key === 'Enter' && focused !== selected))) {
    event.preventDefault()
    select(focused)
    return
  }
  if (event.key === 'Enter' && document.activeElement !== cancel && document.activeElement !== share) {
    event.preventDefault()
    if (selected >= 0) answer(tiles[selected].dataset.id)
    return
  }
  const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: 'up', ArrowDown: 'down', Home: 'home', End: 'end' }
  const move = moves[event.key]
  if (move === undefined || tiles.length === 0 || document.activeElement === share || document.activeElement === cancel) return
  event.preventDefault()
  if (selected < 0) { select(0); return }
  if (move === 'home') select(0)
  else if (move === 'end') select(tiles.length - 1)
  else if (typeof move === 'number') select(selected + move)
  else select(vertical(move === 'up' ? -1 : 1))
})
share.addEventListener('click', () => { if (selected >= 0) answer(tiles[selected].dataset.id) })
cancel.addEventListener('click', () => { answer(null) })

function tile(item) {
  const element = document.createElement('div')
  element.className = 'tile'
  element.setAttribute('role', 'option')
  element.setAttribute('aria-selected', 'false')
  element.tabIndex = -1
  element.dataset.id = item.id
  element.title = item.label
  const frame = document.createElement('div')
  frame.className = 'thumbnail'
  const image = document.createElement('img')
  image.alt = ''
  image.draggable = false
  // Only the main process's data URLs; the document's policy loads no other image.
  if (item.thumbnail.startsWith('data:image/')) image.src = item.thumbnail
  frame.append(image)
  const label = document.createElement('span')
  label.className = 'label'
  label.textContent = item.label
  element.append(frame, label)
  return element
}

function render(view) {
  if (view === null) return
  document.documentElement.lang = view.locale
  document.title = view.title
  document.getElementById('heading').textContent = view.heading
  document.getElementById('screens-label').textContent = view.screensLabel
  document.getElementById('windows-label').textContent = view.windowsLabel
  share.textContent = view.shareLabel
  cancel.textContent = view.cancelLabel
  for (const kind of ['screen', 'window']) {
    const items = view.items.filter(item => item.kind === kind)
    const list = document.getElementById(`${kind}s`)
    list.replaceChildren(...items.map(tile))
    document.getElementById(`${kind}s-section`).hidden = items.length === 0
  }
  tiles = [...document.querySelectorAll('.tile')]
  for (const [index, element] of tiles.entries()) {
    element.addEventListener('click', () => { select(index) })
    element.addEventListener('dblclick', () => { select(index); answer(element.dataset.id) })
  }
  if (tiles.length > 0) tiles[0].tabIndex = 0
  document.getElementById('picker').hidden = false
  ;(tiles[0] ?? cancel).focus()
}

void api.view().then(render)
