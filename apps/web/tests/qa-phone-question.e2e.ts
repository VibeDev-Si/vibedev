/** Independent owner pages, the real local Gateway and an ordinary blocking question. No model calls. */
import { chromium, type Browser, type Page } from 'playwright'
import type {} from '@deepseek-ai/dsh-user-questions'
import { expect, it, onTestFinished } from 'vitest'
import { launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, startWithComposerPresetNoticeDismissed, startWithSessionPanelHidden } from './support.ts'

async function dismissWelcome(page: Page): Promise<void> {
  await page.locator('[data-shell-overlay]').waitFor({ state: 'attached', timeout: 30000 })
  const first = page.getByRole('button', { name: /^(Explore on my own|Continue|Configure later|我先自己看看|继续|稍后配置)$/ }).first()
  for (let i = 0; i < 4; i++) {
    if (!await first.waitFor({ timeout: i === 0 ? 4500 : 1200 }).then(() => true, () => false)) break
    await first.click({ timeout: 8000 })
  }
}

it.each(['connected', 'late-join', 'reload'] as const)('phone answers one ordinary question: %s', async (scenario) => {
  expect(webSnapshotMode()).toBe('replay')
  const resources: { scaffold?: WebScaffold; browser?: Browser; waiting?: Promise<unknown> } = {}
  const controller = new AbortController()
  onTestFinished(async () => {
    controller.abort()
    await resources.waiting
    try { await resources.browser?.close() } finally { await resources.scaffold?.close() }
  })
  const scaffold = await launchWebScaffold()
  resources.scaffold = scaffold
  const browser = await chromium.launch({ ...(process.platform === 'win32' ? { channel: 'msedge' } : {}), headless: true })
  resources.browser = browser
  const desk = await newEnglishPage(browser)
  const desktopLog = watchConsole(desk)
  await desk.goto(scaffold.authenticatedUrl)
  await dismissWelcome(desk)
  await connectFreshWorkspace(desk, scaffold.workspaceCwd)
  const agent = scaffold.ctx.agents.list()[0]
  if (agent === undefined) throw new Error('No live agent in the fresh workspace')
  const id = agent.session.id
  const active = (page: Page) => page.locator(`[data-conversation-content][data-conversation-session="${id}"]`)
  await active(desk).waitFor({ timeout: 15000 })
  const phoneContext = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'en-US', timezoneId: 'Asia/Shanghai',
  })
  const phone = await phoneContext.newPage()
  expect(phone.context()).not.toBe(desk.context())
  await startWithSessionPanelHidden(phone)
  await startWithComposerPresetNoticeDismissed(phone)
  await phone.addInitScript((sessionId) => {
    if (!localStorage.getItem('dsh.sessions.current')) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
  }, id)
  const phoneLog = watchConsole(phone)
  const openPhone = async (): Promise<void> => {
    await phone.goto(scaffold.authenticatedUrl)
    await dismissWelcome(phone)
    await active(phone).waitFor({ timeout: 15000 })
    expect(await phone.evaluate(() => navigator.maxTouchPoints)).toBeGreaterThan(0)
  }
  if (scenario !== 'late-join') await openPhone()
  const prompt = `Choose a color: ${scenario}`
  let settled = false
  const answer = scaffold.ctx.userQuestions.ask({ agent, signal: controller.signal, questions: [{
    id: scenario, question: prompt, options: [{ label: 'Blue' }, { label: 'Green' }],
  }] })
  resources.waiting = Promise.allSettled([answer]).then(() => { settled = true })
  const card = (page: Page) => page.locator('[data-question-key]').filter({ hasText: prompt })
  await card(desk).waitFor({ timeout: 15000 })
  if (scenario === 'late-join') await openPhone()
  await card(phone).waitFor({ timeout: 15000 })
  if (scenario === 'reload') {
    expect(settled).toBe(false)
    await phone.reload({ waitUntil: 'load' })
    await dismissWelcome(phone)
    await active(phone).waitFor({ timeout: 15000 })
    await card(phone).waitFor({ timeout: 15000 })
  }
  expect(settled).toBe(false)
  expect(await card(desk).isVisible()).toBe(true)
  const option = card(phone).getByRole('radio', { name: 'Green', exact: true })
  await option.tap({ timeout: 10000 })
  expect(await option.getAttribute('aria-checked')).toBe('true')
  await card(phone).getByRole('button', { name: 'Submit', exact: true }).tap({ timeout: 10000 })
  await expect.poll(() => settled, { timeout: 10000 }).toBe(true)
  await expect(answer).resolves.toEqual({ answers: [{ id: scenario, selected: ['Green'] }] })
  for (const page of [phone, desk]) await page.locator('[data-question-key]').waitFor({ state: 'detached', timeout: 10000 })
  expect(desktopLog.pageErrors).toEqual([])
  expect(phoneLog.pageErrors).toEqual([])
}, 90000)
