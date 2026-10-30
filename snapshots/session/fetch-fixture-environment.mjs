/**
 * Pin platform-dependent, non-network input for the Fetch snapshot compositions.
 * @param ctx - fixture context with the skill registry; registration leaves with its fiber.
 */
export function pinFetchFixtureInputs(ctx) {
  ctx.skills.register({
    name: 'diagnose-windows-sandbox-acl',
    description: 'Platform diagnosis is outside this network-only snapshot.',
    content: 'This skill is not invoked in the Fetch fixture.',
    source: 'runtime',
    invocation: { modelInvocable: false, userInvocable: false },
  })
}
