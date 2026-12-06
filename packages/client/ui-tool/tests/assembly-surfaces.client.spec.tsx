import { syncedConfig } from '@deepseek-ai/dsh-client-test-runtime'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { apply as applyMenus, inject as injectMenus } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { toolSessionEvents } from './tool-fixtures.client.ts'
// @vitest-environment jsdom
/** Tool assembly acceptance through the real ui-conversation host. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, waitFor, within } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { ISession, SessionLiveEventEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session/types'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { TodoItem } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  apply as applyChat, inject as injectChat, type ToolResultNode,
} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import { SlotTestRuntime, usePinnedBrowserLanguages, stubConfigForm } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { PartialArguments } from '@deepseek-ai/dsh-util-values'
import { apply as applyTool, inject as injectTool } from '../src/client/apply.ts'

// The service reads its initial locale from the browser; these specs assert
// the shipped Chinese copy, so they state the browser they assume.
usePinnedBrowserLanguages('zh-CN')

const SID = 's1' as SessionId
// jsdom omits font loading events used by the resident composer.
const fonts = Object.getOwnPropertyDescriptor(document, 'fonts')

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  if (fonts === undefined) Reflect.deleteProperty(document, 'fonts')
  else Object.defineProperty(document, 'fonts', fonts)
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
  Object.defineProperty(document, 'fonts', { configurable: true, value: new EventTarget() })
})
const TODOS: TodoItem[] = [
  { content: '梳理需求', status: 'completed' },
  { content: '实现 fixture 样本', status: 'in_progress' },
  { content: '浏览器验收', status: 'pending' },
]

const todoResult = (seq: number): ToolResultNode => ({
  kind: 'tool-result', seq, time: seq * 1_000, callId: `todo-${seq}`,
  name: 'todo_write', args: PartialArguments.fromText(JSON.stringify({ todos: TODOS })),
  call: { name: 'todo_write', argsRaw: JSON.stringify({ todos: TODOS }) },
  callTime: seq * 1_000 - 500,
  content: [], isError: false, subCalls: [],
})

const bashResult = (seq: number, callId: string, over?: Partial<ToolResultNode>): ToolResultNode => {
  const call = over?.call === undefined ? { name: 'bash', argsRaw: '{"command":"ls -la","description":"List files"}' } : over.call
  return {
    kind: 'tool-result', seq, time: seq * 1_000, callId,
    name: call?.name ?? '', args: call === null ? PartialArguments.EMPTY : PartialArguments.fromText(call.argsRaw),
    call,
    callTime: seq * 1_000 - 500,
    content: [{ type: 'text', text: 'total 2\ndemo.txt\n' }], isError: false,
    subCalls: [],
    ...over,
  }
}

/** Test-owned AppFrame role: declares and renders the resident conversation area. */
type AppRootProps = PropsRenderSlots<'main'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('main', {}, { entryKey: 'conversation' })}</>
}

const LAYOUT_CHILDREN = {
  'main': { kind: 'keyed', scope: 'root' },
  'plugins.tab': { kind: 'list', scope: 'root' },
} as const

async function bench(nodes: ToolResultNode[], events = toolSessionEvents(nodes)) {
  const runtime = await SlotTestRuntime.create()
  runtime.ctx.provide('fileDrag', { actions: { prepare: async () => ({ start: () => true, release: () => {} }), reportFailure: () => {} }, read: () => undefined } satisfies import('@deepseek-ai/cordis').Context['fileDrag'])
  runtime.remote.provideNamespaces({
    session: {},
  })
  runtime.ctx.provide('configForms', { developerTools: { enabled: createSnapshotStore(true) }, get: () => stubConfigForm().scope } as never)
  runtime.ctx.provide('connection', { state: createSnapshotStore('connected') } as never)
  runtime.ctx.provide('layout', { openDetails: vi.fn(), closeDetails: vi.fn() })
  runtime.ctx.provide('sidebarRight', { openResource: vi.fn() } as never)
  runtime.ctx.provide('uiWorkspace', {
    openWorkspace: vi.fn(async (_workspaceId: WorkspaceId, beforeOpen: (id: SessionId) => void) => {
      beforeOpen(SID)
    }),
    openSession: vi.fn(),
  } as never)
  const locale = new LocaleRuntime(runtime.ctx)
  runtime.ctx.provide('locale', locale)
  runtime.slots.installLocale(locale)
  runtime.ctx.provide('shortcuts', { catalog: createSnapshotStore([]) })
  await runtime.mount({ inject: [...injectMenus], apply: applyMenus }, syncedConfig({ resolutionTimeoutMs: 1000 }))
  await runtime.sessions.add({
    id: SID,
    summary: { title: 'S', displayTitle: 'S', cwd: '/proj' },
    events,
    session: {
      loadOlder: vi.fn<ISession['loadOlder']>(),
      prompt: vi.fn<ISession['prompt']>(async () => ({ ok: true, value: { accepted: true } })),
    },
  })
  await runtime.sessions.retainFor(runtime.ctx, SID, { source: 'mainView', facets: { conversation: true } }).ready
  await runtime.root.declare(LAYOUT_CHILDREN, AppRoot)
  await runtime.mount({ inject: [...injectConversation], apply: applyConversation }, syncedConfig({ busyEnter: 'queue', maxConcurrentFileUploads: 2 }))
  await runtime.mount({ inject: [...injectChat], apply: applyChat })
  await runtime.mount({ inject: [...injectTool], apply: applyTool })
  return runtime
}

describe('Host home in Tool rows', () => {
  it('abbreviates the home of every row after a connection reset without one Cordis listener per row', async () => {
    const rows = Array.from({ length: 6 }, (_, index) => bashResult(3 + index, `c-read-${String(index)}`, {
      call: { name: 'read', argsRaw: JSON.stringify({ file_path: `/home/u/notes-${String(index)}.md` }) },
    }))
    const runtime = await bench(rows)
    const registered: (string | symbol)[] = []
    runtime.ctx.on('internal/listener', (name) => { registered.push(name) })
    const view = runtime.renderRoot()
    const summaries = () => [...view.container.querySelectorAll('[data-tool="read"]')].map(row => row.textContent)

    expect(summaries()).toHaveLength(rows.length)
    for (const summary of summaries()) expect(summary).toContain('/home/u/notes-')
    expect(registered.filter(name => name === 'connection/reset')).toEqual([])

    runtime.remote.$host = { home: '/home/u', isLoopback: true }
    runtime.ctx.emit('connection/reset')
    await waitFor(() => {
      for (const summary of summaries()) expect(summary).toMatch(/~\/notes-\d\.md/)
    })
    await runtime.dispose()
  })
})

describe('todo_write assembly (product registrations, no outlet twins)', () => {
  it('reaches the keyed toolview row and the dock plan strip, and the strip follows projection retirement', async () => {
    const runtime = await bench([todoResult(3)])
    // The dock strip reads the host-computed 'todos' projection.
    runtime.sessions.behavior(SID).projections.set('todos', TODOS)
    const view = runtime.renderRoot()

    // Keyed toolview registration took the row (summary derived from args).
    const row = view.container.querySelector('[data-tool="todo_write"]')
    expect(row).not.toBeNull()
    expect(row!.textContent).toContain('新增 3')

    // The plan strip sits in the input dock, fed by the projection
    // (default-collapsed: the header summary shows; rows appear on expand).
    const panel = view.container.querySelector('[data-testid="todo-panel"]')
    expect(panel).not.toBeNull()
    expect(panel!.textContent).toContain('1 已完成\u2002·\u20021 进行中\u2002·\u20021 待处理')
    fireEvent.click(panel!.querySelector('button')!)
    expect([...panel!.querySelectorAll('li')].map(li => li.getAttribute('data-status')))
      .toEqual(['completed', 'in_progress', 'pending'])

    // Next turn retires the standing plan (host pushes null): the strip
    // clears while the historical row stays in the flow.
    await runtime.flush()
    runtime.sessions.behavior(SID).projections.set('todos', null)
    await waitFor(() => {
      expect(view.container.querySelector('[data-testid="todo-panel"]')).toBeNull()
    })
    expect(view.container.querySelector('[data-tool="todo_write"]')).not.toBeNull()
    await runtime.dispose()
  })
})

describe('terminal card assembly', () => {
  it('both the keyed bash row and the fallback row reach the terminal card through the whole-row expand', async () => {
    const runtime = await bench([
      bashResult(3, 'c-keyed'),
      // pwsh has no package-local keyed row, so GenericToolCard owns its raw terminal card.
      bashResult(4, 'c-fallback', {
        call: { name: 'pwsh', argsRaw: '{"command":"ls -la","description":"List files"}' },
      }),
    ])
    const view = runtime.renderRoot()

    // Keyed BashRow: collapsed by default, the whole summary row is the toggle.
    const keyed = view.container.querySelector('[data-sample="bash"]')
    expect(keyed?.querySelector('[data-terminal]')).toBeNull()
    fireEvent.click(keyed!.querySelector('[data-expandable]')!)
    await waitFor(() => {
      expect(keyed!.querySelector('[data-terminal]')).not.toBeNull()
    })

    // Fallback row: same unified expand interaction.
    const fallback = view.container.querySelector('[data-tool="pwsh"]')
    expect(fallback).not.toBeNull()
    expect(fallback!.querySelector('[data-terminal]')).toBeNull()
    fireEvent.click(fallback!.querySelector('[data-expandable]')!)
    await waitFor(() => {
      expect(fallback!.querySelector('[data-terminal]')).not.toBeNull()
    })
    await runtime.dispose()
  })
})

describe('Film discovery from recorded read_media calls', () => {
  const error = { name: 'MediaInputError', code: 'MEDIA_RANGE_FILM_NOT_INSTALLED' }
  const content = [{ type: 'text' as const, text: 'VibeDev Film is required to prepare a new clip.' }]
  const args = { file_path: 'source.mp4', ranges: [{ start_seconds: 30, end_seconds: 45 }] }

  it('shares one discovery action between PTC and native failures and opens only the mounted tab', async () => {
    const parent = brandString<ToolCallId>('program')
    const nodes = [
      bashResult(3, parent, { call: { name: 'run_code', argsRaw: '{"code":"return 1","description":"Prepare clips"}' } }),
      bashResult(6, 'native', { call: { name: 'read_media', argsRaw: JSON.stringify(args) }, error, isError: true, content }),
    ]
    const nativeEvents = toolSessionEvents(nodes)
    const dispatch = (seq: number): SessionLiveEventEntry => ({ type: 'event', event: {
      type: 'tool/ptc-dispatch', time: 1000 + seq, seq: SessionSeq(seq),
      data: { name: 'read_media', parentCallId: parent, rootCallId: parent, subCallId: brandString<ToolCallId>(`nested-${seq}`),
        arguments: args, isError: true, error, content },
    } })
    const events = [...nativeEvents.slice(0, 3), dispatch(4), dispatch(5), ...nativeEvents.slice(3).map(entry => ({ ...entry,
      event: { ...entry.event, seq: SessionSeq(entry.event.seq + 2) },
    }))]
    const runtime = await bench(nodes, events)
    try {
      const openTab = vi.fn()
      const view = runtime.renderRoot()
      fireEvent.click(view.container.querySelector('[data-program-call] [data-disclosure-row]')!)
      const first = within(view.container.querySelector<HTMLElement>('[data-chat-call-id="nested-4"]')!)
      expect(first.getByRole('status').textContent).toContain('插件 → 发现')
      expect(view.getAllByText(/在「插件 → 发现」中查找/u)).toHaveLength(1)
      const navigation = await runtime.mount({ apply(ctx) { ctx.provide('pluginNavigation', { openTab, openList: vi.fn(), openBundle: vi.fn() }) } })
      expect(view.queryByRole('button', { name: '查看插件' })).toBeNull()
      await runtime.mount({ inject: ['slots'], apply(ctx) { ctx.slots.register({ name: 'plugins.tab', id: 'discover' }, () => null) } })
      const button = await first.findByRole('button', { name: '查看插件' })
      expect(view.getAllByRole('button', { name: '查看插件' })).toHaveLength(1)
      expect(openTab).not.toHaveBeenCalled()
      fireEvent.click(button)
      expect(openTab).toHaveBeenCalledExactlyOnceWith('discover')
      await navigation.dispose()
      await waitFor(() => { expect(first.getByRole('status').textContent).toContain('插件 → 发现') })
    } finally {
      await runtime.dispose()
    }
  })

  it('identifies the native call by its paired name before coalescing its failures', async () => {
    const failed = (id: string, name: string) => bashResult(3, id, {
      call: { name, argsRaw: JSON.stringify(args) }, error, isError: true, content,
    })
    const runtime = await bench([failed('other', 'other_tool'), failed('first', 'read_media'), failed('second', 'read_media')])
    try {
      const view = runtime.renderRoot()
      const first = view.container.querySelector<HTMLElement>('[data-chat-call-id="first"]')!
      expect(within(first).getByRole('status').textContent).toContain('插件 → 发现')
      expect(view.getAllByText(/在「插件 → 发现」中查找/u)).toHaveLength(1)
    } finally {
      await runtime.dispose()
    }
  })
})
