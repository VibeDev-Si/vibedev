/** Select the checked-in Messages deployment that a build or development launch names in DSH_DESKTOP_MESSAGES. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEPLOYMENTS = fileURLToPath(new URL('../config/messages/', import.meta.url))
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u

/** Build and development setting: a deployment name under `config/messages`, or `off`. */
export const DESKTOP_MESSAGES_ENV = 'DSH_DESKTOP_MESSAGES'

/**
 * Read the deployment that DSH_DESKTOP_MESSAGES selects. The main process validates every field
 * (`src/messages-deployment.ts`); this step only selects and parses the checked-in file.
 * @param {NodeJS.ProcessEnv} environment Build or launch settings; unset, empty, and `off` select no deployment.
 * @param {string} directory Directory holding `<name>.json`; tests pass a fixture directory.
 * @returns {unknown} The parsed JSON document, or undefined when Messages is off.
 */
export function resolveDesktopMessagesDeployment(environment, directory = DEPLOYMENTS) {
  const selection = environment[DESKTOP_MESSAGES_ENV]
  if (selection === undefined || selection === '' || selection === 'off') return undefined
  if (!NAME.test(selection)) {
    throw new Error(`desktop messages: ${DESKTOP_MESSAGES_ENV} must be off or the name of a file in config/messages`)
  }
  let text
  try {
    text = readFileSync(join(directory, `${selection}.json`), 'utf8')
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT'
    throw new Error(missing
      ? `desktop messages: ${DESKTOP_MESSAGES_ENV}=${selection} names no file config/messages/${selection}.json`
      : `desktop messages: config/messages/${selection}.json could not be read`, { cause: error })
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`desktop messages: config/messages/${selection}.json is not valid JSON`, { cause: error })
  }
}
