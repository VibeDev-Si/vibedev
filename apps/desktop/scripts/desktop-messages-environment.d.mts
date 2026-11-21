/** Build and development setting: a deployment name under `config/messages`, or `off`. */
export const DESKTOP_MESSAGES_ENV: 'DSH_DESKTOP_MESSAGES'

/**
 * Read the deployment that DSH_DESKTOP_MESSAGES selects; the main process validates its fields.
 * @param environment - Build or launch settings; unset, empty, and `off` select no deployment.
 * @param directory - Directory holding `<name>.json`; tests pass a fixture directory.
 * @returns The parsed JSON document, or undefined when Messages is off.
 */
export function resolveDesktopMessagesDeployment(environment: NodeJS.ProcessEnv, directory?: string): unknown
